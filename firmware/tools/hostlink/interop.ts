// Interop test: the TS host reducer (packages/protocol) against the C device link (sy_link) built
// as firmware/host_test/build/linksim, over pipes in real time, with byte loss injected on the
// device-to-host direction (bringup.md 8.2: that direction drops bytes at every rate).
//
//   tsx interop.ts <path-to-linksim> [d2hByteDropRate] [h2dFlipRate]
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';

import { LinkEndpoint, crc32 } from '../../../packages/protocol/src/index.js';
import type { ByteDuplex } from '../../../packages/protocol/src/index.js';
import { Pacer, nowMs, until } from './clock.js';

const [, , simPath = '../../host_test/build/linksim', dropArg = '0.0002', flipArg = '0.00001'] =
  process.argv;
const d2hDrop = Number(dropArg);
const h2dFlip = Number(flipArg);

const child = spawn(simPath, ['500000'], { stdio: ['pipe', 'pipe', 'pipe'] });
child.stderr.on('data', (b: Buffer) => process.stderr.write(b));

let dropped = 0;
let flipped = 0;
const duplex: ByteDuplex = {
  write(data: Uint8Array): void {
    const out = Buffer.from(data);
    for (let i = 0; i < out.length; i += 1) {
      if (Math.random() < h2dFlip) {
        out[i] = (out[i] as number) ^ (1 << Math.floor(Math.random() * 8));
        flipped += 1;
      }
    }
    child.stdin.write(out);
  },
  onData(cb: (data: Uint8Array) => void) {
    const fn = (b: Buffer): void => {
      const keep: number[] = [];
      for (const byte of b) {
        if (Math.random() < d2hDrop) dropped += 1;
        else keep.push(byte);
      }
      cb(Uint8Array.from(keep));
      pacer.kick();
    };
    child.stdout.on('data', fn);
    return { dispose: () => child.stdout.off('data', fn) };
  },
  setBaud: () => Promise.resolve(),
  setModem: () => Promise.resolve(),
  close: () => Promise.resolve(),
};

const echoes: Uint8Array[] = [];
let up = false;
let ups = 0;
const ep = new LinkEndpoint(
  { role: 'host', window: 1, maxBaud: 500000, badBauds: [], nonce: 0x12345678 },
  duplex,
  {
    onUp: (o) => {
      up = true;
      ups += 1;
      console.log(`up baud=${o.baud} bootId=${o.bootId.toString(16)}`);
    },
    onDown: (o) => {
      up = false;
      console.log(`down ${o.reason}`);
    },
    onMessage: (d) => echoes.push(d),
    onText: (t) => console.log(`text: ${t}`),
  },
);
const pacer = new Pacer(ep);

async function main(): Promise<void> {
  ep.open(nowMs());
  pacer.kick();
  await until(() => up, 15000, 'link up');
  const t0 = nowMs();
  const sent: Uint8Array[] = [];
  let id = 1;
  const total = 300;
  for (let i = 0; i < total; i += 1) {
    const len = 1 + Math.floor(Math.random() * 3000);
    const m = new Uint8Array(randomBytes(len));
    m[0] = 0x41; // never "?bulk"
    sent.push(m);
    ep.send(id, 'control', m);
    id += 1;
    pacer.kick();
    await until(() => echoes.length >= sent.length - 4, 20000, `echo ${i}`);
  }
  await until(() => echoes.length >= total, 30000, 'all echoes');
  let bad = 0;
  for (let i = 0; i < total; i += 1) {
    const a = sent[i] as Uint8Array;
    const b = echoes[i] as Uint8Array;
    if (a.length !== b.length || !a.every((x, j) => x === b[j])) bad += 1;
  }
  const ctlBytes = sent.reduce((n, m) => n + m.length, 0);
  console.log(
    `control: ${total} messages, ${ctlBytes} bytes each way, ${bad} mismatched, ` +
      `${(nowMs() - t0) / 1000} s`,
  );

  const bulk = new Uint8Array(randomBytes(256 * 1024));
  for (let off = 0; off < bulk.length; off += 16384) {
    ep.send(id, 'bulk', bulk.subarray(off, off + 16384), 1);
    id += 1;
    pacer.kick();
    await until(() => ep.state.internal.bulkBytes < 32768, 20000, 'bulk drain');
  }
  {
    await until(() => ep.state.internal.bulkBytes === 0, 20000, 'bulk acked');
  }
  const q = new TextEncoder().encode('?bulk');
  const before = echoes.length;
  ep.send(id, 'control', q);
  pacer.kick();
  await until(() => echoes.length > before, 20000, 'bulk report');
  const report = new TextDecoder().decode(echoes[before]);
  const want = `bulk ${bulk.length} ${crc32(bulk).toString(16).padStart(8, '0')}`;
  console.log(`bulk: device says "${report}", expected "${want}"`);
  const st = ep.state.stats;
  console.log(
    `stats: rxFrames=${st.rxFrames} crcErrors=${st.crcErrors} retransmits=${st.retransmits} ` +
      `rto=${st.rtoCount} rxDropped=${st.rxDropped} injected d2hDropped=${dropped} ` +
      `h2dFlipped=${flipped} ups=${ups}`,
  );
  const sha = createHash('sha256').update(bulk).digest('hex').slice(0, 16);
  console.log(`bulk sha256 ${sha}`);
  const ok = bad === 0 && report === want && ups === 1;
  console.log(ok ? 'INTEROP PASS' : 'INTEROP FAIL');
  pacer.stop();
  child.kill();
  process.exit(ok ? 0 : 1);
}

main().catch((e: unknown) => {
  console.error(e);
  const s = ep.state.internal;
  console.error(
    `host: phase=${s.phase} inflight=${s.inflight.length} txNext=${s.txNext} ` +
      `rxExpected=${s.rxExpected} peerRwnd=${s.peerRwnd} ctlQ=${s.ctlQ.length} ` +
      `echoes=${echoes.length} rto=${ep.state.stats.rtoCount}`,
  );
  child.kill();
  process.exit(1);
});
