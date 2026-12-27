import { describe, expect, it } from '@jest/globals';
import { FAKE_CATALOG, FAKE_CONFIG } from '../src/api/fake.js';
import type { Config, KeyDef } from '../src/api/types.js';
import {
  addLinkInFreeCell,
  applyNavFace,
  firmwareOlder,
  setSwipeUp,
  swipeUpTarget,
  defaultLinkTarget,
  duplicatesNav,
  keyNavTargets,
  linkKey,
  linkedProfiles,
  navItems,
  navParams,
  navPreset,
  navTarget,
  pageChoices,
  reachability,
  setNavTarget,
  suggestedFace,
} from '../src/model/nav.js';
import { applyOps, invert } from '../src/model/ops.js';
import { fieldsFor } from '../src/model/schema-form.js';

const base: Config = structuredClone(FAKE_CONFIG);
// A third profile, like a Calendar pack, that nothing links to yet.
const doc: Config = {
  ...base,
  profiles: [
    ...base.profiles,
    {
      id: 'calendar',
      name: 'Calendar',
      tone: 'amber',
      grid: [3, 3],
      pages: [
        { id: 'agenda', title: 'Agenda', keys: [] },
        { id: 'week', title: 'Week', keys: [] },
      ],
    },
  ],
};
const home = { pi: 0, gi: 0 };
const tools = { pi: 0, gi: 1 };
const keyAt = (c: Config, pi: number, gi: number, ki: number): KeyDef | undefined =>
  c.profiles[pi]?.pages[gi]?.keys[ki];

describe('nav targets and params', () => {
  it('reads params as a target', () => {
    expect(navTarget({ page: 'agenda', profile: 'calendar' })).toEqual({
      mode: 'page',
      profile: 'calendar',
      page: 'agenda',
    });
    expect(navTarget({ back: true })).toEqual({ mode: 'back' });
    expect(navTarget({ home: true, page: 'x' })).toEqual({ mode: 'home' });
    expect(navTarget(undefined)).toEqual({ mode: 'page' });
  });

  it('writes exactly one of page, back or home', () => {
    expect(navParams({ mode: 'page', profile: 'calendar', page: 'agenda' })).toEqual({
      profile: 'calendar',
      page: 'agenda',
    });
    expect(navParams({ mode: 'back' })).toEqual({ back: true });
    expect(navParams({ mode: 'home' })).toEqual({ home: true });
  });

  it('lists every page grouped by profile for the picker', () => {
    const c = pageChoices(doc);
    expect(c.map((x) => `${x.profileName} › ${x.title}`)).toEqual([
      'Desk › Desk',
      'Desk › Tools',
      'Code › VS Code',
      'Calendar › Agenda',
      'Calendar › Week',
    ]);
  });

  it('a page field hides the profile param it also writes', () => {
    const f = fieldsFor({
      type: 'object',
      properties: {
        page: { type: 'string', 'x-streamy': 'page' },
        profile: { type: 'string' },
        back: { type: 'boolean' },
      },
    });
    expect(f.map((x) => [x.name, x.kind])).toEqual([
      ['page', 'page'],
      ['back', 'switch'],
    ]);
    expect(f[0]?.profileField).toBe('profile');
  });
});

describe('page picker ops (setNavTarget)', () => {
  // keys[8] of desk/home is `more`: core.nav { page: tools }, face { label: More }.
  it('writes profile and page together in one undo step', () => {
    const cmd = setNavTarget(doc, FAKE_CATALOG, home, 8, {
      mode: 'page',
      profile: 'calendar',
      page: 'agenda',
    });
    const after = applyOps(doc, cmd!.ops);
    expect(keyAt(after, 0, 0, 8)?.with).toEqual({ profile: 'calendar', page: 'agenda' });
    expect(applyOps(after, invert(cmd!).ops)).toEqual(doc);
  });

  it('switching to back or home removes the stale page params', () => {
    const back = applyOps(doc, setNavTarget(doc, null, home, 8, { mode: 'back' })!.ops);
    expect(keyAt(back, 0, 0, 8)?.with).toEqual({ back: true });
    const homeK = applyOps(back, setNavTarget(back, null, home, 8, { mode: 'home' })!.ops);
    expect(keyAt(homeK, 0, 0, 8)?.with).toEqual({ home: true });
    const page = applyOps(
      homeK,
      setNavTarget(homeK, null, home, 8, { mode: 'page', profile: 'desk', page: 'tools' })!.ops,
    );
    expect(keyAt(page, 0, 0, 8)?.with).toEqual({ profile: 'desk', page: 'tools' });
  });

  it('a default face follows the target; a custom face is kept and offered instead', () => {
    // `back` on desk/tools has the label "Back": default for its old target.
    const t = { mode: 'page', profile: 'calendar', page: 'agenda' } as const;
    const moved = applyOps(doc, setNavTarget(doc, FAKE_CATALOG, tools, 1, t)!.ops);
    expect(keyAt(moved, 0, 1, 1)?.face).toMatchObject({ label: 'Agenda', tone: 'amber' });
    // `more` has the custom label "More": the face stays, and the picker offers the title.
    const kept = applyOps(doc, setNavTarget(doc, FAKE_CATALOG, home, 8, t)!.ops);
    expect(keyAt(kept, 0, 0, 8)?.face?.label).toBe('More');
    expect(suggestedFace(kept, FAKE_CATALOG, keyAt(kept, 0, 0, 8)!)?.label).toBe('Agenda');
    const applied = applyOps(kept, applyNavFace(kept, FAKE_CATALOG, home, 8)!.ops);
    expect(keyAt(applied, 0, 0, 8)?.face).toMatchObject({
      label: 'Agenda',
      icon: 'lucide:layout-grid',
      tone: 'amber',
    });
    expect(suggestedFace(applied, FAKE_CATALOG, keyAt(applied, 0, 0, 8)!)).toBeUndefined();
  });
});

describe('links from the Pages panel and the palette', () => {
  it('a dragged page becomes a nav key with profile, page, title, icon and tone', () => {
    const k = linkKey(
      doc,
      FAKE_CATALOG,
      home,
      { mode: 'page', profile: 'calendar', page: 'agenda' },
      [2, 2],
    );
    expect(k).toEqual({
      id: 'open-agenda',
      at: [2, 2],
      do: 'core.nav',
      with: { profile: 'calendar', page: 'agenda' },
      face: { icon: 'lucide:layout-grid', label: 'Agenda', tone: 'amber' },
    });
  });

  it('uses the pack icon when the profile came from a pack', () => {
    const catalog = {
      ...FAKE_CATALOG,
      packs: [{ id: 'calendar', name: 'Calendar', icon: 'app:com.apple.iCal', keys: [] }],
    };
    expect(
      navPreset(doc, catalog, { mode: 'page', profile: 'calendar', page: 'week' }).face?.icon,
    ).toBe('app:com.apple.iCal');
  });

  it('"add a key that opens this page" goes to the first free cell, or says there is none', () => {
    const t = { mode: 'page', profile: 'calendar', page: 'agenda' } as const;
    const r = addLinkInFreeCell(doc, FAKE_CATALOG, tools, t);
    expect(r?.at).toEqual([1, 0]);
    const after = applyOps(doc, r!.cmd.ops);
    expect(after.profiles[0]?.pages[1]?.keys.at(-1)).toMatchObject({ do: 'core.nav', at: [1, 0] });
    expect(addLinkInFreeCell(doc, FAKE_CATALOG, home, t)).toBeNull(); // desk/home is full
  });

  it('the Navigation group offers pick, back, home and one entry per other profile', () => {
    const items = navItems(doc, FAKE_CATALOG, 'desk', '');
    expect(items.map((i) => i.entry.title)).toEqual([
      'Go to page…',
      'Back',
      'Home',
      'Open Code',
      'Open Calendar',
    ]);
    expect(items[0]?.pick).toBe(true);
    // the pick entry starts valid: another profile's first page
    expect(items[0]?.preset.with).toEqual({ profile: 'code', page: 'main' });
    expect(navItems(doc, FAKE_CATALOG, 'desk', 'calendar').map((i) => i.entry.title)).toEqual([
      'Open Calendar',
    ]);
  });

  it('pack keys that open a profile already in Navigation are dropped as duplicates', () => {
    const linked = linkedProfiles(navItems(doc, FAKE_CATALOG, 'desk', ''));
    expect(
      duplicatesNav(
        { id: 'open', do: 'core.nav', with: { profile: 'calendar', page: 'agenda' } },
        linked,
      ),
    ).toBe(true);
    expect(
      duplicatesNav(
        { id: 'open', do: 'core.nav', with: { profile: 'spotify', page: 'main' } },
        linked,
      ),
    ).toBe(false);
    expect(duplicatesNav({ id: 'k', do: 'core.hotkey', with: { keys: 'cmd+c' } }, linked)).toBe(
      false,
    );
  });

  it('defaults a fresh link to another profile, else another page, else Home', () => {
    expect(defaultLinkTarget(doc, 'desk')).toEqual({ mode: 'page', profile: 'code', page: 'main' });
    const one: Config = { ...doc, profiles: [doc.profiles[0]!] };
    expect(defaultLinkTarget(one, 'desk')).toEqual({
      mode: 'page',
      profile: 'desk',
      page: 'tools',
    });
    const lone: Config = {
      ...doc,
      profiles: [{ ...doc.profiles[0]!, pages: [doc.profiles[0]!.pages[0]!] }],
    };
    expect(defaultLinkTarget(lone, 'desk')).toEqual({ mode: 'home' });
  });
});

describe('reachability', () => {
  it('a page opened by a nav key elsewhere is reachable', () => {
    expect(reachability(doc, 'desk', 'tools')).toMatchObject({ reachable: true, via: 'key' });
  });

  it('a profile with an app rule is reachable by itself', () => {
    expect(reachability(doc, 'code', 'main')).toMatchObject({ reachable: true, via: 'rule' });
  });

  it('the deck start page is reachable', () => {
    expect(reachability(doc, 'desk', 'home')).toMatchObject({ reachable: true, wayBack: true });
  });

  it('a page nothing links to is unreachable, and becomes reachable after a link', () => {
    expect(reachability(doc, 'calendar', 'agenda')).toEqual({
      reachable: false,
      via: 'none',
      wayBack: false,
    });
    const r = addLinkInFreeCell(doc, null, tools, {
      mode: 'page',
      profile: 'calendar',
      page: 'agenda',
    });
    const linked = applyOps(doc, r!.cmd.ops);
    expect(reachability(linked, 'calendar', 'agenda')).toMatchObject({
      reachable: true,
      via: 'key',
    });
  });

  it('counts nav steps inside multi-actions and gestures', () => {
    const k: KeyDef = {
      at: [0, 0],
      do: 'core.multi',
      with: {
        steps: [{ delay: 10 }, { do: 'core.nav', with: { page: 'week', profile: 'calendar' } }],
      },
      on: { long: { nav: 'home' } },
    };
    expect(keyNavTargets(k)).toEqual([
      { mode: 'page', profile: 'calendar', page: 'week' },
      { mode: 'home' },
    ]);
  });

  it('knows whether a page has a way back', () => {
    expect(reachability(doc, 'desk', 'tools').wayBack).toBe(true); // has a Back key
    const noBack: Config = structuredClone(doc);
    noBack.profiles[0]!.pages[1]!.keys = noBack.profiles[0]!.pages[1]!.keys.filter(
      (k) => k.do !== 'core.nav',
    );
    expect(reachability(noBack, 'desk', 'tools')).toMatchObject({
      reachable: true,
      wayBack: false,
    });
  });

  it('a page key without `profile` means a page of its own profile', () => {
    const c: Config = structuredClone(doc);
    c.profiles[2]!.pages[0]!.keys = [{ at: [0, 0], do: 'core.nav', with: { page: 'week' } }];
    expect(reachability(c, 'calendar', 'week')).toMatchObject({ reachable: true, via: 'key' });
    expect(reachability(c, 'desk', 'week').reachable).toBe(false);
  });
});

describe('swipe up gesture (device.gestures.swipeUp)', () => {
  const path = ['device', 'gestures', 'swipeUp'];

  it('is off until a page is picked; picking one creates the gestures block', () => {
    expect(swipeUpTarget(doc)).toBeNull();
    const cmd = setSwipeUp(doc, { profile: 'calendar', page: 'week' });
    expect(cmd?.ops).toEqual([
      {
        op: 'set',
        path: ['device', 'gestures'],
        value: { swipeUp: { profile: 'calendar', page: 'week' } },
      },
    ]);
    const next = applyOps(doc, cmd?.ops ?? []);
    expect(swipeUpTarget(next)).toEqual({ profile: 'calendar', page: 'week' });
    // turning it off removes the block it created
    expect(setSwipeUp(next, null)?.ops).toEqual([{ op: 'remove', path: ['device', 'gestures'] }]);
  });

  it('keeps the home gesture setting when it changes or turns off', () => {
    const withHome: Config = {
      ...doc,
      device: {
        ...doc.device,
        gestures: { home: 'off', swipeUp: { profile: 'calendar' } },
      },
    };
    // no page named: the profile's first page
    expect(swipeUpTarget(withHome)).toEqual({ profile: 'calendar', page: 'agenda' });
    expect(setSwipeUp(withHome, { profile: 'calendar', page: 'week' })?.ops).toEqual([
      { op: 'set', path, value: { profile: 'calendar', page: 'week' } },
    ]);
    expect(setSwipeUp(withHome, null)?.ops).toEqual([{ op: 'remove', path }]);
    expect(swipeUpTarget({ ...doc, device: { ...doc.device, gestures: { home: 'off' } } })).toBe(
      null,
    );
  });

  it('knows which firmware is too old to report the swipe', () => {
    expect(firmwareOlder('0.1.2', '0.1.3')).toBe(true);
    expect(firmwareOlder('0.1.3', '0.1.3')).toBe(false);
    expect(firmwareOlder('0.2.0', '0.1.3')).toBe(false);
    expect(firmwareOlder('1.0.0', '0.1.3')).toBe(false);
    expect(firmwareOlder(undefined, '0.1.3')).toBe(false);
    expect(firmwareOlder('dev', '0.1.3')).toBe(false);
  });
});
