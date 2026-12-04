// The loss stop's sale: the moving side of the book goes to USDC in slices, each with a minimum out.
//
// Minimums are worked out in whole integers from the pool's own sqrt price, never from a float.
//
// HBAR has two names. Holdings, actions and receipts call the native coin 'HBAR'. A pool cannot hold the
// native coin, so it pairs a wrapped token with its own id. They are one asset: the venue wraps on the way
// in and unwraps on the way out. Every match of a holding to a pool in this file goes through sameAsset(),
// so an 'HBAR' holding finds the pool that pairs the wrapped token, and the sale is planned for it.
import { LIMITS } from '../config.js';
import type { Action, TokenAmount, VenueRef, VenueState } from '../types.js';

export type SwapAction = Extract<Action, { kind: 'swap' }>;

/** The name of the native coin in holdings, actions and receipts. */
export const NATIVE_HBAR = 'HBAR';

/**
 * True when two token names are the same asset: the same name, or native HBAR and the network's
 * wrapped-HBAR token (`wrappedHbar`, from the network config). Without a wrapped id only equal names match.
 */
export function sameAsset(a: string, b: string, wrappedHbar?: string): boolean {
  if (a === b) return true;
  if (wrappedHbar === undefined || wrappedHbar === '') return false;
  return (a === NATIVE_HBAR && b === wrappedHbar) || (a === wrappedHbar && b === NATIVE_HBAR);
}

/** What the sale needs to know about one pool. Its HBAR side may be named by the wrapped id or as 'HBAR'. */
export interface PoolQuote {
  venueId: string;
  token0: string;
  token1: string;
  sqrtPriceX96: bigint; // the pool's current price, sqrt(token1/token0) * 2^96 in raw units
  feePips: number; // the pool's swap fee in hundredths of a basis point (1500 = 0.15%)
}

/**
 * The quote for a pool venue, from what its adapter reports: the venue's reference lists the pool's
 * tokens as [token0, token1], and its state carries the pool's price and fee.
 */
export function poolQuoteOf(ref: Pick<VenueRef, 'id' | 'kind' | 'tokens'>, state: VenueState): PoolQuote {
  if (ref.kind !== 'saucerswap-v2-pool') throw new Error(`${ref.id} is not a pool venue`);
  if (state.venueId !== ref.id) throw new Error(`venue state is for ${state.venueId}, the venue is ${ref.id}`);
  const [token0, token1] = ref.tokens;
  if (ref.tokens.length !== 2 || !token0 || !token1) throw new Error(`${ref.id} does not list exactly two tokens`);
  if (!state.pool) throw new Error(`the state of ${ref.id} carries no pool price`);
  return { venueId: ref.id, token0, token1, sqrtPriceX96: state.pool.sqrtPriceX96, feePips: state.pool.feePips };
}

/** 0 or 1 for the side of the pool that is this asset, -1 when the pool does not hold it. */
export function poolSide(pool: PoolQuote, token: string, wrappedHbar?: string): 0 | 1 | -1 {
  if (sameAsset(token, pool.token0, wrappedHbar)) return 0;
  if (sameAsset(token, pool.token1, wrappedHbar)) return 1;
  return -1;
}

/** True when the pool pairs these two assets, one on each side. */
export function poolPairs(pool: PoolQuote, a: string, b: string, wrappedHbar?: string): boolean {
  const sideA = poolSide(pool, a, wrappedHbar);
  const sideB = poolSide(pool, b, wrappedHbar);
  return sideA !== -1 && sideB !== -1 && sideA !== sideB;
}

const Q192 = 1n << 192n;

/** The most slices one sale may be cut into. A larger count is refused rather than planned. */
export const MAX_STOP_SALE_SLICES = 100;

/**
 * What `amountIn` of one pool token is worth in the other at the pool's current price, before fee and price
 * impact. With `wrappedHbar`, 'HBAR' and the wrapped token name the same side of the pool.
 */
export function spotOut(pool: PoolQuote, tokenIn: string, amountIn: bigint, wrappedHbar?: string): bigint {
  if (amountIn < 0n) throw new Error(`amount must not be negative: ${amountIn}`);
  if (pool.sqrtPriceX96 <= 0n) throw new Error(`pool ${pool.venueId} has no price`);
  const priceX192 = pool.sqrtPriceX96 * pool.sqrtPriceX96; // token1 per token0, scaled by 2^192
  const side = poolSide(pool, tokenIn, wrappedHbar);
  if (side === 0) return (amountIn * priceX192) / Q192;
  if (side === 1) return (amountIn * Q192) / priceX192;
  throw new Error(`pool ${pool.venueId} does not hold ${tokenIn}`);
}

/** The least a swap may return: the spot value less the pool fee, less the slippage margin. Rounds down. */
export function minOut(pool: PoolQuote, tokenIn: string, amountIn: bigint, slippageBps: number, wrappedHbar?: string): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) {
    throw new Error(`slippage must be 0 to 9999 basis points: ${slippageBps}`);
  }
  if (!Number.isInteger(pool.feePips) || pool.feePips < 0 || pool.feePips >= 1_000_000) {
    throw new Error(`pool fee must be 0 to 999999 pips: ${pool.feePips}`);
  }
  const afterFee = (spotOut(pool, tokenIn, amountIn, wrappedHbar) * BigInt(1_000_000 - pool.feePips)) / 1_000_000n;
  return (afterFee * BigInt(10_000 - slippageBps)) / 10_000n;
}

export interface SaleInput {
  sell: TokenAmount; // the moving token and how much of it
  forToken: string; // the dollar token it is sold for
  pool: PoolQuote; // a pool that pairs the two
  slices?: number; // default: the design's slice count
  slippageBps?: number; // default: the design's margin
  // The network's wrapped-HBAR token id. With it, an 'HBAR' amount is sold through a pool that pairs the
  // wrapped token, and a wrapped amount is sold under the native name.
  wrappedHbar?: string;
}

/**
 * Splits one sale into equal slices; the last slice carries the remainder, so the slices add up to the
 * total exactly. Every slice carries a minimum above zero, because a swap with no minimum is one the
 * venue refuses: where equal slices would be too small to have one, fewer and larger slices are planned,
 * and an amount too small to have a minimum even in one piece gives an empty plan.
 *
 * The HBAR side is given under its native name, 'HBAR', which is what the venue's swap takes.
 *
 * Each minimum is priced at the pool's price when the plan is made. Selling moves the price, so the action
 * module should plan again from a fresh pool read before each later slice; a stale minimum fails safe
 * (the swap reverts) rather than selling low.
 */
export function planStopSale(input: SaleInput): SwapAction[] {
  const { sell, forToken, pool, wrappedHbar } = input;
  const slices = input.slices ?? LIMITS.stopSaleSlices;
  const slippageBps = input.slippageBps ?? LIMITS.slippageBps;
  if (!Number.isInteger(slices) || slices < 1 || slices > MAX_STOP_SALE_SLICES) {
    throw new Error(`slices must be a whole number from 1 to ${MAX_STOP_SALE_SLICES}: ${slices}`);
  }
  if (sell.amount < 0n) throw new Error(`cannot sell a negative amount: ${sell.amount}`);
  if (sameAsset(sell.token, forToken, wrappedHbar)) throw new Error(`nothing to sell: ${sell.token} is already the target token`);
  if (!poolPairs(pool, sell.token, forToken, wrappedHbar)) {
    throw new Error(`pool ${pool.venueId} does not pair ${sell.token} with ${forToken}`);
  }
  if (sell.amount === 0n) return [];
  const floorOf = (amount: bigint): bigint => minOut(pool, sell.token, amount, slippageBps, wrappedHbar);
  floorOf(sell.amount); // a pool with no price, or a bad fee or margin, is refused whatever the slicing

  // The smallest slice is the equal share, so if its minimum is above zero every slice's is.
  let count = sell.amount < BigInt(slices) ? Number(sell.amount) : slices;
  while (count > 1 && floorOf(sell.amount / BigInt(count)) === 0n) count--;
  if (floorOf(sell.amount / BigInt(count)) === 0n) return [];

  const giveAs = sameAsset(sell.token, NATIVE_HBAR, wrappedHbar) ? NATIVE_HBAR : sell.token;
  const each = sell.amount / BigInt(count);
  const plan: SwapAction[] = [];
  for (let i = 0; i < count; i++) {
    const amount = i === count - 1 ? sell.amount - each * BigInt(count - 1) : each;
    plan.push({
      kind: 'swap',
      venueId: pool.venueId,
      give: { token: giveAs, amount },
      min: { token: forToken, amount: floorOf(amount) },
    });
  }
  return plan;
}

/** Adds up amounts per token, keeping first-seen order. */
export function sumByToken(amounts: TokenAmount[]): TokenAmount[] {
  const totals = new Map<string, bigint>();
  for (const { token, amount } of amounts) totals.set(token, (totals.get(token) ?? 0n) + amount);
  return [...totals].map(([token, amount]) => ({ token, amount }));
}
