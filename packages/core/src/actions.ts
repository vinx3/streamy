// ActionRunner: invokes actions by id with params validation, timeouts and plugin attribution,
// and runs a key press with device feedback: busy after 250 ms, an ok / err flash, toasts.
import type { ActionResult, Invocation } from '@streamy/sdk';
import type { Gesture, JsonObject, Logger } from '@streamy/types';
import { describeError } from './log.js';
import type { PluginHost } from './plugins.js';

export const FX = { ok: 1, err: 2, warn: 3, busyOn: 4, busyOff: 5, pulse: 6, deny: 7 } as const;
export const TOAST = { info: 0, ok: 1, warn: 2, err: 3 } as const;

export interface ActionFeedback {
  fx(e: number): void;
  toast(text: string, kind: keyof typeof TOAST): void;
}

/** Host-side handling of actions the device would otherwise run locally. */
export interface HostNav {
  nav(params: JsonObject, from: Invocation['key']): Promise<ActionResult>;
}

export interface KeyRunRecord {
  readonly at: string;
  readonly key: Invocation['key'];
  readonly gesture: Gesture;
  readonly source: Invocation['source'];
  readonly result: ActionResult;
  readonly ms: number;
}

const fail = (error: string): ActionResult => ({ ok: false, error });

export class ActionRunner {
  readonly history: KeyRunRecord[] = [];
  private readonly listeners = new Set<(r: KeyRunRecord) => void>();

  constructor(
    private readonly host: () => PluginHost,
    private readonly nav: HostNav,
    private readonly log: Logger,
  ) {}

  onRun(cb: (r: KeyRunRecord) => void): () => void {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }

  /** `ctx.invoke` and multi-action steps land here. */
  async invoke(action: string, params: JsonObject, inv: Invocation): Promise<ActionResult> {
    if (action === 'core.nav') return this.nav.nav(params, inv.key);
    const host = this.host();
    const reg = host.actions.get(action);
    if (!reg) return fail(`Unknown action ${action}`);
    if (host.suspended(reg.plugin)) return fail(`Plugin ${reg.plugin} is suspended`);
    const parsed = reg.def.params.safeParse(params);
    if (!parsed.success) {
      const i = parsed.error.issues[0];
      return fail(
        `${action}: ${i ? `${i.path.join('.') || 'params'}: ${i.message}` : 'bad params'}`,
      );
    }
    const timeoutMs = reg.def.timeoutMs ?? 10_000;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([inv.signal, timeout]);
    const child: Invocation = { ...inv, signal };
    const run = host.guard(reg.plugin, async () => {
      const r = await reg.def.run(parsed.data, child);
      return r ?? { ok: true as const };
    });
    const timed = new Promise<ActionResult>((resolve) => {
      const onAbort = (): void =>
        resolve(fail(timeout.aborted ? `Timed out after ${timeoutMs / 1000} s` : 'Cancelled'));
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });
    const r = await Promise.race([run.then((x) => x ?? fail('Action failed')), timed]);
    return r;
  }

  /** A key press: run `body` with feedback, record the result. */
  async runKey(
    key: Invocation['key'],
    gesture: Gesture,
    source: Invocation['source'],
    feedback: ActionFeedback,
    canConfirm: boolean,
    body: (inv: Invocation) => Promise<ActionResult | void> | ActionResult | void,
  ): Promise<ActionResult> {
    const t0 = Date.now();
    const ac = new AbortController();
    const inv: Invocation = {
      gesture,
      source,
      key,
      signal: ac.signal,
      progress: () => undefined,
      toast: (text, kind) => feedback.toast(text, kind ?? 'info'),
      confirm: (text) => {
        if (!canConfirm) {
          feedback.toast(`${text} (confirm not supported)`, 'warn');
          return Promise.resolve(false);
        }
        return Promise.resolve(false);
      },
    };
    let busy = false;
    const busyTimer = setTimeout(() => {
      busy = true;
      feedback.fx(FX.busyOn);
    }, 250);
    let result: ActionResult;
    try {
      result = (await body(inv)) ?? { ok: true };
    } catch (e) {
      result = fail(describeError(e));
    } finally {
      clearTimeout(busyTimer);
      ac.abort();
    }
    if (busy) feedback.fx(FX.busyOff);
    feedback.fx(result.ok ? FX.ok : FX.err);
    if (result.ok && result.toast) feedback.toast(result.toast, 'ok');
    if (!result.ok) feedback.toast(result.error.slice(0, 90), 'err');
    const rec: KeyRunRecord = {
      at: new Date().toISOString(),
      key,
      gesture,
      source,
      result,
      ms: Date.now() - t0,
    };
    this.history.push(rec);
    if (this.history.length > 100) this.history.shift();
    this.log.info('action', {
      key: `${key.profile}/${key.page}/${key.id}`,
      gesture,
      source,
      ok: result.ok,
      ...(result.ok ? {} : { error: result.error }),
      ms: rec.ms,
    });
    for (const l of this.listeners) l(rec);
    return result;
  }
}
