// The editor's push channel (docs/editor-spec.md 2.4): fan-out of named events to SSE clients,
// plus the two throttled producers (`status` at most 2 per second, `mirror` at most 4).
import type { EventFeed } from './api.js';

type Send = (event: string, data: unknown) => void;

export class EventHub implements EventFeed {
  private readonly clients = new Set<Send>();

  constructor(
    /** What a new client receives first: `status`, `config` and `mirror`. */
    private readonly initial: () => readonly (readonly [string, unknown])[],
    private readonly onCount: (n: number) => void = () => undefined,
  ) {}

  get size(): number {
    return this.clients.size;
  }

  publish(event: string, data: unknown): void {
    for (const c of [...this.clients]) {
      try {
        c(event, data);
      } catch {
        this.clients.delete(c);
      }
    }
  }

  subscribe(send: Send): { initial: readonly (readonly [string, unknown])[]; dispose(): void } {
    this.clients.add(send);
    this.onCount(this.clients.size);
    return {
      initial: this.initial(),
      dispose: () => {
        this.clients.delete(send);
        this.onCount(this.clients.size);
      },
    };
  }
}

/** Leading and trailing throttle: the first call fires now, later ones coalesce per interval. */
export class Throttle {
  private last = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly fn: () => void,
    private readonly everyMs: number,
  ) {}

  poke(): void {
    if (this.timer) return;
    const wait = this.last + this.everyMs - Date.now();
    if (wait <= 0) {
      this.fire();
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.fire();
    }, wait);
    this.timer.unref();
  }

  private fire(): void {
    this.last = Date.now();
    this.fn();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
