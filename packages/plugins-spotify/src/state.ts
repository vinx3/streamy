import type { PlayerState, TrackInfo } from './parse.js';

export type Snapshot =
  | { readonly phase: 'loading' }
  | { readonly phase: 'closed' }
  | { readonly phase: 'denied'; readonly message: string }
  | { readonly phase: 'error'; readonly message: string }
  | { readonly phase: 'stopped' }
  | {
      readonly phase: 'track';
      readonly state: Exclude<PlayerState, 'stopped'>;
      readonly track: TrackInfo;
      /** Position reported at `at` (ms since the epoch). */
      readonly positionMs: number;
      readonly at: number;
      readonly volume: number;
      readonly shuffling: boolean;
      readonly repeating: boolean;
      /** Cover file, once downloaded. */
      readonly art: string | undefined;
    };

export type TrackSnapshot = Extract<Snapshot, { phase: 'track' }>;

/** The position now: advances locally while playing, clamped to the duration. */
export function positionNow(s: TrackSnapshot, now: number): number {
  const d = s.track.durationMs;
  const raw = s.state === 'playing' ? s.positionMs + Math.max(0, now - s.at) : s.positionMs;
  return d > 0 ? Math.min(d, Math.max(0, raw)) : Math.max(0, raw);
}

export function progressOf(s: TrackSnapshot, now: number): number {
  const d = s.track.durationMs;
  return d > 0 ? positionNow(s, now) / d : 0;
}

/** `m:ss`, or `h:mm:ss` from an hour up. */
export function formatTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
