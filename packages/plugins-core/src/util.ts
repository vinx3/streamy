import type { ActionResult } from '@streamy/sdk';

export const ok = (toast?: string): ActionResult => (toast ? { ok: true, toast } : { ok: true });
export const fail = (error: string): ActionResult => ({ ok: false, error });

/** TCC denials become the message the device toast shows (spec 4.7). */
export function describeError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/\b1002\b|not allowed to send keystrokes|assistive access/i.test(msg)) {
    return 'Allow keys in System Settings';
  }
  if (/-1743|not authorized to send apple events/i.test(msg)) {
    return 'Allow Automation in System Settings';
  }
  return msg.length > 120 ? `${msg.slice(0, 117)}...` : msg;
}

/** Run `fn`, turning a throw into `{ ok: false }`. */
export async function guard(
  fn: () => Promise<ActionResult | void> | ActionResult | void,
): Promise<ActionResult> {
  try {
    return (await fn()) ?? ok();
  } catch (e) {
    return fail(describeError(e));
  }
}

/** Sleep that ends early (resolving `false`) when the signal aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
