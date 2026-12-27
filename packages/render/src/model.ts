// Resolved page, key, plate and ink models shared by scene (producer) and render (consumer).
// Plain types only and imports only from @streamy/types, so this file can move to that package
// verbatim (spec 4.2 places these types there; it was empty when this slice was built).
import type { CardsStyle, FaceDef, PlateStyle, TileElement, Tone } from '@streamy/types';

export type Rect = readonly [x: number, y: number, w: number, h: number];

export interface GridGeometry {
  readonly cols: number;
  readonly rows: number;
  readonly strip: boolean;
  /** Height of the status strip in px (28, or 0 when hidden). */
  readonly stripH: number;
  readonly areaY: number;
  readonly areaH: number;
  readonly ins: number;
  readonly radius: number;
  /** Superellipse exponent of the body outline. */
  readonly exponent: number;
  /** Union of the spanned cells, in screen coordinates. */
  cell(c: number, r: number, cs: number, rs: number): Rect;
}

export interface KeyModel {
  readonly id: string;
  readonly at: readonly [col: number, row: number];
  readonly span: readonly [cols: number, rows: number];
  readonly face: FaceDef;
  /** Tile element tree; when absent the key renders `face` through the implicit `core.face` tile. */
  readonly tile?: TileElement;
  readonly active?: boolean;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  /** 0 ghost (default), 1 keep, 2 hide. */
  readonly off?: 0 | 1 | 2;
  /** Gesture mask (spec 2.3). Defaults to 1 (tap). */
  readonly g?: number;
  readonly fire?: 0 | 1;
  /** Local action array (spec 1.6), e.g. `[1, pageId]`. */
  readonly act?: readonly number[];
  /**
   * The plate style the user set in the key's `face` (it wins over the page's `cards`). Only read
   * on pages with a background, so pages without one compile exactly as before.
   */
  readonly plate?: PlateStyle;
}

/** Glass tuning (docs/glass-spec.md 1), defaults applied. */
export interface GlassLook {
  /** 0..40: blur radius behind the card (Gaussian sigma = blur / 2). */
  readonly blur: number;
  /** `auto` (from the photo under the card), a tone name or `#rrggbb`. */
  readonly tint: string;
  /** 0..100: strength of the tint. */
  readonly opacity: number;
  /** 1 px light top edge and dark bottom edge. */
  readonly edge: boolean;
}

/** A registered page background (see `Renderer.backdrop`). */
export interface BackdropRef {
  /** Content hash of the image and its parameters; plates refer to the background by it. */
  readonly key: string;
  /** Average colour of the dimmed background, for flat fallbacks. */
  readonly fill: number;
}

export interface PageModel {
  /** The u16 page id `p`. */
  readonly id: number;
  readonly title?: string;
  readonly cols: number;
  readonly rows: number;
  readonly strip: boolean;
  readonly tone?: Tone;
  readonly role?: number;
  readonly keys: readonly KeyModel[];
  /** The page background; absent means today's flat theme `bg`. */
  readonly backdrop?: BackdropRef;
  /** Default plate for keys (default `solid`: each key keeps its own style). */
  readonly cards?: CardsStyle;
  readonly glass?: GlassLook;
}

export interface PlateRequest {
  readonly w: number;
  readonly h: number;
  readonly style: PlateStyle;
  /** A tone name from the table (or `neutral`), or `#rrggbb` for a custom ink. */
  readonly tone: string;
  /** 0 normal, 1 pressed, 2 active, 3 ghost. */
  readonly state: 0 | 1 | 2 | 3;
  readonly radius: number;
  readonly inset: number;
  /** Artwork for the `bleed` style (any image format Skia decodes). */
  readonly art?: Uint8Array;
  /** Same, by path; read by the renderer. Ignored when `art` is set. */
  readonly artPath?: string;
  /**
   * The page background behind this cell (its key and the cell's screen position): the plate
   * shows it in place of the theme `bg`, and `glass` frosts it inside the body.
   */
  readonly backdrop?: { readonly key: string; readonly x: number; readonly y: number };
  /** Glass tuning for `glass` plates. */
  readonly glass?: GlassLook;
  /** `glass` tinted toward `tone` (a highlighted key on a glass page). */
  readonly accent?: boolean;
}

export type InkFormat = 1 | 2 | 3;

interface InkCommon {
  readonly w: number;
  readonly h: number;
  /** 1 A8, 2 RGB565 (flattened over `flatten`), 3 RGB565A8. */
  readonly fmt: InkFormat;
  readonly flatten?: number;
}

export type InkRequest = InkCommon &
  (
    | { readonly kind: 'line'; readonly name: string; readonly stroke: number }
    | { readonly kind: 'app'; readonly bundleId: string }
    | {
        readonly kind: 'file';
        readonly path: string;
        readonly fit: 'cover' | 'contain';
        /** Rounded corners, in px. */
        readonly radius?: number;
      }
    | { readonly kind: 'emoji'; readonly text: string }
    | {
        readonly kind: 'text';
        readonly text: string;
        readonly px: number;
        readonly weight: number;
        readonly family: 'inter' | 'mono';
        readonly align: 'left' | 'center' | 'right';
        readonly lines: 1 | 2;
        readonly color?: number;
      }
    | { readonly kind: 'badge'; readonly text: string; readonly px: number; readonly color: number }
    | {
        readonly kind: 'canvas';
        readonly cacheKey: string;
        readonly draw: (c: unknown, w: number, h: number) => void;
      }
    | {
        readonly kind: 'arc';
        readonly value: number;
        readonly color: number;
        readonly track: number;
        readonly stroke: number;
        readonly a0: number;
        readonly a1: number;
      }
    | {
        readonly kind: 'bar';
        readonly value: number;
        readonly color: number;
        readonly track: number;
        readonly vertical: boolean;
      }
    | {
        readonly kind: 'spark';
        readonly values: readonly number[];
        readonly color: number;
        readonly fill: boolean;
      }
    | {
        /** Soft A8 shadow of other inks (their coverage, blurred by `blur` px). */
        readonly kind: 'shadow';
        readonly blur: number;
        readonly items: readonly {
          readonly x: number;
          readonly y: number;
          readonly req: InkRequest;
        }[];
      }
    | {
        readonly kind: 'group';
        readonly items: readonly {
          readonly x: number;
          readonly y: number;
          readonly req: InkRequest;
          readonly color: number;
        }[];
      }
  );
