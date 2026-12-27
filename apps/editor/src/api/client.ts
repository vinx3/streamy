// The one module that talks to the daemon. Everything else goes through `StreamyClient`, so the
// store and components can be tested against a fake (see src/api/fake.ts).
import type {
  AppInfo,
  BackgroundInfo,
  Catalog,
  ConfigIssue,
  ConfigOp,
  ConfigResponse,
  DaemonStatus,
  Gesture,
  IconPage,
  InstallOptions,
  InstallResult,
  KeyDef,
  PackInfo,
  PackShortcut,
  StreamEvent,
  StreamState,
  WriteResult,
} from './types.js';

export interface EditingTarget {
  readonly profile: string;
  readonly page: string;
}

export interface StreamyClient {
  getConfig(): Promise<ConfigResponse>;
  patchConfig(baseRev: number, ops: readonly ConfigOp[]): Promise<WriteResult>;
  putYaml(baseRev: number, yaml: string): Promise<WriteResult>;
  getCatalog(): Promise<Catalog>;
  getStatus(): Promise<DaemonStatus>;
  getApps(): Promise<readonly AppInfo[]>;
  searchIcons(
    q: string,
    set: 'lucide' | 'apps',
    limit?: number,
    offset?: number,
  ): Promise<IconPage>;
  previewKey(profile: string, page: string, key: KeyDef): Promise<Blob>;
  setEditing(target: EditingTarget | null): Promise<void>;
  /** Best effort, for `beforeunload`: must not wait for a response. */
  releaseEditing(): void;
  press(profile: string, page: string, key: string, gesture: Gesture): Promise<void>;
  setBrightness(value: number): Promise<void>;
  /** Image URLs carry the token in the query, since `<img>` cannot send headers. */
  iconUrl(ref: string, px: number, tone?: string): string;
  previewPageUrl(profile: string, page: string, bust: number): string;
  mirrorUrl(seq: number): string;
  getPacks(): Promise<readonly PackInfo[]>;
  installPack(id: string, baseRev: number, opts: InstallOptions): Promise<InstallResult>;
  packPreviewUrl(id: string, bust: number): string;
  packIconUrl(id: string): string;
  /** Built-in backgrounds and the images under `<config home>/assets/backgrounds/`. */
  getBackgrounds(): Promise<readonly BackgroundInfo[]>;
  backgroundThumbUrl(ref: string, px: number): string;
  /** Store an image (PNG, JPEG or WebP, at most 12 MB); resolves to its `file:` ref. */
  uploadBackground(file: Blob, name: string): Promise<{ readonly ref: string }>;
  subscribe(onEvent: (e: StreamEvent) => void, onState: (s: StreamState) => void): () => void;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const EVENT_TYPES = ['status', 'config', 'mirror', 'key', 'action', 'log'] as const;

/** Token from the meta tag the daemon injects, or VITE_STREAMY_TOKEN under `vite dev`. */
export function discoverToken(doc: Document = document): string {
  const meta = doc.querySelector<HTMLMetaElement>('meta[name="streamy-token"]');
  const fromMeta = meta?.content ?? '';
  if (fromMeta !== '') return fromMeta;
  const env = (import.meta as ImportMeta & { env?: Record<string, string | undefined> }).env;
  return env?.['VITE_STREAMY_TOKEN'] ?? '';
}

export function createHttpClient(opts: { base?: string; token: string }): StreamyClient {
  const base = opts.base ?? '';
  const token = opts.token;
  const q = (params: Record<string, string | number | undefined>): string => {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) sp.set(k, String(v));
    sp.set('token', token);
    return sp.toString();
  };

  async function request(method: string, path: string, body?: unknown): Promise<Response> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return res;
  }

  async function json<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await request(method, path, body);
    if (!res.ok) throw new ApiError(res.status, await errorText(res));
    return (await res.json()) as T;
  }

  async function write(method: string, path: string, body: unknown): Promise<WriteResult> {
    const res = await request(method, path, body);
    if (res.status === 200) return { kind: 'ok', rev: ((await res.json()) as { rev: number }).rev };
    if (res.status === 409) {
      return { kind: 'stale', rev: ((await res.json()) as { rev: number }).rev };
    }
    if (res.status === 422) {
      const b = (await res.json()) as { errors?: unknown; error?: unknown };
      const errors = Array.isArray(b.errors)
        ? (b.errors as ConfigIssue[])
        : [{ path: '(root)', message: typeof b.error === 'string' ? b.error : 'Invalid' }];
      return { kind: 'invalid', errors };
    }
    throw new ApiError(res.status, await errorText(res));
  }

  return {
    getConfig: () => json<ConfigResponse>('GET', '/api/v1/config'),
    patchConfig: (baseRev, ops) => write('POST', '/api/v1/config/patch', { baseRev, ops }),
    putYaml: (baseRev, yaml) => write('PUT', '/api/v1/config/yaml', { baseRev, yaml }),
    getCatalog: () => json<Catalog>('GET', '/api/v1/catalog'),
    getStatus: () => json<DaemonStatus>('GET', '/api/v1/status'),
    getApps: () => json<AppInfo[]>('GET', '/api/v1/apps'),
    searchIcons: (search, set, limit = 60, offset = 0) =>
      json<IconPage>('GET', `/api/v1/icons?${q({ q: search, set, limit, offset })}`),
    async previewKey(profile, page, key) {
      const res = await request('POST', '/api/v1/preview/key', { profile, page, key });
      if (!res.ok) throw new ApiError(res.status, await errorText(res));
      return res.blob();
    },
    async setEditing(target) {
      await json<{ ok: boolean }>('POST', '/api/v1/editing', target);
    },
    releaseEditing() {
      const url = `${base}/api/v1/editing?${q({})}`;
      const blob = new Blob(['null'], { type: 'application/json' });
      if (typeof navigator !== 'undefined' && navigator.sendBeacon?.(url, blob)) return;
      void fetch(url, { method: 'POST', body: 'null', keepalive: true }).catch(() => undefined);
    },
    async press(profile, page, key, gesture) {
      await json('POST', '/api/v1/device/press', { profile, page, key, gesture, source: 'editor' });
    },
    async setBrightness(value) {
      await json('POST', '/api/v1/device/command', { op: 'brightness', value });
    },
    // Rendered at 2x for sharp edges on Retina; `profile` is not a theme tone, so it is dropped.
    iconUrl: (ref, px, tone) =>
      `${base}/api/v1/icons/render?${q({
        ref,
        px: Math.round(px * 2),
        tone: tone && tone !== 'profile' ? tone : undefined,
      })}`,
    previewPageUrl: (profile, page, bust) =>
      `${base}/api/v1/preview/page?${q({ profile, page, v: bust })}`,
    mirrorUrl: (seq) => `${base}/api/v1/mirror.png?${q({ seq })}`,
    getPacks: () => json<PackInfo[]>('GET', '/api/v1/packs'),
    async installPack(id, baseRev, opts) {
      const res = await request('POST', `/api/v1/packs/${encodeURIComponent(id)}/install`, {
        baseRev,
        ...opts,
      });
      if (res.status === 200) {
        const b = (await res.json()) as {
          rev: number;
          profile: string;
          shortcut?: PackShortcut | null;
          shortcutNote?: string;
        };
        return {
          kind: 'ok',
          rev: b.rev,
          profile: b.profile,
          shortcut: b.shortcut ?? null,
          ...(b.shortcutNote ? { shortcutNote: b.shortcutNote } : {}),
        };
      }
      if (res.status === 409) {
        return { kind: 'stale', rev: ((await res.json()) as { rev: number }).rev };
      }
      if (res.status === 422) {
        const b = (await res.json()) as { errors?: unknown; error?: unknown };
        const errors = Array.isArray(b.errors)
          ? (b.errors as ConfigIssue[])
          : [{ path: '(pack)', message: typeof b.error === 'string' ? b.error : 'Invalid' }];
        return { kind: 'invalid', errors };
      }
      throw new ApiError(res.status, await errorText(res));
    },
    packPreviewUrl: (id, bust) =>
      `${base}/api/v1/packs/${encodeURIComponent(id)}/preview.png?${q({ v: bust })}`,
    packIconUrl: (id) => `${base}/api/v1/packs/${encodeURIComponent(id)}/icon.png?${q({})}`,
    getBackgrounds: () => json<BackgroundInfo[]>('GET', '/api/v1/backgrounds'),
    backgroundThumbUrl: (ref, px) =>
      `${base}/api/v1/backgrounds/thumb?${q({ ref, px: Math.round(px * 2) })}`,
    async uploadBackground(file, name) {
      const res = await fetch(`${base}/api/v1/upload?${q({ name })}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': file.type || 'application/octet-stream',
        },
        body: file,
      });
      if (!res.ok) throw new ApiError(res.status, await errorText(res));
      return (await res.json()) as { ref: string };
    },
    subscribe(onEvent, onState) {
      onState('connecting');
      const es = new EventSource(`${base}/api/v1/events?${q({})}`);
      es.onopen = () => onState('open');
      es.onerror = () => onState(es.readyState === EventSource.CLOSED ? 'closed' : 'connecting');
      for (const type of EVENT_TYPES) {
        es.addEventListener(type, (ev: MessageEvent<string>) => {
          try {
            onEvent({ type, data: JSON.parse(ev.data) } as StreamEvent);
          } catch (e) {
            console.warn('streamy: bad event payload', { type, error: String(e) });
          }
        });
      }
      return () => {
        es.close();
        onState('closed');
      };
    },
  };
}

async function errorText(res: Response): Promise<string> {
  try {
    const b = (await res.json()) as { error?: unknown };
    return typeof b.error === 'string' ? b.error : res.statusText;
  } catch {
    return res.statusText || `HTTP ${res.status}`;
  }
}
