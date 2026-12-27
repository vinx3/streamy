// Decoded message shapes (architecture.md 1.6). A decoded message keeps the wire's three parts:
// `t` (catalogue name), `id` and `body`, whose integer keys are replaced by the short names of the
// global key table. Key order inside a body is the wire order and is preserved by the codec.
import type { DeviceCaps } from './schema.js';
import type { MessageName } from './gen/messages.js';

export type BodyValue = null | boolean | number | string | Uint8Array | readonly BodyValue[] | Body;
export type Body = { readonly [name: string]: BodyValue | undefined };

export type AssetId = Uint8Array; // 8 bytes
export type Rect = readonly [x: number, y: number, w: number, h: number];
export type LocalAction = readonly number[]; // [1, pageId] | [2] | [3] | [4, delta] | [5, id, op] | [6]
export type SrcBinding = readonly [srcId: number, fmt: BodyValue];

export type Layer = {
  readonly i: number;
  readonly y: number;
  readonly r: Rect;
  readonly st?: number;
  readonly a?: AssetId;
  readonly c?: number;
  readonly opa?: number;
  readonly s?: string;
  readonly f?: number;
  readonly al?: number;
  readonly wr?: number;
  readonly ml?: number;
  readonly src?: SrcBinding;
  readonly rad?: number;
  readonly bw?: number;
  readonly bc?: number;
  readonly v?: number;
  readonly tc?: number;
  readonly wd?: number;
  readonly a0?: number;
  readonly a1?: number;
  readonly an?: number;
  readonly dir?: number;
  readonly d?: Uint8Array;
  readonly cap?: number;
  readonly fo?: number;
};

export type Key = {
  readonly k: number;
  readonly r: Rect;
  readonly ins?: number;
  readonly pl?: readonly (AssetId | null)[];
  readonly fill?: number;
  readonly rad?: number;
  readonly ring?: AssetId;
  readonly pipe?: number;
  readonly st?: number;
  readonly g?: number;
  readonly fire?: number;
  readonly act?: LocalAction;
  readonly off?: number;
  readonly h?: number;
  readonly n?: readonly Layer[];
};

export type Page = {
  readonly p: number;
  readonly rev: number;
  readonly role?: number;
  readonly title?: string;
  readonly strip?: boolean;
  readonly tone?: number;
  readonly n: readonly Key[];
};

/** `[k, i, {props}]` set or add a layer, `[k, i, null]` remove, `i = 255` is the key itself. */
export type Op = readonly [k: number, i: number, props: Body | null];

export type DeviceInfo = {
  readonly fw: string;
  readonly hw: string;
  readonly proto: readonly [number, number];
  readonly bootId: number;
  readonly resetReason: number;
  readonly bootCount: number;
  readonly safe: boolean;
  readonly w: number;
  readonly hpx: number;
  readonly rot: number;
  readonly caps: DeviceCaps;
  readonly lim: Body;
  readonly bench?: Body;
  readonly store?: Body;
  readonly scene?: Body;
};

export type Stats = Body;

export type ErrBody = {
  readonly code: number;
  readonly ref?: number;
  readonly s?: string;
};

export type ThemeBody = {
  readonly rev: number;
  readonly bg: number;
  readonly stripBg: number;
  readonly stripFg: number;
  readonly stripDim: number;
  readonly mute: number;
  readonly ok: number;
  readonly warn: number;
  readonly err: number;
  readonly accent: number;
  readonly pressDy: number;
  readonly ghostOpa: number;
  readonly flashMs: number;
  readonly holdMs: number;
  readonly pxBudget: number;
  readonly tr: number;
};

/** Request bodies and notification bodies, by catalogue name. Replies use `ok` / `err`. */
export interface BodyMap {
  readonly ok: Body;
  readonly err: ErrBody;
  readonly 'sys.hello': {
    readonly host: string;
    readonly epochMs: number;
    readonly tzMin: number;
    readonly e: number;
  };
  readonly 'sys.time': { readonly epochMs: number; readonly tzMin: number };
  readonly 'sys.host': { readonly e: number; readonly s?: string };
  readonly 'sys.set': {
    readonly bri?: number;
    readonly fadeMs?: number;
    readonly dimAfterS?: number;
    readonly dimBri?: number;
    readonly sleepAfterS?: number;
    readonly goneMs?: number;
    readonly rot?: number;
    /** HomeGesture enum: 0 off, 1 swipe down from the top edge. */
    readonly homeGesture?: number;
    /** 0 off (the device's default), 1 report a swipe up from the bottom edge (0.1.3). */
    readonly swipeUp?: number;
  };
  readonly 'sys.stats': Body;
  readonly 'sys.cmd': { readonly op: number; readonly v?: number; readonly r?: Rect };
  readonly 'theme.set': ThemeBody;
  readonly 'page.put': Page;
  readonly 'page.patch': { readonly p: number; readonly n: readonly Op[] };
  readonly 'page.show': { readonly p: number; readonly tr?: number; readonly dir?: number };
  readonly 'page.drop': { readonly n: readonly number[] };
  readonly 'scene.set': {
    readonly rev: number;
    readonly order: readonly number[];
    readonly home: number;
    readonly offline?: number;
    readonly lock?: number;
    readonly persist?: boolean;
  };
  readonly fx: { readonly p: number; readonly k: number; readonly e: number; readonly ms?: number };
  readonly toast: { readonly s: string; readonly e: number; readonly ms?: number };
  readonly ask: {
    readonly s: string;
    readonly yes?: string;
    readonly no?: string;
    readonly ms?: number;
  };
  readonly 'timer.set': {
    readonly x: number;
    readonly durMs: number;
    readonly remMs: number;
    readonly run: boolean;
    readonly dir?: number;
    readonly done?: Body;
  };
  readonly 'asset.query': { readonly n: readonly AssetId[] };
  readonly 'asset.begin': {
    readonly x: number;
    readonly a?: AssetId;
    readonly n?: readonly AssetId[];
    readonly len: number;
    readonly pin?: boolean;
  };
  readonly 'asset.end': { readonly x: number };
  readonly 'asset.drop': { readonly n: readonly AssetId[] };
  readonly 'ev.key': {
    readonly p: number;
    readonly k: number;
    readonly e: number;
    readonly ms: number;
    readonly upMs: number;
    readonly xy?: readonly [number, number];
  };
  readonly 'ev.swipe': {
    readonly e: number;
    readonly edge: boolean;
    readonly from: number;
    readonly to: number | null;
  };
  readonly 'ev.page': { readonly p: number; readonly rev: number; readonly e: number };
  readonly 'ev.timer': { readonly x: number; readonly e: number; readonly epochMs?: number };
  readonly 'ev.state': { readonly e: number; readonly v: number; readonly bri: number };
  readonly 'ev.need': { readonly n?: readonly AssetId[]; readonly p?: number };
  readonly 'ev.warn': {
    readonly e: number;
    readonly p?: number;
    readonly k?: number;
    readonly i?: number;
    readonly s?: string;
  };
}

export type KnownMessageName = keyof BodyMap;

// Compile-time check: every catalogue name except the reserved `ev.drag` has a body type.
type MissingBodies = Exclude<MessageName, KnownMessageName | 'ev.drag'>;
export const catalogueIsCovered: MissingBodies extends never ? true : never = true;

export type TypedMessage<K extends KnownMessageName> = {
  readonly t: K;
  readonly id: number;
  readonly body: BodyMap[K];
};

export type UnknownMessage = {
  readonly t: 'unknown';
  readonly type: number;
  readonly id: number;
  /** The complete encoded message (`[type, id, body]`), so it can be re-sent or logged. */
  readonly raw: Uint8Array;
};

export type Message =
  { [K in KnownMessageName]: TypedMessage<K> }[KnownMessageName] | UnknownMessage;

export type Ok = TypedMessage<'ok'>;
export type Err = TypedMessage<'err'>;
export type SysHello = TypedMessage<'sys.hello'>;
export type SysTime = TypedMessage<'sys.time'>;
export type SysHost = TypedMessage<'sys.host'>;
export type SysSet = TypedMessage<'sys.set'>;
export type SysStats = TypedMessage<'sys.stats'>;
export type SysCmd = TypedMessage<'sys.cmd'>;
export type ThemeSet = TypedMessage<'theme.set'>;
export type PagePut = TypedMessage<'page.put'>;
export type PagePatch = TypedMessage<'page.patch'>;
export type PageShow = TypedMessage<'page.show'>;
export type PageDrop = TypedMessage<'page.drop'>;
export type SceneSet = TypedMessage<'scene.set'>;
export type Fx = TypedMessage<'fx'>;
export type Toast = TypedMessage<'toast'>;
export type Ask = TypedMessage<'ask'>;
export type TimerSet = TypedMessage<'timer.set'>;
export type AssetQuery = TypedMessage<'asset.query'>;
export type AssetBegin = TypedMessage<'asset.begin'>;
export type AssetEnd = TypedMessage<'asset.end'>;
export type AssetDrop = TypedMessage<'asset.drop'>;
export type EvKey = TypedMessage<'ev.key'>;
export type EvSwipe = TypedMessage<'ev.swipe'>;
export type EvPage = TypedMessage<'ev.page'>;
export type EvTimer = TypedMessage<'ev.timer'>;
export type EvState = TypedMessage<'ev.state'>;
export type EvNeed = TypedMessage<'ev.need'>;
export type EvWarn = TypedMessage<'ev.warn'>;
