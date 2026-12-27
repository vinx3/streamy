// Wire shapes of the daemon API (docs/editor-spec.md section 2). Config types come from
// @streamy/config; everything here is what the editor-specific routes add.
import type { Config, ConfigIssue, ConfigOp, KeyDef } from '@streamy/config';
import type { Json } from '@streamy/types';

export type { Config, ConfigIssue, ConfigOp, KeyDef };

/** A JSON Schema (draft 2020-12 subset) as derived from a plugin's zod schema. */
export interface JsonSchema {
  readonly type?: 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array' | 'null';
  readonly enum?: readonly Json[];
  readonly const?: Json;
  readonly default?: Json;
  readonly description?: string;
  readonly title?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly multipleOf?: number;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly items?: JsonSchema;
  readonly anyOf?: readonly JsonSchema[];
  readonly oneOf?: readonly JsonSchema[];
  readonly 'x-streamy'?: string;
  readonly [k: string]: unknown;
}

export interface FaceHint {
  readonly icon?: string;
  readonly label?: string;
  readonly tone?: string;
}

export interface CatalogEntry {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly icon?: string;
  readonly paramsSchema: JsonSchema;
  readonly defaultFace?: FaceHint;
}

export interface CatalogPlugin {
  readonly id: string;
  readonly name: string;
  readonly status: 'ok' | 'error';
  readonly error?: string;
  readonly actions: readonly CatalogEntry[];
  readonly tiles: readonly CatalogEntry[];
}

export interface Catalog {
  readonly plugins: readonly CatalogPlugin[];
  readonly tones: readonly { readonly id: string; readonly hex: string }[];
  readonly plateStyles: readonly string[];
  readonly grids: readonly { readonly cols: number; readonly rows: number }[];
  /** Single keys of every pack (docs/packs-spec.md section 5); absent on older daemons. */
  readonly packs?: readonly CatalogPack[];
}

// ------------------------------------------------------------------ packs

/** A key offered by a pack: a normal key definition without a place. */
export type PackKey = Omit<KeyDef, 'at'> & { readonly id: string };

export interface CatalogPack {
  readonly id: string;
  readonly name: string;
  readonly icon: string;
  readonly tone?: string;
  /** Plugins the keys need besides core. */
  readonly plugins?: readonly string[];
  readonly keys: readonly { readonly id: string; readonly title: string; readonly key: PackKey }[];
}

export type PackCategory = 'communication' | 'media' | 'productivity' | 'dev' | 'system' | 'other';

/** One row of `GET /api/v1/packs`. */
export interface PackInfo {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly tone?: string;
  readonly category: PackCategory | string;
  readonly source: 'builtin' | 'user';
  readonly requires: { readonly apps: readonly string[]; readonly plugins: readonly string[] };
  readonly installable: boolean;
  readonly reason?: string;
  readonly installedAs?: string;
  readonly grid: readonly [number, number] | null;
  readonly keyCount: number;
  readonly error?: string;
  /** Installed apps the profile follows; empty when it is reached by a key. */
  readonly follows?: readonly { readonly bundleId: string; readonly name: string }[];
  readonly notes?: string;
  readonly iconFile?: boolean;
}

/** Outcome of `POST /api/v1/packs/:id/install`. */
/** Where the launcher key of an installed pack went. */
export interface PackShortcut {
  readonly profile: string;
  readonly page: string;
  readonly key: string;
  readonly at: readonly [number, number];
}

export interface InstallOptions {
  readonly followApp: boolean;
  /** Add a key that opens the profile; the daemon's default is "when it follows no app". */
  readonly addShortcut?: boolean;
}

export type InstallResult =
  | {
      readonly kind: 'ok';
      readonly rev: number;
      readonly profile: string;
      readonly shortcut?: PackShortcut | null;
      readonly shortcutNote?: string;
    }
  | { readonly kind: 'stale'; readonly rev: number }
  | { readonly kind: 'invalid'; readonly errors: readonly ConfigIssue[] };

export interface ConfigResponse {
  readonly rev: number;
  readonly config: Config | null;
  readonly yaml: string;
  readonly errors: readonly ConfigIssue[];
}

/** Outcome of `config/patch` and `config/yaml`. */
export type WriteResult =
  | { readonly kind: 'ok'; readonly rev: number }
  | { readonly kind: 'stale'; readonly rev: number }
  | { readonly kind: 'invalid'; readonly errors: readonly ConfigIssue[] };

export interface AppInfo {
  readonly bundleId: string;
  readonly name: string;
  readonly path: string;
}

export interface IconPage {
  readonly total: number;
  readonly items: readonly { readonly ref: string; readonly name: string }[];
}

/** The subset of `GET /api/v1/status` the editor reads. Extra fields are ignored. */
export interface DaemonStatus {
  readonly version?: string;
  readonly rev?: number;
  readonly device?: {
    readonly connected?: boolean;
    readonly baud?: number | null;
    readonly mode?: string | null;
    readonly brightness?: number | null;
    readonly fw?: string | null;
  };
  readonly switching?: { readonly mode?: string; readonly paused?: boolean };
  readonly deck?: { readonly profile?: string | null; readonly page?: string | null };
  /** Asset cost of the page the editor shows (docs/glass-spec.md 3); null before it compiled. */
  readonly page?: PageCost | null;
}

export interface PageCost {
  /** `<profile>/<page>`. */
  readonly page: string;
  readonly assets: number;
  readonly assetBytes: number;
  readonly decodedBytes: number;
  readonly coldLoadMs: number;
  readonly background: 'none' | 'ok' | 'missing';
}

/** One row of `GET /api/v1/backgrounds`. */
export interface BackgroundInfo {
  readonly ref: string;
  readonly name: string;
  readonly kind: 'builtin' | 'file';
  readonly bytes?: number;
}

export type Gesture = 'tap' | 'long';

export interface ConfigEvent {
  readonly rev: number;
  readonly source: 'api' | 'file';
  readonly errors: readonly ConfigIssue[];
}
export interface MirrorEvent {
  readonly profile: string | null;
  readonly page: string | null;
  readonly seq: number;
}
export interface KeyEvent {
  readonly profile: string;
  readonly page: string;
  readonly key: string;
  readonly gesture: string;
  readonly source: 'device' | 'editor' | 'cli';
}
export interface ActionEvent {
  readonly profile: string;
  readonly page: string;
  readonly key: string;
  readonly ok: boolean;
  readonly message?: string;
  readonly ms: number;
}
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export interface LogEvent {
  readonly at: number;
  readonly level: LogLevel;
  readonly source: 'daemon' | 'plugin' | 'device';
  readonly tag: string;
  readonly msg: string;
}

export type StreamEvent =
  | { readonly type: 'status'; readonly data: DaemonStatus }
  | { readonly type: 'config'; readonly data: ConfigEvent }
  | { readonly type: 'mirror'; readonly data: MirrorEvent }
  | { readonly type: 'key'; readonly data: KeyEvent }
  | { readonly type: 'action'; readonly data: ActionEvent }
  | { readonly type: 'log'; readonly data: LogEvent };

export type StreamState = 'connecting' | 'open' | 'closed';
