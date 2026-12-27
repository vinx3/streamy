/** Parsing of the poll script's answer, and of osascript failures. */
import type { ExecResult } from '@streamy/sdk';
import { FIELD_SEP } from './script.js';

export type PlayerState = 'stopped' | 'playing' | 'paused';

export interface TrackInfo {
  /** `spotify:track:...`, `spotify:episode:...`; empty for tracks without one (local files). */
  readonly id: string;
  readonly name: string;
  readonly artist: string;
  readonly album: string;
  readonly durationMs: number;
  readonly artUrl: string | undefined;
  readonly url: string | undefined;
}

export type PollResult =
  | { readonly kind: 'closed' }
  | { readonly kind: 'denied'; readonly message: string }
  | { readonly kind: 'error'; readonly message: string }
  | {
      readonly kind: 'ok';
      readonly state: PlayerState;
      readonly positionMs: number;
      readonly volume: number;
      readonly shuffling: boolean;
      readonly repeating: boolean;
      /** Undefined when nothing is loaded. */
      readonly track: TrackInfo | undefined;
    };

/** macOS refused the Apple event: Automation permission for Spotify is missing. */
export const DENIED_RE = /-1743|not authori[sz]ed to send apple events/i;
/** The app quit between the check and the command. */
const GONE_RE = /-600\b|isn.?t running|not running/i;

/** Control characters become spaces so a title can never break a one-line face. */
export function clean(s: string): string {
  return (
    s
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

const int = (s: string | undefined): number => {
  const n = Number.parseInt(s ?? '', 10);
  return Number.isFinite(n) ? n : 0;
};

/** The shared mapping of an osascript failure; undefined when the run succeeded. */
export function failureOf(r: ExecResult): PollResult | undefined {
  if (r.timedOut) return { kind: 'error', message: 'osascript timed out' };
  if (r.code === 0) return undefined;
  const msg = r.stderr.trim();
  if (DENIED_RE.test(msg)) return { kind: 'denied', message: msg.slice(0, 200) };
  if (GONE_RE.test(msg)) return { kind: 'closed' };
  const line = msg.split('\n').pop() ?? '';
  return { kind: 'error', message: line.slice(0, 160) || `osascript exit ${r.code}` };
}

/**
 * Parse the poll output. Spotify reports the duration in milliseconds although its dictionary
 * says seconds; when the value is under 36000 and the position is within it as seconds, it is taken as
 * seconds.
 */
export function parsePoll(r: ExecResult): PollResult {
  const failed = failureOf(r);
  if (failed) return failed;
  const out = r.stdout.replace(/\r?\n$/, '');
  if (out.trim() === 'closed') return { kind: 'closed' };
  const f = out.split(FIELD_SEP);
  if (f[0] !== 'ok' || f.length !== 13) {
    return { kind: 'error', message: 'unexpected output from osascript' };
  }
  const stateText = (f[1] ?? '').trim().toLowerCase();
  const state: PlayerState =
    stateText === 'playing' ? 'playing' : stateText === 'paused' ? 'paused' : 'stopped';
  let durationMs = Math.max(0, int(f[3]));
  const rawPos = Math.max(0, int(f[2]));
  if (durationMs > 0 && durationMs < 36_000 && durationMs * 1000 >= rawPos) durationMs *= 1000;
  const id = clean(f[7] ?? '');
  const name = clean(f[8] ?? '');
  const hasTrack = id !== '' || name !== '';
  const art = (f[11] ?? '').trim();
  const url = (f[12] ?? '').trim();
  return {
    kind: 'ok',
    state: hasTrack ? state : 'stopped',
    positionMs: durationMs > 0 ? Math.min(rawPos, durationMs) : rawPos,
    volume: Math.min(100, Math.max(0, int(f[4]))),
    shuffling: (f[5] ?? '').trim() === 'true',
    repeating: (f[6] ?? '').trim() === 'true',
    track: hasTrack
      ? {
          id,
          name: name || '(no title)',
          artist: clean(f[9] ?? ''),
          album: clean(f[10] ?? ''),
          durationMs,
          artUrl: art === '' ? undefined : art,
          url: url === '' ? undefined : url,
        }
      : undefined,
  };
}

/** The answer of a control command script. */
export function parseCommand(r: ExecResult): 'ok' | PollResult {
  const failed = failureOf(r);
  if (failed) return failed;
  const out = r.stdout.trim();
  if (out === 'closed') return { kind: 'closed' };
  if (out === 'ok') return 'ok';
  return { kind: 'error', message: 'unexpected output from osascript' };
}
