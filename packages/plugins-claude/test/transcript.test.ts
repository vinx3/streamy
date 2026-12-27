import { appendFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import { DailySpend, readContext } from '../src/transcript.js';
import { line, tmp, write } from './fixtures.js';

const NOW = new Date(2026, 11, 4, 15, 0).getTime();
const today = (h: number): Date => new Date(2026, 11, 4, h);
const yesterday = new Date(2026, 11, 3, 23, 0);

describe('DailySpend', () => {
  it('sums today, dedupes by message and request id, and groups by project and model', async () => {
    const root = tmp();
    write(join(root, 'p1', 'a.jsonl'), [
      line({ id: 'm1', req: 'r1', ts: today(9), input: 1_000_000 }),
      line({ id: 'm1', req: 'r1', ts: today(9), input: 1_000_000 }), // streamed duplicate
      line({ id: 'm2', req: 'r2', ts: today(10), output: 1_000_000, model: 'claude-sonnet-4-6' }),
      line({ id: 'm3', req: 'r3', ts: yesterday, input: 9_000_000 }), // not today
      line({ id: 'm4', req: 'r4', ts: today(11), input: 1000, model: 'mystery-1' }),
      'not json',
      '{"type":"assistant","message":{}}',
    ]);
    write(join(root, 'p1', 'sub', 'agent-b.jsonl'), [
      line({ id: 'm5', req: 'r5', ts: today(12), cwd: '/work/beta', input: 1_000_000 }),
    ]);
    const s = await new DailySpend({ root, now: () => NOW }).refresh();
    expect(s.totalUsd).toBeCloseTo(5 + 15 + 5);
    expect(s.unpricedTokens).toBe(1000);
    expect(s.tokens).toBe(1_000_000 + 1_000_000 + 1000 + 1_000_000);
    expect(s.byProject.map((p) => [p.name, Math.round(p.usd)])).toEqual([
      ['alpha', 20],
      ['beta', 5],
    ]);
    expect(s.byModel.map((m) => m.name)).toEqual([
      'claude-sonnet-4-6',
      'claude-opus-5',
      'mystery-1',
    ]);
  });

  it('reads incrementally from the byte offset and waits for a complete line', async () => {
    const root = tmp();
    const file = join(root, 'p', 'a.jsonl');
    write(file, [line({ id: 'm1', req: 'r1', ts: today(9), input: 1_000_000 })]);
    const d = new DailySpend({ root, now: () => NOW });
    expect((await d.refresh()).totalUsd).toBeCloseTo(5);
    const second = line({ id: 'm2', req: 'r2', ts: today(10), input: 1_000_000 });
    appendFileSync(file, second.slice(0, 20)); // half a line
    expect((await d.refresh()).totalUsd).toBeCloseTo(5);
    appendFileSync(file, `${second.slice(20)}\n`);
    expect((await d.refresh()).totalUsd).toBeCloseTo(10);
    expect((await d.refresh()).totalUsd).toBeCloseTo(10); // nothing re-counted
  });

  it('re-reads a file that shrank', async () => {
    const root = tmp();
    const file = join(root, 'p', 'a.jsonl');
    write(file, [
      line({ id: 'm1', req: 'r1', ts: today(9), input: 1_000_000 }),
      line({ id: 'm2', req: 'r2', ts: today(9), input: 1_000_000 }),
    ]);
    const d = new DailySpend({ root, now: () => NOW });
    expect((await d.refresh()).totalUsd).toBeCloseTo(10);
    write(file, [line({ id: 'm9', req: 'r9', ts: today(9), input: 1_000_000 })]);
    expect((await d.refresh()).totalUsd).toBeCloseTo(5);
  });

  it('skips files not modified today and resets at local midnight', async () => {
    const root = tmp();
    const old = join(root, 'p', 'old.jsonl');
    write(old, [line({ id: 'm1', req: 'r1', ts: today(9), input: 1_000_000 })]);
    const past = new Date(2026, 11, 2);
    utimesSync(old, past, past);
    let now = NOW;
    const d = new DailySpend({ root, now: () => now });
    expect((await d.refresh()).totalUsd).toBe(0);
    write(join(root, 'p', 'new.jsonl'), [
      line({ id: 'm2', req: 'r2', ts: today(9), input: 1_000_000 }),
    ]);
    expect((await d.refresh()).totalUsd).toBeCloseTo(5);
    now = new Date(2026, 11, 5, 0, 5).getTime();
    expect((await d.refresh()).totalUsd).toBe(0);
  });
});

describe('readContext', () => {
  it('uses the last non-sidechain assistant entry', async () => {
    const file = join(tmp(), 't.jsonl');
    write(file, [
      line({ id: 'a', ts: today(9), input: 10, cacheRead: 1000, cacheWrite: 200, output: 5 }),
      line({ id: 'b', ts: today(10), input: 7, cacheRead: 40_000, cacheWrite: 300, output: 20 }),
      line({ id: 'c', ts: today(11), input: 1, cacheRead: 999_999, sidechain: true }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
      '{broken',
    ]);
    expect(await readContext(file)).toEqual({
      tokens: 7 + 40_000 + 300 + 20,
      model: 'claude-opus-5',
    });
  });

  it('only reads the tail and drops its partial first line', async () => {
    const file = join(tmp(), 't.jsonl');
    write(file, [
      line({ id: 'a', ts: today(9), cacheRead: 5000 }),
      line({ id: 'b', ts: today(10), cacheRead: 7000 }),
    ]);
    const one = line({ id: 'b', ts: today(10), cacheRead: 7000 }).length;
    expect((await readContext(file, one + 20))?.tokens).toBe(7000);
    expect(await readContext(join(tmp(), 'missing.jsonl'))).toBeUndefined();
  });
});
