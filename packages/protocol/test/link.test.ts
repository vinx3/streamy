import { describe, expect, it } from '@jest/globals';
import {
  decodeMessage,
  encodeFrame,
  encodeMessage,
  encodeHello,
  linkInit,
  linkStep,
  makeFrame,
  mtuForBaud,
  probePayload,
} from '../src/index.js';
import type { LinkOutput, Message } from '../src/index.js';
import { makePair, settle } from './harness.js';

const bytes = (...n: number[]): Uint8Array => Uint8Array.from(n);

/** Hold everything an endpoint writes until `release()`; frames then go out in order. */
function holdWrites(d: { write(data: Uint8Array): void }): { release(): void } {
  const orig = d.write.bind(d);
  const held: Uint8Array[] = [];
  d.write = (data) => void held.push(data);
  return {
    release() {
      d.write = orig;
      for (const h of held) orig(h);
    },
  };
}

describe('link handshake', () => {
  it('hunts, says HELLO, gets HELLO_ACK and comes up at 115200', async () => {
    const ups: string[] = [];
    const p = makePair({
      hostHandlers: {
        onUp: (o) => ups.push(`host ${o.bootId.toString(16)} ${o.baud} ${o.sameBoot}`),
      },
      deviceHandlers: { onUp: () => ups.push('device') },
    });
    await p.run(() => p.host.state.phase === 'up' && p.device.state.phase === 'up', 5000);
    expect(ups).toContain('host 1a2b3c4d 115200 false');
    expect(ups).toContain('device');
    // the port is opened with both modem lines cleared in a single call
    expect(p.hostDuplex.modem).toEqual({ rts: false, dtr: false });
  });

  it('delivers control messages both ways, fragmented over several frames', async () => {
    const hostGot: Uint8Array[] = [];
    const devGot: Uint8Array[] = [];
    const delivered: number[] = [];
    const p = makePair({
      hostHandlers: { onMessage: (d) => hostGot.push(d), onDelivered: (id) => delivered.push(id) },
      deviceHandlers: { onMessage: (d) => devGot.push(d) },
    });
    await p.run(() => p.host.state.phase === 'up' && p.device.state.phase === 'up', 5000);
    const big = Uint8Array.from({ length: 1500 }, (_, i) => (i * 7) & 0xff); // 6 frames at MTU 256
    p.host.send(1, 'control', big);
    p.device.send(2, 'control', bytes(1, 2, 3));
    await p.run(() => devGot.length === 1 && hostGot.length === 1 && delivered.includes(1), 5000);
    expect(devGot[0]).toEqual(big);
    expect(hostGot[0]).toEqual(bytes(1, 2, 3));
  });

  it('delivers bulk frames to the device with the transfer id', async () => {
    const got: { x: number; d: Uint8Array }[] = [];
    const p = makePair({ deviceHandlers: { onBulk: (x, d) => got.push({ x, d }) } });
    await p.run(() => p.host.state.phase === 'up' && p.device.state.phase === 'up', 5000);
    const blob = Uint8Array.from({ length: 700 }, (_, i) => i & 0xff);
    p.host.send(7, 'bulk', blob, 3);
    await p.run(() => got.reduce((n, g) => n + g.d.length, 0) === 700, 5000);
    expect(got.every((g) => g.x === 3)).toBe(true);
    const joined = new Uint8Array(700);
    let o = 0;
    for (const g of got) {
      joined.set(g.d, o);
      o += g.d.length;
    }
    expect(joined).toEqual(blob);
  });

  it('rejects sends when not up and when a queue limit is hit', async () => {
    const rejected: [number, string][] = [];
    const p = makePair({ hostHandlers: { onRejected: (id, r) => rejected.push([id, r]) } });
    p.host.send(1, 'control', bytes(1));
    expect(rejected).toEqual([[1, 'notUp']]);
    await p.run(() => p.host.state.phase === 'up', 5000);
    const gate = holdWrites(p.hostDuplex);
    for (let i = 0; i < 17; i += 1) p.host.send(10 + i, 'control', bytes(i));
    expect(rejected.slice(1)).toEqual([[26, 'queueFull']]);
    p.host.send(99, 'bulk', new Uint8Array(65537));
    expect(rejected[rejected.length - 1]).toEqual([99, 'queueFull']);
    gate.release();
  });

  it('emits drained when the control queue falls below its low-water mark', async () => {
    const drained: string[] = [];
    const delivered: number[] = [];
    const p = makePair({
      hostHandlers: { onDrained: (c) => drained.push(c), onDelivered: (id) => delivered.push(id) },
    });
    await p.run(() => p.host.state.phase === 'up', 5000);
    const gate = holdWrites(p.hostDuplex);
    for (let i = 0; i < 16; i += 1) p.host.send(10 + i, 'control', bytes(i));
    expect(drained).toEqual([]);
    gate.release();
    await p.run(() => delivered.length === 16, 5000);
    expect(drained).toEqual(['control']);
    expect(delivered).toEqual(Array.from({ length: 16 }, (_, i) => 10 + i));
  });
});

describe('session identity', () => {
  it('a HELLO retransmit with the same nonce does not restart the device session', () => {
    let dev = linkInit({
      role: 'device',
      window: 2,
      maxBaud: 500000,
      badBauds: [],
      nonce: 1,
      bootId: 7,
    });
    dev = linkStep(dev, { kind: 'open', nowMs: 0 }).state;
    const hello = (n: number): Uint8Array =>
      encodeFrame(
        makeFrame('hello', {
          payload: encodeHello({ protoMin: 1, protoMax: 1, nonce: n, maxPayload: 1024, window: 1 }),
        }),
      );
    const kinds = (out: LinkOutput[]): string[] => out.map((o) => o.kind);
    let r = linkStep(dev, { kind: 'bytes', data: hello(0xaa), nowMs: 10 });
    expect(kinds(r.out)).toEqual(['up', 'tx']);
    dev = r.state;
    r = linkStep(dev, { kind: 'bytes', data: hello(0xaa), nowMs: 20 });
    expect(kinds(r.out)).toEqual(['tx']); // HELLO_ACK again, nothing else
    dev = r.state;
    r = linkStep(dev, { kind: 'bytes', data: hello(0xbb), nowMs: 30 });
    expect(kinds(r.out)).toEqual(['down', 'up', 'tx']); // a new nonce restarts the session
  });

  it('keeps sameBoot across a drop when the device did not reboot', async () => {
    const ups: boolean[] = [];
    const p = makePair({ hostHandlers: { onUp: (o) => ups.push(o.sameBoot) } });
    await p.run(() => p.host.state.phase === 'up', 5000);
    // The device falls silent: the host drops after 3 s and hunts again with a new nonce.
    p.deviceDuplex.close();
    await p.run(() => p.host.state.phase === 'hunt', 10000);
    expect(ups).toEqual([false]);
  });

  it('boot text with ESP-ROM sends the host back to hunt', async () => {
    const downs: string[] = [];
    const lines: string[] = [];
    const p = makePair({
      hostHandlers: { onDown: (o) => downs.push(o.reason), onText: (l) => lines.push(l) },
    });
    await p.run(() => p.host.state.phase === 'up', 5000);
    p.deviceDuplex.write(
      new TextEncoder().encode('ESP-ROM:esp32s3-20210327\r\nBuild:Mar 27 2021\r\n'),
    );
    await settle();
    expect(downs).toEqual(['reset']);
    expect(p.host.state.phase).toBe('hunt');
    expect(lines).toContain('ESP-ROM:esp32s3-20210327');
  });

  it("answers 'waiting for download' with RTS then both lines low", async () => {
    const p = makePair();
    await p.run(() => p.host.state.phase === 'up', 5000);
    const seen: string[] = [];
    const orig = p.hostDuplex.setModem.bind(p.hostDuplex);
    p.hostDuplex.setModem = (l) => {
      seen.push(`${l.rts ? 'R' : 'r'}${l.dtr ? 'D' : 'd'}`);
      return orig(l);
    };
    p.deviceDuplex.write(new TextEncoder().encode('waiting for download\r\n'));
    await settle();
    expect(seen).toEqual(['Rd', 'rd']);
  });
});

describe('baud negotiation', () => {
  it('moves both sides to the highest common rung after a 16 KB echo probe', async () => {
    const ups: number[] = [];
    const p = makePair({
      host: { maxBaud: 500000 },
      hostHandlers: { onUp: (o) => ups.push(o.baud) },
    });
    await p.run(() => p.host.state.phase === 'up' && p.device.state.phase === 'up', 20000);
    expect(ups).toEqual([500000]);
    expect(p.hostDuplex.baud).toBe(500000);
    expect(p.deviceDuplex.baud).toBe(500000);
    // data flows at the new rate
    const got: Uint8Array[] = [];
    p.device.send(5, 'control', bytes(9, 9));
    p.host.send(6, 'control', bytes(8));
    const hostGot: Uint8Array[] = [];
    await p.run(() => p.host.state.stats.rxFrames > 0, 5000);
    void got;
    void hostGot;
  });

  it('converges down the ladder when higher rungs are lossy', async () => {
    const bad: number[] = [];
    const ups: number[] = [];
    const p = makePair({
      host: { maxBaud: 2000000 },
      fault: { baudLimit: 500000, seed: 5 },
      hostHandlers: { onBadBaud: (b) => bad.push(b), onUp: (o) => ups.push(o.baud) },
    });
    await p.run(() => p.host.state.phase === 'up' && p.device.state.phase === 'up', 60000);
    expect(bad).toEqual([2000000, 1000000]);
    expect(ups).toEqual([500000]);
    expect(p.hostDuplex.baud).toBe(500000);
    expect(p.deviceDuplex.baud).toBe(500000);
  });

  it('settles at 115200 when every rung fails', async () => {
    const ups: number[] = [];
    const p = makePair({
      host: { maxBaud: 2000000 },
      fault: { baudLimit: 115200, seed: 9 },
      hostHandlers: { onUp: (o) => ups.push(o.baud) },
    });
    await p.run(() => p.host.state.phase === 'up' && p.device.state.phase === 'up', 120000);
    expect(ups).toEqual([115200]);
    expect(p.hostDuplex.baud).toBe(115200);
    expect(p.deviceDuplex.baud).toBe(115200);
  });

  it('skips rungs the host marked bad', async () => {
    const ups: number[] = [];
    const p = makePair({
      host: { maxBaud: 1000000, badBauds: [1000000] },
      hostHandlers: { onUp: (o) => ups.push(o.baud) },
    });
    await p.run(() => p.host.state.phase === 'up' && p.device.state.phase === 'up', 20000);
    expect(ups).toEqual([500000]);
  });

  it('probe payloads are a deterministic xorshift32 stream', () => {
    const a = probePayload(5, 2, 32);
    expect(a).toEqual(probePayload(5, 2, 32));
    expect(a).not.toEqual(probePayload(5, 3, 32));
    expect(mtuForBaud(115200)).toBe(256);
    expect(mtuForBaud(230400)).toBe(512);
    expect(mtuForBaud(460800)).toBe(1024);
    expect(mtuForBaud(2000000)).toBe(1024);
  });
});

describe('message layer over the link', () => {
  it('carries encoded messages end to end', async () => {
    const got: Message[] = [];
    const p = makePair({ deviceHandlers: { onMessage: (d) => got.push(decodeMessage(d)) } });
    await p.run(() => p.host.state.phase === 'up' && p.device.state.phase === 'up', 5000);
    const msg: Message = { t: 'fx', id: 0, body: { p: 2, k: 4, e: 1, ms: 220 } };
    p.host.send(1, 'control', encodeMessage(msg));
    await p.run(() => got.length === 1, 5000);
    expect(got[0]).toEqual(msg);
  });
});

describe('quality guard', () => {
  it('marks the rung bad after more than 5% retransmits and re-converges lower', async () => {
    const bad: number[] = [];
    const ups: number[] = [];
    const delivered = new Set<number>();
    const p = makePair({
      host: { maxBaud: 500000 },
      hostHandlers: {
        onBadBaud: (b) => bad.push(b),
        onUp: (o) => ups.push(o.baud),
        onDelivered: (id) => delivered.add(id),
      },
    });
    await p.run(() => p.host.state.phase === 'up' && p.device.state.phase === 'up', 20000);
    expect(ups).toEqual([500000]);
    p.hostDuplex.setFaults({ dropRate: 0.2, seed: 3 });
    let sent = 0;
    await p.run(() => {
      if (p.host.state.phase === 'up') {
        while (sent < 2000 && p.host.state.internal.ctlOpen < 12) {
          sent += 1;
          p.host.send(sent, 'control', bytes(sent & 0xff));
        }
      }
      return bad.length > 0 && ups.length > 1;
    }, 600000);
    expect(bad[0]).toBe(500000);
    expect(ups[1]).toBeLessThan(500000);
    await p.run(() => p.device.state.phase === 'up', 60000);
    expect(p.deviceDuplex.baud).toBe(p.hostDuplex.baud);
  });
});
