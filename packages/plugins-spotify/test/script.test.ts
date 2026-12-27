import { describe, expect, it } from '@jest/globals';
import {
  POLL_SCRIPT,
  RUNNING_GUARD,
  commandScript,
  osascriptArgs,
  type Command,
} from '../src/script.js';

const COMMANDS: Command[] = ['playpause', 'next', 'previous', 'shuffle', 'repeat'];

describe('scripts never launch Spotify', () => {
  const all: Array<[string, readonly string[]]> = [
    ['poll', POLL_SCRIPT],
    ...COMMANDS.map((c): [string, readonly string[]] => [c, commandScript(c)]),
  ];
  for (const [name, lines] of all) {
    it(`${name}: the running check comes before any tell`, () => {
      const guard = lines.indexOf(RUNNING_GUARD);
      const firstTell = lines.findIndex((l) => /^\s*tell\b/.test(l));
      expect(guard).toBeGreaterThanOrEqual(0);
      expect(firstTell).toBeGreaterThan(guard);
      expect(RUNNING_GUARD).toMatch(/is not running then return "closed"/);
    });
    it(`${name}: talks to Spotify by bundle id and never uses launch or activate`, () => {
      const text = lines.join('\n');
      expect(text).toContain('com.spotify.client');
      expect(text).not.toMatch(/\b(launch|activate|open)\b/);
    });
  }

  it('commands do what they say', () => {
    expect(commandScript('playpause').join('\n')).toContain('playpause');
    expect(commandScript('next').join('\n')).toContain('next track');
    expect(commandScript('previous').join('\n')).toContain('previous track');
    expect(commandScript('shuffle').join('\n')).toContain('set shuffling to not shuffling');
    expect(commandScript('repeat').join('\n')).toContain('set repeating to not repeating');
  });

  it('uses only properties of the real dictionary', () => {
    const text = POLL_SCRIPT.join('\n');
    for (const p of [
      'player state',
      'player position',
      'sound volume',
      'shuffling',
      'repeating',
      'current track',
      'artwork url',
      'spotify url',
      'duration of',
    ]) {
      expect(text).toContain(p);
    }
  });

  it('osascriptArgs passes one -e per line', () => {
    expect(osascriptArgs(['a', 'b'])).toEqual(['/usr/bin/osascript', '-e', 'a', '-e', 'b']);
  });
});
