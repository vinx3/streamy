import { describe, expect, it } from '@jest/globals';
import { clean, parseCommand, parsePoll } from '../src/parse.js';
import { done, pollOut } from './helpers.js';

describe('parsePoll', () => {
  it('parses a playing track', () => {
    const r = parsePoll(done(pollOut({ pos: 12_345, dur: 215_000, vol: 70, shuf: true })));
    expect(r).toMatchObject({
      kind: 'ok',
      state: 'playing',
      positionMs: 12_345,
      volume: 70,
      shuffling: true,
      repeating: false,
    });
    if (r.kind === 'ok') {
      expect(r.track).toMatchObject({
        id: 'spotify:track:AAA',
        name: 'Song',
        artist: 'Artist',
        album: 'Album',
        durationMs: 215_000,
        artUrl: 'https://i.scdn.co/image/ab67616d0000b273aaaa',
      });
    }
  });

  it('paused, and stopped without a track', () => {
    expect(parsePoll(done(pollOut({ state: 'paused' }))).kind).toBe('ok');
    const r = parsePoll(done(pollOut({ state: 'stopped', id: '', name: '', artist: '', art: '' })));
    expect(r).toMatchObject({ kind: 'ok', state: 'stopped', track: undefined });
  });

  it('keeps hostile titles intact apart from control characters', () => {
    const name = 'He said "hi" \\ \'quote\' \t tab 🎵 עברית مرحبا <b>&amp;</b> `$(rm -rf)`';
    const r = parsePoll(done(pollOut({ name, artist: 'A\nB\r\nC', album: '' })));
    if (r.kind !== 'ok' || !r.track) throw new Error('not ok');
    expect(r.track.name).toBe(name.replace(' \t ', ' '));
    expect(r.track.artist).toBe('A B C');
    expect(r.track.album).toBe('');
  });

  it('a title with a newline inside does not break the line', () => {
    const r = parsePoll({
      code: 0,
      stdout: `${pollOut({ name: 'line1\nline2' })}\n`,
      stderr: '',
      timedOut: false,
    });
    expect(r).toMatchObject({ kind: 'ok', track: { name: 'line1 line2' } });
  });

  it('treats a duration shorter than the position as seconds (the dictionary says seconds)', () => {
    const r = parsePoll(done(pollOut({ pos: 120_000, dur: 200 })));
    if (r.kind === 'ok') expect(r.track?.durationMs).toBe(200_000);
    const ms = parsePoll(done(pollOut({ pos: 10_000, dur: 90_000 })));
    if (ms.kind === 'ok') expect(ms.track?.durationMs).toBe(90_000);
  });

  it('clamps the position to the duration', () => {
    const r = parsePoll(done(pollOut({ pos: 300_000, dur: 200_000 })));
    if (r.kind === 'ok') expect(r.positionMs).toBe(200_000);
  });

  it('missing artwork and local files', () => {
    const r = parsePoll(done(pollOut({ art: '', url: '', id: '', name: 'local.mp3' })));
    if (r.kind !== 'ok' || !r.track) throw new Error('not ok');
    expect(r.track.artUrl).toBeUndefined();
    expect(r.track.url).toBeUndefined();
    expect(r.track.id).toBe('');
  });

  it('closed', () => {
    expect(parsePoll(done('closed'))).toEqual({ kind: 'closed' });
  });

  it('denied from the osascript error (-1743)', () => {
    const r = parsePoll(
      done(
        '',
        1,
        '47:60: execution error: Not authorized to send Apple events to Spotify. (-1743)\n',
      ),
    );
    expect(r.kind).toBe('denied');
  });

  it('app quit during the call is closed, other failures are errors', () => {
    expect(
      parsePoll(
        done('', 1, 'execution error: Spotify got an error: Application isn’t running. (-600)'),
      ),
    ).toEqual({
      kind: 'closed',
    });
    expect(parsePoll(done('', 1, 'boom\nsecond line'))).toEqual({
      kind: 'error',
      message: 'second line',
    });
    expect(parsePoll({ code: -1, stdout: '', stderr: '', timedOut: true }).kind).toBe('error');
  });

  for (const bad of ['', 'garbage', 'ok', 'ok\u001fplaying\u001f1', `${pollOut()}\u001fextra`]) {
    it(`unexpected output ${JSON.stringify(bad).slice(0, 24)} is an error`, () => {
      expect(parsePoll(done(bad)).kind).toBe('error');
    });
  }
});

describe('parseCommand and clean', () => {
  it('maps ok, closed, denied', () => {
    expect(parseCommand(done('ok'))).toBe('ok');
    expect(parseCommand(done('closed'))).toEqual({ kind: 'closed' });
    expect(
      parseCommand(done('', 1, 'Not authorized to send Apple events (-1743)')).valueOf(),
    ).toMatchObject({
      kind: 'denied',
    });
    expect(parseCommand(done('what'))).toMatchObject({ kind: 'error' });
  });
  it('clean collapses whitespace and control characters', () => {
    expect(clean('  a\u0000b c   d\u007f ')).toBe('a b c d');
  });
});
