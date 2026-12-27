/** Plugin API types (spec 4.5). Shared value types come from @streamy/types. */
import type { z } from 'zod';
import type { DeviceCaps } from '@streamy/protocol';
import type {
  ActionStep,
  AppInfo,
  Disposable,
  FaceDef,
  Gesture,
  IconRef,
  InkColor,
  Json,
  JsonObject,
  Logger,
  MacApi,
  PlateStyle,
  ThemeTokens,
  TileElement,
  Tone,
  VarValue,
} from '@streamy/types';

export type {
  ActionStep,
  AppInfo,
  Disposable,
  FaceDef,
  Gesture,
  IconRef,
  InkColor,
  Json,
  JsonObject,
  Logger,
  MacApi,
  PlateStyle,
  ThemeTokens,
  TileElement,
  Tone,
  VarValue,
};

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}
export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface PluginDefinition<S extends z.ZodType = z.ZodType<Record<string, never>>> {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly engine?: string;
  readonly settings?: S;
  setup(ctx: PluginContext<z.infer<S>>): void | Promise<void>;
}
export type PluginModule = { readonly __streamyPlugin: PluginDefinition };

export interface VariableApi {
  define(
    defs: Record<
      string,
      { title: string; type: 'string' | 'number' | 'boolean'; initial?: VarValue }
    >,
  ): void;
  set(name: string, value: VarValue): void;
  get(ref: `${string}:${string}`): VarValue | undefined;
  watch(ref: `${string}:${string}`, cb: (v: VarValue | undefined) => void): Disposable;
}

export interface PluginContext<Settings> {
  readonly id: string;
  readonly log: Logger;
  readonly settings: { get(): Settings; onChange(cb: (s: Settings) => void): Disposable };
  readonly storage: { get(key: string): Json | undefined; set(key: string, value: Json): void };
  readonly vars: VariableApi;
  readonly mac: MacApi;
  exec(cmd: string | readonly string[], opts?: ExecOptions): Promise<ExecResult>;
  invoke(action: string, params: JsonObject, inv: Invocation): Promise<ActionResult>;
  every(ms: number, fn: (signal: AbortSignal) => void | Promise<void>): Disposable;
  action<P extends z.ZodType>(def: ActionDefinition<P>): void;
  tile<P extends z.ZodType, St extends object>(def: TileDefinition<P, St>): void;
  onDispose(fn: () => void | Promise<void>): void;
}

export type ActionResult =
  { readonly ok: true; readonly toast?: string } | { readonly ok: false; readonly error: string };

export interface Invocation {
  readonly gesture: Gesture;
  readonly source: 'device' | 'editor' | 'cli';
  readonly key: { readonly profile: string; readonly page: string; readonly id: string };
  readonly signal: AbortSignal;
  progress(p: { text?: string; fraction?: number }): void;
  toast(text: string, kind?: 'info' | 'ok' | 'warn' | 'err'): void;
  confirm(text: string, opts?: { yes?: string; no?: string; timeoutMs?: number }): Promise<boolean>;
}

export interface ActionDefinition<P extends z.ZodType> {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly icon?: IconRef;
  readonly params: P;
  readonly timeoutMs?: number;
  face?(params: z.infer<P>): FaceDef;
  run(params: z.infer<P>, inv: Invocation): Promise<ActionResult | void> | ActionResult | void;
}

export interface DeviceTimer {
  start(durationMs: number): void;
  pause(): void;
  resume(): void;
  reset(): void;
  readonly state: { running: boolean; remainingMs: number; durationMs: number };
  onDone(cb: () => void): Disposable;
}

export interface TileInstance<P, St> {
  readonly params: P;
  readonly state: Readonly<St>;
  readonly visible: boolean;
  setState(patch: Partial<St> | ((prev: Readonly<St>) => Partial<St>)): void;
  every(
    ms: number,
    fn: (signal: AbortSignal) => void | Promise<void>,
    opts?: { immediate?: boolean; whenHidden?: 'pause' | 'slow' | 'run' },
  ): Disposable;
  deviceTimer(): DeviceTimer;
  flash(kind: 'ok' | 'err' | 'warn' | 'pulse'): void;
  onDispose(fn: () => void): void;
}

export interface TileEnv {
  readonly w: number;
  readonly h: number;
  readonly span: readonly [number, number];
  readonly cols: number;
  readonly theme: ThemeTokens;
  readonly caps: DeviceCaps;
}

export interface TileDefinition<P extends z.ZodType, St extends object> {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly icon?: IconRef;
  readonly params: P;
  readonly offline?: 'dim' | 'keep';
  initial(params: z.infer<P>): St;
  setup?(tile: TileInstance<z.infer<P>, St>): void | Promise<void>;
  view(args: { state: St; params: z.infer<P>; env: TileEnv }): TileElement;
  exports?(state: St): Record<string, VarValue>;
  readonly on?: Partial<
    Record<
      Gesture,
      (
        tile: TileInstance<z.infer<P>, St>,
        inv: Invocation,
      ) => Promise<ActionResult | void> | ActionResult | void
    >
  >;
}
