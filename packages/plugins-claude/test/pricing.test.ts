import { describe, expect, it } from '@jest/globals';
import { costOf, modelKey, priceOf, type Usage } from '../src/pricing.js';

const U = (p: Partial<Usage> = {}): Usage => ({
  input: 0,
  output: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  cacheRead: 0,
  fast: false,
  ...p,
});

describe('pricing', () => {
  it('matches by longest prefix, with date suffixes and [1m]', () => {
    expect(modelKey('claude-opus-5-5-20261101')).toBe('claude-opus-5-5');
    expect(modelKey('claude-opus-5-20261001')).toBe('claude-opus-5');
    expect(modelKey('claude-sonnet-4-6[1m]')).toBe('claude-sonnet-4-6');
    expect(priceOf('claude-fable-5-1')?.input).toBe(10);
    expect(priceOf('claude-fable-5-2')?.input).toBe(8);
  });

  it('derives cache tiers from the input price unless overridden', () => {
    const p = priceOf('claude-opus-5');
    expect(p).toMatchObject({ cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5 });
    expect(priceOf('claude-opus-5-5')?.cacheRead).toBe(0.2);
    expect(priceOf('claude-sonnet-5-5')?.cacheRead).toBe(0.1);
  });

  it('costs each token class', () => {
    const usage = U({
      input: 1_000_000,
      output: 1_000_000,
      cacheWrite5m: 1_000_000,
      cacheWrite1h: 1_000_000,
      cacheRead: 1_000_000,
    });
    expect(costOf('claude-opus-5', usage)).toBeCloseTo(5 + 25 + 6.25 + 10 + 0.5);
  });

  it('doubles the price in fast mode, opus 5.5 at 8/40', () => {
    const one = U({ input: 1_000_000, output: 1_000_000 });
    expect(costOf('claude-sonnet-4-6', { ...one, fast: true })).toBeCloseTo(2 * (3 + 15));
    expect(costOf('claude-opus-5-5', { ...one, fast: true })).toBeCloseTo(8 + 40);
    expect(costOf('claude-opus-5-5', one)).toBeCloseTo(4 + 20);
  });

  it('returns null for unknown models', () => {
    expect(costOf('gpt-9', U({ input: 10 }))).toBeNull();
    expect(costOf('<synthetic>', U())).toBeNull();
  });
});
