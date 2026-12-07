// Concentrated-liquidity arithmetic for SaucerSwap V2, which keeps the Uniswap V3 pool maths unchanged.
// Everything here is exact integer maths on bigint, written to match what the pool contract computes,
// so a quote made off-chain agrees with the amounts the chain will move.
//
// Terms: a pool's price is stored as sqrtPriceX96 = sqrt(token1 per token0) * 2^96, both in smallest units.
// A tick is the integer i with price = 1.0001^i.

export const Q96 = 1n << 96n;
export const Q128 = 1n << 128n;
export const MAX_UINT128 = (1n << 128n) - 1n;
export const MAX_UINT256 = (1n << 256n) - 1n;
export const MIN_TICK = -887272;
export const MAX_TICK = 887272;
export const MIN_SQRT_RATIO = 4295128739n;
export const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;

// sqrt(1.0001^-(2^i)) in Q128, for i = 0..19. Multiplying the ones whose bit is set in |tick| gives the ratio.
const TICK_FACTORS: readonly bigint[] = [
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
export function sqrtRatioAtTick(tick: number): bigint {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) throw new Error(`tick out of range: ${tick}`);
  const abs = Math.abs(tick);
  let ratio = Q128;
  for (let i = 0; i < TICK_FACTORS.length; i++) {
    if (abs & (1 << i)) ratio = (ratio * TICK_FACTORS[i]!) >> 128n;
  }
  if (tick > 0) ratio = MAX_UINT256 / ratio;
  // Q128 -> Q96, rounding up so that tickAtSqrtRatio(sqrtRatioAtTick(t)) === t.
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

/** The greatest tick whose sqrt ratio is at or below the given one. */
export function tickAtSqrtRatio(sqrtPriceX96: bigint): number {
  if (sqrtPriceX96 < MIN_SQRT_RATIO || sqrtPriceX96 >= MAX_SQRT_RATIO) throw new Error('sqrt price out of range');
  let lo = MIN_TICK;
  let hi = MAX_TICK;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (sqrtRatioAtTick(mid) <= sqrtPriceX96) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function mulDiv(a: bigint, b: bigint, denominator: bigint): bigint {
  return (a * b) / denominator;
}
function mulDivUp(a: bigint, b: bigint, denominator: bigint): bigint {
  const product = a * b;
  return product / denominator + (product % denominator === 0n ? 0n : 1n);
}
function divUp(a: bigint, b: bigint): bigint {
  return a / b + (a % b === 0n ? 0n : 1n);
}
function ordered(a: bigint, b: bigint): [bigint, bigint] {
  return a <= b ? [a, b] : [b, a];
}

/** Token0 held by `liquidity` between two sqrt prices. The pool rounds up when it takes and down when it pays. */
export function amount0ForLiquidity(sqrtA: bigint, sqrtB: bigint, liquidity: bigint, roundUp: boolean): bigint {
  const [lo, hi] = ordered(sqrtA, sqrtB);
  const numerator = liquidity << 96n;
  const span = hi - lo;
  return roundUp ? divUp(mulDivUp(numerator, span, hi), lo) : mulDiv(numerator, span, hi) / lo;
}

/** Token1 held by `liquidity` between two sqrt prices. */
export function amount1ForLiquidity(sqrtA: bigint, sqrtB: bigint, liquidity: bigint, roundUp: boolean): bigint {
  const [lo, hi] = ordered(sqrtA, sqrtB);
  return roundUp ? mulDivUp(liquidity, hi - lo, Q96) : mulDiv(liquidity, hi - lo, Q96);
}

/** Both token amounts that `liquidity` in the range [sqrtLower, sqrtUpper] represents at the current price. */
export function amountsForLiquidity(
  sqrtPriceX96: bigint,
  sqrtLower: bigint,
  sqrtUpper: bigint,
  liquidity: bigint,
  roundUp: boolean,
): { amount0: bigint; amount1: bigint } {
  const [lo, hi] = ordered(sqrtLower, sqrtUpper);
  if (sqrtPriceX96 <= lo) return { amount0: amount0ForLiquidity(lo, hi, liquidity, roundUp), amount1: 0n };
  if (sqrtPriceX96 >= hi) return { amount0: 0n, amount1: amount1ForLiquidity(lo, hi, liquidity, roundUp) };
  return {
    amount0: amount0ForLiquidity(sqrtPriceX96, hi, liquidity, roundUp),
    amount1: amount1ForLiquidity(lo, sqrtPriceX96, liquidity, roundUp),
  };
}

function liquidityForAmount0(sqrtA: bigint, sqrtB: bigint, amount0: bigint): bigint {
  const [lo, hi] = ordered(sqrtA, sqrtB);
  return mulDiv(amount0, mulDiv(lo, hi, Q96), hi - lo);
}
function liquidityForAmount1(sqrtA: bigint, sqrtB: bigint, amount1: bigint): bigint {
  const [lo, hi] = ordered(sqrtA, sqrtB);
  return mulDiv(amount1, Q96, hi - lo);
}

/** The most liquidity the two amounts can fund, as the position manager computes it before minting. */
export function liquidityForAmounts(
  sqrtPriceX96: bigint,
  sqrtLower: bigint,
  sqrtUpper: bigint,
  amount0: bigint,
  amount1: bigint,
): bigint {
  const [lo, hi] = ordered(sqrtLower, sqrtUpper);
  if (lo === hi) throw new Error('empty tick range');
  if (sqrtPriceX96 <= lo) return liquidityForAmount0(lo, hi, amount0);
  if (sqrtPriceX96 >= hi) return liquidityForAmount1(lo, hi, amount1);
  const l0 = liquidityForAmount0(sqrtPriceX96, hi, amount0);
  const l1 = liquidityForAmount1(lo, sqrtPriceX96, amount1);
  return l0 < l1 ? l0 : l1;
}

/** What a mint with these desired amounts will actually take at this price: the liquidity and both amounts. */
export function mintOutcome(
  sqrtPriceX96: bigint,
  sqrtLower: bigint,
  sqrtUpper: bigint,
  amount0Desired: bigint,
  amount1Desired: bigint,
): { liquidity: bigint; amount0: bigint; amount1: bigint } {
  const liquidity = liquidityForAmounts(sqrtPriceX96, sqrtLower, sqrtUpper, amount0Desired, amount1Desired);
  return { liquidity, ...amountsForLiquidity(sqrtPriceX96, sqrtLower, sqrtUpper, liquidity, true) };
}

/**
 * Sizes a mint from what is offered. A side marked `inFull` is offered whole (HBAR, which travels as the
 * call's value and whose unused part is refunded). Any other side is tightened to exactly what the mint will
 * pull, so its allowance is exact and nothing stays approved afterwards.
 */
export function sizeMint(
  sqrtPriceX96: bigint,
  sqrtLower: bigint,
  sqrtUpper: bigint,
  give: readonly [bigint, bigint],
  inFull: readonly [boolean, boolean],
): { desired: [bigint, bigint]; liquidity: bigint; amount0: bigint; amount1: bigint } {
  const desired: [bigint, bigint] = [give[0], give[1]];
  let out = mintOutcome(sqrtPriceX96, sqrtLower, sqrtUpper, desired[0], desired[1]);
  for (let round = 0; round < 6; round++) {
    const tight: [bigint, bigint] = [inFull[0] ? desired[0] : out.amount0, inFull[1] ? desired[1] : out.amount1];
    if (tight[0] === desired[0] && tight[1] === desired[1]) break;
    desired[0] = tight[0];
    desired[1] = tight[1];
    out = mintOutcome(sqrtPriceX96, sqrtLower, sqrtUpper, desired[0], desired[1]);
  }
  return { desired, ...out };
}

const least = (values: bigint[]): bigint => values.reduce((x, y) => (y < x ? y : x));

/** The least a mint of `desired` still takes of each token if the price moves `slippageBps` either way first. */
export function mintMinimums(
  sqrtPriceX96: bigint,
  sqrtLower: bigint,
  sqrtUpper: bigint,
  desired: readonly [bigint, bigint],
  slippageBps: number,
): [bigint, bigint] {
  const cases = [0, slippageBps, -slippageBps].map((move) =>
    mintOutcome(sqrtPriceAfterMove(sqrtPriceX96, move), sqrtLower, sqrtUpper, desired[0], desired[1]),
  );
  return [least(cases.map((c) => c.amount0)), least(cases.map((c) => c.amount1))];
}

/** The least `liquidity` still pays out of each token if the price moves `slippageBps` either way first. */
export function exitMinimums(
  sqrtPriceX96: bigint,
  sqrtLower: bigint,
  sqrtUpper: bigint,
  liquidity: bigint,
  slippageBps: number,
): [bigint, bigint] {
  const cases = [0, slippageBps, -slippageBps].map((move) =>
    amountsForLiquidity(sqrtPriceAfterMove(sqrtPriceX96, move), sqrtLower, sqrtUpper, liquidity, false),
  );
  return [least(cases.map((c) => c.amount0)), least(cases.map((c) => c.amount1))];
}

/** Integer square root, rounded down. */
export function isqrt(value: bigint): bigint {
  if (value < 0n) throw new Error('square root of a negative number');
  if (value < 2n) return value;
  let x = 1n << BigInt(Math.ceil(value.toString(2).length / 2));
  for (;;) {
    const y = (x + value / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/**
 * The sqrt price after the price (token1 per token0) moves by `bps` basis points. Negative moves it down.
 * Used to work out the least a liquidity call can return if the price slips that far before it lands.
 */
export function sqrtPriceAfterMove(sqrtPriceX96: bigint, bps: number): bigint {
  if (!Number.isInteger(bps) || bps <= -10_000) throw new Error(`bad price move: ${bps} bps`);
  const moved = isqrt((sqrtPriceX96 * sqrtPriceX96 * BigInt(10_000 + bps)) / 10_000n);
  if (moved < MIN_SQRT_RATIO) return MIN_SQRT_RATIO;
  if (moved >= MAX_SQRT_RATIO) return MAX_SQRT_RATIO - 1n;
  return moved;
}

/**
 * True when the price is inside a range and stays strictly inside it after moving `bps` basis points either
 * way. A price on an edge, or within that move of one, is not: liquidity added there is all one token, or
 * would be once the price slips, and the range rule is about to take the position out.
 */
export function insideWithMargin(sqrtPriceX96: bigint, tickLower: number, tickUpper: number, bps: number): boolean {
  if (!(tickLower < tickUpper)) return false;
  return sqrtPriceAfterMove(sqrtPriceX96, -bps) > sqrtRatioAtTick(tickLower) && sqrtPriceAfterMove(sqrtPriceX96, bps) < sqrtRatioAtTick(tickUpper);
}

/** token1 per token0 in whole-token terms, as a display number. Never used to size a transaction. */
export function priceToken1PerToken0(sqrtPriceX96: bigint, decimals0: number, decimals1: number): number {
  const scaled = (sqrtPriceX96 * sqrtPriceX96 * 10n ** 18n) >> 192n;
  return (Number(scaled) / 1e18) * 10 ** (decimals0 - decimals1);
}

/** Rounds a tick down or up to a multiple of the pool's tick spacing, staying inside the usable range. */
export function snapTick(tick: number, spacing: number, direction: 'down' | 'up'): number {
  const snapped = direction === 'down' ? Math.floor(tick / spacing) * spacing : Math.ceil(tick / spacing) * spacing;
  const least = Math.ceil(MIN_TICK / spacing) * spacing;
  const most = Math.floor(MAX_TICK / spacing) * spacing;
  return Math.min(most, Math.max(least, snapped));
}

/**
 * A tick range that spans at least `pct` percent either side of the current price.
 * `pricedInToken0` says which way the quoted price runs: true when the price people read is token0 per token1
 * (for USDC/HBAR, dollars per HBAR), false when it is token1 per token0. The bounds are widened outward to the
 * tick spacing, so the range never covers less than asked.
 */
export function rangeAroundTick(
  tick: number,
  spacing: number,
  pct: number,
  pricedInToken0: boolean,
): { tickLower: number; tickUpper: number } {
  if (!(pct > 0 && pct < 100)) throw new Error(`range percent must be between 0 and 100, got ${pct}`);
  const step = Math.log(1.0001);
  const down = Math.log(1 - pct / 100) / step; // negative
  const up = Math.log(1 + pct / 100) / step;
  // A price read as token0 per token1 falls when the tick rises, so the two offsets swap sides.
  const lower = pricedInToken0 ? tick - up : tick + down;
  const upper = pricedInToken0 ? tick - down : tick + up;
  const tickLower = snapTick(Math.floor(lower), spacing, 'down');
  const tickUpper = snapTick(Math.ceil(upper), spacing, 'up');
  if (tickLower >= tickUpper) throw new Error('range collapsed to nothing');
  return { tickLower, tickUpper };
}

/** Fees a position has earned and not yet been credited, from the pool's fee-growth counters. */
export function feesEarned(feeGrowthInsideNowX128: bigint, feeGrowthInsideLastX128: bigint, liquidity: bigint): bigint {
  // The counters wrap at 2^256 by design, so the difference is taken modulo 2^256.
  const growth = (feeGrowthInsideNowX128 - feeGrowthInsideLastX128) & MAX_UINT256;
  return (growth * liquidity) / Q128;
}

/** Fee growth inside a tick range, from the global counter and the two boundary ticks' "outside" counters. */
export function feeGrowthInside(
  tick: number,
  tickLower: number,
  tickUpper: number,
  globalX128: bigint,
  outsideLowerX128: bigint,
  outsideUpperX128: bigint,
): bigint {
  const below = tick >= tickLower ? outsideLowerX128 : (globalX128 - outsideLowerX128) & MAX_UINT256;
  const above = tick < tickUpper ? outsideUpperX128 : (globalX128 - outsideUpperX128) & MAX_UINT256;
  return (globalX128 - below - above) & MAX_UINT256;
}
