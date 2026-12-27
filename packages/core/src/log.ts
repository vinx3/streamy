// Structured logging: JSON lines to a file, a short human line to stderr, and a ring buffer that
// the API serves. No dependency: the daemon's log volume is small.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { JsonObject, Logger } from '@streamy/types';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogSource = 'daemon' | 'plugin' | 'device';

export interface LogRecord {
  readonly at: string;
  readonly level: LogLevel;
  readonly source: LogSource;
  readonly tag: string;
  readonly msg: string;
  readonly data?: JsonObject;
}

const RANK: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface LogSinkOptions {
  /** JSON-lines file for daemon and plugin records. */
  readonly file?: string;
  /** JSON-lines file for device records (`streamy logs --device`). */
  readonly deviceFile?: string;
  /** Minimum level printed to stderr. */
  readonly consoleLevel?: LogLevel;
  readonly console?: boolean;
  readonly ring?: number;
}

export class LogSink {
  private readonly records: LogRecord[] = [];
  private readonly listeners = new Set<(r: LogRecord) => void>();

  constructor(private readonly opts: LogSinkOptions = {}) {
    for (const f of [opts.file, opts.deviceFile]) {
      if (f) mkdirSync(dirname(f), { recursive: true });
    }
  }

  write(r: LogRecord): void {
    this.records.push(r);
    const cap = this.opts.ring ?? 2000;
    if (this.records.length > cap) this.records.splice(0, this.records.length - cap);
    const file = r.source === 'device' ? this.opts.deviceFile : this.opts.file;
    if (file) {
      try {
        appendFileSync(file, `${JSON.stringify(r)}\n`);
      } catch {
        // a full disk must not take the daemon down
      }
    }
    if (this.opts.console !== false && RANK[r.level] >= RANK[this.opts.consoleLevel ?? 'info']) {
      const extra = r.data && Object.keys(r.data).length > 0 ? ` ${JSON.stringify(r.data)}` : '';
      process.stderr.write(`${localTime(r.at)} ${r.level.padEnd(5)} ${r.tag}: ${r.msg}${extra}\n`);
    }
    for (const l of this.listeners) l(r);
  }

  recent(filter?: (r: LogRecord) => boolean): readonly LogRecord[] {
    return filter ? this.records.filter(filter) : [...this.records];
  }

  onRecord(cb: (r: LogRecord) => void): () => void {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }

  logger(tag: string, source: LogSource = 'daemon'): Logger {
    const emit =
      (level: LogLevel) =>
      (msg: string, data?: JsonObject): void =>
        this.write({
          at: new Date().toISOString(),
          level,
          source,
          tag,
          msg,
          ...(data ? { data } : {}),
        });
    return { debug: emit('debug'), info: emit('info'), warn: emit('warn'), error: emit('error') };
  }
}

const localTime = (iso: string): string => {
  const d = new Date(iso);
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
};

export const describeError = (e: unknown): string => (e instanceof Error ? e.message : String(e));
