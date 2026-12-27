import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import type { ExecResult, TileElement } from '@streamy/sdk';
import { TestHost } from '../../plugins-core/test/harness.js';
import { claudePaths, type SessionFile } from '../src/hook.js';
import { createClaudePlugin, slotView } from '../src/plugin.js';
import { line, tmp, write } from './fixtures.js';

const NOW = Date.now();
const child = (el: TileElement, type: string): TileElement | undefined =>
  el.children.find((c) => c.type === type);
const text = (el: TileElement | undefined): string => String(el?.props['text'] ?? '');
const res = (code: number, stderr = ''): ExecResult => ({
  code,
  stdout: '',
  stderr,
  timedOut: false,
});

async function setup(sessions: Array<Partial<SessionFile> & { sessionId: string }>, settings = {}) {
  const home = tmp();
  const projects = tmp();
  const dir = claudePaths(home).sessions;
  mkdirSync(dir, { recursive: true });
  sessions.forEach((s, i) => {
    const transcript = join(projects, `${s.sessionId}.jsonl`);
    write(transcript, [
      line({
        id: `m${i}`,
        req: `r${i}`,
        ts: new Date(NOW),
        cacheRead: 150_000,
        cwd: `/w/${s.sessionId}`,
      }),
    ]);
    const f: SessionFile = {
      cwd: `/w/${s.sessionId}`,
      transcriptPath: transcript,
      state: 'idle',
      updatedAt: NOW,
      ...s,
    };
    writeFileSync(join(dir, `${s.sessionId}.json`), JSON.stringify(f));
  });
  const h = new TestHost();
  h.settings = settings as never;
  await h.load(createClaudePlugin({ home, projectsDir: projects, now: () => Date.now() }));
  // real file I/O: wait until the first poll of both sources has landed
  for (let i = 0; i < 100 && sessions.length > 0; i++) {
    if (
      h.vars.get('claude:sessions') === sessions.length &&
      Number(h.vars.get('claude:spendUsd')) > 0
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  return h;
}

describe('claude plugin', () => {
  it('registers its tiles, action and variables', async () => {
    const h = await setup([]);
    expect(h.tileIds()).toEqual(['claude.session', 'claude.spend', 'claude.status']);
    expect(h.actionIds()).toEqual(['claude.focus']);
  });

  it('shows a session by attention priority with its context bar', async () => {
    const h = await setup([
      { sessionId: 'a', state: 'working' },
      { sessionId: 'b', state: 'waiting' },
    ]);
    const first = h.mountTile('claude.session', { slot: 0 }).view();
    expect(text(child(first, 'Label'))).toBe('b');
    expect(text(child(first, 'Badge'))).toBe('INPUT');
    expect(child(first, 'Badge')?.props['color']).toBe('err');
    expect(child(first, 'Bar')?.props).toMatchObject({ value: 0.75, color: 'warn' });
    expect(text(child(first, 'Text'))).toBe('150k/200k');
    const empty = h.mountTile('claude.session', { slot: 5 }).view();
    expect(empty.children).toEqual([]);
    expect(empty.props['disabled']).toBe(true);
  });

  it('honours dumbZone and shows +N more in the last slot', async () => {
    const h = await setup([{ sessionId: 'a' }, { sessionId: 'b' }, { sessionId: 'c' }], {
      sessionSlots: 2,
      dumbZone: 100_000,
    });
    const s0 = h.mountTile('claude.session', { slot: 0 }).view();
    expect(child(s0, 'Bar')?.props).toMatchObject({ value: 1, color: 'err' });
    const more = h.mountTile('claude.session', { slot: 1 }).view();
    expect(text(child(more, 'Value'))).toBe('+2');
  });

  it('status tile counts sessions that need attention', async () => {
    const h = await setup([
      { sessionId: 'a', state: 'done' },
      { sessionId: 'b', state: 'working' },
    ]);
    const v = h.mountTile('claude.status', {}).view();
    expect(text(child(v, 'Badge'))).toBe('1');
    expect(child(v, 'Badge')?.props['color']).toBe('ok');
    expect(text(child(v, 'Value'))).toMatch(/^\$\d/);
    expect(h.vars.get('claude:attention')).toBe(1);
    const none = await setup([{ sessionId: 'a', state: 'working' }]);
    expect(child(none.mountTile('claude.status', {}).view(), 'Badge')).toBeUndefined();
  });

  it("spend tiles show today's total and breakdowns", async () => {
    const h = await setup([{ sessionId: 'a' }]);
    const total = h.mountTile('claude.spend', { view: 'total' }, { span: [3, 1] }).view();
    expect(text(child(total, 'Value'))).toBe('$0.07'); // 150k cache reads at $0.5 per MTok = $0.075 (toFixed rounds down)
    const projects = h.mountTile('claude.spend', { view: 'projects' }, { span: [3, 1] }).view();
    expect(projects.children.map(text)).toEqual(expect.arrayContaining(['a', '$0.07']));
  });

  it('claude.focus runs rex focus with the session block', async () => {
    const h = await setup([{ sessionId: 'a', rexBlock: 'block:xyz' }, { sessionId: 'b' }]);
    h.exec.replies.push(() => res(0));
    expect(await h.invoke('claude.focus', { slot: 0 })).toEqual({ ok: true });
    expect(h.exec.calls.at(-1)?.cmd).toEqual(['rex', 'focus', 'block:xyz']);
    expect((await h.invoke('claude.focus', { slot: 1 })).ok).toBe(false); // no rex block
    expect((await h.invoke('claude.focus', { slot: 7 })).ok).toBe(false); // no session
  });

  it('claude.focus fails gracefully when rex is missing', async () => {
    const h = await setup([{ sessionId: 'a', rexBlock: 'block:xyz' }]);
    h.exec.replies.push(() => res(127));
    expect(await h.invoke('claude.focus', { slot: 0 })).toEqual({
      ok: false,
      error: 'rex not found',
    });
  });
});

describe('slotView', () => {
  it('maps slots', () => {
    const s = [1, 2, 3].map((n) => ({ sessionId: String(n) })) as never[];
    expect(slotView(s, 0, 8).kind).toBe('session');
    expect(slotView(s, 3, 8).kind).toBe('empty');
    expect(slotView(s, 1, 2)).toEqual({ kind: 'more', count: 2 });
  });
});
