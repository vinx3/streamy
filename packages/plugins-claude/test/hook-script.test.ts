import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import { HOOK_SCRIPT, hookCommand } from '../src/cli.js';
import { claudePaths, runHook } from '../src/hook.js';
import { tmp } from './fixtures.js';

const ev = (name: string, extra: object = {}): string =>
  JSON.stringify({
    session_id: 's/1',
    transcript_path: '/t/s.jsonl',
    cwd: '/work/p',
    hook_event_name: name,
    ...extra,
  });

const runScript = (home: string, stdin: string, env: Record<string, string> = {}): number | null =>
  spawnSync(process.execPath, [HOOK_SCRIPT], {
    input: stdin,
    env: { ...process.env, REX_BLOCK: '', ...env, STREAMY_HOME: home },
  }).status;

/** Files under <home>/claude, with the volatile timestamp removed. */
function snapshot(home: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const { sessions, dir } = claudePaths(home);
  if (existsSync(sessions)) {
    for (const f of readdirSync(sessions)) {
      const j = JSON.parse(readFileSync(join(sessions, f), 'utf8')) as Record<string, unknown>;
      delete j['updatedAt'];
      out[f] = j;
    }
  }
  out['log'] = existsSync(join(dir, 'hook.log'))
    ? readFileSync(join(dir, 'hook.log'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => l.replace(/^\S+ /, ''))
    : null;
  return out;
}

describe('claude-hook.mjs parity with applyHook', () => {
  const steps: readonly string[] = [
    ev('SessionStart'),
    ev('UserPromptSubmit'),
    ev('Notification', { message: 'needs input' }),
    ev('Stop'),
    ev('PreToolUse', { cwd: '' }),
    ev('Unknown'),
    '{"hook_event_name":"Stop"}',
    '[1]',
    'not json {',
    '',
    ev('SessionEnd'),
  ];

  it('produces the same files after every step', () => {
    const a = tmp();
    const b = tmp();
    for (const s of steps) {
      expect(runScript(a, s, { REX_BLOCK: 'blk:1' })).toBe(0);
      runHook(s, { home: b, env: { REX_BLOCK: 'blk:1' } });
      expect(snapshot(a)).toEqual(snapshot(b));
    }
  });

  it('keeps the previous rex block and cwd when later events omit them', () => {
    const a = tmp();
    const b = tmp();
    const first = ev('SessionStart');
    const second = JSON.stringify({ session_id: 's/1', hook_event_name: 'Stop' });
    runScript(a, first, { REX_BLOCK: 'blk:9' });
    runScript(a, second);
    runHook(first, { home: b, env: { REX_BLOCK: 'blk:9' } });
    runHook(second, { home: b, env: {} });
    expect(snapshot(a)).toEqual(snapshot(b));
    expect(Object.values(snapshot(a))[0]).toMatchObject({ rexBlock: 'blk:9', cwd: '/work/p' });
  });
});

describe('hook command', () => {
  it('points node at an existing absolute script, both quoted', () => {
    expect(existsSync(HOOK_SCRIPT)).toBe(true);
    expect(hookCommand()).toBe(`"${process.execPath}" "${HOOK_SCRIPT}"`);
  });
});
