import { describe, expect, it } from '@jest/globals';
import {
  OBSIDIAN_THEME,
  TONES,
  deriveTone,
  hexToOklch,
  hexToRgb,
  oklchToHex,
} from '../src/index.js';

// The normative table of spec 6.3, written out independently of src/tones.ts.
const TABLE: Record<string, string[]> = {
  amber: ['#F3AE58', '#34220B', '#211201', '#E4982F', '#C07B03', '#190C01', '#241503'],
  ember: ['#FF9F7F', '#391E15', '#250F08', '#F78863', '#D66741', '#1C0904', '#28110A'],
  rose: ['#FF99A7', '#391D21', '#250E11', '#F78193', '#D66075', '#1C080B', '#281014'],
  orchid: ['#F59CD8', '#351D2D', '#220E1C', '#E684C8', '#C664A9', '#190914', '#24111E'],
  violet: ['#CBAAFF', '#2A2139', '#191125', '#BB93F7', '#9D73D7', '#120B1C', '#1C1428'],
  azure: ['#83C1FF', '#14283C', '#061727', '#5FB0FE', '#3490E2', '#04101E', '#08192A'],
  cyan: ['#37D2F2', '#042C34', '#001A20', '#00BFDF', '#099DB7', '#001318', '#001C23'],
  mint: ['#5ED8A9', '#0D2D21', '#011C11', '#2DC794', '#02A578', '#00140C', '#031E14'],
  lime: ['#A2CE72', '#1F2B12', '#101A05', '#8CBD53', '#6D9D2C', '#0A1203', '#121C07'],
};

describe('tone table (spec 6.3)', () => {
  it('reproduces every ink, tint, solid and press colour', () => {
    expect(Object.keys(TONES).sort()).toEqual(Object.keys(TABLE).sort());
    for (const [name, v] of Object.entries(TABLE)) {
      const t = TONES[name];
      expect([t?.ink, ...(t?.tint ?? []), ...(t?.solid ?? []), ...(t?.press ?? [])]).toEqual(v);
    }
  });

  it('exposes the palette tokens', () => {
    expect(OBSIDIAN_THEME.bg).toBe('#050608');
    expect(OBSIDIAN_THEME.ink).toBe('#EEF0F3');
    expect(OBSIDIAN_THEME.dim).toBe('#A0A5AC');
    expect(OBSIDIAN_THEME.tones.amber).toBe('#F3AE58');
  });

  it('OKLCH derivation lands near the table for the same hue', () => {
    const near = (a: string, b: string): boolean =>
      hexToRgb(a).every((v, i) => Math.abs(v - (hexToRgb(b)[i] ?? 0)) <= 14);
    for (const name of ['amber', 'azure', 'mint', 'rose']) {
      const t = TONES[name];
      if (!t) throw new Error(name);
      const d = deriveTone(t.ink);
      expect(near(d.tint[0], t.tint[0])).toBe(true);
      expect(near(d.solid[0], t.solid[0])).toBe(true);
      expect(near(d.press[1], t.press[1])).toBe(true);
    }
  });

  it('round-trips colours through OKLCH', () => {
    const [L, C, H] = hexToOklch('#5FB0FE');
    expect(oklchToHex(L, C, H)).toBe('#5FB0FE');
  });
});
