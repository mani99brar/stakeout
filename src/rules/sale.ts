// The loss stop's sale: the moving side of the book goes to USDC in slices, each with a minimum out.
//
// Minimums are worked out in whole integers from the pool's own sqrt price, never from a float.
import { LIMITS } from '../config.js';
import type { Action, TokenAmount } from '../types.js';

export type SwapAction = Extract<Action, { kind: 'swap' }>;

/** What the sale needs to know about one pool. */
export interface PoolQuote {
  venueId: string;
  token0: string;
  token1: string;
  sqrtPriceX96: bigint; // the pool's current price, sqrt(token1/token0) * 2^96 in raw units
  feePips: number; // the pool's swap fee in hundredths of a basis point (1500 = 0.15%)
}

const Q192 = 1n << 192n;

/** The most slices one sale may be cut into. A larger count is refused rather than planned. */
export const MAX_STOP_SALE_SLICES = 100;

/** What `amountIn` of one pool token is worth in the other at the pool's current price, before fee and price impact. */
export function spotOut(pool: PoolQuote, tokenIn: string, amountIn: bigint): bigint {
  if (amountIn < 0n) throw new Error(`amount must not be negative: ${amountIn}`);
  if (pool.sqrtPriceX96 <= 0n) throw new Error(`pool ${pool.venueId} has no price`);
  const priceX192 = pool.sqrtPriceX96 * pool.sqrtPriceX96; // token1 per token0, scaled by 2^192
  if (tokenIn === pool.token0) return (amountIn * priceX192) / Q192;
  if (tokenIn === pool.token1) return (amountIn * Q192) / priceX192;
  throw new Error(`pool ${pool.venueId} does not hold ${tokenIn}`);
}

/** The least a swap may return: the spot value less the pool fee, less the slippage margin. Rounds down. */
export function minOut(pool: PoolQuote, tokenIn: string, amountIn: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps >= 10_000) {
    throw new Error(`slippage must be 0 to 9999 basis points: ${slippageBps}`);
  }
  if (!Number.isInteger(pool.feePips) || pool.feePips < 0 || pool.feePips >= 1_000_000) {
    throw new Error(`pool fee must be 0 to 999999 pips: ${pool.feePips}`);
  }
  const afterFee = (spotOut(pool, tokenIn, amountIn) * BigInt(1_000_000 - pool.feePips)) / 1_000_000n;
  return (afterFee * BigInt(10_000 - slippageBps)) / 10_000n;
}

export interface SaleInput {
  sell: TokenAmount; // the moving token and how much of it
  forToken: string; // the dollar token it is sold for
  pool: PoolQuote; // a pool that pairs the two
  slices?: number; // default: the design's slice count
  slippageBps?: number; // default: the design's margin
}

/**
 * Splits one sale into equal slices; the last slice carries the remainder, so the slices add up to the
 * total exactly. A total smaller than the slice count gives fewer slices rather than empty ones.
 *
 * Each minimum is priced at the pool's price when the plan is made. Selling moves the price, so the action
 * module should plan again from a fresh pool read before each later slice; a stale minimum fails safe
 * (the swap reverts) rather than selling low.
 */
export function planStopSale(input: SaleInput): SwapAction[] {
  const { sell, forToken, pool } = input;
  const slices = input.slices ?? LIMITS.stopSaleSlices;
  const slippageBps = input.slippageBps ?? LIMITS.slippageBps;
  if (!Number.isInteger(slices) || slices < 1 || slices > MAX_STOP_SALE_SLICES) {
    throw new Error(`slices must be a whole number from 1 to ${MAX_STOP_SALE_SLICES}: ${slices}`);
  }
  if (sell.amount < 0n) throw new Error(`cannot sell a negative amount: ${sell.amount}`);
  if (sell.token === forToken) throw new Error(`nothing to sell: ${sell.token} is already the target token`);
  const pair = [pool.token0, pool.token1];
  if (!pair.includes(sell.token) || !pair.includes(forToken)) {
    throw new Error(`pool ${pool.venueId} does not pair ${sell.token} with ${forToken}`);
  }
  if (sell.amount === 0n) return [];

  const count = sell.amount < BigInt(slices) ? Number(sell.amount) : slices;
  const each = sell.amount / BigInt(count);
  const plan: SwapAction[] = [];
  for (let i = 0; i < count; i++) {
    const amount = i === count - 1 ? sell.amount - each * BigInt(count - 1) : each;
    plan.push({
      kind: 'swap',
      venueId: pool.venueId,
      give: { token: sell.token, amount },
      min: { token: forToken, amount: minOut(pool, sell.token, amount, slippageBps) },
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
