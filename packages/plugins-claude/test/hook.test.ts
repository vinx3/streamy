import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import type { hooksSnippet } from '../src/hook.js';
import { claudePaths, runHook, type SessionFile } from '../src/hook.js';
import { runClaudeCli } from '../src/cli.js';
import { tmp } from './fixtures.js';

const read = (home: string, id: string): SessionFile =>
  JSON.parse(readFileSync(join(claudePaths(home).sessions, `${id}.json`), 'utf8')) as SessionFile;
const send = (home: string, ev: string, extra: object = {}, env: Record<string, string> = {}) =>
  runHook(
    JSON.stringify({
      session_id: 'abc',
      transcript_path: '/t/abc.jsonl',
      cwd: '/work/proj',
      hook_event_name: ev,
      ...extra,
    }),
    { home, env, now: () => 42 },
  );

describe('hook writer', () => {
  it('maps events to states and records the rex block', () => {
    const home = tmp();
    const env = { REX_BLOCK: 'block:1' };
    const expected: Record<string, string> = {
      SessionStart: 'idle',
      UserPromptSubmit: 'working',
      PreToolUse: 'working',
      PostToolUse: 'working',
      Notification: 'waiting',
      Stop: 'done',
    };
    for (const [ev, state] of Object.entries(expected)) {
      expect(send(home, ev, { message: 'needs you' }, env)).toBe('written');
      expect(read(home, 'abc')).toMatchObject({
        sessionId: 'abc',
        cwd: '/work/proj',
        transcriptPath: '/t/abc.jsonl',
        rexBlock: 'block:1',
        state,
        updatedAt: 42,
      });
    }
    expect(read(home, 'abc').message).toBeUndefined(); // last event was Stop
    send(home, 'Notification', { message: 'Claude needs permission' }, env);
    expect(read(home, 'abc').message).toBe('Claude needs permission');
  });

  it('keeps the rex block when a later event has no REX_BLOCK, and leaves no temp files', () => {
    const home = tmp();
    send(home, 'SessionStart', {}, { REX_BLOCK: 'block:9' });
    send(home, 'Stop');
    expect(read(home, 'abc').rexBlock).toBe('block:9');
    expect(readdirSync(claudePaths(home).sessions)).toEqual(['abc.json']);
  });

  it('deletes the file on SessionEnd', () => {
    const home = tmp();
    send(home, 'SessionStart');
    expect(send(home, 'SessionEnd')).toBe('deleted');
    expect(existsSync(join(claudePaths(home).sessions, 'abc.json'))).toBe(false);
    expect(send(home, 'SessionEnd')).toBe('deleted');
  });

  it('never throws: bad input is ignored and logged', () => {
    const home = tmp();
    expect(runHook('not json', { home })).toBe('ignored');
    expect(runHook('{"hook_event_name":"Stop"}', { home })).toBe('ignored');
    expect(send(home, 'Whatever')).toBe('ignored');
    expect(readFileSync(claudePaths(home).log, 'utf8')).toMatch(/JSON/);
  });

  it('sanitises the session id used as a file name', () => {
    const home = tmp();
    runHook(JSON.stringify({ session_id: '../x/y', hook_event_name: 'Stop' }), { home });
    expect(readdirSync(claudePaths(home).sessions)).toEqual(['___x_y.json']);
  });
});

describe('cli', () => {
  it('hook always exits 0, even without stdin', () => {
    const home = tmp();
    const bad = (): string => {
      throw new Error('closed');
    };
    expect(runClaudeCli(['hook'], { home, readStdin: bad })).toBe(0);
    const ok = (): string =>
      JSON.stringify({ session_id: 'z', hook_event_name: 'Stop', cwd: '/a' });
    expect(runClaudeCli(['hook'], { home, readStdin: ok })).toBe(0);
    expect(read(home, 'z').state).toBe('done');
  });

  it('hooks prints a settings snippet for every event', () => {
    const lines: string[] = [];
    expect(runClaudeCli(['hooks'], { out: (s) => lines.push(s) })).toBe(0);
    const snippet = JSON.parse(lines.join('\n')) as ReturnType<typeof hooksSnippet>;
    expect(Object.keys(snippet.hooks).sort()).toEqual([
      'Notification',
      'PostToolUse',
      'PreToolUse',
      'SessionEnd',
      'SessionStart',
      'Stop',
      'UserPromptSubmit',
    ]);
    expect(JSON.stringify(snippet)).toContain('claude-hook.mjs');
  });
});
