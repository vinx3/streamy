// Messages between the daemon and the link process (spec 4.3).
import type { LinkStats } from '@streamy/protocol';
import type { DownReason, OpenLinkOptions } from './types.js';

export type ToWorker =
  | {
      readonly type: 'send';
      readonly id: number;
      readonly channel: 'control' | 'bulk';
      readonly data: Uint8Array;
      readonly xfer?: number;
    }
  | { readonly type: 'beat' }
  | { readonly type: 'close' };

export type FromWorker =
  | {
      readonly type: 'up';
      readonly bootId: number;
      readonly baud: number;
      readonly sameBoot: boolean;
    }
  | { readonly type: 'down'; readonly reason: DownReason }
  | { readonly type: 'message'; readonly data: Uint8Array }
  | { readonly type: 'sendResult'; readonly id: number; readonly ok: boolean }
  | { readonly type: 'delivered'; readonly id: number; readonly bytes: number }
  | { readonly type: 'drained'; readonly channel: 'control' | 'bulk' }
  | { readonly type: 'text'; readonly line: string }
  | {
      readonly type: 'deviceLog';
      readonly level: number;
      readonly tag: string;
      readonly text: string;
    }
  | { readonly type: 'badBaud'; readonly baud: number }
  | { readonly type: 'stats'; readonly stats: LinkStats }
  | {
      readonly type: 'port';
      readonly open: boolean;
      readonly path?: string;
      readonly error?: string;
    }
  | { readonly type: 'closed' }
  | { readonly type: 'fatal'; readonly error: string };

export interface WorkerData {
  readonly opts: OpenLinkOptions;
}
