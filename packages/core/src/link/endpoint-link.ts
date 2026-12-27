// The link reducer driven in real time over a byte pipe, plus the serial port lifecycle
// (CLOSED -> poll every 1 s -> open -> HUNT, spec 1.2). This module is what runs inside the link
// worker; tests and `streamy link-test` run it in-process.
import { performance } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';
import { LinkEndpoint, encodeMessage } from '@streamy/protocol';
import type { ByteDuplex, LinkConfig, LinkStats } from '@streamy/protocol';
import { openSerialDuplex, pickPort } from './serial.js';
import type { PortFactory, PortInfo, SerialDuplex } from './serial.js';
import { EMPTY_STATS } from './types.js';
import type { DeviceLink, LinkHandlers, OpenLinkOptions } from './types.js';

export const monoMs = (): number => Math.floor(performance.now());

const BEAT_TIMEOUT_MS = 2000;
const WATCHDOG_ID_BASE = 0x7ff00000;

export interface EndpointLinkOptions {
  readonly watchdog?: boolean;
  readonly now?: () => number;
}

/** One `LinkEndpoint` on one open byte pipe. */
export class EndpointLink implements DeviceLink {
  readonly ep: LinkEndpoint;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private rejected = new Set<number>();
  private lastBeat: number;
  private busyReported = false;
  private watchdogId = WATCHDOG_ID_BASE;
  private isUp = false;
  private readonly now: () => number;

  constructor(
    duplex: ByteDuplex,
    config: LinkConfig,
    private readonly h: LinkHandlers,
    private readonly opts: EndpointLinkOptions = {},
  ) {
    this.now = opts.now ?? monoMs;
    this.lastBeat = this.now();
    // Every received chunk moves the reducer clock first, then re-arms the timer.
    const timed: ByteDuplex = {
      write: (d) => duplex.write(d),
      onData: (cb) =>
        duplex.onData((d) => {
          this.ep.now = Math.max(this.ep.now, this.now());
          cb(d);
          this.kick();
        }),
      setBaud: (b) => duplex.setBaud(b),
      setModem: (l) => duplex.setModem(l),
      close: () => duplex.close(),
    };
    this.ep = new LinkEndpoint(config, timed, {
      onUp: (o) => {
        this.isUp = true;
        this.busyReported = false;
        h.up({ bootId: o.bootId, baud: o.baud, sameBoot: o.sameBoot });
      },
      onDown: (o) => {
        this.isUp = false;
        h.down(o.reason);
      },
      onMessage: (d) => h.message(d),
      onDelivered: (id, bytes) => h.delivered(id, bytes),
      onDrained: (c) => h.drained(c),
      onRejected: (id) => void this.rejected.add(id),
      onText: (t) => h.text(t),
      onDeviceLog: (o) => h.deviceLog(o.level, o.tag, o.text),
      onBadBaud: (b) => h.badBaud(b),
    });
  }

  start(): void {
    this.ep.open(this.now());
    this.kick();
  }

  private kick(): void {
    if (this.stopped) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.ep.advanceTo(this.now());
    this.watchdog();
    const wake = this.ep.nextWakeMs();
    const delay = Number.isFinite(wake) ? Math.max(1, Math.min(50, wake - this.now())) : 50;
    this.timer = setTimeout(() => this.kick(), delay);
  }

  private watchdog(): void {
    if (!this.opts.watchdog || !this.isUp) return;
    const late = this.now() - this.lastBeat > BEAT_TIMEOUT_MS;
    if (late && !this.busyReported) {
      this.busyReported = true;
      this.hostState(2);
    }
  }

  private hostState(e: number): void {
    const data = encodeMessage({ t: 'sys.host', id: 0, body: { e } });
    this.watchdogId = this.watchdogId >= 0x7fffffff ? WATCHDOG_ID_BASE : this.watchdogId + 1;
    this.ep.send(this.watchdogId, 'control', data);
  }

  send(id: number, channel: 'control' | 'bulk', data: Uint8Array, xfer?: number): Promise<boolean> {
    this.rejected.delete(id);
    this.ep.send(id, channel, data, xfer);
    const ok = !this.rejected.delete(id);
    this.kick();
    return Promise.resolve(ok);
  }

  beat(): void {
    this.lastBeat = this.now();
    if (this.busyReported) {
      this.busyReported = false;
      if (this.isUp) this.hostState(1);
      this.kick();
    }
  }

  stats(): LinkStats {
    return { ...this.ep.state.stats };
  }

  get up(): boolean {
    return this.isUp;
  }

  /** Stop the timers; `polite` first lets the reducer send its RESET. */
  async stop(polite: boolean): Promise<void> {
    if (this.stopped) return;
    if (polite) {
      this.ep.close();
      await new Promise((r) => setTimeout(r, 60));
    }
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
  }

  async close(): Promise<void> {
    await this.stop(true);
  }
}

export interface SerialLinkDeps {
  readonly factory: PortFactory;
  readonly list: () => Promise<PortInfo[]>;
}

/**
 * The serial port lifecycle around an EndpointLink: find the port (path or VID), open it, run the
 * link; when the port goes away, poll every 1 s and start again with a new nonce.
 */
export class SerialLink implements DeviceLink {
  private current: EndpointLink | undefined;
  private duplex: SerialDuplex | undefined;
  private stopped = false;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private lastStats: LinkStats = EMPTY_STATS;
  private lastBaud: number | undefined;
  private readonly badBauds: number[];
  private reportedMissing = false;

  constructor(
    private readonly opts: OpenLinkOptions,
    private readonly deps: SerialLinkDeps,
    private readonly h: LinkHandlers,
  ) {
    this.lastBaud = opts.lastBaud;
    this.badBauds = [...opts.badBauds];
  }

  start(): void {
    void this.attempt();
  }

  private schedule(): void {
    if (this.stopped) return;
    this.retry = setTimeout(() => void this.attempt(), 1000);
  }

  private async attempt(): Promise<void> {
    if (this.stopped) return;
    let path: string | undefined;
    try {
      path = pickPort(this.opts.port, this.opts.port === 'auto' ? await this.deps.list() : []);
    } catch {
      path = undefined;
    }
    if (!path) {
      if (!this.reportedMissing) this.h.portState(false, undefined, 'no CH340 port found');
      this.reportedMissing = true;
      this.schedule();
      return;
    }
    let duplex: SerialDuplex;
    try {
      duplex = await openSerialDuplex(path, this.deps.factory);
    } catch (e) {
      if (!this.reportedMissing) {
        this.h.portState(false, path, e instanceof Error ? e.message : String(e));
      }
      this.reportedMissing = true;
      this.schedule();
      return;
    }
    if (this.stopped) {
      await duplex.close();
      return;
    }
    this.reportedMissing = false;
    this.duplex = duplex;
    const handlers: LinkHandlers = {
      ...this.h,
      up: (u) => {
        this.lastBaud = u.baud;
        this.h.up(u);
      },
      badBaud: (b) => {
        if (!this.badBauds.includes(b)) this.badBauds.push(b);
        this.h.badBaud(b);
      },
    };
    const link = new EndpointLink(
      duplex,
      {
        role: 'host',
        window: this.opts.window,
        maxBaud: this.opts.maxBaud,
        ...(this.lastBaud !== undefined ? { lastBaud: this.lastBaud } : {}),
        badBauds: this.badBauds,
        nonce: randomBytes(4).readUInt32LE(0),
      },
      handlers,
      { watchdog: this.opts.watchdog ?? false },
    );
    this.current = link;
    duplex.onClose((err) => {
      if (this.current !== link) return;
      this.lastStats = link.stats();
      void link.stop(false);
      this.current = undefined;
      this.duplex = undefined;
      this.h.down('closed');
      this.h.portState(false, path, err?.message ?? 'port closed');
      this.schedule();
    });
    this.h.portState(true, path);
    link.start();
  }

  send(id: number, channel: 'control' | 'bulk', data: Uint8Array, xfer?: number): Promise<boolean> {
    return this.current ? this.current.send(id, channel, data, xfer) : Promise.resolve(false);
  }

  beat(): void {
    this.current?.beat();
  }

  stats(): LinkStats {
    return this.current ? this.current.stats() : this.lastStats;
  }

  async close(): Promise<void> {
    this.stopped = true;
    if (this.retry !== undefined) clearTimeout(this.retry);
    const link = this.current;
    const duplex = this.duplex;
    this.current = undefined;
    this.duplex = undefined;
    if (link) await link.stop(true);
    if (duplex) await duplex.close();
  }
}
