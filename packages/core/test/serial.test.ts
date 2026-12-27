// Spec 1.2: the port opens at 115200 with hupcl off, and the modem lines are only ever written
// together, in one call, after the open completed.
import { describe, expect, it } from '@jest/globals';
import { EndpointLink } from '../src/link/endpoint-link.js';
import { openSerialDuplex, pickPort } from '../src/link/serial.js';
import type { PortLike, PortOpenOptions } from '../src/link/serial.js';
import type { LinkHandlers } from '../src/link/types.js';

class SpyPort implements PortLike {
  isOpen = false;
  readonly log: string[] = [];
  readonly sets: { rts?: boolean; dtr?: boolean }[] = [];
  constructor(readonly opts: PortOpenOptions) {}
  open(cb: (err: Error | null) => void): void {
    this.log.push('open');
    this.isOpen = true;
    cb(null);
  }
  write(): boolean {
    return true;
  }
  update(_o: { baudRate: number }, cb: (err: Error | null) => void): void {
    cb(null);
  }
  set(lines: { rts?: boolean; dtr?: boolean }, cb: (err: Error | null) => void): void {
    this.log.push(this.isOpen ? 'set' : 'set-before-open');
    this.sets.push({ ...lines });
    cb(null);
  }
  close(cb: (err: Error | null) => void): void {
    this.isOpen = false;
    cb(null);
  }
  on(): unknown {
    return this;
  }
}

const noop: LinkHandlers = {
  up: () => undefined,
  down: () => undefined,
  message: () => undefined,
  delivered: () => undefined,
  drained: () => undefined,
  text: () => undefined,
  deviceLog: () => undefined,
  badBaud: () => undefined,
  portState: () => undefined,
};

describe('serial port open (spec 1.2)', () => {
  it('opens 8N1 at 115200, no flow control, hupcl off, locked', async () => {
    let port: SpyPort | undefined;
    await openSerialDuplex('/dev/cu.test', (o) => (port = new SpyPort(o)));
    expect(port?.opts).toMatchObject({
      path: '/dev/cu.test',
      baudRate: 115200,
      dataBits: 8,
      parity: 'none',
      stopBits: 1,
      rtscts: false,
      hupcl: false,
      lock: true,
      autoOpen: false,
    });
  });

  it('clears DTR and RTS in one call after the open, never one line at a time', async () => {
    let port: SpyPort | undefined;
    const duplex = await openSerialDuplex('/dev/cu.test', (o) => (port = new SpyPort(o)));
    const link = new EndpointLink(
      duplex,
      { role: 'host', window: 1, maxBaud: 115200, badBauds: [], nonce: 1 },
      noop,
    );
    link.start();
    await new Promise((r) => setTimeout(r, 30));
    await link.stop(false);
    const p = port as SpyPort;
    expect(p.log[0]).toBe('open');
    expect(p.log).not.toContain('set-before-open');
    expect(p.sets.length).toBeGreaterThanOrEqual(1);
    for (const s of p.sets) {
      expect(Object.keys(s).sort()).toEqual(['dtr', 'rts']);
    }
    expect(p.sets[0]).toEqual({ dtr: false, rts: false });
  });

  it('picks the CH340 call-out device for auto', () => {
    expect(
      pickPort('auto', [
        { path: '/dev/tty.Bluetooth' },
        { path: '/dev/tty.usbserial-110', vendorId: '1a86', productId: '7523' },
      ]),
    ).toBe('/dev/cu.usbserial-110');
    expect(pickPort('/dev/cu.x', [])).toBe('/dev/cu.x');
    expect(pickPort('auto', [])).toBeUndefined();
  });
});
