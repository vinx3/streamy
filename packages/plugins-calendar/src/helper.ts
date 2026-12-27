/** The EventKit helper: output parsing, on-demand compilation and invocation. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExecOptions, ExecResult } from '@streamy/sdk';

export interface RawEvent {
  readonly id: string;
  readonly title: string;
  readonly start: string;
  readonly end: string;
  readonly allDay: boolean;
  readonly calendar: string;
  readonly calendarColor: string;
  readonly location?: string;
  readonly url?: string;
  readonly notes?: string;
}
export type HelperStatus = 'ok' | 'denied' | 'restricted' | 'error';
export interface HelperResult {
  readonly status: HelperStatus;
  readonly message?: string;
  readonly events: readonly RawEvent[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const optStr = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined;
const validDate = (s: string): boolean => !Number.isNaN(Date.parse(s));

function parseEvent(v: unknown): RawEvent | undefined {
  if (!isRecord(v)) return undefined;
  const { id, title, start, end } = v;
  if (typeof start !== 'string' || typeof end !== 'string') return undefined;
  if (!validDate(start) || !validDate(end)) return undefined;
  const location = optStr(v['location']);
  const url = optStr(v['url']);
  const notes = optStr(v['notes']);
  return {
    id: typeof id === 'string' ? id : `${start}/${String(title)}`,
    title: typeof title === 'string' && title.trim() !== '' ? title.trim() : '(no title)',
    start,
    end,
    allDay: v['allDay'] === true,
    calendar: typeof v['calendar'] === 'string' ? v['calendar'] : '',
    calendarColor:
      typeof v['calendarColor'] === 'string' && /^#[0-9a-f]{6}$/i.test(v['calendarColor'])
        ? v['calendarColor']
        : '#8E8E93',
    ...(location !== undefined ? { location } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };
}

/** Parse the helper's stdout. Never throws: malformed output becomes `status: 'error'`. */
export function parseHelperOutput(stdout: string): HelperResult {
  const text = stdout.trim();
  if (text === '') return { status: 'error', message: 'helper printed nothing', events: [] };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { status: 'error', message: 'helper output is not JSON', events: [] };
  }
  if (!isRecord(json))
    return { status: 'error', message: 'helper output is not an object', events: [] };
  const status = json['status'];
  if (status !== 'ok' && status !== 'denied' && status !== 'restricted' && status !== 'error') {
    return { status: 'error', message: 'helper output has no valid status', events: [] };
  }
  const message = optStr(json['message']);
  const raw = json['events'];
  const events = Array.isArray(raw)
    ? raw.map(parseEvent).filter((e): e is RawEvent => e !== undefined)
    : [];
  if (status === 'ok' && !Array.isArray(raw)) {
    return { status: 'error', message: 'helper output has no events array', events: [] };
  }
  return { status, ...(message !== undefined ? { message } : {}), events };
}

export type ExecFn = (cmd: readonly string[], opts?: ExecOptions) => Promise<ExecResult>;

export interface HelperPaths {
  readonly source: string;
  readonly plist: string;
}
export function defaultHelperPaths(): HelperPaths {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'macos', 'helper');
  return { source: join(dir, 'streamy-events.swift'), plist: join(dir, 'streamy-events.plist') };
}

export const SWIFTC = '/usr/bin/swiftc';

export interface HelperOptions {
  /** Directory the compiled binary lives in (created on demand). */
  readonly cacheDir: string;
  readonly exec: ExecFn;
  readonly paths?: HelperPaths;
  readonly swiftc?: string;
  readonly compileTimeoutMs?: number;
  readonly runTimeoutMs?: number;
}

export interface QueryWindow {
  readonly from: Date;
  readonly to: Date;
  readonly calendars?: readonly string[] | undefined;
}

/** Compiles `streamy-events.swift` once per source hash and runs it. */
export class EventHelper {
  private building: Promise<string> | undefined;
  private readonly paths: HelperPaths;

  constructor(private readonly opts: HelperOptions) {
    this.paths = opts.paths ?? defaultHelperPaths();
  }

  /** Path of the compiled binary, compiling it when this source version was not built yet. */
  binary(): Promise<string> {
    this.building ??= this.build().catch((e: unknown) => {
      this.building = undefined;
      throw e;
    });
    return this.building;
  }

  private async build(): Promise<string> {
    let source: Buffer;
    let plist: Buffer;
    try {
      source = readFileSync(this.paths.source);
      plist = readFileSync(this.paths.plist);
    } catch {
      throw new Error(`calendar helper source not found: ${this.paths.source}`);
    }
    const hash = createHash('sha256').update(source).update(plist).digest('hex').slice(0, 12);
    const out = join(this.opts.cacheDir, `streamy-events-${hash}`);
    if (existsSync(out)) return out;
    mkdirSync(this.opts.cacheDir, { recursive: true });
    const r = await this.opts.exec(
      [
        this.opts.swiftc ?? SWIFTC,
        '-O',
        '-o',
        out,
        this.paths.source,
        '-Xlinker',
        '-sectcreate',
        '-Xlinker',
        '__TEXT',
        '-Xlinker',
        '__info_plist',
        '-Xlinker',
        this.paths.plist,
      ],
      { timeoutMs: this.opts.compileTimeoutMs ?? 180_000 },
    );
    if (r.code === 127) throw new Error('swiftc not found: install the Xcode command line tools');
    if (r.code !== 0 || r.timedOut) {
      const why = r.timedOut ? 'timed out' : (lastLine(r.stderr) ?? `exit ${r.code}`);
      throw new Error(`could not compile the calendar helper: ${why}`);
    }
    return out;
  }

  async query(w: QueryWindow): Promise<HelperResult> {
    let bin: string;
    try {
      bin = await this.binary();
    } catch (e) {
      return { status: 'error', message: e instanceof Error ? e.message : String(e), events: [] };
    }
    const args = [bin, '--from', w.from.toISOString(), '--to', w.to.toISOString()];
    if (w.calendars && w.calendars.length > 0) args.push('--calendars', w.calendars.join(','));
    const r = await this.opts.exec(args, { timeoutMs: this.opts.runTimeoutMs ?? 30_000 });
    if (r.timedOut) return { status: 'error', message: 'calendar helper timed out', events: [] };
    const parsed = parseHelperOutput(r.stdout);
    if (parsed.status === 'error' && r.code !== 0) {
      const why = lastLine(r.stderr) ?? `exit ${r.code}`;
      return { status: 'error', message: `calendar helper failed: ${why}`, events: [] };
    }
    return parsed;
  }
}

function lastLine(s: string): string | undefined {
  const lines = s.trim().split('\n');
  const l = lines[lines.length - 1]?.trim();
  return l ? l.slice(0, 160) : undefined;
}
