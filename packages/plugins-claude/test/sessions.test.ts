import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import { claudePaths, type SessionFile } from '../src/hook.js';
import { loadSessions, sortSessions, STALE_MS } from '../src/sessions.js';
import { tmp } from './fixtures.js';

const NOW = 1_800_000_000_000;

function put(home: string, f: Partial<SessionFile> & { sessionId: string }): void {
  const dir = claudePaths(home).sessions;
  mkdirSync(dir, { recursive: true });
  const full: SessionFile = {
    cwd: `/work/${f.sessionId}`,
    transcriptPath: `/t/${f.sessionId}.jsonl`,
    state: 'idle',
    updatedAt: NOW,
    ...f,
  };
  writeFileSync(join(dir, `${f.sessionId}.json`), JSON.stringify(full));
}

describe('loadSessions', () => {
  it('sorts waiting > done > working > idle, then most recent, and drops stale ones', async () => {
    const home = tmp();
    put(home, { sessionId: 'idle1', state: 'idle', updatedAt: NOW - 10 });
    put(home, { sessionId: 'work1', state: 'working', updatedAt: NOW - 20 });
    put(home, { sessionId: 'work2', state: 'working', updatedAt: NOW - 5 });
    put(home, { sessionId: 'done1', state: 'done', updatedAt: NOW - 50 });
    put(home, { sessionId: 'wait1', state: 'waiting', updatedAt: NOW - 90 });
    put(home, { sessionId: 'old', state: 'waiting', updatedAt: NOW - STALE_MS - 1 });
    writeFileSync(join(claudePaths(home).sessions, 'junk.json'), '{nope');
    const list = await loadSessions({
      home,
      now: () => NOW,
      context: (p) =>
        Promise.resolve(p.includes('work1') ? { tokens: 123, model: 'm' } : undefined),
    });
    expect(list.map((s) => s.sessionId)).toEqual(['wait1', 'done1', 'work2', 'work1', 'idle1']);
    expect(list.find((s) => s.sessionId === 'work1')).toMatchObject({
      project: 'work1',
      contextTokens: 123,
      model: 'm',
    });
    expect(list.find((s) => s.sessionId === 'idle1')?.contextTokens).toBe(0);
  });

  it('returns nothing when the directory does not exist', async () => {
    expect(await loadSessions({ home: tmp() })).toEqual([]);
  });
});

describe('sortSessions', () => {
  it('does not mutate its input', () => {
    const input = [
      { state: 'idle' as const, updatedAt: 1 },
      { state: 'waiting' as const, updatedAt: 0 },
    ];
    expect(sortSessions(input)[0]?.state).toBe('waiting');
    expect(input[0]?.state).toBe('idle');
  });
});
