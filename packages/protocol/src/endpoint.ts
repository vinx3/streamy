// A thin driver around the link reducer: feeds a ByteDuplex into `linkStep`, applies the outputs
// in order and reports events through callbacks. It owns no timers: the caller moves time with
// `advanceTo(nowMs)` and asks `nextWakeMs()` when to call it again. Used by tests, the simulator
// and anything else that wants a `LinkState` wired to a byte pipe.
import type { ByteDuplex } from './duplex.js';
import { linkInit, linkNextWakeMs, linkStep } from './link.js';
import type { LinkConfig, LinkInput, LinkOutput, LinkState } from './link.js';

export interface LinkHandlers {
  onUp?(o: Extract<LinkOutput, { kind: 'up' }>): void;
  onDown?(o: Extract<LinkOutput, { kind: 'down' }>): void;
  onMessage?(data: Uint8Array): void;
  onBulk?(xfer: number, data: Uint8Array): void;
  onText?(line: string): void;
  onDeviceLog?(o: Extract<LinkOutput, { kind: 'deviceLog' }>): void;
  onDelivered?(id: number, bytes: number): void;
  onRejected?(id: number, reason: 'queueFull' | 'notUp'): void;
  onDrained?(channel: 'control' | 'bulk'): void;
  onBadBaud?(baud: number): void;
}

export class LinkEndpoint {
  state: LinkState;
  now = 0;
  private readonly pending: LinkOutput[] = [];
  private applying = false;

  constructor(
    config: LinkConfig,
    private readonly duplex: ByteDuplex,
    private readonly handlers: LinkHandlers = {},
  ) {
    this.state = linkInit(config);
    duplex.onData((data) => this.feed({ kind: 'bytes', data, nowMs: this.now }));
  }

  open(nowMs = this.now): void {
    this.now = Math.max(this.now, nowMs);
    this.feed({ kind: 'open', nowMs: this.now });
  }

  /** Move the clock to `nowMs` (never backwards) and run due timers. */
  advanceTo(nowMs: number): void {
    this.now = Math.max(this.now, nowMs);
    this.feed({ kind: 'tick', nowMs: this.now });
  }

  send(id: number, channel: 'control' | 'bulk', data: Uint8Array, xfer?: number): void {
    const input: LinkInput =
      xfer === undefined
        ? { kind: 'send', id, channel, data }
        : { kind: 'send', id, channel, data, xfer };
    this.feed(input);
  }

  rxOverflow(count: number): void {
    this.feed({ kind: 'rxOverflow', count });
  }

  close(): void {
    this.feed({ kind: 'close' });
  }

  nextWakeMs(): number {
    return linkNextWakeMs(this.state);
  }

  private feed(input: LinkInput): void {
    const r = linkStep(this.state, input);
    this.state = r.state;
    this.pending.push(...r.out);
    this.apply();
  }

  private apply(): void {
    if (this.applying) return;
    this.applying = true;
    try {
      for (let o = this.pending.shift(); o !== undefined; o = this.pending.shift()) this.one(o);
    } finally {
      this.applying = false;
    }
  }

  private one(o: LinkOutput): void {
    const h = this.handlers;
    switch (o.kind) {
      case 'tx':
        this.duplex.write(o.data);
        return;
      case 'setBaud':
        void this.duplex
          .setBaud(o.baud)
          .then(() => this.feed({ kind: 'baudApplied', baud: o.baud, nowMs: this.now }));
        return;
      case 'modem':
        void this.duplex
          .setModem({ rts: o.rts, dtr: o.dtr })
          .then(() => this.feed({ kind: 'modemApplied', nowMs: this.now }));
        return;
      case 'up':
        h.onUp?.(o);
        return;
      case 'down':
        h.onDown?.(o);
        return;
      case 'message':
        h.onMessage?.(o.data);
        return;
      case 'bulk':
        h.onBulk?.(o.xfer, o.data);
        return;
      case 'rejected':
        h.onRejected?.(o.id, o.reason);
        return;
      case 'delivered':
        h.onDelivered?.(o.id, o.bytes);
        return;
      case 'drained':
        h.onDrained?.(o.channel);
        return;
      case 'text':
        h.onText?.(o.line);
        return;
      case 'deviceLog':
        h.onDeviceLog?.(o);
        return;
      case 'badBaud':
        h.onBadBaud?.(o.baud);
        return;
    }
  }
}
