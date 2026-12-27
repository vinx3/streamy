// Drives a LinkEndpoint in real time: ticks it whenever the reducer asks for a wake-up.
import { performance } from 'node:perf_hooks';

import type { LinkEndpoint } from '../../../packages/protocol/src/index.js';

export const nowMs = (): number => Math.floor(performance.now());

export class Pacer {
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly ep: LinkEndpoint) {}

  /** Re-arm the timer for the endpoint's next wake-up (call after every input). */
  kick(): void {
    if (this.stopped) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.ep.advanceTo(nowMs());
    const wake = this.ep.nextWakeMs();
    const delay = Number.isFinite(wake) ? Math.max(1, Math.min(50, wake - nowMs())) : 50;
    this.timer = setTimeout(() => this.kick(), delay);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
  }
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export async function until(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const end = nowMs() + timeoutMs;
  while (!cond()) {
    if (nowMs() > end) throw new Error(`timeout waiting for ${what}`);
    await sleep(5);
  }
}
