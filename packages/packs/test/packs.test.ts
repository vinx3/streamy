import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import { parseConfigText, starterConfig } from '@streamy/config';
import { parseChord } from '@streamy/macos';
import type { Json } from '@streamy/types';
import {
  BUILTIN_PACKS_DIR,
  PackError,
  actionsIn,
  applyInstall,
  firstFreeCell,
  isWayBack,
  loadPacks,
  packKeys,
  parsePack,
  planInstall,
  type PackDef,
} from '../src/index.js';

const EXPECTED = [
  'browser',
  'claude',
  'google-calendar',
  'google-meet',
  'slack',
  'spotify',
  'vscode',
];

function builtins(): PackDef[] {
  return loadPacks({ builtin: BUILTIN_PACKS_DIR }).map((r) => {
    if (!r.pack) throw new Error(`${r.id}: ${r.error ?? 'no pack'}`);
    return r.pack;
  });
}

/** Every `keys:` value of every core.hotkey step in a pack, as chords. */
function chordsOf(pack: PackDef): string[] {
  const out: string[] = [];
  const visit = (v: Json | undefined): void => {
    if (Array.isArray(v)) for (const x of v as readonly Json[]) visit(x);
    else if (typeof v === 'object' && v !== null) {
      const o = v as Record<string, Json>;
      if (o['do'] === 'core.hotkey') {
        const keys = (o['with'] as Record<string, Json> | undefined)?.['keys'];
        for (const c of Array.isArray(keys) ? keys : [keys]) out.push(String(c));
      }
      for (const x of Object.values(o)) visit(x);
    }
  };
  visit(pack.profileSource);
  for (const k of pack.keys) visit(k.key as unknown as Json);
  return out;
}

const SLACK_MIN = `pack: 1
id: tiny
name: Tiny
icon: lucide:box
profile:
  name: Tiny
  when: [{ app: com.example.tiny }]
  grid: [2, 2]
  pages:
    - id: main
      keys:
        - { id: a, at: [0, 0], do: core.hotkey, with: { keys: cmd+k } }
`;

const baseConfig = (): string => starterConfig({ dockApps: [], hasVsCode: false });

describe('built-in packs', () => {
  it('ships the v1 packs and every one loads and validates', () => {
    const recs = loadPacks({ builtin: BUILTIN_PACKS_DIR });
    expect(recs.map((r) => r.id).sort()).toEqual(EXPECTED);
    for (const r of recs) {
      expect({ id: r.id, error: r.error }).toEqual({ id: r.id, error: undefined });
      expect(r.source).toBe('builtin');
    }
    // the folder name is the id
    expect(readdirSync(BUILTIN_PACKS_DIR).sort()).toEqual(EXPECTED);
  });

  it('every hotkey chord in every built-in pack parses with the hotkey parser', () => {
    let n = 0;
    for (const p of builtins()) {
      for (const chord of chordsOf(p)) {
        expect(() => parseChord(chord)).not.toThrow();
        n++;
      }
    }
    expect(n).toBeGreaterThan(20);
  });

  it('no built-in pack runs shell commands or reads files', () => {
    for (const p of builtins()) {
      const acts = actionsIn(p.profileSource);
      for (const k of p.keys) actionsIn(k.key as unknown as Json, acts);
      expect(acts).not.toContain('core.shell');
      expect(JSON.stringify(p)).not.toMatch(/"file:/);
    }
  });

  it('each pack cites its sources in a comment and fits its grid', () => {
    for (const id of EXPECTED) {
      const text = readFileSync(join(BUILTIN_PACKS_DIR, id, 'pack.yaml'), 'utf8');
      const p = parsePack(text);
      if (chordsOf(p).length > 0) expect(text).toMatch(/^# .*https:\/\//m);
      const [cols, rows] = p.profile.grid;
      expect(cols * rows).toBeGreaterThanOrEqual(p.profile.pages[0]?.keys.length ?? 0);
    }
  });

  it('packKeys lists the profile keys then the extra keys, with unique ids', () => {
    for (const p of builtins()) {
      const keys = packKeys(p);
      expect(new Set(keys.map((k) => k.id)).size).toBe(keys.length);
      for (const k of keys) {
        expect(k.title.length).toBeGreaterThan(0);
        expect('at' in k.key).toBe(false);
      }
    }
  });
});

describe('pack validation', () => {
  it('accepts a minimal pack', () => {
    const p = parsePack(SLACK_MIN);
    expect(p.id).toBe('tiny');
    expect(p.category).toBe('other');
    expect(p.requires).toEqual({ apps: [], plugins: [] });
  });

  it('rejects shell commands anywhere: a key, a gesture, a multi-action step', () => {
    const variants = [
      SLACK_MIN.replace(
        'do: core.hotkey, with: { keys: cmd+k }',
        'do: core.shell, with: { run: ls }',
      ),
      SLACK_MIN.replace(
        'with: { keys: cmd+k } }',
        'with: { keys: cmd+k }, on: { long: { do: core.shell, with: { run: ls } } } }',
      ),
      SLACK_MIN.replace(
        'do: core.hotkey, with: { keys: cmd+k }',
        'do: core.multi, with: { steps: [{ do: core.shell, with: { run: ls } }] }',
      ),
      `${SLACK_MIN}keys:\n  - { id: x, title: X, do: core.shell, with: { run: ls } }\n`,
    ];
    for (const text of variants) {
      expect(() => parsePack(text)).toThrow(PackError);
      expect(() => parsePack(text)).toThrow(/shell/);
    }
  });

  it('rejects plugin files, undeclared plugins, file refs and bad profiles', () => {
    expect(() =>
      parsePack(
        SLACK_MIN.replace('icon: lucide:box', 'icon: lucide:box\nrequires: { plugins: [./x.ts] }'),
      ),
    ).toThrow(/plugin id/);
    expect(() =>
      parsePack(SLACK_MIN.replace('do: core.hotkey, with: { keys: cmd+k }', 'tile: calendar.next')),
    ).toThrow(/requires.plugins/);
    expect(() =>
      parsePack(
        SLACK_MIN.replace(
          'with: { keys: cmd+k } }',
          'with: { keys: cmd+k }, face: { icon: file:/etc/x.png } }',
        ),
      ),
    ).toThrow(/files/);
    expect(() => parsePack(SLACK_MIN.replace('at: [0, 0]', 'at: [5, 0]'))).toThrow(
      /^profile\.pages\[0\]\.keys\[0\]\.at: .*does not fit/,
    );
    expect(() => parsePack(SLACK_MIN.replace('id: tiny', 'id: Not Kebab'))).toThrow(/kebab/);
    expect(() => parsePack(`${SLACK_MIN}keys:\n  - { id: x, do: core.hotkey }\n`)).toThrow(/title/);
  });
});

describe('way back', () => {
  const noWhen = SLACK_MIN.replace('  when: [{ app: com.example.tiny }]\n', '');

  it('a profile with no app rule needs a back or home key on every page', () => {
    expect(() => parsePack(noWhen)).toThrow(/back or home key on every page/);
    const back = noWhen.replace(
      'with: { keys: cmd+k } }',
      'with: { keys: cmd+k } }\n        - { id: b, at: [1, 1], do: core.nav, with: { back: true } }',
    );
    expect(parsePack(back).id).toBe('tiny');
    const homeStep = noWhen.replace(
      'with: { keys: cmd+k } }',
      'with: { keys: cmd+k } }\n        - { id: h, at: [1, 1], do: core.hotkey, with: { keys: x }, ' +
        'on: { tap: { nav: home } } }',
    );
    expect(parsePack(homeStep).id).toBe('tiny');
  });

  it('every built-in pack without an app rule has a way back', () => {
    for (const p of builtins()) {
      if (p.profile.when?.length) continue;
      for (const g of p.profile.pages) expect(g.keys.some(isWayBack)).toBe(true);
    }
  });
});

describe('user packs', () => {
  it('a user pack with the same id replaces the built-in one; a broken one is listed', () => {
    const user = mkdtempSync(join(tmpdir(), 'streamy-packs-'));
    mkdirSync(join(user, 'slack'));
    writeFileSync(
      join(user, 'slack', 'pack.yaml'),
      SLACK_MIN.replace('id: tiny', 'id: slack').replace('name: Tiny', 'name: My Slack'),
    );
    mkdirSync(join(user, 'broken'));
    writeFileSync(join(user, 'broken', 'pack.yaml'), 'pack: 1\nid: broken\nname: Broken\n');
    const recs = loadPacks({ builtin: BUILTIN_PACKS_DIR, user });
    const slack = recs.find((r) => r.id === 'slack');
    expect(slack?.source).toBe('user');
    expect(slack?.name).toBe('My Slack');
    expect(recs.filter((r) => r.id === 'slack')).toHaveLength(1);
    const broken = recs.find((r) => r.id === 'broken');
    expect(broken?.pack).toBeUndefined();
    expect(broken?.error).toMatch(/icon|profile/);
  });
});

describe('install', () => {
  const slack = (): PackDef => {
    const p = builtins().find((x) => x.id === 'slack');
    if (!p) throw new Error('no slack pack');
    return p;
  };

  it('appends a valid profile with a unique id and a "from pack" comment', () => {
    const text = baseConfig();
    const parsed = parseConfigText(text);
    if (!parsed.config) throw new Error('starter invalid');
    const plan = planInstall(parsed.config, slack(), {
      installedApps: new Set(['com.tinyspeck.slackmacgap']),
    });
    expect(plan.profileId).toBe('slack');
    applyInstall(parsed.doc, plan, 'slack');
    const out = parsed.doc.toString({ lineWidth: 0 });
    expect(out).toMatch(/\n {2}# from pack slack\n {2}- id: slack\n/);
    const again = parseConfigText(out);
    expect(again.errors).toEqual([]);
    const prof = again.config?.profiles.find((p) => p.id === 'slack');
    expect(prof?.when).toEqual([{ app: 'com.tinyspeck.slackmacgap' }]);

    // a second install gets slack-2
    if (!again.config) throw new Error('invalid');
    const plan2 = planInstall(again.config, slack(), { followApp: false });
    expect(plan2.profileId).toBe('slack-2');
    applyInstall(again.doc, plan2, 'slack');
    const third = parseConfigText(again.doc.toString({ lineWidth: 0 }));
    expect(third.errors).toEqual([]);
    expect(third.config?.profiles.find((p) => p.id === 'slack-2')?.when).toBeUndefined();
  });

  it('a profile with no app rule gets a launcher key in the first free cell', () => {
    const parsed = parseConfigText(baseConfig());
    if (!parsed.config) throw new Error('starter invalid');
    const cal = builtins().find((x) => x.id === 'google-calendar');
    if (!cal) throw new Error('no calendar pack');
    const plan = planInstall(parsed.config, cal);
    const home = parsed.config.profiles[0]?.pages[0];
    const free = firstFreeCell(home?.keys ?? [], 3, 3);
    expect(plan.shortcut).toMatchObject({
      profile: 'desk',
      page: home?.id,
      key: {
        id: 'open-google-calendar',
        at: free,
        do: 'core.nav',
        with: { profile: 'google-calendar', page: 'agenda' },
        face: { icon: 'lucide:calendar-days', label: 'Calendar', tone: 'azure' },
      },
    });
    applyInstall(parsed.doc, plan, cal.id);
    const out = parseConfigText(parsed.doc.toString({ lineWidth: 0 }));
    expect(out.errors).toEqual([]);
    const keys = out.config?.profiles[0]?.pages[0]?.keys ?? [];
    expect(keys[keys.length - 1]?.id).toBe('open-google-calendar');

    // following an app: no key unless asked for; not following: a key by default
    const slack = builtins().find((x) => x.id === 'slack');
    if (!slack || !out.config) throw new Error('no slack');
    const apps = new Set(['com.tinyspeck.slackmacgap']);
    expect(planInstall(out.config, slack, { installedApps: apps }).shortcut).toBeNull();
    expect(
      planInstall(out.config, slack, { installedApps: apps, followApp: false }).shortcut?.key.id,
    ).toBe('open-slack');
    expect(planInstall(out.config, cal, { addShortcut: false }).shortcut).toBeNull();

    // an app-bound pack's launcher focuses the app (auto-switching then shows the page)
    const withApp = planInstall(out.config, slack, { installedApps: apps, addShortcut: true });
    expect(withApp.shortcut?.key).toMatchObject({
      id: 'open-slack',
      tile: 'core.app',
      with: { app: 'com.tinyspeck.slackmacgap' },
    });
    expect(withApp.shortcut?.key).not.toHaveProperty('do');
    // URL-only rules: no app to focus, so core.nav
    const meet = builtins().find((x) => x.id === 'google-meet');
    if (!meet) throw new Error('no meet pack');
    expect(planInstall(out.config, meet, { addShortcut: true }).shortcut?.key).toMatchObject({
      do: 'core.nav',
      with: { profile: 'google-meet' },
    });
    // not following the app: nothing would switch the deck, so keep core.nav
    expect(
      planInstall(out.config, slack, { installedApps: apps, followApp: false }).shortcut?.key,
    ).toMatchObject({ do: 'core.nav', with: { profile: 'slack', page: 'main' } });
  });

  it('a full page sends the key to a later page; no room anywhere gives a note', () => {
    const cfg = (pages: string): string =>
      `version: 1\nprofiles:\n  - id: desk\n    name: Desk\n    grid: [2, 2]\n    pages:\n${pages}`;
    const full = (id: string): string =>
      `      - id: ${id}\n        title: ${id}\n        keys:\n` +
      [0, 1, 2, 3]
        .map((i) => `          - { at: [${i % 2}, ${Math.floor(i / 2)}], do: core.media }\n`)
        .join('');
    const cal = builtins().find((x) => x.id === 'google-calendar');
    if (!cal) throw new Error('no calendar pack');
    const two = parseConfigText(cfg(`${full('one')}      - id: two\n        keys: []\n`));
    if (!two.config) throw new Error(JSON.stringify(two.errors));
    expect(planInstall(two.config, cal).shortcut).toMatchObject({
      page: 'two',
      key: { at: [0, 0] },
    });
    expect(
      planInstall(two.config, cal, { shortcutAt: { profile: 'desk', page: 'two' } }).shortcut?.page,
    ).toBe('two');
    const none = parseConfigText(cfg(full('one')));
    if (!none.config) throw new Error('invalid');
    const plan = planInstall(none.config, cal);
    expect(plan.shortcut).toBeNull();
    expect(plan.shortcutNote).toBe(
      'No free cell on one; add an "Open Calendar" key from the palette',
    );
    expect(firstFreeCell([{ at: [0, 0], span: [2, 1] }], 2, 2)).toEqual([0, 1]);
  });

  it('adds required plugins and keeps only installed apps in `when`', () => {
    const parsed = parseConfigText(baseConfig());
    if (!parsed.config) throw new Error('starter invalid');
    const cal = builtins().find((x) => x.id === 'google-calendar');
    if (!cal) throw new Error('no calendar pack');
    const plan = planInstall(parsed.config, cal);
    expect(plan.addPlugins).toEqual(['calendar']);
    applyInstall(parsed.doc, plan, cal.id);
    const out = parseConfigText(parsed.doc.toString({ lineWidth: 0 }));
    expect(out.errors).toEqual([]);
    expect(out.config?.plugins).toEqual(['core', 'calendar']);

    const browser = builtins().find((x) => x.id === 'browser');
    if (!browser || !out.config) throw new Error('no browser pack');
    const bp = planInstall(out.config, browser, { installedApps: new Set(['com.apple.Safari']) });
    expect(bp.profile['when']).toEqual([{ app: 'com.apple.Safari' }]);
  });
});
