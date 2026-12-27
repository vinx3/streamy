// Packs in the daemon (docs/packs-spec.md section 5): listing with installability, the palette
// entries for the catalog, and installing into streamy.yaml with one atomic write.
import type { Config, ConfigStore } from '@streamy/config';
import {
  BUILTIN_PACKS_DIR,
  KNOWN_APP_NAMES,
  applyInstall,
  loadPacks,
  packKeys,
  planInstall,
  userPacksDir,
  type PackDef,
  type PackKey,
  type PackRecord,
} from '@streamy/packs';
import type { AppInfo, Json, JsonObject } from '@streamy/types';
import type { PluginHost } from './plugins.js';

/** Plugin ids the daemon can load by name (see `loadPlugins` in daemon.ts). */
export const NAMED_PLUGINS: ReadonlySet<string> = new Set([
  'core',
  'calendar',
  'claude',
  'spotify',
]);

export interface PackInfo {
  id: string;
  name: string;
  description: string;
  icon: string;
  tone?: string;
  category: string;
  source: 'builtin' | 'user';
  requires: { apps: string[]; plugins: string[] };
  installable: boolean;
  reason?: string;
  installedAs?: string;
  grid: [number, number] | null;
  keyCount: number;
  error?: string;
  /** Additive: the installed apps the profile follows (empty when it follows none). */
  follows: { bundleId: string; name: string }[];
  /** Additive: `notes:` of the pack. */
  notes?: string;
  /** Additive: the folder has an icon.png, served at `/api/v1/packs/:id/icon.png`. */
  iconFile: boolean;
}

export interface CatalogPack {
  id: string;
  name: string;
  icon: string;
  tone?: string;
  /** Additive: plugins the keys need besides core. */
  plugins: string[];
  keys: { id: string; title: string; key: PackKey }[];
}

/** Profile ids created from a pack: the `# from pack <id>` comment above `- id: <profile>`. */
export function installedFromPacks(yaml: string, config: Config): Map<string, string> {
  const out = new Map<string, string>();
  const have = new Set(config.profiles.map((p) => p.id));
  const re = /^[ \t]*#[ \t]*from pack ([a-z0-9-]+)[ \t]*\r?\n[ \t]*-[ \t]+id:[ \t]*["']?([\w-]+)/gm;
  for (const m of yaml.matchAll(re)) {
    const [, pack, profile] = m;
    if (pack && profile && have.has(profile) && !out.has(pack)) out.set(pack, profile);
  }
  return out;
}

/** Every key definition of a pack, with where it sits, for the params check. */
function allKeys(pack: PackDef): { where: string; key: JsonObject }[] {
  const out: { where: string; key: JsonObject }[] = [];
  pack.profile.pages.forEach((g, gi) =>
    g.keys.forEach((k, ki) =>
      out.push({ where: `profile.pages[${gi}].keys[${ki}]`, key: k as unknown as JsonObject }),
    ),
  );
  pack.keys.forEach((k, i) =>
    out.push({ where: `keys[${i}]`, key: k.key as unknown as JsonObject }),
  );
  return out;
}

function stepsOf(v: Json | undefined): JsonObject[] {
  if (Array.isArray(v)) return (v as readonly Json[]).flatMap((x) => stepsOf(x));
  if (typeof v !== 'object' || v === null) return [];
  const o = v as JsonObject;
  const nested = [o['then'], o['else']].flatMap((x) => stepsOf(x));
  return typeof o['do'] === 'string' ? [o, ...nested] : nested;
}

/**
 * Actions, tiles and their params against the plugins loaded right now. Keys of a plugin that
 * is not loaded are skipped: installing the pack adds that plugin.
 */
export function checkAgainstHost(pack: PackDef, host: PluginHost): string | undefined {
  const loaded = new Set(host.status.filter((s) => s.status !== 'error').map((s) => s.id));
  const check = (
    kind: 'action' | 'tile',
    id: string,
    params: Json | undefined,
    where: string,
  ): string | undefined => {
    const plugin = id.split('.')[0] ?? id;
    if (!loaded.has(plugin)) return undefined;
    if (kind === 'action' && id === 'core.nav') return undefined;
    const reg = kind === 'action' ? host.actions.get(id) : host.tiles.get(id);
    if (!reg) return `${where}: the ${plugin} plugin has no ${kind} "${id}"`;
    const r = reg.def.params.safeParse(params ?? {});
    if (!r.success) {
      const i = r.error.issues[0];
      const path = i?.path.length ? `.with.${i.path.join('.')}` : '.with';
      return `${where}${path}: ${i?.message ?? 'invalid params'}`;
    }
    return undefined;
  };
  for (const { where, key } of allKeys(pack)) {
    if (typeof key['tile'] === 'string') {
      const bad = check('tile', key['tile'], key['with'], where);
      if (bad) return bad;
    }
    const steps = [
      ...(typeof key['do'] === 'string' ? [key] : []),
      ...stepsOf(key['on'] as Json | undefined),
    ];
    for (const s of steps) {
      const bad = check('action', String(s['do']), s['with'], where);
      if (bad) return bad;
      if (s['do'] === 'core.multi') {
        const inner = stepsOf((s['with'] as JsonObject | undefined)?.['steps']);
        for (const st of inner) {
          const b = check('action', String(st['do']), st['with'], where);
          if (b) return b;
        }
      }
    }
  }
  return undefined;
}

const appName = (bundleId: string, apps: ReadonlyMap<string, AppInfo>): string =>
  apps.get(bundleId)?.name ?? KNOWN_APP_NAMES[bundleId] ?? bundleId.split('.').pop() ?? bundleId;

function listOf(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} or ${names[names.length - 1] ?? ''}`;
}

export interface PackServiceDeps {
  readonly home: string;
  readonly builtinDir?: string;
  readonly store: ConfigStore;
  readonly host: () => PluginHost;
  readonly apps: () => Promise<readonly AppInfo[]>;
}

export interface InstallOptions {
  readonly followApp: boolean;
  readonly addShortcut?: boolean;
  readonly shortcutAt?: { readonly profile: string; readonly page: string };
}

export interface ShortcutInfo {
  profile: string;
  page: string;
  key: string;
  at: [number, number];
}

export type InstallResult =
  | {
      status: 200;
      json: { rev: number; profile: string; shortcut: ShortcutInfo | null; shortcutNote?: string };
    }
  | { status: 409; json: { rev: number } }
  | { status: 404 | 422; json: { error: string } };

export class PackService {
  constructor(private readonly deps: PackServiceDeps) {}

  /** Re-read on every call: a handful of small files, and user packs are picked up at once. */
  records(): PackRecord[] {
    return loadPacks({
      builtin: this.deps.builtinDir ?? BUILTIN_PACKS_DIR,
      user: userPacksDir(this.deps.home),
    });
  }

  record(id: string): PackRecord | undefined {
    return this.records().find((r) => r.id === id);
  }

  /** The pack, or why it cannot be used at all (invalid, or wrong for the loaded plugins). */
  usable(rec: PackRecord): { pack: PackDef } | { error: string } {
    if (!rec.pack) return { error: rec.error ?? 'invalid pack' };
    const bad = checkAgainstHost(rec.pack, this.deps.host());
    return bad ? { error: bad } : { pack: rec.pack };
  }

  async list(): Promise<PackInfo[]> {
    const apps = new Map((await this.deps.apps()).map((a) => [a.bundleId, a]));
    const current = this.deps.store.current();
    const installed = installedFromPacks(current.yaml, current.config);
    return this.records().map((rec) => {
      const u = this.usable(rec);
      const pack = 'pack' in u ? u.pack : undefined;
      const requires = {
        apps: [...(pack?.requires.apps ?? [])],
        plugins: [...(pack?.requires.plugins ?? [])],
      };
      const haveApps = requires.apps.filter((a) => apps.has(a));
      const rules = (pack?.profile.when ?? []).flatMap((w) => ('app' in w ? [w.app] : []));
      const follows = rules
        .filter((a) => apps.has(a))
        .map((bundleId) => ({ bundleId, name: appName(bundleId, apps) }));
      let reason: string | undefined;
      if ('error' in u) reason = 'This pack has an error';
      else if (requires.apps.length > 0 && haveApps.length === 0) {
        const names = requires.apps.map((a) => appName(a, apps));
        reason =
          names.length === 1
            ? `${names[0] ?? ''} is not installed on this Mac`
            : `Needs ${listOf(names)}, none is installed`;
      } else {
        const missing = requires.plugins.filter((p) => !NAMED_PLUGINS.has(p));
        if (missing.length > 0) reason = `Needs the ${missing.join(', ')} plugin`;
      }
      const installedAs = installed.get(rec.id);
      const keyCount = pack ? pack.profile.pages.reduce((n, g) => n + g.keys.length, 0) : 0;
      const tone = pack?.tone ?? pack?.profile.tone;
      return {
        id: rec.id,
        name: rec.name,
        description: rec.description,
        icon: rec.icon ?? 'lucide:package',
        ...(tone !== undefined ? { tone } : {}),
        category: pack?.category ?? 'other',
        source: rec.source,
        requires,
        installable: reason === undefined,
        ...(reason !== undefined ? { reason } : {}),
        ...(installedAs !== undefined ? { installedAs } : {}),
        grid: pack ? [pack.profile.grid[0], pack.profile.grid[1]] : null,
        keyCount,
        ...('error' in u ? { error: u.error } : {}),
        follows,
        ...(pack?.notes !== undefined ? { notes: pack.notes } : {}),
        iconFile: rec.iconFile !== undefined,
      };
    });
  }

  /** `packs` of `GET /api/v1/catalog`: the single keys of every usable pack. */
  catalog(): CatalogPack[] {
    const out: CatalogPack[] = [];
    const current = this.deps.store.current();
    const installed = installedFromPacks(current.yaml, current.config);
    for (const rec of this.records()) {
      const u = this.usable(rec);
      if (!('pack' in u)) continue;
      const p = u.pack;
      const tone = p.tone ?? p.profile.tone;
      out.push({
        id: p.id,
        name: p.name,
        icon: p.icon,
        ...(tone !== undefined ? { tone } : {}),
        plugins: [...p.requires.plugins],
        keys: [
          ...this.openKey(p, installed.get(p.id), current.config),
          ...packKeys(p).map((k) => ({ id: k.id, title: k.title, key: k.key })),
        ],
      });
    }
    return out;
  }

  /** "Open <pack>": a key that opens the installed profile, for placing it by hand. */
  private openKey(p: PackDef, profileId: string | undefined, config: Config): CatalogPack['keys'] {
    const prof = config.profiles.find((x) => x.id === profileId);
    const page = prof?.pages[0];
    if (!prof || !page) return [];
    const tone = p.tone ?? p.profile.tone;
    return [
      {
        id: 'open-profile',
        title: `Open ${p.name}`,
        key: {
          id: `open-${prof.id}`,
          do: 'core.nav',
          with: { profile: prof.id, page: page.id },
          face: {
            ...(p.icon.startsWith('file:') ? {} : { icon: p.icon as `lucide:${string}` }),
            label: prof.name,
            ...(tone !== undefined ? { tone: tone as 'neutral' } : {}),
          },
        },
      },
    ];
  }

  async install(id: string, baseRev: number, opts: InstallOptions): Promise<InstallResult> {
    const rec = this.record(id);
    if (!rec) return { status: 404, json: { error: `no pack "${id}"` } };
    const listed = (await this.list()).find((p) => p.id === id);
    const u = this.usable(rec);
    if (!('pack' in u)) return { status: 422, json: { error: u.error } };
    if (listed && !listed.installable) {
      return { status: 422, json: { error: listed.reason ?? 'not installable' } };
    }
    const pack = u.pack;
    const installedApps = new Set((await this.deps.apps()).map((a) => a.bundleId));
    const r = await this.deps.store.edit(baseRev, (doc, config) => {
      const plan = planInstall(config, pack, {
        followApp: opts.followApp,
        installedApps,
        ...(opts.addShortcut !== undefined ? { addShortcut: opts.addShortcut } : {}),
        ...(opts.shortcutAt ? { shortcutAt: opts.shortcutAt } : {}),
      });
      applyInstall(doc, plan, pack.id);
      return plan;
    });
    if ('conflict' in r) return { status: 409, json: { rev: r.conflict } };
    const sc = r.result.shortcut;
    return {
      status: 200,
      json: {
        rev: r.rev,
        profile: r.result.profileId,
        shortcut: sc ? { profile: sc.profile, page: sc.page, key: sc.key.id, at: sc.key.at } : null,
        ...(r.result.shortcutNote ? { shortcutNote: r.result.shortcutNote } : {}),
      },
    };
  }
}
