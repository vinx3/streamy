// The device link as the main thread sees it. Two implementations share this contract: the
// in-process `EndpointLink` (tests, `link-test`) and `WorkerLink`, which runs an `EndpointLink`
// on a worker thread so a busy plugin can never stall the ARQ or the keepalive (spec 4.3).
import type { LinkStats } from '@streamy/protocol';

export type DownReason = 'timeout' | 'reset' | 'rto' | 'closed' | 'version';

export interface LinkUp {
  readonly bootId: number;
  readonly baud: number;
  readonly sameBoot: boolean;
}

export interface LinkHandlers {
  up(u: LinkUp): void;
  down(reason: DownReason): void;
  message(data: Uint8Array): void;
  delivered(id: number, bytes: number): void;
  drained(channel: 'control' | 'bulk'): void;
  text(line: string): void;
  deviceLog(level: number, tag: string, text: string): void;
  badBaud(baud: number): void;
  portState(open: boolean, path: string | undefined, error?: string): void;
}

export interface DeviceLink {
  /** Queue a send. Resolves false when the reducer rejected it (queue full or link not up). */
  send(id: number, channel: 'control' | 'bulk', data: Uint8Array, xfer?: number): Promise<boolean>;
  /** Main-thread heartbeat; 2 s without one makes the link worker report the host busy. */
  beat(): void;
  stats(): LinkStats;
  /** Polite close: RESET bye, then the port is released. */
  close(): Promise<void>;
}

export interface OpenLinkOptions {
  /** A device path, or 'auto' (first CH340, VID 0x1A86). */
  readonly port: string;
  readonly maxBaud: number;
  readonly window: number;
  readonly lastBaud?: number;
  readonly badBauds: readonly number[];
  /** Send `sys.host {busy}` after 2 s without `beat()` (worker mode). */
  readonly watchdog?: boolean;
}

export const EMPTY_STATS: LinkStats = {
  rxFrames: 0,
  crcErrors: 0,
  noiseBytes: 0,
  retransmits: 0,
  rtoCount: 0,
  baud: 0,
  goodputBps: 0,
  rxDropped: 0,
};
