// Pure formatting and thresholds for the tiles.
import type { InkColor } from '@streamy/sdk';
import type { SessionState } from './hook.js';

/** `123k`, `1.2M`; small counts as they are. */
export function kTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  const m = n / 1_000_000;
  return `${m >= 10 ? Math.round(m) : m.toFixed(1)}M`;
}

export function usd(n: number): string {
  return n >= 1000 ? `$${Math.round(n).toLocaleString('en-US')}` : `$${n.toFixed(2)}`;
}

/** Context fill against the dumb-zone threshold, clamped to 0..1. */
export function fill(tokens: number, dumbZone: number): number {
  return dumbZone > 0 ? Math.min(1, Math.max(0, tokens / dumbZone)) : 0;
}

/** Green below 50 %, amber below 80 %, red from there. */
export function fillColor(f: number): InkColor {
  return f < 0.5 ? 'ok' : f < 0.8 ? 'warn' : 'err';
}

export const STATE_BADGE: Readonly<Record<SessionState, string>> = {
  waiting: 'INPUT',
  done: 'DONE',
  working: 'RUN',
  idle: 'IDLE',
};

export const STATE_INK: Readonly<Record<SessionState, InkColor>> = {
  waiting: 'err',
  done: 'ok',
  working: 'tone',
  idle: 'dim',
};
