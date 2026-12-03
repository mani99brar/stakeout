import { describe, expect, it } from 'vitest';
import { MAX_STOP_SALE_SLICES, minOut, planStopSale, spotOut, sumByToken } from '../../src/rules/sale.js';
import { POOL, quote, USDC, USDT, WHBAR } from './fixtures.js';

// The fixture pool stands at raw price 2500 WHBAR-units per USDC-unit: 25 WHBAR per USDC, HBAR at $0.04.

describe('pricing a sale off the pool', () => {
  it('values one token in the other at the pool price', () => {
    // 1,000 WHBAR = 1e11 tinybars; 1e11 / 2500 = 4e7 USDC units = 40 USDC
    expect(spotOut(quote, WHBAR, 100_000_000_000n)).toBe(40_000_000n);
    // 40 USDC = 4e7 units; 4e7 * 2500 = 1e11 tinybars
    expect(spotOut(quote, USDC, 40_000_000n)).toBe(100_000_000_000n);
  });

  it('takes the pool fee and the slippage margin off the minimum, rounding down', () => {
    // 40,000,000 * (1 - 0.0015) = 39,940,000; * (1 - 0.005) = 39,740,300
    expect(minOut(quote, WHBAR, 100_000_000_000n, 50)).toBe(39_740_300n);
    expect(minOut(quote, WHBAR, 100_000_000_000n, 0)).toBe(39_940_000n);
    // 1 tinybar is worth 0.0004 USDC units: rounds down to nothing
    expect(minOut(quote, WHBAR, 1n, 50)).toBe(0n);
  });

  it('refuses a token the pool does not hold, and bad margins', () => {
    expect(() => spotOut(quote, USDT, 1n)).toThrow();
    expect(() => spotOut(quote, WHBAR, -1n)).toThrow();
    expect(() => minOut(quote, WHBAR, 1n, 10_000)).toThrow();
    expect(() => minOut(quote, WHBAR, 1n, -1)).toThrow();
    expect(() => minOut(quote, WHBAR, 1n, 0.5)).toThrow();
    expect(() => minOut({ ...quote, feePips: 1_000_000 }, WHBAR, 1n, 50)).toThrow();
    expect(() => spotOut({ ...quote, sqrtPriceX96: 0n }, WHBAR, 1n)).toThrow();
  });
});

describe('the stop sale plan', () => {
  it('sells in four equal slices by default, each with its own minimum', () => {
    const plan = planStopSale({ sell: { token: WHBAR, amount: 100_000_000_000n }, forToken: USDC, pool: quote });
    expect(plan).toHaveLength(4);
    for (const slice of plan) {
      // 250 WHBAR -> 10 USDC spot -> 9,985,000 after the fee -> 9,935,075 after the margin
      expect(slice).toEqual({
        kind: 'swap',
        venueId: POOL,
        give: { token: WHBAR, amount: 25_000_000_000n },
        min: { token: USDC, amount: 9_935_075n },
      });
    }
  });

  it('puts the remainder in the last slice, so the slices add up exactly', () => {
    const plan = planStopSale({ sell: { token: WHBAR, amount: 100_000_000_003n }, forToken: USDC, pool: quote });
    expect(plan.map((s) => s.give.amount)).toEqual([25_000_000_000n, 25_000_000_000n, 25_000_000_000n, 25_000_000_003n]);
    expect(plan.reduce((sum, s) => sum + s.give.amount, 0n)).toBe(100_000_000_003n);
  });

  it('adds up exactly for awkward totals and slice counts', () => {
    for (const total of [1n, 2n, 3n, 4n, 5n, 7n, 999n, 10n ** 11n + 1n, 123_456_789_012_345n]) {
      for (const slices of [1, 2, 3, 4, 7]) {
        const plan = planStopSale({ sell: { token: WHBAR, amount: total }, forToken: USDC, pool: quote, slices });
        expect(plan.reduce((sum, s) => sum + s.give.amount, 0n)).toBe(total);
        expect(plan.length).toBeLessThanOrEqual(slices);
        expect(plan.every((s) => s.give.amount > 0n)).toBe(true);
      }
    }
  });

  it('makes fewer slices, never empty ones, when the total is smaller than the slice count', () => {
    const plan = planStopSale({ sell: { token: WHBAR, amount: 3n }, forToken: USDC, pool: quote });
    expect(plan.map((s) => s.give.amount)).toEqual([1n, 1n, 1n]);
  });

  it('plans nothing for a zero amount', () => {
    expect(planStopSale({ sell: { token: WHBAR, amount: 0n }, forToken: USDC, pool: quote })).toEqual([]);
  });

  it('honours a custom slice count and margin', () => {
    const plan = planStopSale({ sell: { token: WHBAR, amount: 100_000_000_000n }, forToken: USDC, pool: quote, slices: 2, slippageBps: 100 });
    // 500 WHBAR -> 20 USDC spot -> 19,970,000 after the fee -> 19,770,300 after a 1% margin
    expect(plan.map((s) => s.min.amount)).toEqual([19_770_300n, 19_770_300n]);
  });

  it('refuses a sale the pool cannot make', () => {
    expect(() => planStopSale({ sell: { token: USDT, amount: 5n }, forToken: USDC, pool: quote })).toThrow();
    expect(() => planStopSale({ sell: { token: WHBAR, amount: 5n }, forToken: USDT, pool: quote })).toThrow();
    expect(() => planStopSale({ sell: { token: USDC, amount: 5n }, forToken: USDC, pool: quote })).toThrow();
    expect(() => planStopSale({ sell: { token: WHBAR, amount: -5n }, forToken: USDC, pool: quote })).toThrow();
    expect(() => planStopSale({ sell: { token: WHBAR, amount: 5n }, forToken: USDC, pool: quote, slices: 0 })).toThrow();
    expect(() => planStopSale({ sell: { token: WHBAR, amount: 10n ** 12n }, forToken: USDC, pool: quote, slices: MAX_STOP_SALE_SLICES + 1 })).toThrow();
    expect(planStopSale({ sell: { token: WHBAR, amount: 10n ** 12n }, forToken: USDC, pool: quote, slices: MAX_STOP_SALE_SLICES })).toHaveLength(MAX_STOP_SALE_SLICES);
  });
});

describe('sumByToken', () => {
  it('adds amounts per token', () => {
    expect(
      sumByToken([
        { token: WHBAR, amount: 5n },
        { token: USDC, amount: 1n },
        { token: WHBAR, amount: 7n },
      ]),
    ).toEqual([
      { token: WHBAR, amount: 12n },
      { token: USDC, amount: 1n },
    ]);
  });
});
