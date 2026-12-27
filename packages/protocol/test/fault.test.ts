// Fault injection (architecture.md 7.2): 10,000 messages each way across a memory duplex pair
// with flipRate 1e-3 per byte and dropRate / dupRate 1e-2 per frame, boot text injected
// mid-stream; every message must arrive exactly once and in order.
import { describe, expect, it } from '@jest/globals';
import { decodeMessage, encodeMessage } from '../src/index.js';
import type { FaultOptions, Message } from '../src/index.js';
import { makePair } from './harness.js';

interface Run {
  sentHost: number;
  sentDevice: number;
  gotDevice: number[];
  gotHost: number[];
  hostDowns: number;
  deviceDowns: number;
  retransmits: number;
  crcErrors: number;
  noiseBytes: number;
  lines: number;
}

async function exchange(n: number, fault: FaultOptions, textEvery: number): Promise<Run> {
  const r: Run = {
    sentHost: 0,
    sentDevice: 0,
    gotDevice: [],
    gotHost: [],
    hostDowns: 0,
    deviceDowns: 0,
    retransmits: 0,
    crcErrors: 0,
    noiseBytes: 0,
    lines: 0,
  };
  let hostBlocked = false;
  let devBlocked = false;
  const p = makePair({
    fault,
    hostHandlers: {
      onMessage: (d) => {
        const m = decodeMessage(d);
        if (m.t === 'ev.key') r.gotHost.push(m.body.upMs);
      },
      onDrained: () => (hostBlocked = false),
      onRejected: (_id, reason) => {
        if (reason === 'queueFull') {
          hostBlocked = true;
          r.sentHost -= 1;
        }
      },
      onDown: () => (r.hostDowns += 1),
      onText: () => (r.lines += 1),
    },
    deviceHandlers: {
      onMessage: (d) => {
        const m = decodeMessage(d);
        if (m.t === 'sys.time') r.gotDevice.push(m.body.epochMs);
      },
      onDrained: () => (devBlocked = false),
      onRejected: (_id, reason) => {
        if (reason === 'queueFull') {
          devBlocked = true;
          r.sentDevice -= 1;
        }
      },
      onDown: () => (r.deviceDowns += 1),
    },
  });
  const enc = new TextEncoder();
  const hostMsg = (i: number): Message => ({
    t: 'sys.time',
    id: 0,
    body: { epochMs: i, tzMin: 0 },
  });
  const devMsg = (i: number): Message => ({
    t: 'ev.key',
    id: 0,
    body: { p: 1, k: i % 9, e: 3, ms: 50, upMs: i },
  });

  const pump = (): boolean => {
    if (p.host.state.phase === 'up' && p.device.state.phase === 'up') {
      while (!hostBlocked && r.sentHost < n) {
        const i = r.sentHost;
        r.sentHost += 1;
        p.host.send(i + 1, 'control', encodeMessage(hostMsg(i)));
        if (i % textEvery === 0) p.hostDuplex.write(enc.encode(`host noise ${i}\r\n`));
      }
      while (!devBlocked && r.sentDevice < n) {
        const i = r.sentDevice;
        r.sentDevice += 1;
        p.device.send(i + 1, 'control', encodeMessage(devMsg(i)));
        if (i % textEvery === 0) {
          p.deviceDuplex.write(enc.encode(`I (${i}) boot: some boot text\r\n`));
        }
      }
    }
    return r.gotDevice.length === n && r.gotHost.length === n;
  };
  await p.run(pump, 60 * 60 * 1000);
  const hs = p.host.state.stats;
  const ds = p.device.state.stats;
  r.retransmits = hs.retransmits + ds.retransmits;
  r.crcErrors = hs.crcErrors + ds.crcErrors;
  r.noiseBytes = hs.noiseBytes + ds.noiseBytes;
  return r;
}

const inOrder = (a: readonly number[], n: number): boolean =>
  a.length === n && a.every((v, i) => v === i);

describe('fault injection', () => {
  it('delivers 10,000 messages each way exactly once and in order', async () => {
    const n = 10000;
    const r = await exchange(
      n,
      { flipRate: 1e-3, dropRate: 1e-2, dupRate: 1e-2, seed: 20260101 },
      250,
    );
    expect(inOrder(r.gotDevice, n)).toBe(true);
    expect(inOrder(r.gotHost, n)).toBe(true);
    expect(r.hostDowns).toBe(0);
    expect(r.deviceDowns).toBe(0);
    // the faults were real: frames were lost, retransmitted and rejected by the CRC
    expect(r.retransmits).toBeGreaterThan(100);
    expect(r.crcErrors).toBeGreaterThan(10);
    expect(r.lines).toBeGreaterThan(10);
  }, 120000);

  it('survives per-byte drops and duplicates (delimiters lost, frames merged)', async () => {
    const n = 1500;
    const r = await exchange(
      n,
      { flipRate: 1e-3, byteDropRate: 1e-3, byteDupRate: 1e-3, dropRate: 1e-2, seed: 77 },
      100,
    );
    expect(inOrder(r.gotDevice, n)).toBe(true);
    expect(inOrder(r.gotHost, n)).toBe(true);
  }, 120000);
});
