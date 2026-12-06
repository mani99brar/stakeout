// Concentrated-liquidity arithmetic for SaucerSwap V2 (the Uniswap V3 pool maths), carried over line for line from
// the product's src/venues/v3-math.ts at commit 1da2124: exact integer maths on BigInt, so the amounts a position
// holds come out as the pool contract itself would pay them. Only the reading half is carried over.
//
// A pool's price is stored as sqrtPriceX96 = sqrt(token1 per token0) * 2^96, both in smallest units.
// A tick is the integer i with price = 1.0001^i.

export const Q96 = 1n << 96n;
export const Q128 = 1n << 128n;
export const MAX_UINT128 = (1n << 128n) - 1n;
export const MAX_UINT256 = (1n << 256n) - 1n;
export const MIN_TICK = -887272;
export const MAX_TICK = 887272;

const TICK_FACTORS = [
  0xfffcb933bd6fad37aa2d162d1a594001n,
  0xfff97272373d413259a46990580e213an,
  0xfff2e50f5f656932ef12357cf3c7fdccn,
  0xffe5caca7e10e4e61c3624eaa0941cd0n,
  0xffcb9843d60f6159c9db58835c926644n,
  0xff973b41fa98c081472e6896dfb254c0n,
  0xff2ea16466c96a3843ec78b326b52861n,
  0xfe5dee046a99a2a811c461f1969c3053n,
  0xfcbe86c7900a88aedcffc83b479aa3a4n,
  0xf987a7253ac413176f2b074cf7815e54n,
  0xf3392b0822b70005940c7a398e4b70f3n,
  0xe7159475a2c29b7443b29c7fa6e889d9n,
  0xd097f3bdfd2022b8845ad8f792aa5825n,
  0xa9f746462d870fdf8a65dc1f90e061e5n,
  0x70d869a156d2a1b890bb3df62baf32f7n,
  0x31be135f97d08fd981231505542fcfa6n,
  0x9aa508b5b7a84e1c677de54f3e99bc9n,
  0x5d6af8dedb81196699c329225ee604n,
  0x2216e584f5fa1ea926041bedfe98n,
  0x48a170391f7dc42444e8fa2n,
];

/** sqrt(1.0001^tick) * 2^96, rounded up, exactly as the pool's TickMath does. */
export function sqrtRatioAtTick(tick) {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) throw new Error(`tick out of range: ${tick}`);
  const abs = Math.abs(tick);
  let ratio = Q128;
  for (let i = 0; i < TICK_FACTORS.length; i++) {
    if (abs & (1 << i)) ratio = (ratio * TICK_FACTORS[i]) >> 128n;
  }
  if (tick > 0) ratio = MAX_UINT256 / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

const mulDiv = (a, b, d) => (a * b) / d;
const mulDivUp = (a, b, d) => {
  const p = a * b;
  return p / d + (p % d === 0n ? 0n : 1n);
};
const divUp = (a, b) => a / b + (a % b === 0n ? 0n : 1n);
const ordered = (a, b) => (a <= b ? [a, b] : [b, a]);

/** Token0 held by `liquidity` between two sqrt prices. The pool rounds up when it takes and down when it pays. */
export function amount0ForLiquidity(sqrtA, sqrtB, liquidity, roundUp) {
  const [lo, hi] = ordered(sqrtA, sqrtB);
  const numerator = liquidity << 96n;
  const span = hi - lo;
  return roundUp ? divUp(mulDivUp(numerator, span, hi), lo) : mulDiv(numerator, span, hi) / lo;
}

/** Token1 held by `liquidity` between two sqrt prices. */
export function amount1ForLiquidity(sqrtA, sqrtB, liquidity, roundUp) {
  const [lo, hi] = ordered(sqrtA, sqrtB);
  return roundUp ? mulDivUp(liquidity, hi - lo, Q96) : mulDiv(liquidity, hi - lo, Q96);
}

/** Both token amounts that `liquidity` in [sqrtLower, sqrtUpper] represents at the current price. */
export function amountsForLiquidity(sqrtPriceX96, sqrtLower, sqrtUpper, liquidity, roundUp) {
  const [lo, hi] = ordered(sqrtLower, sqrtUpper);
  if (sqrtPriceX96 <= lo) return { amount0: amount0ForLiquidity(lo, hi, liquidity, roundUp), amount1: 0n };
  if (sqrtPriceX96 >= hi) return { amount0: 0n, amount1: amount1ForLiquidity(lo, hi, liquidity, roundUp) };
  return {
    amount0: amount0ForLiquidity(sqrtPriceX96, hi, liquidity, roundUp),
    amount1: amount1ForLiquidity(lo, sqrtPriceX96, liquidity, roundUp),
  };
}

/** token1 per token0 in whole-token terms, as a display number. Never used to size anything. */
export function priceToken1PerToken0(sqrtPriceX96, decimals0, decimals1) {
  const scaled = (sqrtPriceX96 * sqrtPriceX96 * 10n ** 18n) >> 192n;
  return (Number(scaled) / 1e18) * 10 ** (decimals0 - decimals1);
}

/** token1 per token0 at a tick, in whole-token terms, for showing a range's edges. */
export function priceAtTick(tick, decimals0, decimals1) {
  return Math.pow(1.0001, tick) * 10 ** (decimals0 - decimals1);
}

/** Fees a position has earned and not yet been credited, from the pool's fee-growth counters. */
export function feesEarned(feeGrowthInsideNowX128, feeGrowthInsideLastX128, liquidity) {
  const growth = (feeGrowthInsideNowX128 - feeGrowthInsideLastX128) & MAX_UINT256;
  return (growth * liquidity) / Q128;
}

/** Fee growth inside a tick range, from the global counter and the two boundary ticks' "outside" counters. */
export function feeGrowthInside(tick, tickLower, tickUpper, globalX128, outsideLowerX128, outsideUpperX128) {
  const below = tick >= tickLower ? outsideLowerX128 : (globalX128 - outsideLowerX128) & MAX_UINT256;
  const above = tick < tickUpper ? outsideUpperX128 : (globalX128 - outsideUpperX128) & MAX_UINT256;
  return (globalX128 - below - above) & MAX_UINT256;
}
