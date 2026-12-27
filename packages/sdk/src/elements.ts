/** Tile element builders. Every component is `(props) => TileElement` (spec 4.5). */
import type {
  FaceDef,
  IconRef,
  InkColor,
  JsonObject,
  PlateStyle,
  TileElement,
  Tone,
} from '@streamy/types';
import type { DeviceTimer } from './types.js';

export type TileChild = TileElement | string | false | null | undefined;
export type TileChildren = TileChild | readonly TileChildren[];

export interface TileProps {
  plate?: PlateStyle;
  tone?: Tone;
  layout?: NonNullable<FaceDef['layout']>;
  active?: boolean;
  disabled?: boolean;
  busy?: boolean;
  children?: TileChildren;
}
export interface IconProps {
  src: IconRef;
  size?: number;
  color?: InkColor;
  /**
   * `media` layout: `art` is the stand-in for missing cover art, `badge` a small state glyph in the
   * top-right corner. `bleed` layout: `badge` sits in the bottom-right corner.
   */
  role?: 'art' | 'badge';
}
export interface LabelProps {
  children: TileChildren;
  lines?: 1 | 2;
  color?: InkColor;
}
export interface TextProps {
  children: TileChildren;
  size?: number;
  weight?: number;
  color?: InkColor;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  align?: 'left' | 'center' | 'right';
}
export interface ImageProps {
  /** A file path (the renderer reads it). */
  src: string;
  fit?: 'cover' | 'contain';
  /** Free placement inside the key body, in px (default: the whole body). */
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  /** Corner radius in px, for pictures placed with x, y, w, h. */
  radius?: number;
}
export interface BadgeProps {
  children: TileChildren;
  color?: InkColor;
}
/** Minimal 2D context surface for `Canvas`; the daemon passes an `@napi-rs/canvas` context. */
export interface CanvasContext {
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  font: string;
  textAlign: string;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, r: number, a0: number, a1: number, ccw?: boolean): void;
  fill(): void;
  stroke(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
}
export interface CanvasProps {
  cacheKey: string;
  draw(c: CanvasContext, w: number, h: number): void;
}
export type ValueSize = 'sm' | 'md' | 'lg' | 'xl' | 'xxl';
export interface ValueProps {
  children: TileChildren;
  size?: ValueSize;
  color?: InkColor;
  align?: 'left' | 'center' | 'right';
}
export interface ArcProps {
  value: number;
  color?: InkColor;
  thickness?: number;
  animateMs?: number;
  timer?: DeviceTimer;
}
export interface BarProps {
  value: number;
  color?: InkColor;
  vertical?: boolean;
}
export interface SparkProps {
  values: readonly number[];
  capacity?: number;
  fill?: boolean;
  color?: InkColor;
}
export interface ClockProps {
  format?: string;
  size?: ValueSize;
}
export interface CountdownProps {
  timer: DeviceTimer;
  format?: 'm:ss' | 'h:mm:ss';
  size?: ValueSize;
}

/** Canvas draw callbacks cannot live in JSON props; the renderer looks them up here. */
const canvasDraw = new WeakMap<TileElement, CanvasProps['draw']>();
export function getCanvasDraw(el: TileElement): CanvasProps['draw'] | undefined {
  return canvasDraw.get(el);
}

/** Device timers are referenced in props by their numeric id (`timer.id`, set by the host). */
export function timerId(timer: DeviceTimer | undefined): number | undefined {
  if (timer === undefined) return undefined;
  const id = (timer as DeviceTimer & { readonly id?: unknown }).id;
  return typeof id === 'number' ? id : undefined;
}

/** Flatten children: arrays and Fragments are inlined; false, null and undefined vanish. */
export function flattenChildren(children: TileChildren): Array<TileElement | string> {
  const out: Array<TileElement | string> = [];
  const walk = (c: TileChildren): void => {
    if (c === false || c === null || c === undefined) return;
    if (typeof c === 'string') {
      out.push(c);
    } else if (Array.isArray(c)) {
      for (const x of c as readonly TileChildren[]) walk(x);
    } else {
      const el = c as TileElement;
      if (el.type === 'Fragment') for (const x of el.children) out.push(x);
      else out.push(el);
    }
  };
  walk(children);
  return out;
}

function text(children: TileChildren): string {
  return flattenChildren(children)
    .filter((c): c is string => typeof c === 'string')
    .join('');
}

function props(entries: Record<string, unknown>): JsonObject {
  const out: Record<string, JsonObject[string]> = {};
  for (const [k, v] of Object.entries(entries)) {
    if (v !== undefined && typeof v !== 'function') out[k] = v as JsonObject[string];
  }
  return out;
}

const leaf = (type: string, p: Record<string, unknown>): TileElement => ({
  type,
  props: props(p),
  children: [],
});

export function Tile(p: TileProps): TileElement {
  const { children, ...rest } = p;
  return {
    type: 'Tile',
    props: props(rest),
    children: flattenChildren(children).filter((c): c is TileElement => typeof c !== 'string'),
  };
}
export const Icon = (p: IconProps): TileElement => leaf('Icon', { ...p });
export const Label = (p: LabelProps): TileElement =>
  leaf('Label', { ...p, children: undefined, text: text(p.children) });
export const Text = (p: TextProps): TileElement =>
  leaf('Text', { ...p, children: undefined, text: text(p.children) });
export const Image = (p: ImageProps): TileElement => leaf('Image', { ...p });
export const Badge = (p: BadgeProps): TileElement =>
  leaf('Badge', { ...p, children: undefined, text: text(p.children) });
export const Canvas = (p: CanvasProps): TileElement => {
  const el = leaf('Canvas', { cacheKey: p.cacheKey });
  canvasDraw.set(el, p.draw);
  return el;
};
export const Value = (p: ValueProps): TileElement =>
  leaf('Value', { ...p, children: undefined, text: text(p.children) });
export const Arc = (p: ArcProps): TileElement => leaf('Arc', { ...p, timer: timerId(p.timer) });
export const Bar = (p: BarProps): TileElement => leaf('Bar', { ...p });
export const Spark = (p: SparkProps): TileElement => leaf('Spark', { ...p });
export const Clock = (p: ClockProps): TileElement => leaf('Clock', { ...p });
export const Countdown = (p: CountdownProps): TileElement =>
  leaf('Countdown', { ...p, timer: timerId(p.timer) });
export const Fragment = (p: { children?: TileChildren }): TileElement => ({
  type: 'Fragment',
  props: {},
  children: flattenChildren(p.children).filter((c): c is TileElement => typeof c !== 'string'),
});
