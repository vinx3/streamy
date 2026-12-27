// Backgrounds, cards and glass in streamy.yaml (docs/glass-spec.md 1).
import { describe, expect, it } from '@jest/globals';
import { ConfigSchema, GLASS_DEFAULTS, pageLook, parseConfigText } from '../src/index.js';

const base = (extra: string): string => `version: 1
profiles:
  - id: desk
    name: Desk
    grid: [3, 3]
${extra}`;

const parse = (yaml: string) => parseConfigText(yaml);

describe('page look in the config', () => {
  it('accepts a background, cards and glass on the profile and on a page', () => {
    const r = parse(
      base(`    background: { image: file:backgrounds/coast.jpg, fit: contain, position: [30, 70], dim: 50, blur: 4 }
    cards: glass
    glass: { blur: 12, tint: amber, opacity: 50, edge: false }
    pages:
      - id: home
        background: { image: builtin:dusk }
        cards: none
        glass: { tint: '#336699' }
        keys:
          - { at: [0, 0], do: core.url, with: { url: "https://a.b" }, face: { plate: glass } }
          - { at: [1, 0], do: core.url, with: { url: "https://a.b" }, face: { plate: none } }
`),
    );
    expect(r.errors).toEqual([]);
    const p = r.config?.profiles[0];
    expect(p?.background?.dim).toBe(50);
    expect(p?.pages[0]?.cards).toBe('none');
  });

  it('defaults: solid cards, the glass defaults, no background', () => {
    const r = parse(base(`    pages:\n      - { id: home, keys: [] }\n`));
    const p = r.config?.profiles[0];
    if (!p) throw new Error('no profile');
    const look = pageLook(p, p.pages[0] ?? {});
    expect(look.background).toBeUndefined();
    expect(look.cards).toBe('solid');
    expect(look.glass).toEqual({ ...GLASS_DEFAULTS });
    expect(GLASS_DEFAULTS).toEqual({ blur: 18, tint: 'auto', opacity: 38, edge: true });
  });

  it('a page overrides its profile; glass tuning merges field by field', () => {
    const r = parse(
      base(`    background: { image: builtin:ocean }
    cards: glass
    glass: { blur: 10, opacity: 60 }
    pages:
      - id: a
        keys: []
      - id: b
        background: { image: builtin:ember, dim: 10 }
        cards: solid
        glass: { opacity: 20 }
        keys: []
`),
    );
    const p = r.config?.profiles[0];
    if (!p) throw new Error('no profile');
    const [a, b] = p.pages;
    if (!a || !b) throw new Error('pages');
    expect(pageLook(p, a)).toEqual({
      background: { image: 'builtin:ocean' },
      cards: 'glass',
      glass: { blur: 10, tint: 'auto', opacity: 60, edge: true },
    });
    expect(pageLook(p, b)).toEqual({
      background: { image: 'builtin:ember', dim: 10 },
      cards: 'solid',
      glass: { blur: 10, tint: 'auto', opacity: 20, edge: true },
    });
  });

  it('rejects out-of-range values, unknown fields and bad image refs', () => {
    const bad = [
      `    background: { image: builtin:dusk, dim: 120 }`,
      `    background: { image: builtin:dusk, blur: 41 }`,
      `    background: { image: https://example.com/a.jpg }`,
      `    background: { image: builtin:dusk, zoom: 2 }`,
      `    cards: frosted`,
      `    glass: { tint: blue }`,
      `    glass: { opacity: -1 }`,
    ];
    for (const line of bad) {
      const r = parse(base(`${line}\n    pages:\n      - { id: home, keys: [] }\n`));
      expect(r.errors.length).toBeGreaterThan(0);
    }
  });

  it('a missing image is not a config error (the daemon warns and uses the theme bg)', () => {
    const r = ConfigSchema.safeParse({
      version: 1,
      profiles: [
        {
          id: 'desk',
          name: 'Desk',
          grid: [3, 3],
          background: { image: 'file:backgrounds/does-not-exist.jpg' },
          pages: [{ id: 'home', keys: [] }],
        },
      ],
    });
    expect(r.success).toBe(true);
  });
});
