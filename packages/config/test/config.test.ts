import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ActionStep, FaceDef, Json, JsonObject, Tone, VarValue } from '@streamy/types';
import {
  ConfigLoadError,
  ConfigPatchError,
  ConfigSchema,
  ConfigStore,
  clockFormatIssue,
  parseConfigText,
  starterConfig,
  type Config,
} from '../src/index.js';

const demoPath = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures', 'demo.yaml');

// ---- type-level: the schema infers to the interface of spec 4.4 (mutual assignability) ----
interface SpecKeyDef {
  id?: string;
  at: [col: number, row: number];
  span?: [cols: number, rows: number];
  tile?: string;
  do?: string;
  with?: JsonObject;
  face?: FaceDef;
  on?: Partial<Record<'tap' | 'long' | 'double', ActionStep | ActionStep[]>>;
  trigger?: 'up' | 'down';
  states?: Array<{
    when: string;
    set: Partial<FaceDef> & { active?: boolean; disabled?: boolean };
  }>;
  offline?: 'dim' | 'keep' | 'hide';
  [ext: `x-${string}`]: Json;
}
interface SpecPageDef {
  id: string;
  title?: string;
  grid?: [number, number];
  strip?: boolean;
  keys: SpecKeyDef[];
}
interface SpecConfig {
  version: 1;
  device: {
    port: 'auto' | string;
    maxBaud: 115200 | 230400 | 500000 | 1000000 | 2000000;
    rotation: 0 | 90 | 180 | 270;
    brightness: number;
    idle: { dimAfterSec: number; dimTo: number; sleepAfterSec: number; goneAfterSec: number };
  };
  theme: string | { base: string; tokens?: Record<string, unknown> };
  plugins: string[];
  settings?: Record<string, JsonObject>;
  vars?: Record<string, VarValue>;
  switching: { mode: 'auto' | 'manual'; debounceMs: number };
  profiles: Array<{
    id: string;
    name: string;
    tone?: Tone;
    when?: Array<{ app: string } | { expr: string }>;
    grid: [number, number];
    pages: SpecPageDef[];
  }>;
  offline?: SpecPageDef;
  lock?: SpecPageDef;
}
it('Config and the spec interface are mutually assignable (compile-time)', () => {
  const toSpec = (c: Config): SpecConfig => c as SpecConfig;
  const fromSpec = (c: SpecConfig): Config => c as unknown as Config;
  const a: SpecKeyDef = {} as Config['profiles'][number]['pages'][number]['keys'][number];
  const b: Config['profiles'][number]['pages'][number]['keys'][number] = {} as SpecKeyDef;
  expect([toSpec, fromSpec, a, b]).toHaveLength(4);
});

describe('schema', () => {
  it('parses the spec example (examples/demo.yaml fixture)', async () => {
    const text = await readFile(demoPath, 'utf8');
    const r = parseConfigText(text);
    expect(r.errors).toEqual([]);
    const cfg = r.config as Config;
    expect(cfg.profiles.map((p) => p.id)).toEqual(['desk', 'code']);
    expect(cfg.settings).toEqual({ core: { shell: true } });
    expect(cfg.device.maxBaud).toBe(500000);
    const kinds = new Set(
      cfg.profiles.flatMap((p) => p.pages.flatMap((g) => g.keys.map((k) => k.tile ?? k.do))),
    );
    for (const id of [
      'core.app',
      'core.pomodoro',
      'core.shell',
      'core.volume',
      'core.stats',
      'core.media',
      'core.multi',
      'core.url',
      'core.clock',
      'core.hotkey',
      'core.brightness',
    ]) {
      expect(kinds.has(id)).toBe(true);
    }
  });

  it('fills defaults (rotation 0 per the verified board)', () => {
    const r = parseConfigText(
      'version: 1\nprofiles:\n  - { id: a, name: A, grid: [3, 3], pages: [{ id: p, keys: [] }] }\n',
    );
    expect(r.errors).toEqual([]);
    const c = r.config as Config;
    expect(c.device).toEqual({
      port: 'auto',
      maxBaud: 500000,
      rotation: 0,
      brightness: 80,
      idle: { dimAfterSec: 120, dimTo: 25, sleepAfterSec: 1800, goneAfterSec: 20 },
    });
    expect(c.theme).toBe('obsidian');
    expect(c.plugins).toEqual(['core']);
    expect(c.switching).toEqual({ mode: 'auto', debounceMs: 150 });
  });

  const withKey = (key: string): string =>
    `version: 1\nprofiles:\n  - id: a\n    name: A\n    grid: [3, 3]\n    pages:\n      - id: p\n        keys:\n          - ${key}\n`;

  it('reports path and line for errors', () => {
    const r = parseConfigText(withKey('{ at: [5, 0], tile: core.clock }'));
    expect(r.config).toBeUndefined();
    expect(r.errors[0]).toMatchObject({ path: 'profiles[0].pages[0].keys[0].at', line: 9 });
    expect(r.errors[0]?.message).toMatch(/does not fit/);
  });

  it('keeps x-* keys and rejects other unknown keys', () => {
    const ok = parseConfigText(withKey('{ at: [0, 0], tile: core.clock, x-note: hi }'));
    expect(ok.errors).toEqual([]);
    const key = ok.config?.profiles[0]?.pages[0]?.keys[0];
    expect(key?.['x-note']).toBe('hi');
    const bad = parseConfigText(withKey('{ at: [0, 0], tile: core.clock, bogus: 1 }'));
    expect(bad.errors[0]?.message).toMatch(/Unknown key field "bogus"/);
  });

  it('needs exactly one of tile or do, rejects overlaps and bad action steps', () => {
    expect(parseConfigText(withKey('{ at: [0, 0] }')).errors[0]?.message).toMatch(/exactly one/);
    const two =
      withKey('{ at: [0, 0], span: [2, 1], tile: core.clock }') +
      '          - { at: [1, 0], tile: core.clock }\n';
    expect(parseConfigText(two).errors[0]?.message).toMatch(/overlaps/);
    const step = parseConfigText(
      withKey('{ at: [0, 0], do: core.shell, on: { tap: { do: nope } } }'),
    );
    expect(step.errors[0]?.path).toContain('on.tap');
    const nested = parseConfigText(
      withKey('{ at: [0, 0], do: core.shell, on: { tap: { if: "a ==", then: [] } } }'),
    );
    expect(nested.errors.some((e) => e.path.endsWith('.if'))).toBe(true);
  });

  it('validates expressions in states and rejects clock glyphs a font lacks', () => {
    const e = parseConfigText(
      withKey(
        '{ at: [0, 0], do: core.hotkey, states: [{ when: "media:", set: { active: true } }] }',
      ),
    );
    expect(e.errors[0]?.path).toContain('states[0].when');
    expect(clockFormatIssue('%H:%M', 'xxl')).toBeUndefined();
    expect(clockFormatIssue('%a %H:%M', 'xxl')).toMatch(/num112/);
    expect(clockFormatIssue('%a %H:%M', 'md')).toBeUndefined();
    const k = parseConfigText(
      withKey('{ at: [0, 0], tile: core.clock, with: { format: "%a", size: xl } }'),
    );
    expect(k.errors[0]?.path).toContain('with.format');
  });

  it('exports a ZodObject', () => {
    expect(typeof ConfigSchema.safeParse).toBe('function');
  });
});

describe('starterConfig', () => {
  const apps = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => ({
    bundleId: `com.x.${x}`,
    name: x,
    path: `/Applications/${x}.app`,
  }));
  it('validates, uses the first five apps, never enables shell or hotkey/url/shell/multi', () => {
    const text = starterConfig({ dockApps: apps, hasVsCode: true });
    const r = parseConfigText(text);
    expect(r.errors).toEqual([]);
    const cfg = r.config as Config;
    expect(cfg.settings).toBeUndefined();
    expect(cfg.profiles.map((p) => p.id)).toEqual(['desk', 'code']);
    const ids = cfg.profiles.flatMap((p) =>
      p.pages.flatMap((g) => g.keys.map((k) => k.tile ?? k.do)),
    );
    expect(ids.filter((i) => i === 'core.app')).toHaveLength(6); // 5 dock + VS Code
    expect(text).not.toMatch(/core\.(shell|url|hotkey|multi|type)/);
    expect(cfg.offline?.keys).toHaveLength(4);
  });
  it('works with no apps and no VS Code', () => {
    const r = parseConfigText(starterConfig({ dockApps: [], hasVsCode: false }));
    expect(r.errors).toEqual([]);
    expect(r.config?.profiles.map((p) => p.id)).toEqual(['desk']);
  });
});

describe('ConfigStore', () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'streamy-cfg-'));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });
  const seed = async (): Promise<void> => {
    await writeFile(join(home, 'streamy.yaml'), await readFile(demoPath, 'utf8'));
  };

  it('seeds a starter config when the file is missing', async () => {
    const s = await ConfigStore.open(home, { watch: false });
    expect(s.current().rev).toBe(1);
    expect(s.current().config.profiles[0]?.id).toBe('desk');
    expect(await readFile(join(home, 'streamy.yaml'), 'utf8')).toContain('version: 1');
  });

  it('writes through a symlinked streamy.yaml and reloads when the real file changes', async () => {
    // The config kept in a dotfiles repo: ~/.config/streamy/streamy.yaml -> repo/streamy.yaml
    const repo = await mkdtemp(join(tmpdir(), 'streamy-dot-'));
    const real = join(repo, 'streamy.yaml');
    await writeFile(real, await readFile(demoPath, 'utf8'));
    await symlink(real, join(home, 'streamy.yaml'));
    const s = await ConfigStore.open(home);
    try {
      await s.patch(1, [{ op: 'set', path: ['device', 'brightness'], value: 55 }]);
      expect((await lstat(join(home, 'streamy.yaml'))).isSymbolicLink()).toBe(true);
      expect(await readFile(real, 'utf8')).toContain('brightness: 55');
      expect((await readdir(repo)).filter((f) => f.endsWith('.tmp'))).toEqual([]);

      const seen = new Promise<string>((resolve) => {
        s.onChange((c, src) => {
          if (src === 'file') resolve(`${String(c.config.device.brightness)}`);
        });
      });
      const text = await readFile(real, 'utf8');
      await writeFile(real, text.replace('brightness: 55', 'brightness: 33'));
      expect(await seen).toBe('33');
    } finally {
      s.close();
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('refuses to open an invalid file with path and line', async () => {
    await writeFile(join(home, 'streamy.yaml'), 'version: 2\nprofiles: []\n');
    await expect(ConfigStore.open(home, { watch: false })).rejects.toBeInstanceOf(ConfigLoadError);
  });

  it('patch keeps comments and order, bumps rev, snapshots, notifies', async () => {
    await seed();
    const s = await ConfigStore.open(home, { watch: false });
    const seen: string[] = [];
    s.onChange((c, src) => seen.push(`${c.rev}:${src}`));
    const r = await s.patch(1, [
      { op: 'set', path: ['device', 'brightness'], value: 55 },
      { op: 'set', path: ['profiles', 0, 'pages', 0, 'keys', 1, 'with', 'app'], value: 'com.x.y' },
      {
        op: 'insert',
        path: ['profiles', 0, 'pages', 1, 'keys'],
        index: 0,
        value: { at: [1, 2], tile: 'core.clock', 'x-n': 1 },
      },
    ]);
    expect(r).toEqual({ rev: 2 });
    const text = await readFile(join(home, 'streamy.yaml'), 'utf8');
    expect(text).toContain('# or /dev/cu.usbserial-110');
    expect(text).toContain('brightness: 55');
    expect(text.indexOf('device:')).toBeLessThan(text.indexOf('plugins:'));
    expect(s.current().config.profiles[0]?.pages[1]?.keys[0]).toMatchObject({ tile: 'core.clock' });
    expect(seen).toEqual(['2:api']);
    expect(await s.history()).toHaveLength(1);
  });

  it('remove and move ops', async () => {
    await seed();
    const s = await ConfigStore.open(home, { watch: false });
    await s.patch(1, [{ op: 'remove', path: ['profiles', 1] }]);
    expect(s.current().config.profiles.map((p) => p.id)).toEqual(['desk']);
    const pages = s.current().config.profiles[0]?.pages.map((p) => p.id);
    expect(pages).toEqual(['home', 'tools']);
    await s.patch(2, [
      { op: 'move', from: ['profiles', 0, 'pages', 1], to: ['profiles', 0, 'pages', 0] },
    ]);
    expect(s.current().config.profiles[0]?.pages.map((p) => p.id)).toEqual(['tools', 'home']);
  });

  it('rejects an invalid patch without writing', async () => {
    await seed();
    const before = await readFile(join(home, 'streamy.yaml'), 'utf8');
    const s = await ConfigStore.open(home, { watch: false });
    await expect(
      s.patch(1, [{ op: 'set', path: ['device', 'maxBaud'], value: 921600 }]),
    ).rejects.toBeInstanceOf(ConfigPatchError);
    await expect(s.patch(1, [{ op: 'remove', path: ['nope', 'x'] }])).rejects.toBeInstanceOf(
      ConfigPatchError,
    );
    expect(await readFile(join(home, 'streamy.yaml'), 'utf8')).toBe(before);
    expect(s.current().rev).toBe(1);
  });

  it('conflicts on a stale rev and on a hand edit, loading the edit', async () => {
    await seed();
    const s = await ConfigStore.open(home, { watch: false });
    await s.patch(1, [{ op: 'set', path: ['device', 'brightness'], value: 50 }]);
    expect(await s.patch(1, [{ op: 'set', path: ['device', 'brightness'], value: 60 }])).toEqual({
      conflict: 2,
    });
    const text = (await readFile(join(home, 'streamy.yaml'), 'utf8')).replace(
      'brightness: 50',
      'brightness: 70',
    );
    await writeFile(join(home, 'streamy.yaml'), text);
    expect(await s.patch(2, [{ op: 'set', path: ['device', 'brightness'], value: 60 }])).toEqual({
      conflict: 3,
    });
    expect(s.current().config.device.brightness).toBe(70);
    expect(await s.patch(3, [{ op: 'set', path: ['device', 'brightness'], value: 60 }])).toEqual({
      rev: 4,
    });
  });

  it('own writes are ignored on reload; a good hand edit is rev+1 source file', async () => {
    await seed();
    const s = await ConfigStore.open(home, { watch: false });
    const seen: string[] = [];
    s.onChange((c, src) => seen.push(`${c.rev}:${src}:${c.errors.length}`));
    await s.patch(1, [{ op: 'set', path: ['device', 'brightness'], value: 50 }]);
    await s.reload();
    expect(seen).toEqual(['2:api:0']);
    const t = (await readFile(join(home, 'streamy.yaml'), 'utf8')).replace(
      'brightness: 50',
      'brightness: 33',
    );
    await writeFile(join(home, 'streamy.yaml'), t);
    await s.reload();
    expect(s.current()).toMatchObject({ rev: 3 });
    expect(seen).toEqual(['2:api:0', '3:file:0']);
  });

  it('a broken hand edit leaves the last good config live and reports the error', async () => {
    await seed();
    const s = await ConfigStore.open(home, { watch: false });
    const good = s.current().config;
    await writeFile(join(home, 'streamy.yaml'), 'version: 1\nprofiles: [\n');
    await s.reload();
    expect(s.current().config).toBe(good);
    expect(s.current().rev).toBe(1);
    expect(s.current().errors.length).toBeGreaterThan(0);
    await writeFile(join(home, 'streamy.yaml'), 'version: 1\nprofiles: []\n');
    await s.reload();
    expect(s.current().errors[0]).toMatchObject({ path: 'profiles' });
    expect(s.current().config).toBe(good);
  });

  it('history keeps 50 and restore writes an old snapshot back', async () => {
    await seed();
    let tick = 0;
    const s = await ConfigStore.open(home, {
      watch: false,
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    });
    for (let i = 0; i < 52; i++) {
      await s.patch(s.current().rev, [{ op: 'set', path: ['device', 'brightness'], value: i + 1 }]);
    }
    const h = await s.history();
    expect(h).toHaveLength(50);
    expect((await readdir(join(home, 'history'))).length).toBe(50);
    const oldest = h[h.length - 1];
    expect(oldest?.rev).toBe(4);
    const r = await s.restore(oldest?.id ?? '');
    expect(r.rev).toBe(54);
    expect(s.current().config.device.brightness).toBe(3);
    await expect(s.restore('../x')).rejects.toBeInstanceOf(ConfigPatchError);
  });
});
