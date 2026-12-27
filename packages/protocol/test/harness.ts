// Two link endpoints on a memory duplex pair with a virtual clock (no real timers).
import { LinkEndpoint, memoryDuplexPair } from '../src/index.js';
import type { FaultOptions, LinkConfig, LinkHandlers, MemoryDuplex } from '../src/index.js';

export interface Pair {
  host: LinkEndpoint;
  device: LinkEndpoint;
  hostDuplex: MemoryDuplex;
  deviceDuplex: MemoryDuplex;
  now: number;
  /** Run the virtual clock until `cond()` holds. Throws if `maxMs` of virtual time pass first. */
  run(cond: () => boolean, maxMs: number): Promise<void>;
}

export interface PairOptions {
  host?: Partial<LinkConfig>;
  device?: Partial<LinkConfig>;
  fault?: FaultOptions;
  hostHandlers?: LinkHandlers;
  deviceHandlers?: LinkHandlers;
}

export async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

export function makePair(o: PairOptions = {}): Pair {
  const [a, b] = memoryDuplexPair(o.fault);
  const host = new LinkEndpoint(
    { role: 'host', window: 4, maxBaud: 115200, badBauds: [], nonce: 0xcafef00d, ...o.host },
    a,
    o.hostHandlers,
  );
  const device = new LinkEndpoint(
    {
      role: 'device',
      window: 2,
      maxBaud: 2000000,
      badBauds: [],
      nonce: 1,
      bootId: 0x1a2b3c4d,
      fwVer: 1,
      resetReason: 1,
      ...o.device,
    },
    b,
    o.deviceHandlers,
  );
  const pair: Pair = {
    host,
    device,
    hostDuplex: a,
    deviceDuplex: b,
    now: 0,
    async run(cond, maxMs) {
      const end = pair.now + maxMs;
      let stuck = 0;
      for (;;) {
        await settle();
        if (cond()) return;
        const next = Math.min(host.nextWakeMs(), device.nextWakeMs());
        if (!Number.isFinite(next)) throw new Error('link idle before the condition held');
        if (next <= pair.now) {
          stuck += 1;
          if (stuck > 2000) throw new Error(`clock stuck at ${pair.now}`);
        } else stuck = 0;
        pair.now = Math.max(pair.now, next);
        if (pair.now > end) throw new Error(`condition not met within ${maxMs} ms`);
        host.advanceTo(pair.now);
        await settle();
        device.advanceTo(pair.now);
      }
    },
  };
  host.open(0);
  device.open(0);
  return pair;
}
