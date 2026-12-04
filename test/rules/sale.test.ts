import { describe, expect, it } from 'vitest';
import { MAX_STOP_SALE_SLICES, minOut, NATIVE_HBAR, planStopSale, poolPairs, poolQuoteOf, poolSide, sameAsset, spotOut, sumByToken } from '../../src/rules/sale.js';
import type { VenueRef } from '../../src/types.js';
import { HBAR as VENUE_HBAR } from '../../src/venues/pool.js';
import { HBAR, POOL, quote, SQRT_50, USDC, USDT, venue, WHBAR } from './fixtures.js';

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

  it('adds up exactly for awkward totals and slice counts, and every slice has a minimum above zero', () => {
    for (const total of [7_500n, 10_000n, 10_001n, 99_999n, 10n ** 11n + 1n, 123_456_789_012_345n]) {
      for (const slices of [1, 2, 3, 4, 7]) {
        const plan = planStopSale({ sell: { token: WHBAR, amount: total }, forToken: USDC, pool: quote, slices });
        expect(plan.reduce((sum, s) => sum + s.give.amount, 0n)).toBe(total);
        expect(plan.length).toBeGreaterThanOrEqual(1);
        expect(plan.length).toBeLessThanOrEqual(slices);
        expect(plan.every((s) => s.give.amount > 0n && s.min.amount > 0n)).toBe(true);
      }
    }
  });

  it('makes fewer slices, never empty ones, when the total is smaller than the slice count', () => {
    // A pool at one for one with no fee: one unit in is worth one unit out, so even one unit has a minimum.
    const even = { venueId: POOL, token0: USDT, token1: USDC, sqrtPriceX96: 1n << 96n, feePips: 0 };
    const plan = planStopSale({ sell: { token: USDT, amount: 3n }, forToken: USDC, pool: even, slippageBps: 0 });
    expect(plan.map((s) => [s.give.amount, s.min.amount])).toEqual([[1n, 1n], [1n, 1n], [1n, 1n]]);
  });

  it('makes fewer, larger slices where equal slices would be too small to carry a minimum', () => {
    // 4,000 tinybars are worth 1.6 USDC units: after the fee and the margin the minimum rounds down to nothing.
    expect(minOut(quote, WHBAR, 4_000n, 50)).toBe(0n);
    expect(minOut(quote, WHBAR, 8_000n, 50)).toBe(1n);
    const plan = planStopSale({ sell: { token: WHBAR, amount: 16_000n }, forToken: USDC, pool: quote });
    expect(plan.map((s) => [s.give.amount, s.min.amount])).toEqual([[8_000n, 1n], [8_000n, 1n]]);
  });

  it('plans nothing for an amount too small to have a minimum even in one piece', () => {
    for (const dust of [1n, 3n, 999n, 6_000n]) {
      expect(planStopSale({ sell: { token: WHBAR, amount: dust }, forToken: USDC, pool: quote })).toEqual([]);
    }
    // A pool with no price is still refused, not read as dust.
    expect(() => planStopSale({ sell: { token: WHBAR, amount: 3n }, forToken: USDC, pool: { ...quote, sqrtPriceX96: 0n } })).toThrow();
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

describe('HBAR and the wrapped token are one asset', () => {
  it('uses the same name for the native coin as the venue adapters do', () => {
    expect(NATIVE_HBAR).toBe(VENUE_HBAR);
  });

  it('matches the two names only when told the wrapped id', () => {
    expect(sameAsset(HBAR, WHBAR, WHBAR)).toBe(true);
    expect(sameAsset(WHBAR, HBAR, WHBAR)).toBe(true);
    expect(sameAsset(HBAR, HBAR)).toBe(true);
    expect(sameAsset(HBAR, WHBAR)).toBe(false);
    expect(sameAsset(HBAR, WHBAR, '')).toBe(false);
    expect(sameAsset(HBAR, USDC, WHBAR)).toBe(false);
    expect(sameAsset(USDT, WHBAR, WHBAR)).toBe(false);
  });

  it('finds the HBAR side of a pool that pairs the wrapped token', () => {
    expect(poolSide(quote, HBAR, WHBAR)).toBe(1);
    expect(poolSide(quote, WHBAR, WHBAR)).toBe(1);
    expect(poolSide(quote, USDC, WHBAR)).toBe(0);
    expect(poolSide(quote, HBAR)).toBe(-1);
    expect(poolPairs(quote, HBAR, USDC, WHBAR)).toBe(true);
    expect(poolPairs(quote, HBAR, USDC)).toBe(false);
    expect(poolPairs(quote, HBAR, WHBAR, WHBAR)).toBe(false); // one side, named twice
    expect(poolPairs(quote, USDT, USDC, WHBAR)).toBe(false);
  });

  it('prices an HBAR amount off the wrapped side', () => {
    expect(spotOut(quote, HBAR, 100_000_000_000n, WHBAR)).toBe(40_000_000n);
    expect(minOut(quote, HBAR, 100_000_000_000n, 50, WHBAR)).toBe(39_740_300n);
    expect(() => spotOut(quote, HBAR, 1n)).toThrow();
  });

  it('plans the sale of an HBAR holding through the wrapped pool, giving HBAR by its native name', () => {
    const plan = planStopSale({ sell: { token: HBAR, amount: 100_000_000_000n }, forToken: USDC, pool: quote, wrappedHbar: WHBAR });
    expect(plan).toHaveLength(4);
    for (const slice of plan) {
      expect(slice).toEqual({ kind: 'swap', venueId: POOL, give: { token: HBAR, amount: 25_000_000_000n }, min: { token: USDC, amount: 9_935_075n } });
    }
    // An amount named by the wrapped id is the same sale, under the native name.
    expect(planStopSale({ sell: { token: WHBAR, amount: 100_000_000_000n }, forToken: USDC, pool: quote, wrappedHbar: WHBAR })).toEqual(plan);
    // A pool quoted with its HBAR side under the native name works the same way.
    const native = { ...quote, token1: HBAR };
    expect(planStopSale({ sell: { token: HBAR, amount: 100_000_000_000n }, forToken: USDC, pool: native })).toEqual(plan);
    expect(planStopSale({ sell: { token: WHBAR, amount: 100_000_000_000n }, forToken: USDC, pool: native, wrappedHbar: WHBAR })).toEqual(plan);
  });

  it('refuses an HBAR sale when it is not told which token wraps it', () => {
    expect(() => planStopSale({ sell: { token: HBAR, amount: 100_000_000_000n }, forToken: USDC, pool: quote })).toThrow(/does not pair/);
    expect(() => planStopSale({ sell: { token: HBAR, amount: 5n }, forToken: WHBAR, pool: quote, wrappedHbar: WHBAR })).toThrow(/already the target/);
  });
});

describe('a pool quote from what an adapter reports', () => {
  const ref: Pick<VenueRef, 'id' | 'kind' | 'tokens'> = { id: POOL, kind: 'saucerswap-v2-pool', tokens: [USDC, WHBAR] };

  it('takes the token order from the venue and the price and fee from its state', () => {
    expect(poolQuoteOf(ref, venue(78000))).toEqual({ venueId: POOL, token0: USDC, token1: WHBAR, sqrtPriceX96: SQRT_50, feePips: 1500 });
  });

  it('refuses a venue that is not a pool, a state for another venue, and a state with no pool price', () => {
    expect(() => poolQuoteOf({ ...ref, kind: 'token-holding' }, venue(78000))).toThrow(/not a pool/);
    expect(() => poolQuoteOf(ref, venue(78000, 'elsewhere'))).toThrow(/venue state is for/);
    expect(() => poolQuoteOf(ref, { ...venue(78000), pool: undefined })).toThrow(/no pool price/);
    expect(() => poolQuoteOf({ ...ref, tokens: [USDC] }, venue(78000))).toThrow(/two tokens/);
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
