import { describe, expect, it } from 'vitest';
import {
  MAX_SQRT_RATIO,
  MAX_TICK,
  MIN_SQRT_RATIO,
  MIN_TICK,
  Q96,
  amountsForLiquidity,
  feeGrowthInside,
  feesEarned,
  isqrt,
  liquidityForAmounts,
  mintOutcome,
  priceToken1PerToken0,
  rangeAroundTick,
  snapTick,
  sqrtPriceAfterMove,
  sqrtRatioAtTick,
  tickAtSqrtRatio,
} from '../../src/venues/v3-math.js';

describe('tick maths', () => {
  it('matches the pool contract at the fixed points', () => {
    expect(sqrtRatioAtTick(0)).toBe(Q96);
    expect(sqrtRatioAtTick(MIN_TICK)).toBe(MIN_SQRT_RATIO);
    expect(sqrtRatioAtTick(MAX_TICK)).toBe(MAX_SQRT_RATIO);
  });

  it('agrees with 1.0001^(tick/2) for every power of two, both signs', () => {
    for (let bit = 0; bit < 20; bit++) {
      for (const tick of [1 << bit, -(1 << bit)]) {
        if (Math.abs(tick) > MAX_TICK) continue;
        const exact = Math.exp((tick / 2) * Math.log(1.0001));
        const got = Number(sqrtRatioAtTick(tick)) / Number(Q96);
        expect(Math.abs(got / exact - 1)).toBeLessThan(1e-9);
      }
    }
  });

  it('brackets a price read from a live pool', () => {
    // SaucerSwap V2 USDC/HBAR on Hedera testnet reported this pair together in slot0.
    const sqrtPrice = 517227061564853822410633824671n;
    expect(sqrtRatioAtTick(37524) <= sqrtPrice).toBe(true);
    expect(sqrtRatioAtTick(37525) > sqrtPrice).toBe(true);
    expect(tickAtSqrtRatio(sqrtPrice)).toBe(37524);
  });

  it('round-trips ticks through their sqrt ratio', () => {
    for (const tick of [MIN_TICK, -500_000, -37524, -1, 0, 1, 60, 37524, 76437, 500_000, MAX_TICK - 1]) {
      expect(tickAtSqrtRatio(sqrtRatioAtTick(tick))).toBe(tick);
    }
  });

  it('refuses ticks and prices outside the usable range', () => {
    expect(() => sqrtRatioAtTick(MAX_TICK + 1)).toThrow();
    expect(() => sqrtRatioAtTick(1.5)).toThrow();
    expect(() => tickAtSqrtRatio(MIN_SQRT_RATIO - 1n)).toThrow();
    expect(() => tickAtSqrtRatio(MAX_SQRT_RATIO)).toThrow();
  });
});

describe('liquidity maths', () => {
  const lower = sqrtRatioAtTick(36480);
  const upper = sqrtRatioAtTick(38520);
  const price = sqrtRatioAtTick(37524);

  it('takes no more than the amounts offered and uses one side fully', () => {
    const offered0 = 4_600_000n;
    const offered1 = 200_000_000n;
    const { liquidity, amount0, amount1 } = mintOutcome(price, lower, upper, offered0, offered1);
    expect(liquidity > 0n).toBe(true);
    expect(amount0 <= offered0).toBe(true);
    expect(amount1 <= offered1).toBe(true);
    // The binding side is used to within rounding.
    const slack0 = offered0 - amount0;
    const slack1 = offered1 - amount1;
    expect(slack0 < 10n || slack1 < 10n).toBe(true);
  });

  it('pays out no more on a burn than it took on the mint', () => {
    const { liquidity, amount0, amount1 } = mintOutcome(price, lower, upper, 4_600_000n, 200_000_000n);
    const out = amountsForLiquidity(price, lower, upper, liquidity, false);
    expect(out.amount0 <= amount0).toBe(true);
    expect(out.amount1 <= amount1).toBe(true);
    expect(amount0 - out.amount0 <= 1n).toBe(true);
    expect(amount1 - out.amount1 <= 1n).toBe(true);
  });

  it('holds only token0 below the range and only token1 above it', () => {
    const liquidity = 1_000_000_000n;
    const below = amountsForLiquidity(sqrtRatioAtTick(30000), lower, upper, liquidity, false);
    expect(below.amount1).toBe(0n);
    expect(below.amount0 > 0n).toBe(true);
    const above = amountsForLiquidity(sqrtRatioAtTick(40000), lower, upper, liquidity, false);
    expect(above.amount0).toBe(0n);
    expect(above.amount1 > 0n).toBe(true);
    expect(liquidityForAmounts(sqrtRatioAtTick(30000), lower, upper, below.amount0, 0n) <= liquidity).toBe(true);
  });

  it('refuses an empty range', () => {
    expect(() => liquidityForAmounts(price, lower, lower, 1n, 1n)).toThrow();
  });
});

describe('price helpers', () => {
  it('takes integer square roots exactly', () => {
    expect(isqrt(0n)).toBe(0n);
    expect(isqrt(1n)).toBe(1n);
    expect(isqrt(15n)).toBe(3n);
    expect(isqrt(16n)).toBe(4n);
    const big = 123456789012345678901234567890n;
    expect(isqrt(big * big)).toBe(big);
    expect(isqrt(big * big - 1n)).toBe(big - 1n);
  });

  it('moves a price by basis points', () => {
    const start = sqrtRatioAtTick(37524);
    const up = sqrtPriceAfterMove(start, 50);
    const down = sqrtPriceAfterMove(start, -50);
    const ratio = (x: bigint): number => (Number(x) / Number(start)) ** 2;
    expect(ratio(up)).toBeCloseTo(1.005, 9);
    expect(ratio(down)).toBeCloseTo(0.995, 9);
    expect(() => sqrtPriceAfterMove(start, -10_000)).toThrow();
  });

  it('reads a whole-token price with the decimals applied', () => {
    // USDC has 6 decimals and HBAR 8: at tick 37524 one USDC buys about 0.426 HBAR on this test pool.
    const hbarPerUsdc = priceToken1PerToken0(sqrtRatioAtTick(37524), 6, 8);
    expect(hbarPerUsdc).toBeCloseTo(1.0001 ** 37524 / 100, 6);
    expect(1 / hbarPerUsdc).toBeGreaterThan(2.3);
    expect(1 / hbarPerUsdc).toBeLessThan(2.4);
  });

  it('snaps ticks outward to the spacing', () => {
    expect(snapTick(37524, 60, 'down')).toBe(37500);
    expect(snapTick(37524, 60, 'up')).toBe(37560);
    expect(snapTick(-37524, 60, 'down')).toBe(-37560);
    expect(snapTick(-37524, 60, 'up')).toBe(-37500);
    expect(snapTick(37500, 60, 'up')).toBe(37500);
    expect(snapTick(MAX_TICK, 60, 'up')).toBe(887220);
    expect(snapTick(MIN_TICK, 60, 'down')).toBe(-887220);
  });

  it('builds a range that covers the asked percentage on both sides', () => {
    for (const pricedInToken0 of [true, false]) {
      const { tickLower, tickUpper } = rangeAroundTick(37524, 60, 10, pricedInToken0);
      expect(tickLower % 60).toBe(0);
      expect(tickUpper % 60).toBe(0);
      const lowFactor = 1.0001 ** (tickLower - 37524); // token1 per token0, relative to now
      const highFactor = 1.0001 ** (tickUpper - 37524);
      if (pricedInToken0) {
        // The quoted price is the inverse, so its low end is the range's upper tick.
        expect(1 / highFactor).toBeLessThanOrEqual(0.9);
        expect(1 / lowFactor).toBeGreaterThanOrEqual(1.1);
      } else {
        expect(lowFactor).toBeLessThanOrEqual(0.9);
        expect(highFactor).toBeGreaterThanOrEqual(1.1);
      }
      // ...and not wildly more: within one spacing step of the exact bound.
      expect(tickUpper - tickLower).toBeLessThan(2008 + 2 * 60 + 2);
    }
    expect(() => rangeAroundTick(0, 60, 0, false)).toThrow();
    expect(() => rangeAroundTick(0, 60, 100, false)).toThrow();
  });
});

describe('fee maths', () => {
  it('credits growth times liquidity', () => {
    const q128 = 1n << 128n;
    expect(feesEarned(5n * q128, 2n * q128, 1000n)).toBe(3000n);
  });

  it('handles the counters wrapping around', () => {
    const max = (1n << 256n) - 1n;
    const q128 = 1n << 128n;
    // last was just below the wrap point, now is just past it: growth of 2 * 2^128.
    expect(feesEarned(q128, (max - q128 + 1n) & max, 7n)).toBe(14n);
  });

  it('takes inside growth as global less the two outside parts', () => {
    // In range: both boundary counters are used as stored.
    expect(feeGrowthInside(100, 0, 200, 1000n, 100n, 250n)).toBe(650n);
    // Price below the range: growth below is global less the lower tick's counter.
    expect(feeGrowthInside(-10, 0, 200, 1000n, 100n, 250n)).toBe((1000n - 900n - 250n) & ((1n << 256n) - 1n));
    // Price at or above the upper tick: growth above is global less the upper tick's counter.
    expect(feeGrowthInside(200, 0, 200, 1000n, 100n, 250n)).toBe(150n);
  });
});
