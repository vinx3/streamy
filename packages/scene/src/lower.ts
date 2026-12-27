// Lowering: a tile element tree to a device key record plus the ink and plate requests it needs
// (spec 4.5 lowering policy, 6.2 anatomy and layouts).
import { KEY_IDS } from '@streamy/protocol';
import type { DeviceCaps, Key, Layer } from '@streamy/protocol';
import type {
  CardsStyle,
  FaceDef,
  InkColor,
  JsonObject,
  PlateStyle,
  Theme,
  TileElement,
  Tone,
} from '@streamy/types';
import type { GridGeometry, InkRequest, KeyModel } from '../../render/src/model.js';
import { hexOf, placeholderId } from './assets.js';
import type { AssetRequest } from './assets.js';
import { DEFAULT_THEME, INK_ON_SOLID, hexInt } from './theme.js';
import { estimateWidth, fontCovers, strftimeAlphabet } from './text.js';
import type { Measure } from './text.js';
import { gridGeometry } from './geometry.js';

export interface LowerContext {
  readonly theme: Theme;
  readonly caps: DeviceCaps;
  readonly grid: GridGeometry;
  readonly pageTone?: Tone;
  /** Exact text measurement (from the renderer); a conservative estimate is used without it. */
  readonly measure?: Measure;
  /** Real asset id for a request, when it has been rendered already. */
  readonly resolve?: (req: AssetRequest) => Uint8Array | undefined;
  /**
   * The page's card style and whether it has a background. Absent means today's behaviour:
   * every key keeps the plate its tile or face asks for.
   */
  readonly look?: { readonly cards: CardsStyle; readonly backdrop: boolean };
}

/**
 * The plate a key gets on a page with `cards` (docs/glass-spec.md 1): the user's own
 * `face.plate` wins; otherwise the tile's style is mapped (slab becomes the card style, a tile's
 * highlight `tint` becomes tinted glass). Without a background `glass` falls back to `tint` and
 * `none` to `ghost`, so a missing image never breaks a page.
 */
export function resolvePlate(
  explicit: PlateStyle | undefined,
  fromTile: PlateStyle,
  cards: CardsStyle,
  backdrop: boolean,
): { style: PlateStyle; accent: boolean } {
  let style = explicit ?? fromTile;
  let accent = false;
  if (!explicit && cards !== 'solid') {
    if (fromTile === 'tint') {
      style = 'glass';
      accent = true;
    } else if (fromTile === 'slab' || (cards === 'none' && fromTile === 'ghost')) {
      style = cards;
    }
  }
  if (!backdrop) {
    if (style === 'glass') style = 'tint';
    else if (style === 'none') style = 'ghost';
    accent = false;
  }
  return { style, accent };
}

/** What plate the key wants; turned into requests by the page compiler (budget, tone quantising). */
export interface PlatePlan {
  readonly w: number;
  readonly h: number;
  readonly style: PlateStyle;
  /** The resolved tone name or `#rrggbb`. */
  readonly tone: string;
  readonly radius: number;
  readonly inset: number;
  readonly artPath?: string;
  /** Glass tinted toward the tone (a tile's highlight on a glass page). */
  readonly accent?: boolean;
}

/** An ink request and the id the key refers to it by. */
export interface InkRef {
  readonly id: Uint8Array;
  readonly req: InkRequest;
}

export interface LoweredKey {
  /** The key record. `pl` is empty until plates are bound (compilePage / lowerToCaps do it). */
  readonly key: Key;
  readonly plan: PlatePlan;
  readonly inks: readonly InkRef[];
  /** Layer problems that were softened (unknown element, missing glyphs...). */
  readonly warnings: readonly string[];
}

type Props = JsonObject;
const pstr = (p: Props, k: string): string | undefined =>
  typeof p[k] === 'string' ? (p[k] as string) : undefined;
const pnum = (p: Props, k: string): number | undefined =>
  typeof p[k] === 'number' ? (p[k] as number) : undefined;
const pbool = (p: Props, k: string): boolean | undefined =>
  typeof p[k] === 'boolean' ? (p[k] as boolean) : undefined;

export function textOf(el: TileElement): string {
  const direct = el.props.children ?? el.props.text ?? el.props.value;
  if (typeof direct === 'string') return direct;
  if (typeof direct === 'number') return String(direct);
  return el.children
    .map((c) => (c.type === '#text' || c.type === 'Text#' ? textOf(c) : textOf(c)))
    .join('');
}

export const VALUE_PX = [16, 18, 32, 56, 112] as const;
export const VALUE_LH = [20, 22, 40, 68, 136] as const;
const SIZE_ID: Readonly<Record<string, number>> = { sm: 0, md: 1, lg: 2, xl: 3, xxl: 4 };

const FLATTEN_BG = 0x1c1f25;

/** The implicit `core.face` tile for a FaceDef. */
export function faceTile(face: FaceDef): TileElement {
  const children: TileElement[] = [];
  if (face.image)
    children.push({ type: 'Image', props: { src: face.image, fit: 'cover' }, children: [] });
  if (face.icon) children.push({ type: 'Icon', props: { src: face.icon }, children: [] });
  if (face.label) children.push({ type: 'Label', props: { children: face.label }, children: [] });
  return { type: 'Tile', props: {}, children };
}

interface StaticItem {
  readonly x: number;
  readonly y: number;
  readonly req: InkRequest;
  /** Tint for A8 inks / colour for monochrome pieces. */
  readonly color: number;
}

function tileToneName(tone: Tone | undefined, pageTone: Tone | undefined): string {
  const t = tone === 'profile' || tone === undefined ? (pageTone ?? 'neutral') : tone;
  return t === 'profile' ? 'neutral' : t;
}

export function lowerKey(km: KeyModel, ctx: LowerContext): LoweredKey {
  const { theme, caps, grid } = ctx;
  const tile = km.tile ?? faceTile(km.face);
  const props = tile.props;
  const face = km.face;
  const [cx, cy, cw, ch] = grid.cell(km.at[0], km.at[1], km.span[0], km.span[1]);
  void cx;
  void cy;
  const ins = grid.ins;
  const bw = cw - 2 * ins;
  const bh = ch - 2 * ins;
  const cls = Math.max(grid.cols, grid.rows);
  const lineIcon = cls <= 3 ? 64 : cls === 4 ? 48 : 36;
  const appIcon = cls <= 3 ? 88 : cls === 4 ? 64 : 48;
  const labelPx = cls <= 3 ? 18 : 16;
  const labelLh = cls <= 3 ? 22 : 20;
  const maxLabelLines = cls <= 3 ? 2 : cls === 4 && km.span[1] >= 2 ? 2 : 1;

  const asked = ((pstr(props, 'plate') as PlateStyle | undefined) ??
    face.plate ??
    'slab') as PlateStyle;
  const look = ctx.look;
  const resolved = look
    ? resolvePlate(km.plate, asked, look.cards, look.backdrop)
    : resolvePlate(undefined, asked, 'solid', false);
  const style = resolved.style;
  // content sits on the photo (no opaque card): inks get a soft dark shadow
  const shadowed =
    look?.backdrop === true && (style === 'glass' || style === 'none' || style === 'ghost');
  const toneName = tileToneName(
    (pstr(props, 'tone') as Tone | undefined) ?? face.tone,
    ctx.pageTone,
  );
  const layout = pstr(props, 'layout') ?? face.layout ?? 'stack';
  const solid = style === 'solid';
  const toneInkHex =
    toneName === 'neutral'
      ? theme.ink
      : (theme.tones[toneName] ?? (toneName.startsWith('#') ? toneName : theme.ink));
  const toneInk = hexInt(toneInkHex);
  const active = pbool(props, 'active') ?? km.active ?? false;
  const disabled = pbool(props, 'disabled') ?? km.disabled ?? false;
  const busy = pbool(props, 'busy') ?? km.busy ?? false;

  const warnings: string[] = [];
  const refs = new Map<string, InkRef>();
  const ref = (req: InkRequest): Uint8Array => {
    const id = ctx.resolve?.(req) ?? placeholderId(req);
    refs.set(hexOf(id), { id, req });
    return id;
  };
  const measure: Measure = ctx.measure ?? estimateWidth;

  const colorOf = (c: InkColor | undefined, fallback: InkColor): number => {
    const v = c ?? fallback;
    if (solid && (v === 'ink' || v === 'tone')) return INK_ON_SOLID;
    switch (v) {
      case 'ink':
        return hexInt(theme.ink);
      case 'dim':
        return hexInt(theme.dim);
      case 'tone':
        return toneInk;
      case 'ok':
        return hexInt(theme.ok);
      case 'warn':
        return hexInt(theme.warn);
      case 'err':
        return hexInt(theme.err);
      default:
        return hexInt(v);
    }
  };
  const inkProp = (p: Props, k: string): InkColor | undefined => pstr(p, k) as InkColor | undefined;

  const statics: StaticItem[] = [];
  const live: Omit<Layer, 'i'>[] = [];
  const supports = (type: number, names: readonly (keyof typeof KEY_IDS)[]): boolean => {
    const wid = caps.wid[type];
    return !!wid && names.every((n) => wid.includes(KEY_IDS[n]));
  };
  const flat = caps.fmt.includes(3) ? undefined : FLATTEN_BG;
  const colorFmt = (): { fmt: 2 | 3; flatten?: number } =>
    flat === undefined ? { fmt: 3 } : { fmt: 2, flatten: flat };

  // ---------- element helpers ----------

  const iconRequest = (src: string, size: number, stroke: number): InkRequest | undefined => {
    const i = src.indexOf(':');
    const scheme = src.slice(0, i);
    const rest = src.slice(i + 1);
    switch (scheme) {
      case 'lucide':
        return { kind: 'line', name: rest, stroke, w: size, h: size, fmt: 1 };
      case 'app':
        return { kind: 'app', bundleId: rest, w: size, h: size, ...colorFmt() };
      case 'file':
        return { kind: 'file', path: rest, fit: 'contain', w: size, h: size, ...colorFmt() };
      case 'emoji':
        return { kind: 'emoji', text: rest, w: size, h: size, ...colorFmt() };
      default:
        warnings.push(`unknown icon scheme '${scheme}'`);
        return undefined;
    }
  };

  const isMono = (r: InkRequest): boolean => r.fmt === 1;

  const addStatic = (x: number, y: number, req: InkRequest, color: number): void => {
    statics.push({ x, y, req, color });
  };

  /** Decide label lines from the measured width; returns the ink request. */
  const labelInk = (
    text: string,
    w: number,
    px: number,
    lh: number,
    maxLines: number,
    align: 'left' | 'center' | 'right',
    weight = 600,
  ): InkRequest => {
    let lines: 1 | 2 = 1;
    if (measure(text, px, weight, 'inter') > w) {
      const small = Math.min(px, 16);
      if (measure(text, small, weight, 'inter') > w && maxLines >= 2) lines = 2;
    }
    return {
      kind: 'text',
      text,
      px,
      weight,
      family: 'inter',
      align,
      lines,
      w,
      h: lh * lines,
      fmt: 1,
    };
  };

  const addValue = (
    el: TileElement,
    rect: readonly [number, number, number, number],
    sizeDefault: string,
    alignDefault: 'left' | 'center' | 'right',
  ): void => {
    const sizeName = pstr(el.props, 'size') ?? sizeDefault;
    let f = SIZE_ID[sizeName] ?? 2;
    const align =
      (pstr(el.props, 'align') as 'left' | 'center' | 'right' | undefined) ?? alignDefault;
    const color = colorOf(inkProp(el.props, 'color'), 'ink');
    let text: string;
    let src: readonly [number, number | string | readonly number[]] | undefined;
    if (el.type === 'Clock') {
      const format = pstr(el.props, 'format') ?? '%H:%M';
      text = format
        .replace(/%[HMSIdmyejYM]/g, '00')
        .replace(/%p/g, 'AM')
        .replace(/%[ab]/g, 'Mon');
      src = [1, format];
      if (!fontCovers(caps, f, strftimeAlphabet(format))) {
        warnings.push(`Clock '${format}' needs glyphs font ${f} lacks`);
        return;
      }
    } else if (el.type === 'Countdown') {
      const id = pnum(el.props, 'timer') ?? 0;
      const fmtName = pstr(el.props, 'format') ?? 'm:ss';
      const fmtCode = fmtName === 'h:mm:ss' ? 2 : fmtName === 'mm' ? 3 : 1;
      const rem = pnum(el.props, 'remMs') ?? 0;
      const s = Math.ceil(rem / 1000);
      text =
        fmtCode === 2
          ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
          : fmtCode === 3
            ? String(Math.floor(s / 60)).padStart(2, '0')
            : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      src = [16 + id, fmtCode];
    } else {
      text = textOf(el);
    }
    const [x, y, w, h] = rect;
    // Digit fonts are monospaced (0.6 em): step the size down until the text fits the rect.
    const cells = [...text].length;
    while (f > 2 && cells * 0.6 * (VALUE_PX[f] ?? 18) > w) {
      warnings.push(`'${text}' does not fit at size ${f}; using size ${f - 1}`);
      f -= 1;
    }
    const native =
      supports(3, ['s', 'f', 'c', 'al', ...(src ? (['src'] as const) : [])]) &&
      fontCovers(caps, f, text);
    if (native) {
      const layer: Omit<Layer, 'i'> = {
        y: 3,
        r: [x, y, w, h],
        s: text,
        f,
        c: color,
        al: align === 'center' ? 1 : align === 'left' ? 0 : 2,
        ...(src ? { src: src as Layer['src'] } : {}),
      };
      live.push(layer);
      return;
    }
    if (src) {
      warnings.push('bound text cannot be rastered; skipped');
      return;
    }
    const mono = f >= 2;
    const px = VALUE_PX[f] ?? 18;
    addStatic(
      x,
      y,
      {
        kind: 'text',
        text,
        px,
        weight: mono ? 500 : 600,
        family: mono ? 'mono' : 'inter',
        align,
        lines: 1,
        w,
        h,
        fmt: 1,
      },
      color,
    );
  };

  const addArc = (el: TileElement, x: number, y: number, d: number, stroke: number): void => {
    const value = Math.round(Math.min(1, Math.max(0, pnum(el.props, 'value') ?? 0)) * 1000);
    const color = colorOf(inkProp(el.props, 'color'), 'tone');
    const track = hexInt(theme.mute);
    const trackDim = mixInt(track, hexInt(theme.bg), 0.45);
    const wd = pnum(el.props, 'thickness') ?? stroke;
    const timer = pnum(el.props, 'timer');
    const an = pnum(el.props, 'animateMs') ?? 300;
    const names = [
      'v',
      'c',
      'tc',
      'wd',
      'a0',
      'a1',
      'an',
      ...(timer !== undefined ? (['src'] as const) : []),
    ] as const;
    if (supports(5, names)) {
      live.push({
        y: 5,
        r: [x, y, d, d],
        v: value,
        c: color,
        tc: trackDim,
        wd,
        a0: 135,
        a1: 45,
        an,
        ...(timer !== undefined ? { src: [16 + timer, 1] as Layer['src'] } : {}),
      });
    } else {
      addStatic(
        x,
        y,
        {
          kind: 'arc',
          value,
          color,
          track: trackDim,
          stroke: wd,
          a0: 135,
          a1: 45,
          w: d,
          h: d,
          ...colorFmt(),
        },
        color,
      );
    }
  };

  // ---------- layout ----------

  const kids = tile.children;
  const first = (...types: string[]): TileElement | undefined =>
    kids.find((k) => types.includes(k.type));
  const icon = first('Icon');
  const label = first('Label');
  const valueEl = first('Value', 'Clock', 'Countdown');
  const arcEl = first('Arc');
  const barEl = first('Bar');
  const sparkEl = first('Spark');
  const imageEl = first('Image');
  const cxMid = ins + bw / 2;
  let artPath: string | undefined;

  const iconSizeFor = (el: TileElement): number => {
    const src = pstr(el.props, 'src') ?? '';
    const explicit = pnum(el.props, 'size');
    if (explicit) return explicit;
    return src.startsWith('app:') || src.startsWith('file:') ? appIcon : lineIcon;
  };
  const addIcon = (el: TileElement, cxp: number, cyp: number, sizeOverride?: number): void => {
    const src = pstr(el.props, 'src') ?? '';
    const size = sizeOverride ?? iconSizeFor(el);
    const req = iconRequest(src, size, 1.75);
    if (!req) return;
    const color = colorOf(inkProp(el.props, 'color'), 'tone');
    addStatic(Math.round(cxp - size / 2), Math.round(cyp - size / 2), req, color);
  };
  const labelW = bw - 20;
  const bottomY = ins + bh - 14;

  // hero/value put the caption top-left; with an icon and no value/arc/spark there is nothing
  // for the caption to sit beside, so the icon would be drawn over it. Use the stack anatomy.
  const captionLayout =
    layout !== 'row' &&
    (layout === 'hero' || layout === 'value') &&
    !(icon && !valueEl && !arcEl && !sparkEl);

  // `row` (wide keys, span >= 2 columns): [Value] [Label + Text] [Icon], left to right. The Value
  // is a time-like numeral, the Label up to two lines, the first Text a dim secondary line and
  // the Icon sits at the right edge. Every part is optional.
  const placed = new Set<TileElement>();
  let barRect: [number, number, number, number] | undefined;
  if (layout === 'media') {
    // `media` (now playing): [cover art] [Label title / Text artist / Value elapsed, Bar, Value
    // total] [badge Icon]. The art is a square at the left (the Image, or the Icon with role
    // `art` when there is none); an Icon with role `badge` sits in the top-right corner.
    const m = 12;
    const side = Math.max(24, bh - 2 * m);
    const artX = ins + m;
    const artY = ins + m;
    const artIcon = kids.find((k) => k.type === 'Icon' && pstr(k.props, 'role') === 'art');
    const badge = kids.find((k) => k.type === 'Icon' && pstr(k.props, 'role') === 'badge');
    const hasArt = imageEl !== undefined || artIcon !== undefined;
    if (imageEl) {
      addStatic(
        artX,
        artY,
        {
          kind: 'file',
          path: pstr(imageEl.props, 'src') ?? '',
          fit: 'cover',
          radius: 12,
          w: side,
          h: side,
          ...colorFmt(),
        },
        0xffffff,
      );
      placed.add(imageEl);
    } else if (artIcon) {
      addIcon(artIcon, artX + side / 2, artY + side / 2, pnum(artIcon.props, 'size') ?? 56);
    }
    if (badge) {
      const s = pnum(badge.props, 'size') ?? 28;
      addIcon(badge, ins + bw - m - s / 2, artY + s / 2, s);
    }
    const x0 = hasArt ? artX + side + 14 : artX;
    const x1 = ins + bw - m - (badge ? (pnum(badge.props, 'size') ?? 28) + 8 : 0);
    const textW = Math.max(40, x1 - x0);
    const artistEl = first('Text');
    let y = artY + 2;
    if (label) {
      const req = labelInk(textOf(label), textW, 22, 26, 2, 'left', 700);
      addStatic(x0, y, req, colorOf(inkProp(label.props, 'color'), 'ink'));
      y += req.h + 2;
    }
    if (artistEl) {
      addStatic(
        x0,
        y,
        {
          kind: 'text',
          text: textOf(artistEl),
          px: Math.max(16, pnum(artistEl.props, 'size') ?? 18),
          weight: pnum(artistEl.props, 'weight') ?? 500,
          family: 'inter',
          align: 'left',
          lines: 1,
          w: x1 - x0,
          h: 22,
          fmt: 1,
        },
        colorOf(inkProp(artistEl.props, 'color'), 'dim'),
      );
      placed.add(artistEl);
    }
    // Bottom row, flush with the art's bottom edge: elapsed, bar, total (times only when wide).
    const rowH = 20;
    const rowY = artY + side - rowH;
    const values = kids.filter((k) => k.type === 'Value');
    const timeW = 48;
    const showTimes = values.length >= 2 && textW >= 200;
    if (showTimes) {
      const [elapsed, total] = values;
      if (elapsed) addValue(elapsed, [x0, rowY, timeW, rowH], 'sm', 'left');
      if (total) addValue(total, [x1 - timeW, rowY, timeW, rowH], 'sm', 'right');
    }
    if (barEl) {
      const bx = showTimes ? x0 + timeW + 8 : x0;
      const bwid = showTimes ? textW - 2 * (timeW + 8) : textW;
      barRect = [bx, rowY + (rowH - 6) / 2, Math.max(16, bwid), 6];
    }
  } else if (layout === 'row') {
    const pad = 14;
    const subEl = first('Text');
    const iconSize = icon ? (pnum(icon.props, 'size') ?? 40) : 0;
    const valueW = valueEl ? 112 : 0;
    const x0 = ins + pad + (valueEl ? valueW + 10 : 0);
    const x1 = ins + bw - pad - (icon ? iconSize + 12 : 0);
    const textW = Math.max(40, x1 - x0);
    const midY = ins + bh / 2;
    if (valueEl) {
      const rect: [number, number, number, number] = [ins + pad, Math.round(midY - 20), valueW, 40];
      addValue(valueEl, rect, 'lg', 'left');
    }
    if (icon) addIcon(icon, x1 + 12 + iconSize / 2 - 0, midY, iconSize);
    const subText = subEl ? textOf(subEl) : '';
    const titleReq = label ? labelInk(textOf(label), textW, 22, 26, 2, 'left', 600) : undefined;
    const subH = subText ? 20 : 0;
    const gap = titleReq && subText ? 4 : 0;
    const total = (titleReq?.h ?? 0) + gap + subH;
    let y = Math.round(midY - total / 2);
    if (titleReq && label) {
      addStatic(x0, y, titleReq, colorOf(inkProp(label.props, 'color'), 'ink'));
      y += titleReq.h + gap;
    }
    if (subEl && subText) {
      addStatic(
        x0,
        y,
        {
          kind: 'text',
          text: subText,
          px: Math.max(16, pnum(subEl.props, 'size') ?? 16),
          weight: pnum(subEl.props, 'weight') ?? 500,
          family: 'inter',
          align: 'left',
          lines: 1,
          w: textW,
          h: subH,
          fmt: 1,
        },
        colorOf(inkProp(subEl.props, 'color'), 'dim'),
      );
      placed.add(subEl);
    }
  } else if (captionLayout) {
    if (label) {
      const text = textOf(label);
      addStatic(
        ins + 12,
        ins + 10,
        labelInk(text, bw - 24, 16, 20, 1, 'left'),
        colorOf(inkProp(label.props, 'color'), 'dim'),
      );
    }
    if (valueEl) {
      if (layout === 'hero') {
        const mid = ins + bh * 0.46;
        addValue(valueEl, [ins + 8, Math.round(mid - 34), bw - 16, 68], 'xl', 'center');
      } else {
        const hasSpark = sparkEl !== undefined;
        const mid = ins + bh * (hasSpark ? 0.44 : 0.52);
        addValue(valueEl, [ins + 12, Math.round(mid - 20), bw - 24, 40], 'lg', 'left');
      }
    }
    if (layout === 'value' && sparkEl) {
      addSpark(sparkEl, ins + 8, ins + bh - 14 - 28, bw - 16, 28);
    }
    if (arcEl) addArc(arcEl, Math.round(cxMid - 36), ins + 8, 72, 7);
    if (icon && !valueEl) addIcon(icon, cxMid, ins + bh * 0.42);
  } else if (layout === 'meter') {
    const d = cls === 4 ? 72 : 96;
    const top = ins + 6;
    if (arcEl) addArc(arcEl, Math.round(cxMid - d / 2), top, d, 8);
    const midY = top + d / 2;
    if (icon) addIcon(icon, cxMid, midY, 40);
    else if (valueEl)
      addValue(
        valueEl,
        [Math.round(cxMid - d / 2 + 10), Math.round(midY - 11), d - 20, 22],
        'md',
        'center',
      );
    if (label) {
      addStatic(
        ins + 10,
        bottomY - labelLh,
        labelInk(textOf(label), labelW, labelPx, labelLh, 1, 'center'),
        colorOf(inkProp(label.props, 'color'), 'ink'),
      );
    }
  } else if (layout === 'bleed') {
    const src = imageEl ? pstr(imageEl.props, 'src') : face.image;
    if (src) artPath = src;
    if (label) {
      const text = textOf(label);
      addStatic(
        ins + 10,
        bottomY - labelLh - 4,
        labelInk(text, labelW, labelPx, labelLh, 1, 'left'),
        colorOf(inkProp(label.props, 'color'), 'ink'),
      );
    }
    if (icon && pstr(icon.props, 'role') === 'badge') {
      const s = pnum(icon.props, 'size') ?? 28;
      addIcon(icon, ins + bw - 10 - s / 2, ins + bh - 10 - s / 2, s);
    } else if (icon) addIcon(icon, cxMid, ins + bh * 0.42);
  } else {
    // stack
    let labelTop = bottomY;
    let labelReq: InkRequest | undefined;
    if (label) {
      const text = textOf(label);
      const linesProp = pnum(label.props, 'lines');
      const appIconPresent = icon && (pstr(icon.props, 'src') ?? '').startsWith('app:');
      const maxL = appIconPresent ? 1 : Math.min(linesProp ?? maxLabelLines, maxLabelLines);
      labelReq = labelInk(text, labelW, labelPx, labelLh, maxL, 'center');
      labelTop = bottomY - labelReq.h;
    }
    const hasMain = icon || valueEl;
    if (icon) {
      const s = iconSizeFor(icon);
      let cyp = label ? ins + bh * 0.42 : ins + bh * 0.5;
      if (label && cyp + s / 2 > labelTop - 6) cyp = labelTop - 6 - s / 2;
      addIcon(icon, cxMid, cyp);
    } else if (valueEl) {
      const cyp = label ? ins + bh * 0.42 : ins + bh * 0.5;
      addValue(valueEl, [ins + 8, Math.round(cyp - 20), bw - 16, 40], 'lg', 'center');
    }
    if (labelReq && label) {
      const y = hasMain ? labelTop : Math.round(ins + bh / 2 - labelReq.h / 2);
      addStatic(ins + 10, y, labelReq, colorOf(inkProp(label.props, 'color'), 'ink'));
    }
    if (arcEl && !icon) addArc(arcEl, Math.round(cxMid - 36), ins + 8, 72, 7);
    if (sparkEl) addSpark(sparkEl, ins + 8, ins + bh - 14 - 28, bw - 16, 28);
  }

  function addSpark(el: TileElement, x: number, y: number, w: number, h: number): void {
    const raw = Array.isArray(el.props.values)
      ? (el.props.values as readonly unknown[]).filter((v): v is number => typeof v === 'number')
      : [];
    const cap = Math.min(64, pnum(el.props, 'capacity') ?? 32);
    const vals = raw.slice(-cap);
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    const unit = vals.every((v) => v >= 0 && v <= 1);
    const bytes = vals.map((v) =>
      Math.round(unit ? v * 255 : hi === lo ? 128 : ((v - lo) / (hi - lo)) * 255),
    );
    const color = colorOf(inkProp(el.props, 'color'), 'tone');
    const fill = pbool(el.props, 'fill') ?? false;
    if (supports(7, ['d', 'cap', 'c', 'fo'])) {
      live.push({
        y: 7,
        r: [x, y, w, h],
        d: Uint8Array.from(bytes),
        cap,
        c: color,
        fo: fill ? 80 : 0,
      });
    } else {
      addStatic(x, y, { kind: 'spark', values: bytes, color, fill, w, h, ...colorFmt() }, color);
    }
  }

  if (barEl) {
    const v = Math.round(Math.min(1, Math.max(0, pnum(barEl.props, 'value') ?? 0)) * 1000);
    const color = colorOf(inkProp(barEl.props, 'color'), 'tone');
    const vertical = pbool(barEl.props, 'vertical') ?? false;
    const rect: [number, number, number, number] =
      barRect ??
      (vertical ? [ins + bw - 16, ins + 12, 8, bh - 40] : [ins + 12, ins + bh - 30, bw - 24, 8]);
    const track = mixInt(hexInt(theme.mute), hexInt(theme.bg), 0.45);
    if (supports(6, ['v', 'c', 'tc', 'rad', 'dir'])) {
      live.push({ y: 6, r: rect, v, c: color, tc: track, rad: 4, dir: vertical ? 1 : 0 });
    } else {
      addStatic(
        rect[0],
        rect[1],
        { kind: 'bar', value: v, color, track, vertical, w: rect[2], h: rect[3], ...colorFmt() },
        color,
      );
    }
  }

  // Free placement: Text, Image (non-bleed), Canvas, Badge, extra Values.
  for (const el of kids) {
    const p = el.props;
    if (placed.has(el)) continue;
    if (el.type === 'Text') {
      const px = pnum(p, 'size') ?? 18;
      const weight = pnum(p, 'weight') ?? 600;
      const x = pnum(p, 'x') ?? 10;
      const y = pnum(p, 'y') ?? 10;
      const w = pnum(p, 'w') ?? bw - x - 10;
      const h = pnum(p, 'h') ?? Math.ceil(px * 1.25);
      const align = (pstr(p, 'align') as 'left' | 'center' | 'right' | undefined) ?? 'left';
      addStatic(
        ins + x,
        ins + y,
        {
          kind: 'text',
          text: textOf(el),
          px,
          weight,
          family: 'inter',
          align,
          lines: 1,
          w,
          h,
          fmt: 1,
        },
        colorOf(inkProp(p, 'color'), 'ink'),
      );
    } else if (el.type === 'Image' && layout !== 'bleed') {
      const w = pnum(p, 'w') ?? bw;
      const h = pnum(p, 'h') ?? bh;
      addStatic(
        ins + (pnum(p, 'x') ?? 0),
        ins + (pnum(p, 'y') ?? 0),
        {
          kind: 'file',
          path: pstr(p, 'src') ?? '',
          fit: (pstr(p, 'fit') as 'cover' | 'contain' | undefined) ?? 'contain',
          ...(pnum(p, 'radius') ? { radius: pnum(p, 'radius') as number } : {}),
          w,
          h,
          ...colorFmt(),
        },
        0xffffff,
      );
    } else if (el.type === 'Canvas') {
      const draw = p.draw;
      void draw;
      warnings.push('Canvas draw callbacks are attached by the SDK layer; skipped here');
    } else if (el.type === 'Badge') {
      const text = textOf(el);
      const px = 16;
      const w = Math.ceil(measure(text, px, 600, 'inter')) + 16;
      addStatic(
        ins + bw - w - 8,
        ins + 8,
        { kind: 'badge', text, px, color: 0xffffff, w, h: 22, fmt: 1 },
        colorOf(inkProp(p, 'color'), 'tone'),
      );
    } else if (
      ![
        'Icon',
        'Label',
        'Value',
        'Clock',
        'Countdown',
        'Arc',
        'Bar',
        'Spark',
        'Image',
        '#text',
      ].includes(el.type)
    ) {
      warnings.push(`unknown element '${el.type}' kept, draws nothing`);
    }
  }
  // A second Value (beyond the layout slot) is not placed; flag it.
  if (
    layout !== 'media' &&
    kids.filter((k) => ['Value', 'Clock', 'Countdown'].includes(k.type)).length > 1
  ) {
    warnings.push('only the first Value/Clock/Countdown is placed by the layout');
  }

  // ---------- layers ----------

  const layers: Layer[] = [];
  let pipeId: number | undefined;
  const pipeColor =
    toneName === 'neutral' && !solid ? hexInt(theme.dim) : solid ? INK_ON_SOLID : toneInk;
  const pipeW = Math.round(bw * 0.4);
  // The now-playing row has its own bar at the bottom; the pipe would read as a second one.
  if (layout !== 'media' && supports(4, ['c'])) {
    layers.push({
      i: 0,
      y: 4,
      r: [Math.round(cxMid - pipeW / 2), ins + bh - 6 - 3, pipeW, 3],
      c: pipeColor,
      rad: 1,
    });
    pipeId = 0;
  }
  let nextI = layers.length;
  const budget = 8 - layers.length - live.length;
  let staticItems = statics;
  if (staticItems.length > budget && staticItems.length > 1) {
    // Merge every static element into one ink over their joint bounding box (spec 4.5).
    const x0 = Math.min(...staticItems.map((s) => s.x));
    const y0 = Math.min(...staticItems.map((s) => s.y));
    const x1 = Math.max(...staticItems.map((s) => s.x + s.req.w));
    const y1 = Math.max(...staticItems.map((s) => s.y + s.req.h));
    const group: InkRequest = {
      kind: 'group',
      w: x1 - x0,
      h: y1 - y0,
      ...colorFmt(),
      items: staticItems.map((s) => ({ x: s.x - x0, y: s.y - y0, req: s.req, color: s.color })),
    };
    staticItems = [{ x: x0, y: y0, req: group, color: 0xffffff }];
    warnings.push('more than 8 layers: static elements merged into one ink');
  }
  if (shadowed) {
    const casts = staticItems.filter((s) => s.req.fmt !== 2);
    if (casts.length > 0 && layers.length + staticItems.length + live.length < 8) {
      const pad = 3;
      const x0 = Math.min(...casts.map((s) => s.x)) - pad;
      const y0 = Math.min(...casts.map((s) => s.y)) - pad;
      const x1 = Math.max(...casts.map((s) => s.x + s.req.w)) + pad;
      const y1 = Math.max(...casts.map((s) => s.y + s.req.h)) + pad;
      const shadow: InkRequest = {
        kind: 'shadow',
        blur: 1.2,
        w: x1 - x0,
        h: y1 - y0,
        fmt: 1,
        items: casts.map((s) => ({ x: s.x - x0, y: s.y - y0, req: s.req })),
      };
      layers.push({
        i: nextI++,
        y: 2,
        r: [x0 + 1, y0 + 1, shadow.w, shadow.h],
        a: ref(shadow),
        c: 0x000000,
        // stronger with no card behind the content
        ...(supports(2, ['opa']) ? { opa: style === 'glass' ? 150 : 210 } : {}),
      });
    }
  }
  for (const s of staticItems) {
    const a = ref(s.req);
    layers.push({
      i: nextI++,
      y: 2,
      r: [s.x, s.y, s.req.w, s.req.h],
      a,
      ...(isMono(s.req) ? { c: s.color } : {}),
    });
  }
  let spare = 8 - layers.length - live.length;
  for (const l of live) {
    // live text is drawn by the device: a 1 px dark copy under it stands in for the shadow
    if (shadowed && l.y === 3 && spare > 0) {
      const [lx, ly, lw, lh] = l.r ?? [0, 0, 0, 0];
      layers.push({ ...l, i: nextI++, r: [lx + 1, ly + 1, lw, lh], c: 0x000000 } as Layer);
      spare -= 1;
    }
    layers.push({ ...l, i: nextI++ } as Layer);
  }

  // ---------- key record ----------
  const state = (active ? 1 : 0) | (disabled ? 2 : 0) | (busy ? 4 : 0);
  const key: Key = {
    k: 0,
    r: grid.cell(km.at[0], km.at[1], km.span[0], km.span[1]),
    ...(ins !== 5 ? { ins } : {}),
    ...(grid.radius !== 28 ? { rad: grid.radius } : {}),
    ...(pipeId !== undefined ? { pipe: pipeId } : {}),
    ...(state ? { st: state } : {}),
    ...((km.g ?? 1) !== 1 ? { g: km.g } : {}),
    ...(km.fire ? { fire: 1 } : {}),
    ...(km.act ? { act: km.act } : {}),
    ...(km.off ? { off: km.off } : {}),
    ...(layers.length ? { n: layers } : {}),
  };
  const plan: PlatePlan = {
    w: cw,
    h: ch,
    style,
    tone: toneName,
    radius: grid.radius,
    inset: ins,
    ...(artPath ? { artPath } : {}),
    ...(resolved.accent ? { accent: true } : {}),
  };
  return { key, plan, inks: [...refs.values()], warnings };
}

function mixInt(a: number, b: number, t: number): number {
  const ch = (s: number): number => Math.round(((a >> s) & 255) * (1 - t) + ((b >> s) & 255) * t);
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

/**
 * Lower one tile element for a device with `caps`. Without a context a default 3 x 3 grid, the
 * Obsidian ink tokens and the estimate metrics are used. Plates are not bound here (see
 * `compilePage`); `key.pl` is absent.
 */
export function lowerToCaps(
  el: TileElement,
  caps: DeviceCaps,
  ctx?: Partial<LowerContext> & {
    readonly at?: readonly [number, number];
    readonly span?: readonly [number, number];
  },
): LoweredKey {
  const grid = ctx?.grid ?? gridGeometry(3, 3, true);
  const km: KeyModel = {
    id: 'k0',
    at: ctx?.at ?? [0, 0],
    span: ctx?.span ?? [1, 1],
    face: {},
    tile: el,
  };
  return lowerKey(km, {
    theme: ctx?.theme ?? DEFAULT_THEME,
    caps,
    grid,
    ...(ctx?.pageTone ? { pageTone: ctx.pageTone } : {}),
    ...(ctx?.measure ? { measure: ctx.measure } : {}),
    ...(ctx?.resolve ? { resolve: ctx.resolve } : {}),
  });
}
