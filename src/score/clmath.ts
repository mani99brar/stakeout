// Concentrated-liquidity maths for Uniswap V3 style pools (SaucerSwap V2 is one).
//
// A pool keeps its price as sqrt(token1/token0) in raw units, scaled by 2^96, and a position is a
// liquidity figure L over a tick range. Everything that touches token amounts is exact bigint
// arithmetic with the same rounding the pool contracts use; only the display helpers return floats.

export const MIN_TICK = -887272;
export const MAX_TICK = 887272;
export const MIN_SQRT_RATIO = 4295128739n;
export const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;
export const Q96 = 1n << 96n;
export const Q128 = 1n << 128n;
const MAX_UINT256 = (1n << 256n) - 1n;

// sqrt(1.0001^-(2^i)) as a 128-bit fixed-point number, for i = 0..19. These are the constants of the
// public TickMath library; a tick's ratio is the product of the entries for its set bits.
const SQRT_STEP = [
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
] as const;

function assertTick(tick: number): void {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) throw new Error(`tick out of bounds: ${tick}`);
}

/** sqrt(1.0001^tick) * 2^96, bit for bit what the pool contract computes. */
export function sqrtRatioAtTick(tick: number): bigint {
  assertTick(tick);
  const abs = Math.abs(tick);
  let ratio = 1n << 128n;
  for (let i = 0; i < SQRT_STEP.length; i++) {
    if (abs & (1 << i)) ratio = (ratio * SQRT_STEP[i]!) >> 128n;
  }
  if (tick > 0) ratio = MAX_UINT256 / ratio;
  // From 128 fractional bits down to 96, rounding up so that tickAtSqrtRatio(sqrtRatioAtTick(t)) = t.
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

/** The greatest tick whose sqrt ratio is at or below the given one. */
export function tickAtSqrtRatio(sqrtPriceX96: bigint): number {
  if (sqrtPriceX96 < MIN_SQRT_RATIO || sqrtPriceX96 >= MAX_SQRT_RATIO) {
    throw new Error(`sqrt price out of bounds: ${sqrtPriceX96}`);
  }
  let lo = MIN_TICK; // sqrtRatioAtTick(lo) <= sqrtPriceX96 always holds
  let hi = MAX_TICK; // sqrtRatioAtTick(hi) > sqrtPriceX96 always holds
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (sqrtRatioAtTick(mid) <= sqrtPriceX96) lo = mid;
    else hi = mid;
  }
  return lo;
}

function divUp(a: bigint, b: bigint): bigint {
  return a === 0n ? 0n : (a - 1n) / b + 1n;
}

function ordered(a: bigint, b: bigint): [bigint, bigint] {
  return a <= b ? [a, b] : [b, a];
}

function assertAmount(name: string, v: bigint): void {
  if (v < 0n) throw new Error(`${name} must not be negative: ${v}`);
}

/** Token0 held by liquidity L between two sqrt prices. Rounds down unless `roundUp` (what a deposit owes). */
export function amount0ForLiquidity(sqrtA: bigint, sqrtB: bigint, liquidity: bigint, roundUp = false): bigint {
  assertAmount('liquidity', liquidity);
  const [lo, hi] = ordered(sqrtA, sqrtB);
  if (lo <= 0n) throw new Error('sqrt price must be positive');
  const numerator = (liquidity << 96n) * (hi - lo);
  return roundUp ? divUp(divUp(numerator, hi), lo) : numerator / hi / lo;
}

/** Token1 held by liquidity L between two sqrt prices. Rounds down unless `roundUp`. */
export function amount1ForLiquidity(sqrtA: bigint, sqrtB: bigint, liquidity: bigint, roundUp = false): bigint {
  assertAmount('liquidity', liquidity);
  const [lo, hi] = ordered(sqrtA, sqrtB);
  const product = liquidity * (hi - lo);
  return roundUp ? divUp(product, Q96) : product / Q96;
}

export interface Amounts {
  amount0: bigint;
  amount1: bigint;
}

/**
 * What a position of liquidity L over [sqrtA, sqrtB] holds at the current sqrt price, rounded down
 * (what a withdrawal pays out). Below the range it is all token0, above it all token1.
 */
export function amountsForLiquidity(sqrtPriceX96: bigint, sqrtA: bigint, sqrtB: bigint, liquidity: bigint): Amounts {
  const [lo, hi] = ordered(sqrtA, sqrtB);
  if (sqrtPriceX96 <= lo) return { amount0: amount0ForLiquidity(lo, hi, liquidity), amount1: 0n };
  if (sqrtPriceX96 >= hi) return { amount0: 0n, amount1: amount1ForLiquidity(lo, hi, liquidity) };
  return {
    amount0: amount0ForLiquidity(sqrtPriceX96, hi, liquidity),
    amount1: amount1ForLiquidity(lo, sqrtPriceX96, liquidity),
  };
}

/** The same, with the range given as ticks. */
export function positionAmounts(sqrtPriceX96: bigint, tickLower: number, tickUpper: number, liquidity: bigint): Amounts {
  if (tickLower >= tickUpper) throw new Error(`tickLower ${tickLower} must be below tickUpper ${tickUpper}`);
  return amountsForLiquidity(sqrtPriceX96, sqrtRatioAtTick(tickLower), sqrtRatioAtTick(tickUpper), liquidity);
}

/** The most liquidity the given token amounts can fund over [sqrtA, sqrtB] at the current sqrt price. */
export function liquidityForAmounts(
  sqrtPriceX96: bigint,
  sqrtA: bigint,
  sqrtB: bigint,
  amount0: bigint,
  amount1: bigint,
): bigint {
  assertAmount('amount0', amount0);
  assertAmount('amount1', amount1);
  const [lo, hi] = ordered(sqrtA, sqrtB);
  if (lo === hi) throw new Error('the range is empty');
  const from0 = (a: bigint, b: bigint): bigint => (amount0 * ((a * b) / Q96)) / (b - a);
  const from1 = (a: bigint, b: bigint): bigint => (amount1 * Q96) / (b - a);
  if (sqrtPriceX96 <= lo) return from0(lo, hi);
  if (sqrtPriceX96 >= hi) return from1(lo, hi);
  const l0 = from0(sqrtPriceX96, hi);
  const l1 = from1(lo, sqrtPriceX96);
  return l0 < l1 ? l0 : l1;
}

/** A pool uses a position's liquidity only while tickLower <= tick < tickUpper. */
export function tickInRange(tick: number, tickLower: number, tickUpper: number): boolean {
  return tick >= tickLower && tick < tickUpper;
}

/**
 * Fees one position earns from a rise in the pool's fee-growth counter, in the fee token's smallest
 * unit. The counter is fees per unit of in-range liquidity scaled by 2^128, and it wraps at 2^256.
 */
export function feesFromGrowth(liquidity: bigint, growthBeforeX128: bigint, growthAfterX128: bigint): bigint {
  assertAmount('liquidity', liquidity);
  const delta = (((growthAfterX128 - growthBeforeX128) % (1n << 256n)) + (1n << 256n)) % (1n << 256n);
  return (liquidity * delta) / Q128;
}

// ---------- display helpers (floats; never used to move money) ----------

/** Token1 per token0 in whole-token units at a tick. */
export function tickToPrice(tick: number, decimals0: number, decimals1: number): number {
  assertTick(tick);
  return Math.pow(1.0001, tick) * Math.pow(10, decimals0 - decimals1);
}

/** Token1 per token0 in whole-token units at a sqrt price. */
export function sqrtPriceToPrice(sqrtPriceX96: bigint, decimals0: number, decimals1: number): number {
  const root = Number(sqrtPriceX96) / 2 ** 96;
  return root * root * Math.pow(10, decimals0 - decimals1);
}

/** A raw token amount as a whole-token float. */
export function toUnits(amount: bigint, decimals: number): number {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new Error(`bad decimals: ${decimals}`);
  const scale = 10n ** BigInt(decimals);
  const safe = BigInt(Number.MAX_SAFE_INTEGER);
  // One correctly rounded division where the amount fits a float exactly; otherwise whole part plus the rest.
  if (amount <= safe && amount >= -safe) return Number(amount) / Number(scale);
  return Number(amount / scale) + Number(amount % scale) / Number(scale);
}

/** Dollar value of a position, given each token's dollar price. */
export function positionValueUsd(
  sqrtPriceX96: bigint,
  tickLower: number,
  tickUpper: number,
  liquidity: bigint,
  token0: { decimals: number; usd: number },
  token1: { decimals: number; usd: number },
): number {
  const { amount0, amount1 } = positionAmounts(sqrtPriceX96, tickLower, tickUpper, liquidity);
  return toUnits(amount0, token0.decimals) * token0.usd + toUnits(amount1, token1.decimals) * token1.usd;
}
