// @streamy/types: leaf package, plain types only (spec 4.2).

export type Json =
  null | boolean | number | string | readonly Json[] | { readonly [k: string]: Json };
export type JsonObject = { readonly [k: string]: Json };
export type VarValue = string | number | boolean | null;

/** Ours, not the ES one: no `Symbol.dispose`. */
export interface Disposable {
  dispose(): void;
}
export interface Logger {
  debug(msg: string, data?: JsonObject): void;
  info(msg: string, data?: JsonObject): void;
  warn(msg: string, data?: JsonObject): void;
  error(msg: string, data?: JsonObject): void;
}

export type Tone =
  | 'neutral'
  | 'amber'
  | 'ember'
  | 'rose'
  | 'orchid'
  | 'violet'
  | 'azure'
  | 'cyan'
  | 'mint'
  | 'lime'
  | 'profile'
  | `#${string}`;
/** `glass` and `none` need a page background; without one they fall back (see the README). */
export type PlateStyle = 'slab' | 'tint' | 'solid' | 'ghost' | 'bleed' | 'glass' | 'none';
/** Page default plate: `solid` keeps each key's own style (today's look). */
export type CardsStyle = 'glass' | 'solid' | 'none';
export type InkColor = 'ink' | 'dim' | 'tone' | 'ok' | 'warn' | 'err' | `#${string}`;
export type IconRef = `lucide:${string}` | `app:${string}` | `file:${string}` | `emoji:${string}`;
export type Gesture = 'tap' | 'long' | 'double' | 'down' | 'up';
export interface AppInfo {
  readonly bundleId: string;
  readonly name: string;
  readonly path: string;
  /** Active tab URL when a supported browser is frontmost. */
  readonly url?: string;
}
export interface FaceDef {
  icon?: IconRef;
  label?: string;
  tone?: Tone;
  plate?: PlateStyle;
  layout?: 'stack' | 'hero' | 'value' | 'meter' | 'bleed' | 'row' | 'media';
  image?: string;
}
export type ActionStep =
  | {
      do: string;
      with?: JsonObject;
      confirm?: string;
      timeoutSec?: number;
      onError?: 'stop' | 'continue';
    }
  | { delay: number }
  | { nav: 'back' | 'home' | { page?: string; profile?: string } }
  | { if: string; then: ActionStep[]; else?: ActionStep[] };
export type TileElement = {
  readonly type: string;
  readonly props: JsonObject;
  readonly children: readonly TileElement[];
};
export type ThemeTokens = Readonly<
  Record<'bg' | 'ink' | 'dim' | 'mute' | 'ok' | 'warn' | 'err', string>
> & {
  readonly tones: Readonly<Record<string, string>>;
};
export type Theme = ThemeTokens & { readonly rev: number };
export type ThemeOverrides = { readonly base: string; readonly tokens?: Partial<ThemeTokens> };

/** The subset of MacBridge that plugins see; MacBridge extends it. */
export interface MacApi {
  launch(bundleId: string, opts?: { activate?: boolean }): Promise<void>;
  openUrl(url: string, opts?: { app?: string }): Promise<void>;
  sendKeys(chord: string): Promise<void>;
  typeText(text: string): Promise<void>;
  media(cmd: 'playPause' | 'next' | 'prev'): Promise<void>;
  volume(): Promise<{ level: number; muted: boolean }>;
  setVolume(v: { level?: number; delta?: number; muted?: boolean | 'toggle' }): Promise<void>;
  frontmost(): AppInfo | undefined;
  onFrontmost(cb: (app: AppInfo) => void): Disposable;
  installedApps(): Promise<readonly AppInfo[]>;
}
