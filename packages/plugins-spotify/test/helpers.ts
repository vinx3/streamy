import type { ExecResult } from '@streamy/sdk';
import { FIELD_SEP } from '../src/script.js';

export interface PollFields {
  state?: string;
  pos?: number;
  dur?: number;
  vol?: number;
  shuf?: boolean;
  rep?: boolean;
  id?: string;
  name?: string;
  artist?: string;
  album?: string;
  art?: string;
  url?: string;
}

/** What the poll script prints. */
export function pollOut(f: PollFields = {}): string {
  return [
    'ok',
    f.state ?? 'playing',
    String(f.pos ?? 0),
    String(f.dur ?? 200_000),
    String(f.vol ?? 50),
    String(f.shuf ?? false),
    String(f.rep ?? false),
    f.id ?? 'spotify:track:AAA',
    f.name ?? 'Song',
    f.artist ?? 'Artist',
    f.album ?? 'Album',
    f.art ?? 'https://i.scdn.co/image/ab67616d0000b273aaaa',
    f.url ?? 'spotify:track:AAA',
  ].join(FIELD_SEP);
}

export const done = (stdout: string, code = 0, stderr = ''): ExecResult => ({
  code,
  stdout: `${stdout}\n`,
  stderr,
  timedOut: false,
});

export const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]);
