import { describe, expect, it } from '@jest/globals';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecResult } from '@streamy/sdk';
import { EventHelper, defaultHelperPaths, parseHelperOutput } from '../src/helper.js';

const good = {
  status: 'ok',
  events: [
    {
      id: 'a',
      title: ' Standup ',
      start: '2026-11-28T13:00:00Z',
      end: '2026-11-28T13:15:00Z',
      allDay: false,
      calendar: 'Work',
      calendarColor: '#AABBCC',
      url: 'https://meet.google.com/abc-defg-hij',
    },
  ],
};

describe('parseHelperOutput', () => {
  it('parses a good document', () => {
    const r = parseHelperOutput(JSON.stringify(good));
    expect(r.status).toBe('ok');
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({
      title: 'Standup',
      calendarColor: '#AABBCC',
      allDay: false,
    });
    expect(r.events[0]?.url).toBe('https://meet.google.com/abc-defg-hij');
    expect(r.events[0]?.notes).toBeUndefined();
  });
  it('passes denied and restricted through with their message', () => {
    expect(parseHelperOutput('{"status":"denied","message":"no","events":[]}')).toEqual({
      status: 'denied',
      message: 'no',
      events: [],
    });
    expect(parseHelperOutput('{"status":"restricted","events":[]}').status).toBe('restricted');
  });
  it('tolerates leading and trailing whitespace', () => {
    expect(parseHelperOutput(`\n${JSON.stringify(good)}\n\n`).status).toBe('ok');
  });
  it('drops malformed events, repairs odd fields, keeps the rest', () => {
    const r = parseHelperOutput(
      JSON.stringify({
        status: 'ok',
        events: [
          { id: 'x', title: 'no dates' },
          { id: 'y', title: 'bad date', start: 'nope', end: 'nope' },
          42,
          {
            id: 'z',
            title: '',
            start: '2026-11-28T13:00:00Z',
            end: '2026-11-28T14:00:00Z',
            calendarColor: 'red',
          },
        ],
      }),
    );
    expect(r.status).toBe('ok');
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ title: '(no title)', calendarColor: '#8E8E93' });
  });
  const bad: Array<[string, string]> = [
    ['empty', ''],
    ['not json', 'Fatal error: boom'],
    ['truncated', '{"status":"ok","events":[{"id"'],
    ['array', '[]'],
    ['null', 'null'],
    ['unknown status', '{"status":"maybe","events":[]}'],
    ['ok without events', '{"status":"ok"}'],
    ['events not an array', '{"status":"ok","events":{}}'],
  ];
  for (const [name, text] of bad) {
    it(`reports an error for ${name}`, () => {
      const r = parseHelperOutput(text);
      expect(r.status).toBe('error');
      expect(r.events).toEqual([]);
      expect(r.message).toBeTruthy();
    });
  }
});

type Call = readonly string[];
function fakeExec(
  onSwiftc: (cmd: Call) => ExecResult,
  onRun: (cmd: Call) => ExecResult,
): { calls: Call[]; run: (cmd: Call) => Promise<ExecResult> } {
  const calls: Call[] = [];
  return {
    calls,
    run: (cmd) => {
      calls.push(cmd);
      return Promise.resolve(cmd[0] === '/usr/bin/swiftc' ? onSwiftc(cmd) : onRun(cmd));
    },
  };
}
const okRes = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', timedOut: false });

describe('EventHelper', () => {
  it('has its source and plist in packages/macos/helper', () => {
    const p = defaultHelperPaths();
    expect(existsSync(p.source)).toBe(true);
    expect(existsSync(p.plist)).toBe(true);
  });

  it('compiles once with the Info.plist linked in, then only runs', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'cal-helper-'));
    const x = fakeExec(
      (cmd) => {
        writeFileSync(cmd[3] as string, 'binary');
        return okRes();
      },
      () => okRes(JSON.stringify(good)),
    );
    const h = new EventHelper({ cacheDir, exec: x.run });
    const w = { from: new Date('2026-11-28T03:00:00Z'), to: new Date('2026-11-29T03:00:00Z') };
    expect((await h.query(w)).status).toBe('ok');
    expect((await h.query({ ...w, calendars: ['Work', 'Home'] })).status).toBe('ok');
    // A second helper object (daemon restart) finds the binary on disk and does not compile.
    const h2 = new EventHelper({ cacheDir, exec: x.run });
    await h2.query(w);

    const compiles = x.calls.filter((c) => c[0] === '/usr/bin/swiftc');
    expect(compiles).toHaveLength(1);
    const c = compiles[0] as Call;
    expect(c.slice(0, 3)).toEqual(['/usr/bin/swiftc', '-O', '-o']);
    expect(c).toEqual(
      expect.arrayContaining(['-Xlinker', '-sectcreate', '__TEXT', '__info_plist']),
    );
    expect(c.join(' ')).toMatch(
      /-Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker \S+\.plist$/,
    );

    const runs = x.calls.filter((c2) => c2[0] !== '/usr/bin/swiftc');
    expect(runs[0]?.slice(1)).toEqual(['--from', w.from.toISOString(), '--to', w.to.toISOString()]);
    expect(runs[1]?.slice(-2)).toEqual(['--calendars', 'Work,Home']);
  });

  it('rebuilds when the source changes (hash in the file name)', async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), 'cal-helper-'));
    const src = join(cacheDir, 'a.swift');
    const plist = join(cacheDir, 'a.plist');
    writeFileSync(src, 'v1');
    writeFileSync(plist, 'p');
    const outs: string[] = [];
    const x = fakeExec(
      (cmd) => {
        outs.push(cmd[3] as string);
        writeFileSync(cmd[3] as string, 'b');
        return okRes();
      },
      () => okRes(JSON.stringify(good)),
    );
    const w = { from: new Date(0), to: new Date(1000) };
    await new EventHelper({ cacheDir, exec: x.run, paths: { source: src, plist } }).query(w);
    writeFileSync(src, 'v2');
    await new EventHelper({ cacheDir, exec: x.run, paths: { source: src, plist } }).query(w);
    expect(outs).toHaveLength(2);
    expect(outs[0]).not.toBe(outs[1]);
  });

  it('reports a clear error when swiftc is missing', async () => {
    const x = fakeExec(
      () => ({ code: 127, stdout: '', stderr: 'spawn ENOENT', timedOut: false }),
      () => okRes('{}'),
    );
    const h = new EventHelper({
      cacheDir: mkdtempSync(join(tmpdir(), 'cal-helper-')),
      exec: x.run,
    });
    const r = await h.query({ from: new Date(0), to: new Date(1) });
    expect(r.status).toBe('error');
    expect(r.message).toMatch(/swiftc not found/);
    expect(x.calls).toHaveLength(1);
  });

  it('reports the compiler message when the compile fails, and retries next time', async () => {
    let n = 0;
    const x = fakeExec(
      () => {
        n += 1;
        return { code: 1, stdout: '', stderr: 'a.swift:3: error: nope\n', timedOut: false };
      },
      () => okRes('{}'),
    );
    const h = new EventHelper({
      cacheDir: mkdtempSync(join(tmpdir(), 'cal-helper-')),
      exec: x.run,
    });
    const w = { from: new Date(0), to: new Date(1) };
    const r = await h.query(w);
    expect(r.status).toBe('error');
    expect(r.message).toContain('could not compile the calendar helper');
    expect(r.message).toContain('error: nope');
    await h.query(w);
    expect(n).toBe(2);
  });

  it('turns a timeout, a crash and garbage into error results', async () => {
    const mk = (res: ExecResult): EventHelper =>
      new EventHelper({
        cacheDir: mkdtempSync(join(tmpdir(), 'cal-helper-')),
        exec: fakeExec(
          () => okRes(),
          () => res,
        ).run,
      });
    const w = { from: new Date(0), to: new Date(1) };
    expect(
      (await mk({ code: -1, stdout: '', stderr: '', timedOut: true }).query(w)).message,
    ).toMatch(/timed out/);
    const crash = await mk({
      code: 134,
      stdout: '',
      stderr: 'Trace/BPT trap\n',
      timedOut: false,
    }).query(w);
    expect(crash.status).toBe('error');
    expect(crash.message).toContain('Trace/BPT trap');
    expect((await mk(okRes('hello')).query(w)).status).toBe('error');
  });

  it('exit 0 with status denied is passed through', async () => {
    const h = new EventHelper({
      cacheDir: mkdtempSync(join(tmpdir(), 'cal-helper-')),
      exec: fakeExec(
        () => okRes(),
        () => okRes('{"status":"denied","events":[]}'),
      ).run,
    });
    expect((await h.query({ from: new Date(0), to: new Date(1) })).status).toBe('denied');
  });
});
