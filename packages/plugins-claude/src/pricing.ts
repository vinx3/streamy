// API list prices as of 2026-11; estimate only — subscription plans aren't billed this way.

/** USD per million tokens. */
export interface Price {
  readonly input: number;
  readonly output: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  readonly cacheRead: number;
}

/** The token counts of one assistant message (Claude Code transcript `message.usage`). */
export interface Usage {
  readonly input: number;
  readonly output: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  readonly cacheRead: number;
  readonly fast: boolean;
}

function price(input: number, output: number, cacheRead?: number): Price {
  return {
    input,
    output,
    cacheWrite5m: input * 1.25,
    cacheWrite1h: input * 2,
    cacheRead: cacheRead ?? input * 0.1,
  };
}

/** Model id prefix -> price. Matched by the longest prefix. */
export const PRICES: Readonly<Record<string, Price>> = {
  'claude-fable-5-2': price(8, 40, 0.2),
  'claude-mythos-5-2': price(8, 40, 0.2),
  'claude-fable-5-1': price(10, 50),
  'claude-mythos-5-1': price(10, 50),
  'claude-fable-5': price(10, 50),
  'claude-opus-5-5': price(4, 20, 0.2),
  'claude-opus-5': price(5, 25),
  'claude-opus-4-8': price(5, 25),
  'claude-opus-4-7': price(5, 25),
  'claude-opus-4-6': price(5, 25),
  'claude-sonnet-5-5': price(2, 10, 0.1),
  'claude-sonnet-5': price(2, 10),
  'claude-sonnet-4-6': price(3, 15),
  'claude-haiku-5-5': price(0.1, 0.5),
  'claude-haiku-4-5': price(1, 5),
};

const PREFIXES: readonly string[] = Object.keys(PRICES).sort((a, b) => b.length - a.length);

/** Opus 5.5 fast mode is priced at 8/40 (2x); every other model doubles. */
const FAST_OVERRIDE: Readonly<Record<string, Price>> = {
  'claude-opus-5-5': price(8, 40, 0.4),
};

function scale(p: Price, k: number): Price {
  return {
    input: p.input * k,
    output: p.output * k,
    cacheWrite5m: p.cacheWrite5m * k,
    cacheWrite1h: p.cacheWrite1h * k,
    cacheRead: p.cacheRead * k,
  };
}

/** The table key a model id matches by longest prefix (dates and `[1m]` are fine). */
export function modelKey(model: string): string | undefined {
  const id = model.toLowerCase();
  return PREFIXES.find((p) => id.startsWith(p));
}

/** The price row for a model id, or undefined when it is not in the table. */
export function priceOf(model: string, fast = false): Price | undefined {
  const prefix = modelKey(model);
  if (prefix === undefined) return undefined;
  const base = PRICES[prefix];
  if (base === undefined) return undefined;
  if (!fast) return base;
  return FAST_OVERRIDE[prefix] ?? scale(base, 2);
}

/** Cost in USD of one message, or null when the model is not in the table. */
export function costOf(model: string, usage: Usage): number | null {
  const p = priceOf(model, usage.fast);
  if (p === undefined) return null;
  return (
    (usage.input * p.input +
      usage.output * p.output +
      usage.cacheWrite5m * p.cacheWrite5m +
      usage.cacheWrite1h * p.cacheWrite1h +
      usage.cacheRead * p.cacheRead) /
    1_000_000
  );
}
