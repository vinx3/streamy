import type { Catalog } from '../api/types.js';

/** Default tone inks (architecture doc 6.3); the active theme overrides them at runtime. */
export const TONE_INK: Readonly<Record<string, string>> = {
  neutral: '#EEF0F3',
  amber: '#F3AE58',
  ember: '#FF9F7F',
  rose: '#FF99A7',
  orchid: '#F59CD8',
  violet: '#CBAAFF',
  azure: '#83C1FF',
  cyan: '#37D2F2',
  mint: '#5ED8A9',
  lime: '#A2CE72',
};

/** A CSS colour for a tone id or #hex. */
export function toneVar(tone: string): string {
  if (tone.startsWith('#')) return tone;
  if (tone === 'profile') return 'var(--coral)';
  return `var(--tone-${tone}, ${TONE_INK[tone] ?? 'var(--dim)'})`;
}

/** Push the theme's tones into CSS variables so the chrome and the glass share one palette. */
export function applyThemeTones(catalog: Catalog | null, root: HTMLElement): void {
  if (!catalog) return;
  for (const t of catalog.tones) root.style.setProperty(`--tone-${t.id}`, t.hex);
}
