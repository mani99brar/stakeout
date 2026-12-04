// A book is what the agent holds at one moment: placements in venues, plus tokens sitting idle in its
// own account. A series is the market's record over time. Valuing a book along a series is all the
// ghost, the hold line, the rule-only twin and scoreMove() do.
//
// Token amounts are exact bigints. Dollar figures are floats, for scoring and display only.
import { sameAsset, sumByToken } from '../rules/sale.js';
import { toNanos } from '../rules/time.js';
import type { PositionState, TokenAmount } from '../types.js';
import { feesFromGrowth, positionAmounts, tickAtSqrtRatio, tickInRange, toUnits } from './clmath.js';

export type TokenTable = Record<string, { decimals: number }>;

/** Liquidity in a concentrated-liquidity pool. */
export interface PoolPlacement {
  kind: 'pool';
  venueId: string;
  token0: string;
  token1: string;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  fees0: bigint; // fees earned and not yet collected
  fees1: bigint;
}

/** Tokens held in a venue with no range: a protocol token, a deposit. */
export interface HoldingPlacement {
  kind: 'holding';
  venueId: string;
  holdings: TokenAmount[];
}

export type Placement = PoolPlacement | HoldingPlacement;

export interface Book {
  placements: Placement[];
  idle: TokenAmount[]; // tokens in the agent's own account that count toward the book
}

/** One pool's public state at one moment. */
export interface PoolPoint {
  sqrtPriceX96: bigint;
  tick?: number; // the pool's own tick; worked out from the sqrt price when absent
  liquidity: bigint; // all in-range liquidity in the pool
  // How much of `liquidity` is the agent's own real position at this moment: 0 when it has none in the
  // pool or its position is out of range. Needed to tell what a placement that is not really there would
  // have earned (see accrueFees).
  agentLiquidity: bigint;
  // The pool's fee-growth counters. Without them fees cannot be counted, and the line says so.
  feeGrowthGlobal0X128?: bigint;
  feeGrowthGlobal1X128?: bigint;
}

export interface SeriesPoint {
  at: string;
  priceUsd: Record<string, number>; // dollar price of one whole token, by token id
  pools: Record<string, PoolPoint>; // by venue id
}

/** The dollar price of a token at a point. A missing price throws: valued at zero it would read as a loss. */
export function priceOf(point: SeriesPoint, token: string): number {
  const usd = point.priceUsd[token];
  if (usd === undefined || !Number.isFinite(usd) || usd < 0) {
    throw new Error(`no usable dollar price for ${token} at ${point.at}`);
  }
  return usd;
}

function decimalsOf(tokens: TokenTable, token: string): number {
  const info = tokens[token];
  if (!info) throw new Error(`decimals not known for token ${token}`);
  return info.decimals;
}

export function amountUsd(amount: TokenAmount, point: SeriesPoint, tokens: TokenTable): number {
  if (amount.amount === 0n) return 0;
  return toUnits(amount.amount, decimalsOf(tokens, amount.token)) * priceOf(point, amount.token);
}

export function amountsUsd(amounts: TokenAmount[], point: SeriesPoint, tokens: TokenTable): number {
  return amounts.reduce((sum, a) => sum + amountUsd(a, point, tokens), 0);
}

export function poolPointOf(point: SeriesPoint, venueId: string): PoolPoint {
  const pool = point.pools[venueId];
  if (!pool) throw new Error(`no pool state for ${venueId} at ${point.at}`);
  if (pool.agentLiquidity < 0n || pool.agentLiquidity > pool.liquidity) {
    throw new Error(`the agent's liquidity in ${venueId} at ${point.at} is not part of the pool's in-range liquidity`);
  }
  return pool;
}

export function tickOf(pool: PoolPoint): number {
  return pool.tick ?? tickAtSqrtRatio(pool.sqrtPriceX96);
}

export function placementInRange(p: PoolPlacement, point: SeriesPoint): boolean {
  return tickInRange(tickOf(poolPointOf(point, p.venueId)), p.tickLower, p.tickUpper);
}

/** What a placement would pay out if closed at this point: its tokens plus its uncollected fees. */
export function placementTokens(p: Placement, point: SeriesPoint): TokenAmount[] {
  if (p.kind === 'holding') return p.holdings;
  const { amount0, amount1 } = positionAmounts(poolPointOf(point, p.venueId).sqrtPriceX96, p.tickLower, p.tickUpper, p.liquidity);
  return [
    { token: p.token0, amount: amount0 + p.fees0 },
    { token: p.token1, amount: amount1 + p.fees1 },
  ];
}

/** Every token the book stands for at this point, added up per token. */
export function bookTokens(book: Book, point: SeriesPoint): TokenAmount[] {
  return sumByToken([...book.placements.flatMap((p) => placementTokens(p, point)), ...book.idle]);
}

export function bookValueUsd(book: Book, point: SeriesPoint, tokens: TokenTable): number {
  return amountsUsd(bookTokens(book, point), point, tokens);
}

/** A series must have at least one point, in strictly rising time order. */
export function checkSeries(series: SeriesPoint[]): void {
  if (series.length === 0) throw new Error('the series is empty');
  for (let i = 1; i < series.length; i++) {
    if (toNanos(series[i]!.at) <= toNanos(series[i - 1]!.at)) {
      throw new Error(`the series is not in time order at ${series[i]!.at}`);
    }
  }
  toNanos(series[0]!.at);
}

export interface Accrual {
  fees0: bigint;
  fees1: bigint;
  known: boolean; // false when the fee-growth counters were missing at either end
}

/**
 * Fees a pool placement earns between two points of the series.
 *
 * The pool's global fee-growth counter rises by (fees paid to liquidity providers) / (in-range liquidity).
 * Three estimates are made, each stated here because each can be wrong between two samples:
 *  - In range at both ends: the placement earns the whole rise. In range at one end only: half of it.
 *    Out of range at both ends: nothing, even if the price crossed the range in between.
 *  - A placement that is not really in the pool would have shared the fees had it been there, so the
 *    rise is scaled by L_pool / (L_pool - L_agent + L_placement), using the pool's liquidity at the
 *    in-range end. When the agent's real position is this placement, the factor is exactly 1.
 *  - The pool's liquidity is taken as steady across the interval.
 */
export function accrueFees(p: PoolPlacement, prev: SeriesPoint, cur: SeriesPoint): Accrual {
  const before = poolPointOf(prev, p.venueId);
  const after = poolPointOf(cur, p.venueId);
  const inBefore = tickInRange(tickOf(before), p.tickLower, p.tickUpper);
  const inAfter = tickInRange(tickOf(after), p.tickLower, p.tickUpper);
  if (p.liquidity === 0n || (!inBefore && !inAfter)) return { fees0: 0n, fees1: 0n, known: true };
  if (
    before.feeGrowthGlobal0X128 === undefined ||
    before.feeGrowthGlobal1X128 === undefined ||
    after.feeGrowthGlobal0X128 === undefined ||
    after.feeGrowthGlobal1X128 === undefined
  ) {
    return { fees0: 0n, fees1: 0n, known: false };
  }
  const ref = inAfter ? after : before;
  const worldLiquidity = ref.liquidity - ref.agentLiquidity + p.liquidity; // the pool had this placement been in it
  const share = (raw: bigint): bigint => {
    const diluted = (raw * ref.liquidity) / worldLiquidity;
    return inBefore && inAfter ? diluted : diluted / 2n;
  };
  return {
    fees0: share(feesFromGrowth(p.liquidity, before.feeGrowthGlobal0X128, after.feeGrowthGlobal0X128)),
    fees1: share(feesFromGrowth(p.liquidity, before.feeGrowthGlobal1X128, after.feeGrowthGlobal1X128)),
    known: true,
  };
}

/**
 * Builds a book from positions as the venue adapters report them. Pool positions need their token order.
 *
 * A pool adapter reports the HBAR side of a position as 'HBAR', while a pool's own token order names the
 * wrapped token. Pass the network's wrapped-HBAR id as `wrappedHbar` and the two are matched as one asset.
 */
export function bookFromPositions(
  positions: PositionState[],
  poolTokens: Record<string, { token0: string; token1: string }>,
  idle: TokenAmount[] = [],
  wrappedHbar?: string,
): Book {
  const placements: Placement[] = [];
  for (const pos of positions) {
    if (!pos.open) continue;
    if (!pos.range) {
      placements.push({ kind: 'holding', venueId: pos.venueId, holdings: sumByToken([...pos.holdings, ...pos.unclaimed]) });
      continue;
    }
    const pair = poolTokens[pos.venueId];
    if (!pair) throw new Error(`token order not known for pool ${pos.venueId}`);
    const isSide = (token: string, side: string): boolean => sameAsset(token, side, wrappedHbar);
    const stray = pos.unclaimed.find((u) => !isSide(u.token, pair.token0) && !isSide(u.token, pair.token1));
    if (stray) throw new Error(`unclaimed ${stray.token} is not one of the pool's tokens in ${pos.venueId}`);
    const feeOf = (side: string): bigint => pos.unclaimed.filter((u) => isSide(u.token, side)).reduce((s, u) => s + u.amount, 0n);
    placements.push({
      kind: 'pool',
      venueId: pos.venueId,
      token0: pair.token0,
      token1: pair.token1,
      tickLower: pos.range.tickLower,
      tickUpper: pos.range.tickUpper,
      liquidity: pos.range.liquidity,
      fees0: feeOf(pair.token0),
      fees1: feeOf(pair.token1),
    });
  }
  return { placements, idle: sumByToken(idle) };
}
