// Daemon-side proxy of the link process (fork + IPC with structured-clone serialization, so
// Uint8Array payloads cross without copying through JSON). Same contract as an in-process link.
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { LinkStats } from '@streamy/protocol';
import { EMPTY_STATS } from './types.js';
import type { DeviceLink, LinkHandlers, OpenLinkOptions } from './types.js';
import type { FromWorker, ToWorker, WorkerData } from './wire.js';

export class ChildLink implements DeviceLink {
  private readonly child: ChildProcess;
  private readonly results = new Map<number, (ok: boolean) => void>();
  private last: LinkStats = EMPTY_STATS;
  private closing: Promise<void> | undefined;
  private exited = false;

  constructor(opts: OpenLinkOptions, h: LinkHandlers, onFatal: (error: string) => void) {
    const file = fileURLToPath(new URL('./process.ts', import.meta.url));
    const data: WorkerData = { opts: { ...opts, watchdog: true } };
    // execArgv carries the parent's `--import tsx`, so the child runs the TypeScript directly.
    this.child = fork(file, [], {
      serialization: 'advanced',
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      env: { ...process.env, STREAMY_LINK_OPTS: JSON.stringify(data) },
    });
    this.child.on('message', (m: FromWorker) => {
      switch (m.type) {
        case 'up':
          h.up({ bootId: m.bootId, baud: m.baud, sameBoot: m.sameBoot });
          return;
        case 'down':
          h.down(m.reason);
          return;
        case 'message':
          h.message(m.data);
          return;
        case 'sendResult': {
          const r = this.results.get(m.id);
          this.results.delete(m.id);
          r?.(m.ok);
          return;
        }
        case 'delivered':
          h.delivered(m.id, m.bytes);
          return;
        case 'drained':
          h.drained(m.channel);
          return;
        case 'text':
          h.text(m.line);
          return;
        case 'deviceLog':
          h.deviceLog(m.level, m.tag, m.text);
          return;
        case 'badBaud':
          h.badBaud(m.baud);
          return;
        case 'stats':
          this.last = m.stats;
          return;
        case 'port':
          h.portState(m.open, m.path, m.error);
          return;
        case 'closed':
          return;
        case 'fatal':
          onFatal(m.error);
          return;
      }
    });
    this.child.on('exit', (code, signal) => {
      this.exited = true;
      for (const r of this.results.values()) r(false);
      this.results.clear();
      if (!this.closing) {
        h.down('closed');
        onFatal(`link process exited (${signal ?? code ?? '?'})`);
      }
    });
  }

  private post(m: ToWorker): void {
    if (!this.exited && this.child.connected) this.child.send(m);
  }

  send(id: number, channel: 'control' | 'bulk', data: Uint8Array, xfer?: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(false);
    return new Promise((resolve) => {
      this.results.set(id, resolve);
      this.post({ type: 'send', id, channel, data, ...(xfer !== undefined ? { xfer } : {}) });
    });
  }

  beat(): void {
    this.post({ type: 'beat' });
  }

  stats(): LinkStats {
    return this.last;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = new Promise<void>((resolve) => {
      if (this.exited) {
        resolve();
        return;
      }
      const t = setTimeout(() => {
        this.child.kill('SIGKILL');
        resolve();
      }, 2000);
      this.child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
      this.post({ type: 'close' });
    });
    return this.closing;
  }
}
