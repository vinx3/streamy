// ByteDuplex and an in-memory pair with deterministic fault injection (architecture.md 4.2, 7.2).
// No Node APIs: delivery is synchronous and driven by `write`, never by a timer.
// Structurally identical to `Disposable` in @streamy/types (kept local so this package builds alone).
interface Disposable {
  dispose(): void;
}

export interface ByteDuplex {
  write(data: Uint8Array): void;
  onData(cb: (data: Uint8Array) => void): Disposable;
  setBaud(baud: number): Promise<void>;
  setModem(lines: { rts: boolean; dtr: boolean }): Promise<void>;
  close(): Promise<void>;
}

/**
 * Fault rates (0..1). `flipRate` is per byte (one bit flipped). `dropRate` and `dupRate` are per
 * write call, which is one whole frame for a link endpoint: the chunk vanishes or arrives twice.
 * `byteDropRate` and `byteDupRate` are the per-byte variants (a lost delimiter merges two frames).
 * `baudLimit`: while either end runs above it, or the two ends disagree on the baud, everything
 * delivered is garbage. `seed` makes a run reproducible.
 */
export interface FaultOptions {
  flipRate?: number;
  dropRate?: number;
  dupRate?: number;
  byteDropRate?: number;
  byteDupRate?: number;
  baudLimit?: number;
  seed?: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface End {
  baud: number;
  closed: boolean;
  readonly listeners: Set<(data: Uint8Array) => void>;
  modem: { rts: boolean; dtr: boolean };
}

export interface MemoryDuplex extends ByteDuplex {
  /** Current baud of this end (what `setBaud` last set). */
  readonly baud: number;
  /** Replace the fault rates mid-run (the pair shares one set of rates). */
  setFaults(opts: FaultOptions): void;
  /** Last modem lines written with `setModem`. */
  readonly modem: { readonly rts: boolean; readonly dtr: boolean };
}

export function memoryDuplexPair(opts: FaultOptions = {}): [MemoryDuplex, MemoryDuplex] {
  const rnd = mulberry32(opts.seed ?? 1);
  let flip = 0;
  let drop = 0;
  let dup = 0;
  let byteDrop = 0;
  let byteDup = 0;
  let limit = Infinity;
  const setFaults = (o: FaultOptions): void => {
    flip = o.flipRate ?? 0;
    drop = o.dropRate ?? 0;
    dup = o.dupRate ?? 0;
    byteDrop = o.byteDropRate ?? 0;
    byteDup = o.byteDupRate ?? 0;
    limit = o.baudLimit ?? Infinity;
  };
  setFaults(opts);
  const ends: [End, End] = [
    { baud: 115200, closed: false, listeners: new Set(), modem: { rts: true, dtr: true } },
    { baud: 115200, closed: false, listeners: new Set(), modem: { rts: true, dtr: true } },
  ];
  const queue: { to: End; data: Uint8Array }[] = [];
  let draining = false;

  const mangle = (data: Uint8Array): Uint8Array => {
    const garbage = ends[0].baud !== ends[1].baud || ends[0].baud > limit || ends[1].baud > limit;
    const out: number[] = [];
    for (const b of data) {
      if (garbage) {
        if (rnd() < 0.9) out.push(Math.floor(rnd() * 256));
        continue;
      }
      if (byteDrop > 0 && rnd() < byteDrop) continue;
      const v = rnd() < flip ? b ^ (1 << Math.floor(rnd() * 8)) : b;
      out.push(v);
      if (byteDup > 0 && rnd() < byteDup) out.push(v);
    }
    return Uint8Array.from(out);
  };

  const pump = (): void => {
    if (draining) return;
    draining = true;
    try {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        if (item.to.closed || item.data.length === 0) continue;
        for (const cb of Array.from(item.to.listeners)) cb(item.data);
      }
    } finally {
      draining = false;
    }
  };

  const make = (me: End, peer: End): MemoryDuplex => ({
    get baud() {
      return me.baud;
    },
    get modem() {
      return me.modem;
    },
    setFaults,
    write(data: Uint8Array): void {
      if (me.closed) return;
      if (drop > 0 && rnd() < drop) return;
      const copy = mangle(data);
      queue.push({ to: peer, data: copy });
      if (dup > 0 && rnd() < dup) queue.push({ to: peer, data: copy });
      pump();
    },
    onData(cb: (data: Uint8Array) => void): Disposable {
      me.listeners.add(cb);
      return { dispose: () => void me.listeners.delete(cb) };
    },
    setBaud(baud: number): Promise<void> {
      me.baud = baud;
      return Promise.resolve();
    },
    setModem(lines: { rts: boolean; dtr: boolean }): Promise<void> {
      me.modem = { ...lines };
      return Promise.resolve();
    },
    close(): Promise<void> {
      me.closed = true;
      me.listeners.clear();
      return Promise.resolve();
    },
  });

  return [make(ends[0], ends[1]), make(ends[1], ends[0])];
}
