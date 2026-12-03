import { describe, expect, it } from 'vitest';
import {
  amount0ForLiquidity,
  amount1ForLiquidity,
  amountsForLiquidity,
  feesFromGrowth,
  liquidityForAmounts,
  MAX_SQRT_RATIO,
  MAX_TICK,
  MIN_SQRT_RATIO,
  MIN_TICK,
  positionAmounts,
  positionValueUsd,
  Q128,
  sqrtPriceToPrice,
  sqrtRatioAtTick,
  tickAtSqrtRatio,
  tickInRange,
  tickToPrice,
  toUnits,
} from '../../src/score/clmath.js';

// Reference values below are the published results of Uniswap V3's own tests:
// v3-core test/TickMath.spec.ts with its snapshot file, v3-core test/SqrtPriceMath.spec.ts and
// v3-periphery test/LiquidityAmounts.spec.ts.

const SQRT_AT_TICK: [number, bigint][] = [
  [-50, 79030349367926598376800521322n],
  [-100, 78833030112140176575862854579n],
  [-250, 78244023372248365697264290337n],
  [-500, 77272108795590369356373805297n],
  [-1000, 75364347830767020784054125655n],
  [-2500, 69919044979842180277688105136n],
  [-3000, 68192822843687888778582228483n],
  [-4000, 64867181785621769311890333195n],
  [-5000, 61703726247759831737814779831n],
  [-50000, 6504256538020985011912221507n],
  [-150000, 43836292794701720435367485n],
  [-250000, 295440463448801648376846n],
  [-500000, 1101692437043807371n],
  [-738203, 7409801140451n],
  [50, 79426470787362580746886972461n],
  [100, 79625275426524748796330556128n],
  [250, 80224679980005306637834519095n],
  [500, 81233731461783161732293370115n],
  [1000, 83290069058676223003182343270n],
  [2500, 89776708723587163891445672585n],
  [3000, 92049301871182272007977902845n],
  [4000, 96768528593268422080558758223n],
  [5000, 101729702841318637793976746270n],
  [50000, 965075977353221155028623082916n],
  [150000, 143194173941309278083010301478497n],
  [250000, 21246587762933397357449903968194344n],
  [500000, 5697689776495288729098254600827762987878n],
  [738203, 847134979253254120489401328389043031315994541n],
];

const TICK_AT_SQRT: [bigint, number][] = [
  [4295128739n, -887272],
  [79228162514264337593543n, -276325],
  [79228162514264337593543950n, -138163],
  [9903520314283042199192993792n, -41591],
  [28011385487393069959365969113n, -20796],
  [56022770974786139918731938227n, -6932],
  [79228162514264337593543950336n, 0],
  [112045541949572279837463876454n, 6931],
  [224091083899144559674927752909n, 20795],
  [633825300114114700748351602688n, 41590],
  [79228162514264337593543950336000n, 138162],
  [79228162514264337593543950336000000n, 276324],
  [1461446703485210103287273052203988822378723970341n, 887271],
];

// floor(sqrt(a / b) * 2^96), the helper Uniswap's tests call encodePriceSqrt(a, b).
const P_1_1 = 79228162514264337593543950336n;
const P_100_110 = 75541088972021052632782079082n;
const P_110_100 = 83095197869223157896060286990n;
const P_99_110 = 75162434512514379355924140470n;
const P_111_100 = 83472048772503575395058907992n;
const P_121_100 = 87150978765690771352898345369n;

describe('sqrtRatioAtTick', () => {
  it('matches the pool contract at the ends of the tick range', () => {
    expect(sqrtRatioAtTick(MIN_TICK)).toBe(4295128739n);
    expect(sqrtRatioAtTick(MIN_TICK)).toBe(MIN_SQRT_RATIO);
    expect(sqrtRatioAtTick(MIN_TICK + 1)).toBe(4295343490n);
    expect(sqrtRatioAtTick(MAX_TICK - 1)).toBe(1461373636630004318706518188784493106690254656249n);
    expect(sqrtRatioAtTick(MAX_TICK)).toBe(1461446703485210103287273052203988822378723970342n);
    expect(sqrtRatioAtTick(MAX_TICK)).toBe(MAX_SQRT_RATIO);
    expect(sqrtRatioAtTick(0)).toBe(1n << 96n);
  });

  it.each(SQRT_AT_TICK)('tick %i gives the published value', (tick, expected) => {
    expect(sqrtRatioAtTick(tick)).toBe(expected);
  });

  it('refuses a tick outside the range, or one that is not a whole number', () => {
    expect(() => sqrtRatioAtTick(MIN_TICK - 1)).toThrow();
    expect(() => sqrtRatioAtTick(MAX_TICK + 1)).toThrow();
    expect(() => sqrtRatioAtTick(1.5)).toThrow();
    expect(() => sqrtRatioAtTick(Number.NaN)).toThrow();
  });
});

describe('tickAtSqrtRatio', () => {
  it.each(TICK_AT_SQRT)('ratio %s gives the published tick', (ratio, expected) => {
    expect(tickAtSqrtRatio(ratio)).toBe(expected);
  });

  it('matches the pool contract next to the ends', () => {
    expect(tickAtSqrtRatio(4295343490n)).toBe(MIN_TICK + 1);
    expect(tickAtSqrtRatio(1461373636630004318706518188784493106690254656249n)).toBe(MAX_TICK - 1);
  });

  it('refuses a ratio outside the range', () => {
    expect(() => tickAtSqrtRatio(MIN_SQRT_RATIO - 1n)).toThrow();
    expect(() => tickAtSqrtRatio(MAX_SQRT_RATIO)).toThrow();
  });

  it('undoes sqrtRatioAtTick, and a ratio one unit lower belongs to the tick below', () => {
    for (const tick of [-887271, -76440, -1, 0, 1, 30, 75480, 76437, 77400, 887271]) {
      const ratio = sqrtRatioAtTick(tick);
      expect(tickAtSqrtRatio(ratio)).toBe(tick);
      expect(tickAtSqrtRatio(ratio - 1n)).toBe(tick - 1);
    }
  });
});

describe('token amounts for a liquidity', () => {
  const E18 = 10n ** 18n;

  it('amount0 between price 1 and 1.21 for liquidity 1e18 (SqrtPriceMath)', () => {
    expect(amount0ForLiquidity(P_1_1, P_121_100, E18, true)).toBe(90909090909090910n);
    expect(amount0ForLiquidity(P_1_1, P_121_100, E18, false)).toBe(90909090909090909n);
  });

  it('amount1 between price 1 and 1.21 for liquidity 1e18 (SqrtPriceMath)', () => {
    expect(amount1ForLiquidity(P_1_1, P_121_100, E18, true)).toBe(100000000000000000n);
    expect(amount1ForLiquidity(P_1_1, P_121_100, E18, false)).toBe(99999999999999999n);
  });

  it('is zero for zero liquidity or an empty price span', () => {
    expect(amount0ForLiquidity(P_1_1, P_121_100, 0n, true)).toBe(0n);
    expect(amount1ForLiquidity(P_1_1, P_121_100, 0n, true)).toBe(0n);
    expect(amount0ForLiquidity(P_1_1, P_1_1, E18, true)).toBe(0n);
    expect(amount1ForLiquidity(P_1_1, P_1_1, E18, true)).toBe(0n);
  });

  it('does not care which bound is given first', () => {
    expect(amount0ForLiquidity(P_121_100, P_1_1, E18)).toBe(amount0ForLiquidity(P_1_1, P_121_100, E18));
    expect(amount1ForLiquidity(P_121_100, P_1_1, E18)).toBe(amount1ForLiquidity(P_1_1, P_121_100, E18));
  });

  it('price inside the range (LiquidityAmounts)', () => {
    expect(amountsForLiquidity(P_1_1, P_100_110, P_110_100, 2148n)).toEqual({ amount0: 99n, amount1: 99n });
  });
  it('price below the range: all token0 (LiquidityAmounts)', () => {
    expect(amountsForLiquidity(P_99_110, P_100_110, P_110_100, 1048n)).toEqual({ amount0: 99n, amount1: 0n });
  });
  it('price above the range: all token1 (LiquidityAmounts)', () => {
    expect(amountsForLiquidity(P_111_100, P_100_110, P_110_100, 2097n)).toEqual({ amount0: 0n, amount1: 199n });
  });
  it('price on the lower bound (LiquidityAmounts)', () => {
    expect(amountsForLiquidity(P_100_110, P_100_110, P_110_100, 1048n)).toEqual({ amount0: 99n, amount1: 0n });
  });
  it('price on the upper bound (LiquidityAmounts)', () => {
    expect(amountsForLiquidity(P_110_100, P_100_110, P_110_100, 2097n)).toEqual({ amount0: 0n, amount1: 199n });
  });

  it('refuses negative liquidity', () => {
    expect(() => amountsForLiquidity(P_1_1, P_100_110, P_110_100, -1n)).toThrow();
  });
});

describe('liquidity for token amounts (LiquidityAmounts)', () => {
  it('price inside the range', () => {
    expect(liquidityForAmounts(P_1_1, P_100_110, P_110_100, 100n, 200n)).toBe(2148n);
  });
  it('price below the range', () => {
    expect(liquidityForAmounts(P_99_110, P_100_110, P_110_100, 100n, 200n)).toBe(1048n);
  });
  it('price above the range', () => {
    expect(liquidityForAmounts(P_111_100, P_100_110, P_110_100, 100n, 200n)).toBe(2097n);
  });
  it('price on the lower bound', () => {
    expect(liquidityForAmounts(P_100_110, P_100_110, P_110_100, 100n, 200n)).toBe(1048n);
  });
  it('price on the upper bound', () => {
    expect(liquidityForAmounts(P_110_100, P_100_110, P_110_100, 100n, 200n)).toBe(2097n);
  });
});

describe('ranges and fees', () => {
  it('counts the lower tick as inside and the upper tick as outside', () => {
    expect(tickInRange(-61, -60, 60)).toBe(false);
    expect(tickInRange(-60, -60, 60)).toBe(true);
    expect(tickInRange(59, -60, 60)).toBe(true);
    expect(tickInRange(60, -60, 60)).toBe(false);
  });

  it('positionAmounts refuses an upside-down range', () => {
    expect(() => positionAmounts(P_1_1, 60, -60, 1n)).toThrow();
    expect(() => positionAmounts(P_1_1, 60, 60, 1n)).toThrow();
  });

  it('turns a rise in fee growth into tokens, rounding down', () => {
    // growth of 2^128 means one smallest unit of fee per unit of liquidity
    expect(feesFromGrowth(1000n, 0n, Q128)).toBe(1000n);
    expect(feesFromGrowth(1000n, 5n * Q128, 5n * Q128 + Q128 / 3n)).toBe(333n);
    expect(feesFromGrowth(0n, 0n, Q128)).toBe(0n);
  });

  it('handles the fee-growth counter wrapping past 2^256', () => {
    const top = (1n << 256n) - Q128; // one step below the wrap
    expect(feesFromGrowth(7n, top, Q128)).toBe(14n); // rose by 2 * 2^128 across the wrap
  });
});

describe('display helpers', () => {
  it('reads the HBAR price off a real pool tick', () => {
    // SaucerSwap V2 USDC/WHBAR on Hedera mainnet stood at tick 76437 on 3 Dec 2026 with HBAR near $0.0479.
    // token0 is USDC (6 decimals), token1 is WHBAR (8 decimals), so the pool price is WHBAR per USDC.
    const whbarPerUsdc = tickToPrice(76437, 6, 8);
    expect(whbarPerUsdc).toBeGreaterThan(20.8);
    expect(whbarPerUsdc).toBeLessThan(20.95);
    expect(1 / whbarPerUsdc).toBeCloseTo(0.0479, 4);
  });

  it('gives the same price from the tick and from its sqrt ratio', () => {
    for (const tick of [-76437, -1000, 0, 1000, 76437]) {
      const fromSqrt = sqrtPriceToPrice(sqrtRatioAtTick(tick), 6, 8);
      expect(fromSqrt / tickToPrice(tick, 6, 8)).toBeCloseTo(1, 9);
    }
  });

  it('1.0001^tick: price doubles about every 6932 ticks', () => {
    expect(tickToPrice(6932, 18, 18)).toBeCloseTo(2.0001, 3);
    expect(tickToPrice(0, 18, 18)).toBe(1);
  });

  it('turns raw amounts into whole tokens', () => {
    expect(toUnits(1_500_000n, 6)).toBe(1.5);
    expect(toUnits(123_456_789n, 8)).toBe(1.23456789);
    expect(toUnits(0n, 8)).toBe(0);
    expect(() => toUnits(1n, -1)).toThrow();
  });

  it('values a position in dollars', () => {
    // Liquidity 2148 over prices 100/110 .. 110/100 at price 1 holds 99 of each token (see above).
    // With no decimals, token0 at $2 and token1 at $3: 99 * 2 + 99 * 3 = 495.
    const lower = tickAtSqrtRatio(P_100_110); // -954
    const upper = tickAtSqrtRatio(P_110_100) + 1; // 954
    expect(lower).toBe(-954);
    expect(upper).toBe(954);
    const usd = positionValueUsd(P_1_1, lower, upper, 2148n, { decimals: 0, usd: 2 }, { decimals: 0, usd: 3 });
    expect(usd).toBeGreaterThanOrEqual(490);
    expect(usd).toBeLessThanOrEqual(500);
  });
});
