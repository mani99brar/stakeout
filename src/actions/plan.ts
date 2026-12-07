// The planner: from "put this much into this venue" or "take this share out" to the ordered actions, each
// with its minimums. It is pure arithmetic: the venue's state, the position and the wallet's balances come in
// as arguments, and nothing here reads a network, a clock or a key. Every amount is a bigint in the token's
// smallest unit; no float touches one.
//
// What it plans, and with what the action module then allows it under (see ./action-module.ts):
//   planEntry      RE-ENTER  for a two-token pool: the one swap inside that pool that brings the offered
//                            money into the range's ratio, then the enter with its range. For a token
//                            holding: the enter alone, which does the buying itself.
//   planEnter      RE-ENTER  the enter alone, from amounts already in hand (used after the swap has paid out)
//   planExit       PARTIAL   an exit of a share of the position
//   planFullExit   LEAVE     an exit of everything
//   planStopSales  LEAVE     the loss stop's sales into USDC, cut into slices by the rules part
//
// An addition. Given `into`, the agent's own open pool position, planEntry and planEnter plan an enter that adds
// to that position in its own range, which must be given; both are carried unchanged into the enter. It is
// refused 'out-of-range' unless the price stays inside that range after the allowed move either way, on the
// pool's price and again on the price the planned swap would leave, before any swap is planned. That second
// price is worked out from the pool's liquidity as read, which holds only between the two multiples of the tick
// spacing around the pool's tick; a swap estimated to reach either is refused 'swap-crosses-tick'.
//
// Minimums. A swap's minimum is the pool's spot price less the pool fee, less `slippageBps`. An enter's and an
// exit's minimums are what the pool would still take or pay if the price moved `slippageBps` either way first.
// The default margin is LIMITS.slippageBps.
//
// Plans go stale. A swap moves the pool's price and pays out an amount that is only known afterwards, so
// after each action that went through, read the venue and the wallet again and plan the next step afresh.
// A stale minimum fails safe: the adapter refuses it or the transaction reverts.
import { LIMITS, NETWORKS, type Network } from '../config.js';
import { minOut, planStopSale, type PoolQuote } from '../rules/sale.js';
import type { Action, PositionState, TokenAmount, VenueRef, VenueState } from '../types.js';
import {
  amountsForLiquidity,
  exitMinimums,
  insideWithMargin,
  MAX_TICK,
  MIN_TICK,
  mintMinimums,
  priceToken1PerToken0,
  Q96,
  rangeAroundTick,
  sizeMint,
  sqrtRatioAtTick,
} from '../venues/v3-math.js';

export type SwapAction = Extract<Action, { kind: 'swap' }>;
export type EnterAction = Extract<Action, { kind: 'enter' }>;
export type ExitAction = Extract<Action, { kind: 'exit' }>;
export type TickRange = { tickLower: number; tickUpper: number };
/** The open pool position an enter adds to: its serial, and the liquidity it held when it was read. */
export type AddTo = NonNullable<EnterAction['into']>;

/** The name of native HBAR in amounts, as everywhere in this codebase. */
const NATIVE = 'HBAR';
const Q192 = 1n << 192n;
const PIPS = 1_000_000n;
const FULL = 10_000;

/**
 * The range for a pool whose two tokens are both dollars: 1% either side of the price. A pool like that
 * trades within a few hundredths of a percent, so 1% keeps the money ten times as concentrated as the
 * default range while leaving room for ordinary wobble. It is twice the default slippage margin, so the
 * enter's minimums stay well above zero, and it is inside the 2% at which the policy calls a dollar token
 * broken: the range rule pulls the position before that line is reached.
 */
export const STEADY_RANGE_PCT = 1;

export type PlanRefusal =
  | 'bad-input' // an argument is missing, malformed or contradicts another
  | 'wrong-venue-kind' // the venue is not a kind this plan exists for
  | 'no-pool-price' // the pool's price was not given: a pool venue's state without `pool`, or a holding without its trading pool
  | 'not-a-venue-token' // an amount names a token the venue does not trade
  | 'outside-the-venue' // the plan would need a swap outside the venue's own pool, which no call allows
  | 'not-enough' // the wallet does not hold what the plan was asked to place
  | 'too-small' // the amounts round to nothing, or to a minimum of zero
  | 'range-too-narrow' // the allowed price move reaches the edge of the range, so a minimum would be zero
  // an addition to an open position whose range the price is not inside with the allowed move to spare, now or
  // after the planned swap: outside it, on an edge, or within that move of one
  | 'out-of-range'
  // an addition whose balancing swap would carry the pool's price to or past a tick where the pool's liquidity
  // can change, so the price it would leave cannot be worked out from the liquidity read
  | 'swap-crosses-tick'
  | 'no-position'; // there is no open position to exit

/** The planner could not make a plan. Nothing was sent; nothing is ever sent from here. */
export class PlanRefused extends Error {
  constructor(
    readonly code: PlanRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'PlanRefused';
  }
}

/**
 * Dollars as an amount of the network's USDC. Whole cents, rounded down, so a plan never places a fraction
 * of a cent more than it was told to. This is the one place a dollar figure becomes a token amount.
 */
export function usdcAmount(network: Network, usd: number): TokenAmount {
  if (!Number.isFinite(usd) || usd < 0) throw new PlanRefused('bad-input', `not a dollar amount: ${usd}`);
  const cents = Math.floor(usd * 100 + 1e-6);
  if (!Number.isSafeInteger(cents)) throw new PlanRefused('bad-input', `not a dollar amount: ${usd}`);
  return { token: NETWORKS[network].tokens.usdc, amount: BigInt(cents) * 10_000n }; // USDC has 6 decimals
}

// ---------- shared helpers ----------

function bps(value: number | undefined): number {
  const margin = value ?? LIMITS.slippageBps;
  if (!Number.isInteger(margin) || margin < 0 || margin >= FULL) throw new PlanRefused('bad-input', `slippage must be 0 to 9999 basis points: ${margin}`);
  return margin;
}

function reserve(value: bigint): bigint {
  if (typeof value !== 'bigint' || value < 0n) throw new PlanRefused('bad-input', 'the HBAR kept back for fees must be a whole number of tinybars, zero or more');
  return value;
}

/** What the wallet holds of a token. Native HBAR is listed as 'HBAR'; the wrapped token in a wallet is a different thing. */
function held(wallet: readonly TokenAmount[], token: string): bigint {
  let total = 0n;
  for (const entry of wallet) {
    if (entry.token !== token) continue;
    if (typeof entry.amount !== 'bigint' || entry.amount < 0n) throw new PlanRefused('bad-input', `the wallet's balance of ${entry.token} is not a whole number`);
    total += entry.amount;
  }
  return total;
}

/** The HBAR a plan may offer: what the wallet holds less what is kept back for fees. */
function spendableHbar(wallet: readonly TokenAmount[], feeReserveTinybar: bigint): bigint {
  const free = held(wallet, NATIVE) - reserve(feeReserveTinybar);
  return free > 0n ? free : 0n;
}

/** The name a token carries in actions: 'HBAR' for the network's wrapped-HBAR token (or 'HBAR' itself), its id otherwise. */
function labelOn(network: Network, token: string): string {
  return token === NATIVE || token === NETWORKS[network].tokens.whbar ? NATIVE : token;
}

/** A pool quote with its tokens under the names actions use, so 'HBAR' and the wrapped id are matched as one asset. */
function named(network: Network, quote: PoolQuote): PoolQuote {
  if (typeof quote.sqrtPriceX96 !== 'bigint' || quote.sqrtPriceX96 <= 0n) throw new PlanRefused('no-pool-price', `pool quote for ${quote.venueId} has no price`);
  return { ...quote, token0: labelOn(network, quote.token0), token1: labelOn(network, quote.token1) };
}

function shareOf(amount: bigint, fractionBps: number): bigint {
  if (!Number.isInteger(fractionBps) || fractionBps < 1 || fractionBps > FULL) {
    throw new PlanRefused('bad-input', `an exit fraction must be 1 to 10000 basis points, got ${fractionBps}`);
  }
  return fractionBps === FULL ? amount : (amount * BigInt(fractionBps)) / 10_000n;
}

interface PoolView {
  labels: [string, string]; // token0 and token1 as actions name them
  isHbar: [boolean, boolean];
  quote: PoolQuote;
  tick: number;
  tickSpacing: number;
  liquidity: bigint; // the pool's liquidity in range at its price, as the state read it
  pricedInToken0: boolean;
}

/**
 * The pool's two tokens as [token0, token1]. A pool of this kind keeps its tokens in address order, and a
 * Hedera token's address is its entity number, so the lower id is token0. The order a venue record happens
 * to list them in is not trusted: a swapped pair would turn the price upside down.
 */
function inPoolOrder(venue: VenueRef): [string, string] {
  if (venue.tokens.length !== 2) throw new PlanRefused('bad-input', `${venue.id} must list its two tokens`);
  const numbered = venue.tokens.map((id) => {
    const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(id);
    if (!parts) throw new PlanRefused('bad-input', `${id} is not a token id of the form 0.0.N`);
    return { id, order: [BigInt(parts[1]!), BigInt(parts[2]!), BigInt(parts[3]!)] as const };
  });
  const [x, y] = numbered as [(typeof numbered)[number], (typeof numbered)[number]];
  const firstDiff = [0, 1, 2].find((i) => x.order[i] !== y.order[i]);
  if (firstDiff === undefined) throw new PlanRefused('bad-input', `${venue.id} lists one token twice`);
  return x.order[firstDiff]! < y.order[firstDiff]! ? [x.id, y.id] : [y.id, x.id];
}

/** A liquidity pool as the planner sees it. */
function poolView(venue: VenueRef, state: VenueState): PoolView {
  if (venue.kind !== 'saucerswap-v2-pool') throw new PlanRefused('wrong-venue-kind', `${venue.id} is not a liquidity pool`);
  if (state.venueId !== venue.id) throw new PlanRefused('bad-input', `the state given is for ${state.venueId}, not ${venue.id}`);
  const pool = state.pool;
  if (!pool || typeof pool.sqrtPriceX96 !== 'bigint' || pool.sqrtPriceX96 <= 0n) throw new PlanRefused('no-pool-price', `the state of ${venue.id} carries no pool price`);
  if (!Number.isInteger(pool.tick) || !Number.isInteger(pool.tickSpacing) || pool.tickSpacing < 1) throw new PlanRefused('no-pool-price', `the state of ${venue.id} carries no usable tick`);
  const { usdc, whbar } = NETWORKS[venue.network].tokens;
  const [a, b] = inPoolOrder(venue);
  const labels: [string, string] = [labelOn(venue.network, a), labelOn(venue.network, b)];
  return {
    labels,
    isHbar: [labels[0] === NATIVE, labels[1] === NATIVE],
    quote: { venueId: venue.id, token0: labels[0], token1: labels[1], sqrtPriceX96: pool.sqrtPriceX96, feePips: pool.feePips },
    tick: pool.tick,
    tickSpacing: pool.tickSpacing,
    liquidity: pool.liquidity,
    // The price people read: dollars per token where one side is USDC, otherwise HBAR per token.
    pricedInToken0: a === usdc ? true : b === usdc ? false : a === whbar,
  };
}

/**
 * Before money goes in: where the state carries a dollar price for both tokens and their decimals are fixed
 * by the network (USDC and HBAR), the pool price must agree with those dollar prices. They come from the same
 * read, so a gap means the state was put together wrongly, and every minimum would be priced off it.
 * Leaving is never held up by this check.
 */
function checkPriceAgrees(view: PoolView, venue: VenueRef, state: VenueState): void {
  const { usdc } = NETWORKS[venue.network].tokens;
  const decimals = (label: string): number | undefined => (label === usdc ? 6 : label === NATIVE ? 8 : undefined);
  const [d0, d1] = [decimals(view.labels[0]), decimals(view.labels[1])];
  const [p0, p1] = [state.priceUsd[view.labels[0]], state.priceUsd[view.labels[1]]];
  if (d0 === undefined || d1 === undefined || p0 === undefined || p1 === undefined) return;
  const fromPool = priceToken1PerToken0(view.quote.sqrtPriceX96, d0, d1); // whole token1 per whole token0
  const fromDollars = p0 / p1;
  if (!(fromPool > 0) || !(fromDollars > 0) || fromPool / fromDollars > 1.25 || fromDollars / fromPool > 1.25) {
    throw new PlanRefused('bad-input', `the pool price of ${venue.id} and the dollar prices in its state disagree; read the venue again`);
  }
}

function checkedRange(range: TickRange, spacing: number): TickRange {
  const ok =
    Number.isInteger(range.tickLower) &&
    Number.isInteger(range.tickUpper) &&
    range.tickLower < range.tickUpper &&
    range.tickLower % spacing === 0 &&
    range.tickUpper % spacing === 0;
  if (!ok) throw new PlanRefused('bad-input', `ticks ${range.tickLower}..${range.tickUpper} do not fit a spacing of ${spacing}`);
  return { tickLower: range.tickLower, tickUpper: range.tickUpper };
}

/** Reads a list of amounts as [token0, token1] of the pool. Unknown or repeated tokens are refused. */
function bothSides(view: PoolView, venue: VenueRef, list: readonly TokenAmount[]): [bigint, bigint] {
  const out: [bigint | null, bigint | null] = [null, null];
  for (const entry of list) {
    const index = view.labels.indexOf(labelOn(venue.network, entry.token));
    if (index !== 0 && index !== 1) throw new PlanRefused('not-a-venue-token', `${entry.token} is not a token of ${venue.id}`);
    if (out[index] !== null) throw new PlanRefused('bad-input', `${entry.token} is listed twice`);
    if (typeof entry.amount !== 'bigint' || entry.amount < 0n) throw new PlanRefused('bad-input', `bad amount for ${entry.token}`);
    out[index] = entry.amount;
  }
  return [out[0] ?? 0n, out[1] ?? 0n];
}

// ---------- entering ----------

export interface EntryInput {
  venue: VenueRef;
  /** The venue's state now. A liquidity pool's must carry `pool`. */
  state: VenueState;
  /** What the agent's account holds now: 'HBAR' in tinybars, every other token by its id. */
  wallet: readonly TokenAmount[];
  /**
   * What to place. "Put $250 of USDC in" is `[usdcAmount(network, 250)]`. For a pool it may name either or
   * both of the pool's tokens (for example the USDC left and the HBAR a swap just bought); for a token
   * holding it is one amount of the token it is bought with.
   */
  give: readonly TokenAmount[];
  /**
   * HBAR that stays in the account whatever the plan: network fees, and a pool's mint fee, are paid from it.
   * The plan never offers HBAR beyond the wallet's balance less this amount.
   */
  feeReserveTinybar: bigint;
  /** Token holdings only: the price and fee of the pool the token is bought through (the adapter's poolQuote()). */
  tradedThrough?: PoolQuote;
  slippageBps?: number;
  /** Pools only: percent either side of the price. Default LIMITS.rangePct, or STEADY_RANGE_PCT for a dollar-to-dollar pool. */
  rangePct?: number;
  /** Pools only: an exact range instead, for example the one a first plan chose. */
  range?: TickRange;
  /**
   * Pools only: add to the agent's own open position of this serial instead of opening a new one. `range` must
   * then be given and be that position's own ticks. Both are carried unchanged into the enter, so the venue can
   * refuse an addition to a position whose liquidity or range is no longer what was read here.
   */
  into?: AddTo;
}

export interface EntryPlan {
  /** The actions in the order to send them: the swap, if one is needed, then the enter. */
  actions: (SwapAction | EnterAction)[];
  swap: SwapAction | null;
  /**
   * The enter. When a swap comes first, this one is sized on the swap paying out exactly its minimum at an
   * unchanged price; plan it again with `planEnter` from the swap's receipt and a fresh read before sending.
   */
  enter: EnterAction;
  range?: TickRange; // pools only
  /** HBAR this plan leaves in the account for fees: the balance less any HBAR offered. */
  hbarLeftForFees: bigint;
  /** Plain-word remarks on anything the plan changed or assumed, for the log. */
  notes: string[];
}

/** The swap is skipped when it would move less than this share of the token it sells: the price of two slippage margins. */
function isDust(swapAmount: bigint, of: bigint, slippageBps: number): boolean {
  return swapAmount <= 0n || swapAmount * 10_000n <= of * BigInt(2 * slippageBps);
}

/**
 * How much of which token to swap so that what is left, with what the swap buys, sits in the ratio the range
 * takes at this price. Solves (g0 - s) : (g1 + out(s)) = a0 : a1 with out(s) the spot value less the pool fee;
 * the swap's own price impact is left to the minimums and to planning again afterwards.
 */
function balancingSwap(view: PoolView, range: TickRange, give: [bigint, bigint]): { sell: 0 | 1; amount: bigint } | null {
  const unit = 1n << 128n; // any large liquidity: only the ratio of the two amounts matters
  const want = amountsForLiquidity(view.quote.sqrtPriceX96, sqrtRatioAtTick(range.tickLower), sqrtRatioAtTick(range.tickUpper), unit, true);
  const priceX192 = view.quote.sqrtPriceX96 * view.quote.sqrtPriceX96; // token1 per token0
  const keep = PIPS - BigInt(view.quote.feePips);
  const surplus0 = give[0] * want.amount1 - give[1] * want.amount0;
  if (surplus0 === 0n) return null;
  if (surplus0 > 0n) {
    const amount = (surplus0 * Q192 * PIPS) / (want.amount1 * Q192 * PIPS + want.amount0 * priceX192 * keep);
    return { sell: 0, amount: amount > give[0] ? give[0] : amount };
  }
  const amount = (-surplus0 * priceX192 * PIPS) / (want.amount0 * priceX192 * PIPS + want.amount1 * Q192 * keep);
  return { sell: 1, amount: amount > give[1] ? give[1] : amount };
}

/**
 * The position an addition goes into, checked, or undefined for an enter that opens a new position. An
 * addition goes into a position that holds liquidity, in that position's own range, so the range must be given.
 */
function addTo(input: Pick<EntryInput, 'into' | 'range'>): AddTo | undefined {
  const into = input.into;
  if (into === undefined) return undefined;
  if (!Number.isSafeInteger(into.tokenSerial) || into.tokenSerial < 1) throw new PlanRefused('bad-input', `not a position serial: ${into.tokenSerial}`);
  if (typeof into.liquidity !== 'bigint' || into.liquidity <= 0n) throw new PlanRefused('bad-input', `position ${into.tokenSerial} holds no liquidity to add to`);
  if (!input.range) throw new PlanRefused('bad-input', `an addition to position ${into.tokenSerial} needs that position's own range`);
  return { tokenSerial: into.tokenSerial, liquidity: into.liquidity };
}

/** Refuses an addition unless the price stays inside the range after the allowed move either way. */
function mustBeInside(sqrtPriceX96: bigint, range: TickRange, slippageBps: number, why: string): void {
  if (insideWithMargin(sqrtPriceX96, range.tickLower, range.tickUpper, slippageBps)) return;
  throw new PlanRefused(
    'out-of-range',
    `${why} is not inside ticks ${range.tickLower}..${range.tickUpper} with a move of ${slippageBps} basis points to spare: an addition there would sit at or past an edge of the position`,
  );
}

/**
 * The pool's sqrt price after a swap of `amountIn` of one token, worked out from the swap's size, less the pool
 * fee, and the pool's liquidity in range, as the pool moves its price within one stretch of liquidity. The
 * estimate holds that liquidity constant over the whole move, which is true only while the price stays inside
 * liquidityStretch; the caller checks that. Rounded toward the larger move. Null when the state carries no
 * liquidity in range to work it out from.
 */
function priceAfterSwap(view: PoolView, sell: 0 | 1, amountIn: bigint): bigint | null {
  const liquidity = view.liquidity;
  if (typeof liquidity !== 'bigint' || liquidity <= 0n) return null;
  const price = view.quote.sqrtPriceX96;
  const amount = (amountIn * (PIPS - BigInt(view.quote.feePips))) / PIPS;
  if (sell === 0) {
    // token0 in: the price of token0 in token1 falls.
    const scaled = liquidity * Q96;
    return (scaled * price) / (scaled + amount * price);
  }
  // token1 in: it rises.
  const step = amount * Q96;
  return price + step / liquidity + (step % liquidity === 0n ? 0n : 1n);
}

/**
 * Where a swap through the pool is estimated to leave its price: the estimate planEntry holds an addition's
 * balancing swap to (see priceAfterSwap), for the same pool state. Null when the state carries no liquidity in
 * range to work it out from. It decides nothing: a caller weighs what the price it gives would leave to add.
 */
export function swapLeavesPrice(venue: VenueRef, state: VenueState, swap: SwapAction): bigint | null {
  const view = poolView(venue, state);
  const sell = view.labels.indexOf(labelOn(venue.network, swap.give.token));
  if (sell !== 0 && sell !== 1) throw new PlanRefused('not-a-venue-token', `${swap.give.token} is not a token of ${venue.id}`);
  return priceAfterSwap(view, sell, swap.give.amount);
}

/**
 * The ticks between which the pool's liquidity in range is known to stay as read: the two multiples of the tick
 * spacing around the pool's tick. That liquidity changes only at a tick where a position starts or ends, and
 * positions start and end only on multiples of the spacing. The pool's own tick is used, not one worked out
 * from its price: a pool whose price came down exactly onto a multiple keeps the tick below it, and its
 * liquidity is that of the stretch below. Held to the ticks a price can have.
 */
function liquidityStretch(view: PoolView): { lower: number; upper: number } {
  const lower = Math.floor(view.tick / view.tickSpacing) * view.tickSpacing;
  const bounded = (tick: number): number => Math.min(MAX_TICK, Math.max(MIN_TICK, tick));
  return { lower: bounded(lower), upper: bounded(lower + view.tickSpacing) };
}

function enterFromAmounts(view: PoolView, venue: VenueRef, range: TickRange, give: [bigint, bigint], slippageBps: number, into?: AddTo): EnterAction {
  const lower = sqrtRatioAtTick(range.tickLower);
  const upper = sqrtRatioAtTick(range.tickUpper);
  const sized = sizeMint(view.quote.sqrtPriceX96, lower, upper, give, view.isHbar);
  if (sized.liquidity === 0n) throw new PlanRefused('too-small', `these amounts fund no liquidity in ${venue.id} at the current price`);
  const min = mintMinimums(view.quote.sqrtPriceX96, lower, upper, sized.desired, slippageBps);
  for (const i of [0, 1] as const) {
    const takes = i === 0 ? sized.amount0 : sized.amount1;
    if (takes > 0n && min[i] === 0n) {
      throw new PlanRefused(
        'range-too-narrow',
        `a price move of ${slippageBps} basis points reaches the edge of ticks ${range.tickLower}..${range.tickUpper}, so ${view.labels[i]} would have no minimum`,
      );
    }
  }
  return {
    kind: 'enter',
    venueId: venue.id,
    // Only what is offered: the leash check values every amount listed and refuses a zero.
    give: view.labels.map((token, i) => ({ token, amount: give[i]! })).filter((entry) => entry.amount > 0n),
    min: view.labels.map((token, i) => ({ token, amount: min[i]! })),
    range,
    ...(into ? { into } : {}),
  };
}

/** Caps what is offered at what the wallet can give: HBAR is trimmed to leave the fee reserve, any other shortfall refuses. */
function offered(view: PoolView, input: Pick<EntryInput, 'venue' | 'wallet' | 'give' | 'feeReserveTinybar'>, notes: string[]): [bigint, bigint] {
  const give = bothSides(view, input.venue, input.give);
  const freeHbar = spendableHbar(input.wallet, input.feeReserveTinybar);
  for (const i of [0, 1] as const) {
    if (view.isHbar[i]) {
      if (give[i] > freeHbar) {
        notes.push(`offered ${freeHbar} tinybars of HBAR instead of ${give[i]}: the rest stays in the account for fees`);
        give[i] = freeHbar;
      }
    } else if (give[i] > held(input.wallet, view.labels[i])) {
      throw new PlanRefused('not-enough', `the wallet holds ${held(input.wallet, view.labels[i])} of ${view.labels[i]}, less than the ${give[i]} to place`);
    }
  }
  if (give[0] === 0n && give[1] === 0n) throw new PlanRefused('not-enough', 'nothing to place');
  return give;
}

function hbarLeft(view: PoolView, wallet: readonly TokenAmount[], give: [bigint, bigint]): bigint {
  const offeredHbar = view.isHbar[0] ? give[0] : view.isHbar[1] ? give[1] : 0n;
  return held(wallet, NATIVE) - offeredHbar;
}

function poolRange(view: PoolView, input: Pick<EntryInput, 'venue' | 'range' | 'rangePct'>): TickRange {
  if (input.range) return checkedRange(input.range, view.tickSpacing);
  const pct = input.rangePct ?? (input.venue.exposure === 'steady' ? STEADY_RANGE_PCT : LIMITS.rangePct);
  if (!(pct > 0 && pct < 100)) throw new PlanRefused('bad-input', `range percent must be between 0 and 100, got ${pct}`);
  return rangeAroundTick(view.tick, view.tickSpacing, pct, view.pricedInToken0);
}

/**
 * The enter alone, for a liquidity pool, from amounts that are in the wallet now. No swap is planned: whatever
 * does not fit the range's ratio simply stays in the account. Use it after an entry's swap has paid out, with
 * the range the first plan chose, a fresh venue state and a fresh wallet read. For an addition, give the same
 * `into` as the first plan too: it is refused 'out-of-range' unless the pool's price is inside that range with
 * the allowed move to spare.
 */
export function planEnter(input: Omit<EntryInput, 'tradedThrough'>): EntryPlan {
  const slippageBps = bps(input.slippageBps);
  const view = poolView(input.venue, input.state);
  checkPriceAgrees(view, input.venue, input.state);
  const into = addTo(input);
  const notes: string[] = [];
  const give = offered(view, input, notes);
  const range = poolRange(view, input);
  if (into) mustBeInside(view.quote.sqrtPriceX96, range, slippageBps, `the price of ${input.venue.id}`);
  const enter = enterFromAmounts(view, input.venue, range, give, slippageBps, into);
  return { actions: [enter], swap: null, enter, range, hbarLeftForFees: hbarLeft(view, input.wallet, give), notes };
}

/**
 * The ordered actions that place `give` in the venue.
 *
 * A liquidity pool: the range is `rangePct` either side of the price, widened outward to the tick spacing.
 * If what is offered is not in the ratio that range takes, one swap inside the pool comes first: the right
 * share of the token there is too much of, for the other, with a minimum out. Then the enter. A swap smaller
 * than two slippage margins of the token it would sell is left out, so planning again after the swap gives the
 * enter alone.
 *
 * An addition to an open position (`into`, with that position's own `range`): the same, balanced to that range
 * rather than one around the price. Before the swap is planned the price must be inside the range with the
 * allowed move to spare, on the pool's price and on the price the swap itself would leave; otherwise the plan
 * is refused 'out-of-range' and nothing is planned. Where that swap would carry the price to or past a multiple
 * of the tick spacing around the pool's tick, where the pool's liquidity can change, the price it would leave
 * cannot be worked out from the liquidity read: the plan is refused 'swap-crosses-tick' and nothing is planned.
 *
 * A token holding: the enter alone; it buys the token through its one pool. Its `give` must be the token that
 * pool pairs it with. A holding paired with HBAR cannot be planned from USDC: the USDC would first have to be
 * swapped in another venue's pool, and no call allows that.
 */
export function planEntry(input: EntryInput): EntryPlan {
  if (input.venue.kind === 'token-holding') return holdingEntry(input);
  const slippageBps = bps(input.slippageBps);
  const view = poolView(input.venue, input.state);
  checkPriceAgrees(view, input.venue, input.state);
  const into = addTo(input);
  const notes: string[] = [];
  const give = offered(view, input, notes);
  const range = poolRange(view, input);
  if (into) mustBeInside(view.quote.sqrtPriceX96, range, slippageBps, `the price of ${input.venue.id}`);
  const hbarLeftForFees = hbarLeft(view, input.wallet, give);

  const balance = balancingSwap(view, range, give);
  let swap: SwapAction | null = null;
  const after: [bigint, bigint] = [give[0], give[1]];
  if (balance && !isDust(balance.amount, give[balance.sell], slippageBps)) {
    const buy = balance.sell === 0 ? 1 : 0;
    const least = minOut(view.quote, view.labels[balance.sell], balance.amount, slippageBps);
    if (least > 0n && into) {
      // The swap moves the pool's price before the addition lands; that price must be inside the range too.
      const moved = priceAfterSwap(view, balance.sell, balance.amount);
      if (moved === null) throw new PlanRefused('out-of-range', `the state of ${input.venue.id} carries no liquidity in range to tell where the swap would leave the price`);
      mustBeInside(moved, range, slippageBps, `the price the swap of ${balance.amount} of ${view.labels[balance.sell]} would leave in ${input.venue.id}`);
      // That price holds the liquidity read constant, so it stands only strictly between the two ticks where that
      // liquidity can change. One that lands on either of them counts as past it.
      const stretch = liquidityStretch(view);
      if (!(moved > sqrtRatioAtTick(stretch.lower) && moved < sqrtRatioAtTick(stretch.upper))) {
        throw new PlanRefused(
          'swap-crosses-tick',
          `the swap of ${balance.amount} of ${view.labels[balance.sell]} that balances the addition would move the price of ${input.venue.id} ` +
            "to or past a tick where the pool's liquidity can change, so the price it would leave cannot be worked out from the liquidity read, " +
            `which holds only between ticks ${stretch.lower} and ${stretch.upper}: nothing is planned`,
        );
      }
    }
    if (least > 0n) {
      swap = {
        kind: 'swap',
        venueId: input.venue.id,
        give: { token: view.labels[balance.sell], amount: balance.amount },
        min: { token: view.labels[buy], amount: least },
      };
      after[balance.sell] -= balance.amount;
      after[buy] += least;
      notes.push('the enter is sized on the swap paying out its minimum; plan it again from the receipt before sending it');
    }
  }
  const enter = enterFromAmounts(view, input.venue, range, after, slippageBps, into);
  return { actions: swap ? [swap, enter] : [enter], swap, enter, range, hbarLeftForFees, notes };
}

/** A holding's one trading pool, with which side is the held token and which the money it is bought with. */
function holdingView(venue: VenueRef, tradedThrough: PoolQuote | undefined): { quote: PoolQuote; token: string; money: string } {
  if (venue.kind !== 'token-holding') throw new PlanRefused('wrong-venue-kind', `${venue.id} is not a token holding`);
  if (!tradedThrough) throw new PlanRefused('no-pool-price', `${venue.id} needs the quote of the pool its token trades through`);
  const quote = named(venue.network, tradedThrough);
  const token = venue.tokens[0];
  if (venue.tokens.length !== 1 || token === undefined) throw new PlanRefused('bad-input', `${venue.id} must list the one token it holds`);
  const money = quote.token0 === token ? quote.token1 : quote.token1 === token ? quote.token0 : undefined;
  if (money === undefined) throw new PlanRefused('bad-input', `the pool quote given does not trade ${token}`);
  return { quote, token, money };
}

function holdingEntry(input: EntryInput): EntryPlan {
  const slippageBps = bps(input.slippageBps);
  const { venue } = input;
  // A held token is bought more of; there is no position to add to, and the enter is never planned as one.
  if (input.into !== undefined) throw new PlanRefused('wrong-venue-kind', `${venue.id} is a token holding: it has no pool position to add to`);
  const { quote, token, money } = holdingView(venue, input.tradedThrough);
  const entry = input.give[0];
  if (input.give.length !== 1 || !entry) throw new PlanRefused('bad-input', `a holding is bought with one amount of ${money}`);
  if (typeof entry.amount !== 'bigint' || entry.amount < 0n) throw new PlanRefused('bad-input', `bad amount for ${entry.token}`);
  const paying = labelOn(venue.network, entry.token);
  if (paying !== money) {
    throw new PlanRefused(
      'outside-the-venue',
      `${venue.id} is bought with ${money}; turning ${entry.token} into ${money} first would take a swap outside this venue, which no call allows`,
    );
  }
  const notes: string[] = [];
  let amount = entry.amount;
  if (money === NATIVE) {
    const free = spendableHbar(input.wallet, input.feeReserveTinybar);
    if (amount > free) {
      notes.push(`offered ${free} tinybars of HBAR instead of ${amount}: the rest stays in the account for fees`);
      amount = free;
    }
  } else if (amount > held(input.wallet, money)) {
    throw new PlanRefused('not-enough', `the wallet holds ${held(input.wallet, money)} of ${money}, less than the ${amount} to place`);
  }
  if (amount === 0n) throw new PlanRefused('not-enough', 'nothing to place');
  const least = minOut(quote, money, amount, slippageBps);
  if (least === 0n) throw new PlanRefused('too-small', `${amount} of ${money} buys less than one unit of ${token}`);
  const enter: EnterAction = { kind: 'enter', venueId: venue.id, give: [{ token: money, amount }], min: [{ token, amount: least }] };
  return {
    actions: [enter],
    swap: null,
    enter,
    hbarLeftForFees: held(input.wallet, NATIVE) - (money === NATIVE ? amount : 0n),
    notes,
  };
}

// ---------- leaving ----------

export interface ExitInput {
  venue: VenueRef;
  /** The position as read now. A pool position must carry `range`. */
  position: PositionState;
  /** The share that leaves, in basis points: exactly the call's fraction for PARTIAL, 10000 for LEAVE. */
  fractionBps: number;
  /** Liquidity pools: the venue's state now (only the pool's price is used). */
  state?: VenueState;
  /** Token holdings: the price and fee of the pool the token is sold through. */
  tradedThrough?: PoolQuote;
  slippageBps?: number;
}

/**
 * The exit of a share of a position, with its minimums. For a pool these are what that share of the liquidity
 * still pays if the price moves `slippageBps` either way; near or past an edge of the range one of the two is
 * honestly zero. For a holding it is the sale's spot value less the pool fee and the margin.
 */
export function planExit(input: ExitInput): ExitAction {
  const slippageBps = bps(input.slippageBps);
  const { venue, position, fractionBps } = input;
  if (position.venueId !== venue.id) throw new PlanRefused('bad-input', `the position given is in ${position.venueId}, not ${venue.id}`);
  if (venue.kind === 'token-holding') {
    const { quote, token, money } = holdingView(venue, input.tradedThrough);
    const balance = position.holdings.find((h) => h.token === token)?.amount ?? 0n;
    if (balance <= 0n) throw new PlanRefused('no-position', `nothing of ${token} is held`);
    const amount = shareOf(balance, fractionBps);
    const least = amount > 0n ? minOut(quote, token, amount, slippageBps) : 0n;
    if (least === 0n) throw new PlanRefused('too-small', `that share of the holding sells for less than one unit of ${money}`);
    return { kind: 'exit', venueId: venue.id, fractionBps, min: [{ token: money, amount: least }] };
  }
  if (!input.state) throw new PlanRefused('no-pool-price', `an exit from ${venue.id} needs the pool's price`);
  const view = poolView(venue, input.state);
  const range = position.range;
  if (!position.open || !range || range.liquidity <= 0n) throw new PlanRefused('no-position', `no open position in ${venue.id}`);
  const liquidity = shareOf(range.liquidity, fractionBps);
  const min =
    liquidity > 0n
      ? exitMinimums(view.quote.sqrtPriceX96, sqrtRatioAtTick(range.tickLower), sqrtRatioAtTick(range.tickUpper), liquidity, slippageBps)
      : ([0n, 0n] as [bigint, bigint]);
  if (min[0] === 0n && min[1] === 0n) throw new PlanRefused('too-small', 'that share of the position pays out less than one unit of either token');
  return { kind: 'exit', venueId: venue.id, fractionBps, min: view.labels.map((token, i) => ({ token, amount: min[i]! })) };
}

/** The exit of everything: what LEAVE allows. */
export function planFullExit(input: Omit<ExitInput, 'fractionBps'>): ExitAction {
  return planExit({ ...input, fractionBps: FULL });
}

// ---------- the loss stop's sales ----------

export interface StopSaleInput {
  network: Network;
  /** What the agent's account holds now, after the exits have paid out. */
  wallet: readonly TokenAmount[];
  /** What to sell for USDC: the moving tokens the exits paid out. USDC itself is skipped. */
  sell: readonly TokenAmount[];
  /** Pools the sale may use, with their prices now (each adapter's poolQuote()). The first that pairs a token with USDC is used. */
  pools: readonly PoolQuote[];
  /** HBAR that stays in the account for fees; never sold. */
  feeReserveTinybar: bigint;
  /** How many slices are still to go. Default LIMITS.stopSaleSlices. */
  slices?: number;
  slippageBps?: number;
}

export interface StopSalePlan {
  /**
   * The slices in order, each a swap into USDC under the venue of the pool it goes through. Selling moves the
   * price: send the first, then plan again with what is left to sell, one slice fewer and fresh pool quotes.
   */
  actions: SwapAction[];
  /** What could not be planned: no pool given pairs it with USDC, or it is too little to sell. Not empty means the stop has not finished. */
  unsold: TokenAmount[];
  notes: string[];
}

/**
 * The loss stop's sales, cut into slices by the rules part's planStopSale. This adds what the rules part
 * cannot know: what the wallet really holds, the HBAR that must stay for fees, and that native HBAR and the
 * pool's wrapped token are one asset.
 */
export function planStopSales(input: StopSaleInput): StopSalePlan {
  const slippageBps = bps(input.slippageBps);
  const usdc = NETWORKS[input.network].tokens.usdc;
  const pools = input.pools.map((quote) => named(input.network, quote));
  const totals = new Map<string, bigint>();
  for (const entry of input.sell) {
    if (typeof entry.amount !== 'bigint' || entry.amount < 0n) throw new PlanRefused('bad-input', `bad amount for ${entry.token}`);
    const token = labelOn(input.network, entry.token);
    totals.set(token, (totals.get(token) ?? 0n) + entry.amount);
  }
  const actions: SwapAction[] = [];
  const unsold: TokenAmount[] = [];
  const notes: string[] = [];
  for (const [token, asked] of totals) {
    if (token === usdc || asked === 0n) continue;
    const has = token === NATIVE ? spendableHbar(input.wallet, input.feeReserveTinybar) : held(input.wallet, token);
    const amount = asked > has ? has : asked;
    if (amount < asked) {
      notes.push(
        token === NATIVE
          ? `selling ${amount} tinybars of HBAR instead of ${asked}: the rest stays in the account for fees`
          : `selling ${amount} of ${token} instead of ${asked}: that is all the wallet holds`,
      );
    }
    if (amount === 0n) continue;
    const pool = pools.find((p) => [p.token0, p.token1].includes(token) && [p.token0, p.token1].includes(usdc));
    if (!pool) {
      unsold.push({ token, amount });
      continue;
    }
    let slices: SwapAction[];
    try {
      slices = planStopSale({ sell: { token, amount }, forToken: usdc, pool, slices: input.slices, slippageBps });
    } catch {
      slices = [];
    }
    // A slice whose minimum rounds to zero would sell for no stated price; the venue refuses it anyway.
    if (slices.length === 0 || slices.some((slice) => slice.min.amount <= 0n)) {
      unsold.push({ token, amount });
      continue;
    }
    actions.push(...slices);
  }
  return { actions, unsold, notes };
}
