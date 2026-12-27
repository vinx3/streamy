// Layer 2: the link endpoint as a pure reducer (architecture.md 1.1 to 1.5, 1.2 states).
// No I/O, no timers and no clock inside: time only enters through the `nowMs` of an input, and
// `linkNextWakeMs` says when the next `tick` is needed. `linkStep` never mutates its argument.
//
// Output contract for the I/O layer: apply outputs strictly in order. A `setBaud` that follows
// `tx` bytes must wait until those bytes have left the UART (`uart_wait_tx_done`) and then flush
// the RX buffer; report it back as `baudApplied`. A `modem` output holds the lines for `holdMs`
// and is reported back as `modemApplied`.
import {
  baudMaskFor,
  decodeAnnounce,
  decodeHello,
  decodeHelloAck,
  decodeLog,
  decodeU32,
} from './payloads.js';
import { encodeAnnounce, encodeHello, encodeHelloAck, encodeReset, encodeU32 } from './payloads.js';
import { encodeFrame, makeFrame, mtuForBaud, splitStep, wireBytes } from './frame.js';
import type { Frame, FrameType } from './frame.js';
import { BAUD_LADDER } from './schema.js';

export type LinkRole = 'host' | 'device';

export interface LinkConfig {
  readonly role: LinkRole;
  readonly window: number;
  readonly maxBaud: number;
  readonly lastBaud?: number;
  readonly badBauds: readonly number[];
  readonly nonce: number;
  readonly bootId?: number; // device role
  /** Receive window advertised in every frame (default 4 for the host, 8 for the device). */
  readonly rwnd?: number;
  /** Device role: ANNOUNCE fields. */
  readonly fwVer?: number;
  readonly resetReason?: number;
  readonly flags?: number;
}

export type LinkInput =
  | { readonly kind: 'open'; readonly nowMs: number }
  | { readonly kind: 'bytes'; readonly data: Uint8Array; readonly nowMs: number }
  | { readonly kind: 'tick'; readonly nowMs: number }
  | {
      readonly kind: 'send';
      readonly id: number;
      readonly channel: 'control' | 'bulk';
      readonly data: Uint8Array;
      readonly xfer?: number;
    }
  | { readonly kind: 'baudApplied'; readonly baud: number; readonly nowMs: number }
  | { readonly kind: 'modemApplied'; readonly nowMs: number }
  | { readonly kind: 'rxOverflow'; readonly count: number }
  | { readonly kind: 'close' };

export type LinkOutput =
  | { readonly kind: 'tx'; readonly data: Uint8Array }
  | { readonly kind: 'setBaud'; readonly baud: number }
  | {
      readonly kind: 'modem';
      readonly rts: boolean;
      readonly dtr: boolean;
      readonly holdMs: number;
    }
  | {
      readonly kind: 'up';
      readonly bootId: number;
      readonly baud: number;
      readonly sameBoot: boolean;
    }
  | {
      readonly kind: 'down';
      readonly reason: 'timeout' | 'reset' | 'rto' | 'closed' | 'version';
    }
  | { readonly kind: 'message'; readonly data: Uint8Array }
  | { readonly kind: 'bulk'; readonly xfer: number; readonly data: Uint8Array }
  | {
      readonly kind: 'rejected';
      readonly id: number;
      readonly reason: 'queueFull' | 'notUp';
    }
  | { readonly kind: 'delivered'; readonly id: number; readonly bytes: number }
  | { readonly kind: 'drained'; readonly channel: 'control' | 'bulk' }
  | { readonly kind: 'text'; readonly line: string }
  | {
      readonly kind: 'deviceLog';
      readonly level: number;
      readonly tag: string;
      readonly text: string;
    }
  /** Addition to 4.2: the host must persist this rung as bad for this port (`state/link.json`). */
  | { readonly kind: 'badBaud'; readonly baud: number };

export interface LinkStats {
  rxFrames: number;
  crcErrors: number;
  noiseBytes: number;
  retransmits: number;
  rtoCount: number;
  baud: number;
  goodputBps: number;
  /** Addition to 4.2: DATA frames dropped as out of order, duplicate or unexpected. */
  rxDropped: number;
}

export type LinkPhase = 'closed' | 'hunt' | 'negotiate' | 'up' | 'announce';

export interface LinkState {
  readonly phase: LinkPhase;
  readonly stats: LinkStats;
  /** Opaque. */
  readonly internal: LinkInternal;
}

// ---------------------------------------------------------------------------------------------
// Constants

const BOOT_BAUD = 115200;
const MAX_CONTROL_MESSAGES = 16;
const MAX_BULK_BYTES = 65536;
const CONTROL_LOW_WATER = 4;
const BULK_LOW_WATER = 16384;
const MAX_MESSAGE_BYTES = 32768;
const NAK_MIN_GAP_MS = 20;
const HELLO_PERIOD_MS = 250;
const HUNT_DRAIN_MS = 150;
const HUNT_WINDOW_MS = 8000;
const HUNT_RETRY_MS = 2000;
const HOST_SILENCE_MS = 3000;
const HOST_IDLE_PING_MS = 1000;
const DEVICE_SILENCE_MS = 5000;
const ANNOUNCE_PERIOD_MS = 1000;
const MAX_RTO = 8;
const PROBATION_FIRST_FRAME_MS = 400;
const PROBATION_COMMIT_MS = 3000;
const NEG_SILENCE_MS = 12000;
const BAUD_REQ_RETRY_MS = 450;
const QUALITY_BLOCK = 200;
const QUALITY_MAX_RETX_PCT = 5;
const TEXT_FLUSH_MS = 100;

/** Xorshift32 stream used for baud probe payloads (seeded with nonce + index). */
export function probePayload(nonce: number, index: number, size: number): Uint8Array {
  let x = (nonce + index) >>> 0 || 1;
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

function nextNonce(n: number): number {
  let x = n >>> 0 || 1;
  x ^= x << 13;
  x >>>= 0;
  x ^= x >>> 17;
  x ^= x << 5;
  x >>>= 0;
  return x || 1;
}

// ---------------------------------------------------------------------------------------------
// Internal state

interface TxItem {
  readonly id: number;
  readonly bulk: boolean;
  readonly first: boolean;
  readonly last: boolean;
  readonly payload: Uint8Array;
  readonly dataBytes: number; // bulk bytes this frame accounts for in the bulk queue limit
  readonly total: number; // whole send size, reported by `delivered` on the last frame
}

interface Inflight {
  readonly seq: number;
  readonly item: TxItem;
  readonly sentAt: number;
}

interface Peer {
  readonly bootId: number;
  readonly maxPayload: number;
  readonly window: number;
  readonly baudMask: number;
}

type HuntStage = 'drain' | 'last' | 'base' | 'retry';
interface Hunt {
  stage: HuntStage;
  at: number;
  n: number;
  baseStart: number;
  versionNotified: boolean;
}

type NegStep =
  'req' | 'wait' | 'applying' | 'drain' | 'probe' | 'commit' | 'revert' | 'confirm' | 'quiet';
interface Neg {
  step: NegStep;
  target: number;
  prev: number;
  resume: boolean; // renegotiation inside an UP session: sequence state is kept
  at: number; // deadline of the current step
  tries: number;
  n: number; // pings in the probe
  size: number;
  sent: number;
  ok: number;
  switched: boolean; // the port baud is currently the target
  revertLeft: number;
  confirmRound: number;
}

interface Probation {
  readonly prev: number;
  readonly target: number;
  applied: boolean;
  since: number;
  sawValid: boolean;
}

export interface LinkInternal {
  readonly cfg: LinkConfig;
  phase: LinkPhase;
  nonce: number;
  cycles: number;
  baud: number;
  pendingBaud: number | null;
  modemPending: boolean;
  modemRelease: boolean;
  now: number;
  split: Uint8Array;
  textBuf: string;
  textAt: number;
  textScan: string;
  stats: LinkStats;
  lastBaud: number | undefined;
  lastBootId: number | undefined;
  badBauds: number[];
  peer: Peer | null;
  sessNonce: number | null;
  rxExpected: number;
  txNext: number;
  peerRwnd: number;
  inflight: Inflight[];
  ctlQ: TxItem[];
  bulkQ: TxItem[];
  ctlOpen: number;
  bulkBytes: number;
  reasm: Uint8Array[] | null;
  reasmLen: number;
  lastNakAt: number;
  lastRxAt: number;
  lastTxAt: number;
  rtoRun: number;
  retxAt: number; // time of the last retransmission, used by the quality guard only
  ackDue: boolean;
  dataSent: boolean;
  hunt: Hunt | null;
  neg: Neg | null;
  prob: Probation | null;
  nextAnnounceAt: number;
  gpBytes: number;
  gpStart: number;
  qSent: number;
  qRetx: number;
}

function cloneInternal(s: LinkInternal): LinkInternal {
  return {
    ...s,
    stats: { ...s.stats },
    badBauds: s.badBauds.slice(),
    inflight: s.inflight.slice(),
    ctlQ: s.ctlQ.slice(),
    bulkQ: s.bulkQ.slice(),
    reasm: s.reasm === null ? null : s.reasm.slice(),
    hunt: s.hunt === null ? null : { ...s.hunt },
    neg: s.neg === null ? null : { ...s.neg },
    prob: s.prob === null ? null : { ...s.prob },
  };
}

export function linkInit(config: LinkConfig): LinkState {
  const stats: LinkStats = {
    rxFrames: 0,
    crcErrors: 0,
    noiseBytes: 0,
    retransmits: 0,
    rtoCount: 0,
    baud: BOOT_BAUD,
    goodputBps: 0,
    rxDropped: 0,
  };
  const internal: LinkInternal = {
    cfg: config,
    phase: 'closed',
    nonce: config.nonce >>> 0 || 1,
    cycles: 0,
    baud: BOOT_BAUD,
    pendingBaud: null,
    modemPending: false,
    modemRelease: false,
    now: 0,
    split: new Uint8Array(0),
    textBuf: '',
    textAt: 0,
    textScan: '',
    stats,
    lastBaud: config.lastBaud,
    lastBootId: undefined,
    badBauds: config.badBauds.slice(),
    peer: null,
    sessNonce: null,
    rxExpected: 0,
    txNext: 0,
    peerRwnd: 1,
    inflight: [],
    ctlQ: [],
    bulkQ: [],
    ctlOpen: 0,
    bulkBytes: 0,
    reasm: null,
    reasmLen: 0,
    lastNakAt: -Infinity,
    lastRxAt: 0,
    lastTxAt: 0,
    rtoRun: 0,
    retxAt: -Infinity,
    ackDue: false,
    dataSent: false,
    hunt: null,
    neg: null,
    prob: null,
    nextAnnounceAt: 0,
    gpBytes: 0,
    gpStart: 0,
    qSent: 0,
    qRetx: 0,
  };
  return { phase: 'closed', stats, internal };
}

// ---------------------------------------------------------------------------------------------
// Helpers

const isHost = (s: LinkInternal): boolean => s.cfg.role === 'host';
const localRwnd = (s: LinkInternal): number => s.cfg.rwnd ?? (isHost(s) ? 4 : 8);

function inSession(s: LinkInternal): boolean {
  return s.phase === 'up' || (s.phase === 'negotiate' && s.neg !== null && s.neg.resume);
}

function txFrame(
  s: LinkInternal,
  out: LinkOutput[],
  type: FrameType,
  f: Partial<Omit<Frame, 'type'>>,
): void {
  const unsessioned = type === 'hello' || type === 'announce';
  const frame = makeFrame(type, {
    rwnd: unsessioned ? 0 : localRwnd(s),
    ack: unsessioned ? 0 : s.rxExpected,
    ...f,
  });
  out.push({ kind: 'tx', data: encodeFrame(frame) });
  s.lastTxAt = s.now;
}

function ensureBaud(s: LinkInternal, out: LinkOutput[], baud: number): boolean {
  if (s.pendingBaud !== null) return false;
  if (s.baud === baud) return true;
  out.push({ kind: 'setBaud', baud });
  s.pendingBaud = baud;
  return false;
}

function mtu(s: LinkInternal): number {
  const peerMax = s.peer?.maxPayload ?? 1024;
  return Math.max(16, Math.min(mtuForBaud(s.baud), peerMax));
}

function tFrameMs(baud: number): number {
  return (wireBytes(mtuForBaud(baud)) * 10 * 1000) / baud;
}

function rtoMs(s: LinkInternal): number {
  return Math.max(60, (s.cfg.window + 2) * tFrameMs(s.baud));
}

function resetSession(s: LinkInternal): void {
  s.rxExpected = 0;
  s.txNext = 0;
  s.peerRwnd = 1;
  s.inflight = [];
  s.ctlQ = [];
  s.bulkQ = [];
  s.ctlOpen = 0;
  s.bulkBytes = 0;
  s.reasm = null;
  s.reasmLen = 0;
  s.lastNakAt = -Infinity;
  s.rtoRun = 0;
  s.ackDue = false;
  s.qSent = 0;
  s.qRetx = 0;
  s.gpBytes = 0;
  s.gpStart = s.now;
}

function enterHunt(s: LinkInternal): void {
  s.phase = 'hunt';
  if (s.cycles > 0) s.nonce = nextNonce(s.nonce);
  s.cycles += 1;
  s.hunt = {
    stage: 'drain',
    at: s.now + HUNT_DRAIN_MS,
    n: 0,
    baseStart: -1,
    versionNotified: false,
  };
  s.neg = null;
  s.prob = null;
  s.sessNonce = null;
  s.peer = null;
}

function enterAnnounce(s: LinkInternal): void {
  s.phase = 'announce';
  s.neg = null;
  s.prob = null;
  s.sessNonce = null;
  s.peer = null;
  s.nextAnnounceAt = s.now;
}

function dropSession(
  s: LinkInternal,
  out: LinkOutput[],
  reason: 'timeout' | 'reset' | 'rto' | 'closed' | 'version',
): void {
  out.push({ kind: 'down', reason });
  resetSession(s);
  if (isHost(s)) enterHunt(s);
  else enterAnnounce(s);
  if (reason === 'reset' || reason === 'rto' || !isHost(s)) ensureBaud(s, out, BOOT_BAUD);
}

// ---------------------------------------------------------------------------------------------
// Transmit side

function drainedChecks(
  s: LinkInternal,
  out: LinkOutput[],
  prevCtl: number,
  prevBulk: number,
): void {
  if (prevCtl >= CONTROL_LOW_WATER && s.ctlOpen < CONTROL_LOW_WATER) {
    out.push({ kind: 'drained', channel: 'control' });
  }
  if (prevBulk >= BULK_LOW_WATER && s.bulkBytes < BULK_LOW_WATER) {
    out.push({ kind: 'drained', channel: 'bulk' });
  }
}

function dataFrame(s: LinkInternal, seq: number, item: TxItem): Frame {
  return makeFrame('data', {
    first: item.first,
    last: item.last,
    bulk: item.bulk,
    rwnd: localRwnd(s),
    seq,
    ack: s.rxExpected,
    payload: item.payload,
  });
}

function pump(s: LinkInternal, out: LinkOutput[]): void {
  if (s.phase !== 'up') return;
  const window = Math.min(s.cfg.window, s.peerRwnd);
  while (s.inflight.length < window) {
    const item = s.ctlQ.shift() ?? s.bulkQ.shift();
    if (item === undefined) break;
    const seq = s.txNext;
    s.txNext = (s.txNext + 1) & 0xff;
    out.push({ kind: 'tx', data: encodeFrame(dataFrame(s, seq, item)) });
    s.lastTxAt = s.now;
    s.dataSent = true;
    s.inflight.push({ seq, item, sentAt: s.now });
    s.qSent += 1;
  }
}

function retransmitAll(s: LinkInternal, out: LinkOutput[]): void {
  const next: Inflight[] = [];
  for (const f of s.inflight) {
    out.push({ kind: 'tx', data: encodeFrame(dataFrame(s, f.seq, f.item)) });
    next.push({ ...f, sentAt: s.now });
  }
  if (next.length > 0) {
    s.inflight = next;
    s.lastTxAt = s.now;
    s.dataSent = true;
    s.stats.retransmits += next.length;
    s.qSent += next.length;
    s.qRetx += next.length;
    s.retxAt = s.now;
  }
}

function processAck(s: LinkInternal, out: LinkOutput[], ack: number): void {
  const base = (s.txNext - s.inflight.length) & 0xff;
  const count = (ack - base) & 0xff;
  if (count === 0 || count > s.inflight.length) return;
  const prevCtl = s.ctlOpen;
  const prevBulk = s.bulkBytes;
  const done = s.inflight.splice(0, count);
  for (const f of done) {
    s.gpBytes += f.item.payload.length;
    if (f.item.bulk) s.bulkBytes -= f.item.dataBytes;
    if (f.item.last) {
      if (!f.item.bulk) s.ctlOpen -= 1;
      out.push({ kind: 'delivered', id: f.item.id, bytes: f.item.total });
    }
  }
  s.rtoRun = 0;
  drainedChecks(s, out, prevCtl, prevBulk);
}

function handleSend(
  s: LinkInternal,
  out: LinkOutput[],
  input: Extract<LinkInput, { kind: 'send' }>,
): void {
  if (s.phase !== 'up') {
    out.push({ kind: 'rejected', id: input.id, reason: 'notUp' });
    return;
  }
  const size = mtu(s);
  const data = input.data;
  if (input.channel === 'control') {
    if (s.ctlOpen >= MAX_CONTROL_MESSAGES || data.length > MAX_MESSAGE_BYTES) {
      out.push({ kind: 'rejected', id: input.id, reason: 'queueFull' });
      return;
    }
    const n = Math.max(1, Math.ceil(data.length / size));
    for (let i = 0; i < n; i += 1) {
      s.ctlQ.push({
        id: input.id,
        bulk: false,
        first: i === 0,
        last: i === n - 1,
        payload: data.subarray(i * size, (i + 1) * size),
        dataBytes: 0,
        total: data.length,
      });
    }
    s.ctlOpen += 1;
    return;
  }
  if (s.bulkBytes + data.length > MAX_BULK_BYTES) {
    out.push({ kind: 'rejected', id: input.id, reason: 'queueFull' });
    return;
  }
  const chunk = size - 1;
  const n = Math.max(1, Math.ceil(data.length / chunk));
  for (let i = 0; i < n; i += 1) {
    const part = data.subarray(i * chunk, (i + 1) * chunk);
    const payload = new Uint8Array(1 + part.length);
    payload[0] = (input.xfer ?? 0) & 0xff;
    payload.set(part, 1);
    s.bulkQ.push({
      id: input.id,
      bulk: true,
      first: true,
      last: i === n - 1,
      payload,
      dataBytes: part.length,
      total: data.length,
    });
  }
  s.bulkBytes += data.length;
}

// ---------------------------------------------------------------------------------------------
// Receive side

function pushText(s: LinkInternal, out: LinkOutput[], text: string): void {
  if (isHost(s)) {
    const scan = s.textScan + text;
    s.textScan = scan.slice(-64);
    if (scan.includes('ESP-ROM:')) {
      s.textScan = '';
      if (s.phase === 'up' || s.phase === 'negotiate') dropSession(s, out, 'reset');
      else if (s.phase === 'hunt') {
        enterHunt(s);
        ensureBaud(s, out, BOOT_BAUD);
      }
    }
    if (scan.includes('waiting for download')) {
      s.textScan = '';
      out.push({ kind: 'modem', rts: true, dtr: false, holdMs: 100 });
      s.modemPending = true;
      s.modemRelease = true;
    }
  }
  s.textBuf += text;
  s.textAt = s.now;
  let idx = s.textBuf.indexOf('\n');
  while (idx >= 0) {
    const line = s.textBuf.slice(0, idx).replace(/\r$/, '');
    s.textBuf = s.textBuf.slice(idx + 1);
    if (line.length > 0) out.push({ kind: 'text', line });
    idx = s.textBuf.indexOf('\n');
  }
}

function rxData(s: LinkInternal, out: LinkOutput[], f: Frame): void {
  if (f.bulk) {
    if (s.cfg.role === 'device' && f.payload.length > 0) {
      out.push({ kind: 'bulk', xfer: f.payload[0] as number, data: f.payload.slice(1) });
    } else {
      s.stats.rxDropped += 1;
    }
    return;
  }
  if (f.first) {
    if (s.reasm !== null) s.stats.rxDropped += 1;
    s.reasm = [];
    s.reasmLen = 0;
  } else if (s.reasm === null) {
    s.stats.rxDropped += 1;
    return;
  }
  const parts = s.reasm as Uint8Array[];
  parts.push(f.payload);
  s.reasmLen += f.payload.length;
  if (s.reasmLen > MAX_MESSAGE_BYTES) {
    s.reasm = null;
    s.stats.rxDropped += 1;
    return;
  }
  if (f.last) {
    const data = new Uint8Array(s.reasmLen);
    let o = 0;
    for (const p of parts) {
      data.set(p, o);
      o += p.length;
    }
    s.reasm = null;
    out.push({ kind: 'message', data });
  }
}

function onSequenced(s: LinkInternal, out: LinkOutput[], f: Frame): void {
  processAck(s, out, f.ack);
  s.peerRwnd = f.rwnd;
  if (f.type === 'nak') {
    retransmitAll(s, out);
    return;
  }
  if (f.type !== 'data') return;
  if (f.seq === s.rxExpected) {
    s.rxExpected = (s.rxExpected + 1) & 0xff;
    s.ackDue = true;
    rxData(s, out, f);
  } else if (((s.rxExpected - f.seq) & 0xff) <= 128) {
    s.stats.rxDropped += 1;
    s.ackDue = true; // duplicate: re-send the ACK
  } else {
    s.stats.rxDropped += 1;
    if (s.now - s.lastNakAt >= NAK_MIN_GAP_MS) {
      s.lastNakAt = s.now;
      txFrame(s, out, 'nak', {});
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Host: hunt and negotiate

function sendHello(s: LinkInternal, out: LinkOutput[]): void {
  txFrame(s, out, 'hello', {
    payload: encodeHello({
      protoMin: 1,
      protoMax: 1,
      nonce: s.nonce,
      maxPayload: 1024,
      window: s.cfg.window,
    }),
  });
}

function huntStep(s: LinkInternal, out: LinkOutput[]): void {
  const h = s.hunt;
  if (h === null || s.modemPending || s.pendingBaud !== null) return;
  for (let guard = 0; guard < 8; guard += 1) {
    const now = s.now;
    if (h.stage === 'drain') {
      if (now < h.at) return;
      h.stage = s.lastBaud !== undefined && s.lastBaud > BOOT_BAUD ? 'last' : 'base';
      h.at = now;
      h.n = 0;
    } else if (h.stage === 'last') {
      if (!ensureBaud(s, out, s.lastBaud as number)) return;
      if (now < h.at) return;
      if (h.n >= 2) {
        h.stage = 'base';
        h.at = now;
        continue;
      }
      sendHello(s, out);
      h.n += 1;
      h.at = now + HELLO_PERIOD_MS;
      return;
    } else if (h.stage === 'base') {
      if (!ensureBaud(s, out, BOOT_BAUD)) return;
      if (h.baseStart < 0) {
        h.baseStart = now;
        h.at = now;
      }
      if (now >= h.baseStart + HUNT_WINDOW_MS) {
        h.stage = 'retry';
        h.at = now + HUNT_RETRY_MS;
        continue;
      }
      if (now < h.at) return;
      sendHello(s, out);
      h.at = now + HELLO_PERIOD_MS;
      return;
    } else {
      if (now < h.at) return;
      enterHunt(s);
      return;
    }
  }
}

function negCandidates(s: LinkInternal, below: number, allowBoot: boolean): number[] {
  const mask = s.peer?.baudMask ?? 1;
  const res: number[] = [];
  for (const [baud, bit] of BAUD_LADDER) {
    if (baud > s.cfg.maxBaud || baud >= below) continue;
    if ((mask & (1 << bit)) === 0) continue;
    if (s.badBauds.includes(baud)) continue;
    if (baud === BOOT_BAUD && !allowBoot) continue;
    res.push(baud);
  }
  return res;
}

function goUp(s: LinkInternal, out: LinkOutput[]): void {
  const resume = s.neg !== null && s.neg.resume;
  s.neg = null;
  s.phase = 'up';
  s.lastRxAt = s.now;
  s.lastTxAt = s.now;
  s.gpStart = s.now;
  s.gpBytes = 0;
  if (resume) return;
  const bootId = s.peer?.bootId ?? 0;
  const sameBoot = s.lastBootId === bootId;
  s.lastBootId = bootId;
  s.lastBaud = s.baud;
  out.push({ kind: 'up', bootId, baud: s.baud, sameBoot });
}

function startNegotiate(s: LinkInternal, out: LinkOutput[], resume: boolean): void {
  const cand = negCandidates(s, resume ? s.baud : Infinity, resume);
  const target = cand[0];
  if (target === undefined || (!resume && target === s.baud) || (!resume && target <= BOOT_BAUD)) {
    s.phase = 'negotiate';
    s.neg = { ...blankNeg(s.baud, resume), step: 'req', target: s.baud };
    goUp(s, out);
    return;
  }
  const small = mtuForBaud(target) === 1024;
  s.phase = 'negotiate';
  s.neg = {
    ...blankNeg(s.baud, resume),
    step: 'req',
    target,
    prev: s.baud,
    n: small ? 16 : 32,
    size: small ? 1000 : 500,
    at: s.now + BAUD_REQ_RETRY_MS,
    tries: 1,
  };
  txFrame(s, out, 'baudReq', { payload: encodeU32(target) });
}

function blankNeg(prev: number, resume: boolean): Neg {
  return {
    step: 'req',
    target: prev,
    prev,
    resume,
    at: 0,
    tries: 0,
    n: 0,
    size: 0,
    sent: 0,
    ok: 0,
    switched: false,
    revertLeft: 0,
    confirmRound: 0,
  };
}

function failRung(s: LinkInternal, out: LinkOutput[]): void {
  const neg = s.neg as Neg;
  s.badBauds.push(neg.target);
  out.push({ kind: 'badBaud', baud: neg.target });
  if (neg.switched && s.baud !== neg.prev) {
    neg.step = 'revert';
    neg.revertLeft = 3;
    neg.at = s.now;
    neg.confirmRound = 0;
    return;
  }
  nextRung(s, out);
}

function nextRung(s: LinkInternal, out: LinkOutput[]): void {
  const resume = (s.neg as Neg).resume;
  startNegotiate(s, out, resume);
}

function sendProbePing(s: LinkInternal, out: LinkOutput[]): void {
  const neg = s.neg as Neg;
  txFrame(s, out, 'ping', { payload: probePayload(s.nonce, neg.sent, neg.size) });
  neg.sent += 1;
}

function negStep(s: LinkInternal, out: LinkOutput[]): void {
  const neg = s.neg;
  if (neg === null || s.phase !== 'negotiate' || s.modemPending) return;
  const now = s.now;
  if (now - s.lastRxAt >= NEG_SILENCE_MS && neg.step !== 'req') {
    dropSession(s, out, 'timeout');
    return;
  }
  switch (neg.step) {
    case 'req':
      if (now < neg.at) return;
      if (neg.tries >= 3) {
        failRung(s, out);
        return;
      }
      neg.tries += 1;
      neg.at = now + BAUD_REQ_RETRY_MS;
      txFrame(s, out, 'baudReq', { payload: encodeU32(neg.target) });
      return;
    case 'wait':
      if (now < neg.at) return;
      out.push({ kind: 'setBaud', baud: neg.target });
      s.pendingBaud = neg.target;
      neg.step = 'applying';
      return;
    case 'drain':
      if (now < neg.at) return;
      neg.step = 'probe';
      neg.sent = 0;
      neg.ok = 0;
      neg.at = now + neg.n * 2 * tFrameMs(neg.target) + 300;
      sendProbePing(s, out);
      sendProbePing(s, out);
      return;
    case 'probe':
      if (now >= neg.at) failRung(s, out);
      return;
    case 'commit':
      if (now < neg.at) return;
      if (neg.tries >= 5) {
        failRung(s, out);
        return;
      }
      neg.tries += 1;
      neg.at = now + 300;
      txFrame(s, out, 'baudCommit', { payload: encodeU32(neg.target) });
      return;
    case 'revert':
      if (now < neg.at) return;
      if (neg.revertLeft > 0) {
        neg.revertLeft -= 1;
        neg.at = now + 20;
        txFrame(s, out, 'baudReq', { payload: encodeU32(neg.prev) });
        return;
      }
      out.push({ kind: 'setBaud', baud: neg.prev });
      s.pendingBaud = neg.prev;
      neg.step = 'confirm';
      neg.tries = 0;
      neg.at = now;
      return;
    case 'confirm':
      if (s.pendingBaud !== null || now < neg.at) return;
      if (neg.tries >= 3) {
        if (neg.confirmRound === 0) {
          neg.confirmRound = 1;
          neg.step = 'quiet';
          neg.at = now + 3000;
        } else {
          dropSession(s, out, 'timeout');
        }
        return;
      }
      neg.tries += 1;
      neg.at = now + 200;
      txFrame(s, out, 'ping', { payload: probePayload(s.nonce, 1000 + neg.tries, 16) });
      return;
    case 'quiet':
      if (now < neg.at) return;
      neg.step = 'confirm';
      neg.tries = 0;
      neg.at = now;
      return;
    case 'applying':
      return;
  }
}

function onNegPong(s: LinkInternal, out: LinkOutput[], f: Frame): void {
  const neg = s.neg;
  if (neg === null) return;
  if (neg.step === 'probe') {
    const expect = probePayload(s.nonce, neg.ok, neg.size);
    if (f.payload.length !== expect.length || !f.payload.every((b, i) => b === expect[i])) {
      failRung(s, out);
      return;
    }
    neg.ok += 1;
    if (neg.sent < neg.n) sendProbePing(s, out);
    if (neg.ok >= neg.n) {
      neg.step = 'commit';
      neg.tries = 1;
      neg.at = s.now + 300;
      txFrame(s, out, 'baudCommit', { payload: encodeU32(neg.target) });
    }
  } else if (neg.step === 'confirm') {
    nextRung(s, out);
  }
}

// ---------------------------------------------------------------------------------------------
// Frames

function onFrameHost(s: LinkInternal, out: LinkOutput[], f: Frame): void {
  switch (f.type) {
    case 'announce': {
      const a = decodeAnnounce(f.payload);
      if (a === null) return;
      if (s.phase === 'hunt' && s.hunt !== null) {
        if (a.protoMin > 1 || a.protoMax < 1) {
          if (!s.hunt.versionNotified) {
            s.hunt.versionNotified = true;
            out.push({ kind: 'down', reason: 'version' });
          }
          return;
        }
        if (s.hunt.stage === 'base' && s.baud === BOOT_BAUD && !s.modemPending) {
          sendHello(s, out);
          s.hunt.at = s.now + HELLO_PERIOD_MS;
        }
      } else if (s.phase === 'negotiate' || s.phase === 'up') {
        dropSession(s, out, 'reset');
      }
      return;
    }
    case 'helloAck': {
      const a = decodeHelloAck(f.payload);
      if (a === null || s.phase !== 'hunt' || a.nonceEcho !== s.nonce) return;
      if (a.proto !== 1) {
        out.push({ kind: 'down', reason: 'version' });
        return;
      }
      resetSession(s);
      s.peer = {
        bootId: a.bootId,
        maxPayload: a.maxPayload,
        window: a.window,
        baudMask: a.baudMask,
      };
      s.peerRwnd = f.rwnd;
      s.sessNonce = s.nonce;
      s.hunt = null;
      s.lastRxAt = s.now;
      startNegotiate(s, out, false);
      return;
    }
    case 'baudAck': {
      const neg = s.neg;
      const b = decodeU32(f.payload);
      if (neg === null || neg.step !== 'req' || s.phase !== 'negotiate' || b === null) return;
      if (b === 0) failRung(s, out);
      else if (b === neg.target) {
        neg.step = 'wait';
        neg.at = s.now + 20;
      }
      return;
    }
    case 'baudCommit': {
      const neg = s.neg;
      if (neg !== null && neg.step === 'commit' && decodeU32(f.payload) === neg.target)
        goUp(s, out);
      return;
    }
    case 'pong':
      if (s.phase === 'negotiate') onNegPong(s, out, f);
      else if (s.phase === 'up') onSequenced(s, out, f);
      return;
    case 'data':
    case 'ack':
    case 'nak':
    case 'ping':
      if (inSession(s)) onSequenced(s, out, f);
      return;
    case 'log': {
      const l = decodeLog(f.payload);
      if (l !== null) out.push({ kind: 'deviceLog', level: l.level, tag: l.tag, text: l.text });
      return;
    }
    case 'reset':
      if (s.phase === 'up' || s.phase === 'negotiate') dropSession(s, out, 'reset');
      return;
    default:
      return;
  }
}

function startProbation(s: LinkInternal, out: LinkOutput[], target: number): void {
  s.prob = { prev: s.baud, target, applied: false, since: s.now, sawValid: false };
  out.push({ kind: 'setBaud', baud: target });
  s.pendingBaud = target;
}

function revertProbation(s: LinkInternal, out: LinkOutput[]): void {
  const p = s.prob;
  if (p === null) return;
  s.prob = null;
  out.push({ kind: 'setBaud', baud: p.prev });
  s.pendingBaud = p.prev;
}

function onFrameDevice(s: LinkInternal, out: LinkOutput[], f: Frame): void {
  if (s.prob !== null && s.prob.applied) s.prob.sawValid = true;
  switch (f.type) {
    case 'hello': {
      const h = decodeHello(f.payload);
      if (h === null || h.protoMin > 1 || h.protoMax < 1) return;
      const fresh = s.phase !== 'up' || s.sessNonce !== h.nonce;
      if (fresh) {
        if (s.phase === 'up') out.push({ kind: 'down', reason: 'reset' });
        resetSession(s);
        s.prob = null;
        s.phase = 'up';
        s.sessNonce = h.nonce;
        s.peer = { bootId: 0, maxPayload: h.maxPayload, window: h.window, baudMask: 0 };
        s.lastRxAt = s.now;
        s.lastTxAt = s.now;
        out.push({
          kind: 'up',
          bootId: s.cfg.bootId ?? 0,
          baud: s.baud,
          sameBoot: false,
        });
      }
      txFrame(s, out, 'helloAck', {
        rwnd: localRwnd(s),
        payload: encodeHelloAck({
          proto: 1,
          bootId: s.cfg.bootId ?? 0,
          nonceEcho: h.nonce,
          maxPayload: 1024,
          window: s.cfg.window,
          baudMask: baudMaskFor(s.cfg.maxBaud),
        }),
      });
      return;
    }
    case 'baudReq': {
      if (s.phase !== 'up') return;
      const b = decodeU32(f.payload);
      if (b === null) return;
      if (s.prob !== null && s.prob.applied && b !== s.prob.target) revertProbation(s, out);
      const current = s.pendingBaud ?? s.baud;
      const mask = baudMaskFor(s.cfg.maxBaud);
      const supported = BAUD_LADDER.some(([baud, bit]) => baud === b && (mask & (1 << bit)) !== 0);
      if (!supported) {
        txFrame(s, out, 'baudAck', { payload: encodeU32(0) });
      } else if (b === current) {
        if (s.prob === null) txFrame(s, out, 'baudAck', { payload: encodeU32(b) });
      } else {
        txFrame(s, out, 'baudAck', { payload: encodeU32(b) });
        startProbation(s, out, b);
      }
      return;
    }
    case 'baudCommit': {
      const b = decodeU32(f.payload);
      if (s.phase !== 'up' || b === null) return;
      if ((s.prob !== null && s.prob.target === b) || (s.prob === null && s.baud === b)) {
        txFrame(s, out, 'baudCommit', { payload: encodeU32(b) });
        s.prob = null;
      }
      return;
    }
    case 'data':
    case 'ack':
    case 'nak':
    case 'ping':
    case 'pong':
      if (s.phase === 'up') onSequenced(s, out, f);
      return;
    case 'reset':
      if (s.phase === 'up') {
        s.prob = null;
        dropSession(s, out, 'reset');
      }
      return;
    default:
      return;
  }
}

function onFrame(s: LinkInternal, out: LinkOutput[], f: Frame): void {
  s.stats.rxFrames += 1;
  s.lastRxAt = s.now;
  if (f.type === 'ping') txFrame(s, out, 'pong', { payload: f.payload });
  if (isHost(s)) onFrameHost(s, out, f);
  else onFrameDevice(s, out, f);
}

function onBytes(s: LinkInternal, out: LinkOutput[], data: Uint8Array): void {
  const r = splitStep(s.split, data);
  s.split = r.pending;
  for (const it of r.items) {
    if (it.kind === 'frame') onFrame(s, out, it.frame);
    else if (it.kind === 'text') pushText(s, out, it.text);
    else {
      s.stats.noiseBytes += it.bytes;
      if (it.crc === true) s.stats.crcErrors += 1;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Timers

function runTimers(s: LinkInternal, out: LinkOutput[]): void {
  const now = s.now;
  if (s.textBuf.length > 0 && now - s.textAt >= TEXT_FLUSH_MS) {
    const line = s.textBuf.replace(/\r$/, '');
    s.textBuf = '';
    if (line.length > 0) out.push({ kind: 'text', line });
  }
  if (now - s.gpStart >= 1000 && s.phase === 'up') {
    s.stats.goodputBps = Math.round((s.gpBytes * 1000) / (now - s.gpStart));
    s.gpBytes = 0;
    s.gpStart = now;
  }
  if (s.phase === 'hunt') huntStep(s, out);
  else if (s.phase === 'negotiate') negStep(s, out);
  else if (s.phase === 'announce') {
    if (s.pendingBaud === null && now >= s.nextAnnounceAt) {
      txFrame(s, out, 'announce', {
        payload: encodeAnnounce({
          protoMin: 1,
          protoMax: 1,
          bootId: s.cfg.bootId ?? 0,
          fwVer: s.cfg.fwVer ?? 0,
          resetReason: s.cfg.resetReason ?? 0,
          flags: s.cfg.flags ?? 0,
        }),
      });
      s.nextAnnounceAt = now + ANNOUNCE_PERIOD_MS;
    }
  }

  if (s.phase === 'up') {
    if (isHost(s)) {
      if (now - s.lastRxAt >= HOST_SILENCE_MS) {
        dropSession(s, out, 'timeout');
        return;
      }
      if (now - s.lastTxAt >= HOST_IDLE_PING_MS) txFrame(s, out, 'ping', {});
    } else {
      if (s.baud > BOOT_BAUD && s.prob === null && now - s.lastRxAt >= DEVICE_SILENCE_MS) {
        dropSession(s, out, 'timeout');
        return;
      }
      const p = s.prob;
      if (p !== null && p.applied) {
        if (
          (!p.sawValid && now - p.since >= PROBATION_FIRST_FRAME_MS) ||
          now - p.since >= PROBATION_COMMIT_MS
        ) {
          revertProbation(s, out);
        }
      }
    }
    const first = s.inflight[0];
    if (first !== undefined && now >= first.sentAt + rtoMs(s)) {
      s.stats.rtoCount += 1;
      s.rtoRun += 1;
      if (s.rtoRun >= MAX_RTO) {
        dropSession(s, out, 'rto');
        return;
      }
      retransmitAll(s, out);
    }
    if (isHost(s) && s.qSent >= QUALITY_BLOCK) {
      const bad = s.qRetx * 100 > QUALITY_MAX_RETX_PCT * s.qSent;
      s.qSent = 0;
      s.qRetx = 0;
      if (bad && s.baud > BOOT_BAUD) {
        s.badBauds.push(s.baud);
        s.lastBaud = undefined;
        out.push({ kind: 'badBaud', baud: s.baud });
        txFrame(s, out, 'reset', { payload: encodeReset(3) });
        dropSession(s, out, 'rto');
        ensureBaud(s, out, BOOT_BAUD);
      }
    }
  }
}

function finalize(s: LinkInternal, out: LinkOutput[]): void {
  runTimers(s, out);
  pump(s, out);
  if (s.ackDue && !s.dataSent) {
    txFrame(s, out, 'ack', {});
  }
  s.ackDue = false;
  s.dataSent = false;
}

// ---------------------------------------------------------------------------------------------
// Public reducer

export function linkStep(
  state: LinkState,
  input: LinkInput,
): { state: LinkState; out: LinkOutput[] } {
  const s = cloneInternal(state.internal);
  const out: LinkOutput[] = [];
  s.ackDue = false;
  s.dataSent = false;
  if ('nowMs' in input && input.nowMs > s.now) s.now = input.nowMs;

  switch (input.kind) {
    case 'open':
      if (s.phase === 'closed') {
        s.baud = BOOT_BAUD;
        s.pendingBaud = null;
        s.lastRxAt = s.now;
        s.lastTxAt = s.now;
        if (isHost(s)) {
          out.push({ kind: 'modem', rts: false, dtr: false, holdMs: 0 });
          s.modemPending = true;
          enterHunt(s);
        } else {
          enterAnnounce(s);
        }
      }
      break;
    case 'close':
      if (s.phase === 'up' || s.phase === 'negotiate') {
        txFrame(s, out, 'reset', { payload: encodeReset(1) });
      }
      if (s.phase !== 'closed') {
        resetSession(s);
        s.phase = 'closed';
        s.hunt = null;
        s.neg = null;
        s.prob = null;
        out.push({ kind: 'down', reason: 'closed' });
      }
      break;
    case 'bytes':
      if (s.phase !== 'closed') onBytes(s, out, input.data);
      break;
    case 'tick':
      break;
    case 'send':
      handleSend(s, out, input);
      break;
    case 'modemApplied':
      if (s.modemRelease) {
        s.modemRelease = false;
        out.push({ kind: 'modem', rts: false, dtr: false, holdMs: 0 });
      } else {
        s.modemPending = false;
      }
      break;
    case 'baudApplied': {
      s.baud = input.baud;
      s.pendingBaud = null;
      s.stats.baud = input.baud;
      s.split = new Uint8Array(0);
      const neg = s.neg;
      if (neg !== null && neg.step === 'applying' && input.baud === neg.target) {
        neg.switched = true;
        neg.step = 'drain';
        neg.at = s.now + 10;
      } else if (neg !== null && neg.step === 'confirm') {
        neg.switched = false;
      }
      if (s.prob !== null && input.baud === s.prob.target) {
        s.prob.applied = true;
        s.prob.since = s.now;
      }
      break;
    }
    case 'rxOverflow':
      s.stats.noiseBytes += input.count;
      s.split = new Uint8Array(0);
      break;
  }
  finalize(s, out);
  s.stats.baud = s.baud;
  return { state: { phase: s.phase, stats: s.stats, internal: s }, out };
}

/** Absolute time at which the next `tick` is needed (Infinity when nothing is pending). */
export function linkNextWakeMs(state: LinkState): number {
  const s = state.internal;
  let t = Infinity;
  const min = (v: number): void => {
    if (v < t) t = v;
  };
  if (s.textBuf.length > 0) min(s.textAt + TEXT_FLUSH_MS);
  switch (s.phase) {
    case 'closed':
      return t;
    case 'hunt': {
      const h = s.hunt;
      if (h !== null && !s.modemPending && s.pendingBaud === null) {
        min(
          h.stage === 'base' && h.baseStart >= 0
            ? Math.min(h.at, h.baseStart + HUNT_WINDOW_MS)
            : h.at,
        );
      }
      return t;
    }
    case 'negotiate': {
      const n = s.neg;
      if (n !== null && n.step !== 'applying') min(n.at);
      min(s.lastRxAt + NEG_SILENCE_MS);
      return t;
    }
    case 'announce':
      if (s.pendingBaud === null) min(s.nextAnnounceAt);
      return t;
    case 'up': {
      const first = s.inflight[0];
      if (first !== undefined) min(first.sentAt + rtoMs(s));
      if (isHost(s)) {
        min(s.lastRxAt + HOST_SILENCE_MS);
        min(s.lastTxAt + HOST_IDLE_PING_MS);
      } else {
        if (s.baud > BOOT_BAUD && s.prob === null) min(s.lastRxAt + DEVICE_SILENCE_MS);
        const p = s.prob;
        if (p !== null && p.applied) {
          min(p.since + (p.sawValid ? PROBATION_COMMIT_MS : PROBATION_FIRST_FRAME_MS));
        }
      }
      if (state.internal.now - s.gpStart < 1000) min(s.gpStart + 1000);
      return t;
    }
  }
}
