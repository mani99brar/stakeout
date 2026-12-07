import { describe, expect, it } from 'vitest';
import {
  PlanRefused,
  STEADY_RANGE_PCT,
  planEnter,
  planEntry,
  planExit,
  planFullExit,
  planStopSales,
  usdcAmount,
  type EntryInput,
  type PlanRefusal,
} from '../../src/actions/index.js';
import { LIMITS } from '../../src/config.js';
import { minOut, type PoolQuote } from '../../src/rules/sale.js';
import type { PositionState, TokenAmount, VenueRef, VenueState } from '../../src/types.js';
import { amount0ForLiquidity, amount1ForLiquidity, amountsForLiquidity, exitMinimums, mintOutcome, Q96, rangeAroundTick, sqrtRatioAtTick, tickAtSqrtRatio } from '../../src/venues/v3-math.js';

// Testnet ids, as in src/config.ts. The pool is USDC (token0, 6 decimals) against wrapped HBAR (token1, 8).
const USDC = '0.0.5449';
const WHBAR = '0.0.15058';
const SAUCE = '0.0.1183558';
const HBAR = 'HBAR';
const ONE_HBAR = 100_000_000n;
const TICK = 37524; // about 0.4262 HBAR per USDC
const PRICE = sqrtRatioAtTick(TICK);

const pool: VenueRef = { id: 'hedera:saucerswap-v2:USDC-HBAR-3000', chain: 'hedera', network: 'testnet', kind: 'saucerswap-v2-pool', name: 'USDC/HBAR', tokens: [USDC, WHBAR], exposure: 'moving' };
const poolState = (tick = TICK, extra: Partial<NonNullable<VenueState['pool']>> = {}): VenueState => ({
  venueId: pool.id,
  at: '2027-01-15T08:00:00.000Z',
  priceUsd: { [USDC]: 1, [HBAR]: 2.346, [WHBAR]: 2.346 },
  tvlUsd: 50_000,
  pool: { tick, sqrtPriceX96: sqrtRatioAtTick(tick), liquidity: 120_000_000_000n, tickSpacing: 60, feePips: 3000, ...extra },
});
const quote: PoolQuote = { venueId: pool.id, token0: USDC, token1: HBAR, sqrtPriceX96: PRICE, feePips: 3000 };
const wallet = (hbar: bigint, usdc: bigint, more: TokenAmount[] = []): TokenAmount[] => [{ token: HBAR, amount: hbar }, { token: USDC, amount: usdc }, ...more];
const RESERVE = 10n * ONE_HBAR;
const entry = (extra: Partial<EntryInput> = {}): EntryInput => ({
  venue: pool,
  state: poolState(),
  wallet: wallet(50n * ONE_HBAR, 10_000_000n),
  give: [usdcAmount('testnet', 5)],
  feeReserveTinybar: RESERVE,
  ...extra,
});
function refused(run: () => unknown): PlanRefusal {
  try {
    run();
  } catch (err) {
    expect(err).toBeInstanceOf(PlanRefused);
    return (err as PlanRefused).code;
  }
  throw new Error('the plan was made');
}
/** What a swap pays at the pool's price less its fee, with no price impact. */
const spotLessFee = (usdcIn: bigint): bigint => (((usdcIn * PRICE * PRICE) >> 192n) * 997_000n) / 1_000_000n;

describe('dollars into USDC', () => {
  it('turns whole cents into USDC units and rounds a fraction of a cent down', () => {
    expect(usdcAmount('testnet', 250)).toEqual({ token: USDC, amount: 250_000_000n });
    expect(usdcAmount('testnet', 0.29)).toEqual({ token: USDC, amount: 290_000n }); // 0.29 * 100 is 28.999... as a float
    expect(usdcAmount('testnet', 1.239)).toEqual({ token: USDC, amount: 1_230_000n });
    expect(usdcAmount('mainnet', 1).token).toBe('0.0.456858');
  });
  it.each([NaN, Infinity, -1])('refuses %s', (usd) => {
    expect(refused(() => usdcAmount('testnet', usd))).toBe('bad-input');
  });
});

describe('putting USDC into a two-token pool', () => {
  it('plans the swap of the right share into the other token, then the enter with its range', () => {
    const plan = planEntry(entry());
    expect(plan.actions.map((a) => a.kind)).toEqual(['swap', 'enter']);
    expect(plan.actions[0]).toBe(plan.swap);
    expect(plan.actions[1]).toBe(plan.enter);

    // The range: LIMITS.rangePct either side of the price, on the pool's tick spacing, around the price.
    const range = rangeAroundTick(TICK, 60, LIMITS.rangePct, true);
    expect(plan.range).toEqual(range);
    expect(plan.enter.range).toEqual(range);
    expect(range.tickLower % 60).toBe(0);
    expect(range.tickUpper % 60).toBe(0);
    // At least 10% each way in dollars per HBAR, which falls as the tick rises on this pool.
    expect(1.0001 ** (TICK - range.tickLower)).toBeGreaterThanOrEqual(1.1);
    expect(1.0001 ** (range.tickUpper - TICK)).toBeGreaterThanOrEqual(1 / 0.9);

    // The swap: inside this venue, USDC for HBAR, with a minimum from the default margin.
    const swap = plan.swap!;
    expect(swap.venueId).toBe(pool.id);
    expect(swap.give.token).toBe(USDC);
    expect(swap.min.token).toBe(HBAR);
    expect(swap.min.amount).toBe(minOut(quote, USDC, swap.give.amount, LIMITS.slippageBps));
    expect(swap.min.amount).toBe((spotLessFee(swap.give.amount) * 9_950n) / 10_000n);

    // The share is right: what is left with what the swap buys is in the ratio the range takes, to the unit.
    const left = 5_000_000n - swap.give.amount;
    const bought = spotLessFee(swap.give.amount);
    const mint = mintOutcome(PRICE, sqrtRatioAtTick(range.tickLower), sqrtRatioAtTick(range.tickUpper), left, bought);
    expect(left - mint.amount0 <= 2n).toBe(true);
    expect(bought - mint.amount1 <= 200n).toBe(true); // 200 tinybars: two millionths of an HBAR

    // The enter: the USDC left and the HBAR the swap is sure to pay, with a minimum for each token.
    expect(plan.enter.venueId).toBe(pool.id);
    expect(plan.enter.give).toEqual([{ token: USDC, amount: left }, { token: HBAR, amount: swap.min.amount }]);
    expect(plan.enter.min.map((m) => m.token)).toEqual([USDC, HBAR]);
    for (const [i, min] of plan.enter.min.entries()) {
      expect(min.amount > 0n).toBe(true);
      expect(min.amount <= plan.enter.give[i]!.amount).toBe(true);
    }
    expect(plan.hbarLeftForFees).toBe(50n * ONE_HBAR); // no HBAR of the wallet is offered: the entry's HBAR is bought
  });

  it('reads the pool\'s token order from the token ids, not from the order a venue record lists them in', () => {
    const listedBackwards = { ...pool, tokens: [WHBAR, USDC] };
    expect(planEntry(entry({ venue: listedBackwards }))).toEqual(planEntry(entry()));
    expect(refused(() => planEntry(entry({ venue: { ...pool, tokens: [USDC, '0xb1f6'] } })))).toBe('bad-input');
    expect(refused(() => planEntry(entry({ venue: { ...pool, tokens: [USDC, USDC] } })))).toBe('bad-input');
    expect(refused(() => planEntry(entry({ venue: { ...pool, tokens: [USDC] } })))).toBe('bad-input');
  });

  it('will not plan an entry from a state whose pool price and dollar prices disagree', () => {
    // The pool price says HBAR is $2.35; the dollar prices beside it say $0.10. One of the two reads is wrong.
    const mixedUp: VenueState = { ...poolState(), priceUsd: { [USDC]: 1, [HBAR]: 0.1, [WHBAR]: 0.1 } };
    expect(refused(() => planEntry(entry({ state: mixedUp })))).toBe('bad-input');
    expect(refused(() => planEnter(entry({ state: mixedUp, give: [{ token: USDC, amount: 1_000_000n }, { token: HBAR, amount: 40_000_000n }] })))).toBe('bad-input');
    // A state with no dollar prices at all is planned from the pool price alone.
    expect(planEntry(entry({ state: { ...poolState(), priceUsd: {} } })).actions).toHaveLength(2);
  });

  it('never plans more USDC than it was told to place', () => {
    const plan = planEntry(entry());
    expect(plan.swap!.give.amount + plan.enter.give[0]!.amount).toBe(5_000_000n);
  });

  it('uses the margin and the range it is given', () => {
    const tight = planEntry(entry({ slippageBps: 10, rangePct: 5 }));
    expect(tight.range).toEqual(rangeAroundTick(TICK, 60, 5, true));
    expect(tight.swap!.min.amount).toBe(minOut(quote, USDC, tight.swap!.give.amount, 10));
    const exact = planEntry(entry({ range: { tickLower: 36000, tickUpper: 39000 } }));
    expect(exact.range).toEqual({ tickLower: 36000, tickUpper: 39000 });
    expect(refused(() => planEntry(entry({ range: { tickLower: 36001, tickUpper: 39000 } })))).toBe('bad-input');
  });

  it('gives a dollar-to-dollar pool the narrow range', () => {
    // A stable pair on mainnet: USDC against another dollar token, 0.05% fee, tick spacing 10.
    const other = '0.0.1055472';
    const steady: VenueRef = { id: 'hedera:saucerswap-v2:USDC-USDT0-500', chain: 'hedera', network: 'mainnet', kind: 'saucerswap-v2-pool', name: 'USDC/USDT0', tokens: ['0.0.456858', other], exposure: 'steady' };
    const state: VenueState = { venueId: steady.id, at: 'now', priceUsd: {}, tvlUsd: 0, pool: { tick: 3, sqrtPriceX96: sqrtRatioAtTick(3), liquidity: 1n, tickSpacing: 10, feePips: 500 } };
    const plan = planEntry({ venue: steady, state, wallet: [{ token: HBAR, amount: 0n }, { token: '0.0.456858', amount: 250_000_000n }], give: [usdcAmount('mainnet', 250)], feeReserveTinybar: 0n });
    expect(STEADY_RANGE_PCT).toBe(1);
    expect(plan.range).toEqual({ tickLower: -100, tickUpper: 110 }); // 1% is about 100 ticks, widened outward to tens
    expect(plan.swap!.give.token).toBe('0.0.456858');
    expect(plan.swap!.min.token).toBe(other);
    expect(plan.enter.min.every((m) => m.amount > 0n)).toBe(true);
    // The same pool marked as moving gets the default range.
    const wide = planEntry({ venue: { ...steady, exposure: 'moving' }, state, wallet: [{ token: '0.0.456858', amount: 250_000_000n }], give: [usdcAmount('mainnet', 250)], feeReserveTinybar: 0n });
    expect(wide.range!.tickUpper - wide.range!.tickLower).toBeGreaterThan(1900);
  });

  it('plans again after the swap and returns the enter alone', () => {
    const first = planEntry(entry());
    const swap = first.swap!;
    for (const paid of [spotLessFee(swap.give.amount), swap.min.amount]) {
      // The swap paid out `paid` HBAR; the wallet now holds it on top of what it had, less the swap's USDC.
      const second = planEntry(
        entry({
          wallet: wallet(50n * ONE_HBAR + paid - 500_000n, 10_000_000n - swap.give.amount),
          give: [{ token: USDC, amount: 5_000_000n - swap.give.amount }, { token: HBAR, amount: paid }],
          range: first.range,
        }),
      );
      expect(second.actions.map((a) => a.kind)).toEqual(['enter']);
      expect(second.swap).toBeNull();
      expect(second.enter.range).toEqual(first.range);
      expect(second.enter.give).toEqual([{ token: USDC, amount: 5_000_000n - swap.give.amount }, { token: HBAR, amount: paid }]);
      expect(second.hbarLeftForFees).toBe(50n * ONE_HBAR - 500_000n); // only the swap's network fee is gone
    }
  });

  it('keeps the fee reserve when HBAR is offered, trimming the offer rather than the reserve', () => {
    // The account started on exactly its reserve; the swap's fee came out of it, so a little less than was bought is free.
    const bought = 100_000_000n;
    const fee = 500_000n;
    const plan = planEnter(entry({ wallet: wallet(RESERVE + bought - fee, 2_500_000n), give: [{ token: USDC, amount: 2_500_000n }, { token: HBAR, amount: bought }] }));
    expect(plan.enter.give).toEqual([{ token: USDC, amount: 2_500_000n }, { token: HBAR, amount: bought - fee }]);
    expect(plan.hbarLeftForFees).toBe(RESERVE);
    expect(plan.notes.join(' ')).toMatch(/stays in the account for fees/);
    // With nothing above the reserve, HBAR alone cannot be placed at all.
    expect(refused(() => planEntry(entry({ wallet: wallet(RESERVE, 0n), give: [{ token: HBAR, amount: ONE_HBAR }] })))).toBe('not-enough');
  });

  it('planEnter never swaps: what does not fit the ratio stays in the account', () => {
    const give = [{ token: USDC, amount: 5_000_000n }, { token: HBAR, amount: 50_000_000n }]; // far more USDC than the HBAR matches
    const plan = planEnter(entry({ give }));
    expect(plan.actions.map((a) => a.kind)).toEqual(['enter']);
    expect(plan.swap).toBeNull();
    expect(plan.enter.give).toEqual(give);
    expect(planEntry(entry({ give })).actions.map((a) => a.kind)).toEqual(['swap', 'enter']); // the full plan would balance first
    // USDC alone funds nothing in a range around the price, and planEnter will not go and buy the other side.
    expect(refused(() => planEnter(entry()))).toBe('too-small');
  });

  it('balances from the HBAR side as well, selling the surplus HBAR for USDC inside the pool', () => {
    const plan = planEntry(entry({ give: [{ token: HBAR, amount: 4n * ONE_HBAR }] }));
    expect(plan.actions.map((a) => a.kind)).toEqual(['swap', 'enter']);
    expect(plan.swap!.give.token).toBe(HBAR);
    expect(plan.swap!.min).toEqual({ token: USDC, amount: minOut(quote, HBAR, plan.swap!.give.amount, LIMITS.slippageBps) });
    expect(plan.enter.give).toEqual([{ token: USDC, amount: plan.swap!.min.amount }, { token: HBAR, amount: 4n * ONE_HBAR - plan.swap!.give.amount }]);
    expect(plan.hbarLeftForFees).toBe(46n * ONE_HBAR);
  });

  it('takes the wrapped-HBAR id as HBAR, since they are one asset', () => {
    const plan = planEntry(entry({ give: [{ token: WHBAR, amount: 4n * ONE_HBAR }] }));
    expect(plan.swap!.give.token).toBe(HBAR);
  });

  it('plans one-sided ranges: no swap when the token offered is the one the range takes, all of it when it is the other', () => {
    // Above the price in tick terms the range holds USDC only; below it, HBAR only.
    const usdcOnly = planEntry(entry({ range: { tickLower: 38040, tickUpper: 39000 } }));
    expect(usdcOnly.actions.map((a) => a.kind)).toEqual(['enter']);
    expect(usdcOnly.enter.give).toEqual([{ token: USDC, amount: 5_000_000n }]);
    expect(usdcOnly.enter.min).toEqual([{ token: USDC, amount: expect.any(BigInt) as bigint }, { token: HBAR, amount: 0n }]);
    expect(usdcOnly.enter.min[0]!.amount > 0n).toBe(true);

    const hbarOnly = planEntry(entry({ range: { tickLower: 36000, tickUpper: 37020 } }));
    expect(hbarOnly.swap!.give).toEqual({ token: USDC, amount: 5_000_000n });
    expect(hbarOnly.enter.give).toEqual([{ token: HBAR, amount: hbarOnly.swap!.min.amount }]);
  });

  it.each([
    ['more USDC than the wallet holds', { give: [usdcAmount('testnet', 10.01)] }, 'not-enough'],
    ['nothing', { give: [] }, 'not-enough'],
    ['a token the pool does not hold', { give: [{ token: SAUCE, amount: 1_000_000n }] }, 'not-a-venue-token'],
    ['one token twice', { give: [{ token: HBAR, amount: 1n }, { token: WHBAR, amount: 1n }] }, 'bad-input'],
    ['a negative amount', { give: [{ token: USDC, amount: -1n }] }, 'bad-input'],
    ['a state with no pool numbers', { state: { ...poolState(), pool: undefined } }, 'no-pool-price'],
    ['the state of another venue', { state: { ...poolState(), venueId: 'hedera:saucerswap-v2:other' } }, 'bad-input'],
    ['a venue that is not a pool', { venue: { ...pool, kind: 'lending' } }, 'wrong-venue-kind'],
    ['a margin that is not basis points', { slippageBps: 10_000 }, 'bad-input'],
    ['a negative fee reserve', { feeReserveTinybar: -1n }, 'bad-input'],
    ['an amount too small to fund any liquidity', { give: [{ token: USDC, amount: 1n }], slippageBps: 0 }, 'too-small'],
  ] as [string, Partial<EntryInput>, PlanRefusal][])('refuses %s', (_what, extra, code) => {
    expect(refused(() => planEntry(entry(extra)))).toBe(code);
  });

  it('refuses a range so narrow that the allowed price move reaches its edge', () => {
    const state = poolState(TICK, { tickSpacing: 1 });
    expect(refused(() => planEntry(entry({ state, rangePct: 0.2, slippageBps: 50 })))).toBe('range-too-narrow');
    expect(planEntry(entry({ state, rangePct: 0.2, slippageBps: 5 })).actions).toHaveLength(2);
  });
});

describe('adding to an open position in a pool', () => {
  // The agent's own open position, off-centre: the price is 504 ticks above its lower edge and 1476 below its upper.
  const OWN = { tickLower: 37020, tickUpper: 39000 };
  const INTO = { tokenSerial: 7, liquidity: 327_000_000n };
  const addition = (extra: Partial<EntryInput> = {}): EntryInput => entry({ range: OWN, into: INTO, ...extra });
  /** The pool liquidity at which selling `amountIn` of one side, less the pool fee, moves the price from one tick to another. */
  const liquidityMoving = (amountIn: bigint, sell: 0 | 1, fromTick: number, toTick: number): bigint => {
    const lessFee = (amountIn * 997_000n) / 1_000_000n;
    const unit = 10n ** 18n;
    const [from, to] = [sqrtRatioAtTick(fromTick), sqrtRatioAtTick(toTick)];
    const perUnit = sell === 0 ? amount0ForLiquidity(to, from, unit, true) : amount1ForLiquidity(from, to, unit, true);
    return (lessFee * unit) / perUnit;
  };
  /** Where selling `amountIn` of one side, less the pool fee, leaves the sqrt price at an unchanged liquidity, rounded toward the larger move. */
  const priceAfter = (price: bigint, liquidity: bigint, sell: 0 | 1, amountIn: bigint): bigint => {
    const lessFee = (amountIn * 997_000n) / 1_000_000n;
    if (sell === 0) return (liquidity * Q96 * price) / (liquidity * Q96 + lessFee * price);
    const step = lessFee * Q96;
    return price + step / liquidity + (step % liquidity === 0n ? 0n : 1n);
  };
  /** The pool at any sqrt price, with its tick as the pool would report it there. */
  const poolAt = (price: bigint, liquidity: bigint): VenueState => poolState(tickAtSqrtRatio(price), { sqrtPriceX96: price, liquidity });

  it("balances to the position's own range, not one around the price, and carries into and range into the enter", () => {
    const plan = planEntry(addition());
    expect(plan.actions.map((a) => a.kind)).toEqual(['swap', 'enter']);
    expect(plan.range).toEqual(OWN);
    expect(plan.enter.range).toEqual(OWN);
    expect(plan.enter.into).toEqual(INTO);

    // What is left with what the swap buys is in the ratio the position's range takes at this price, to a few
    // millionths of a dollar of rounding.
    const swap = plan.swap!;
    const left = 5_000_000n - swap.give.amount;
    const bought = spotLessFee(swap.give.amount);
    const mint = mintOutcome(PRICE, sqrtRatioAtTick(OWN.tickLower), sqrtRatioAtTick(OWN.tickUpper), left, bought);
    expect(left - mint.amount0 <= 5n).toBe(true);
    expect(bought - mint.amount1 <= 200n).toBe(true);
    expect(plan.enter.give).toEqual([{ token: USDC, amount: left }, { token: HBAR, amount: swap.min.amount }]);

    // A new position's plan centres its range on the price and swaps another share for it, and names no position.
    const fresh = planEntry(entry());
    expect(fresh.range).not.toEqual(OWN);
    expect(fresh.swap!.give.amount).not.toBe(swap.give.amount);
    expect('into' in fresh.enter).toBe(false);
  });

  it('plans the enter again after the swap, and again cut to less, with into and range unchanged', () => {
    const first = planEntry(addition());
    const swap = first.swap!;
    const paid = swap.min.amount;
    const again = planEnter(
      addition({
        wallet: wallet(50n * ONE_HBAR + paid - 500_000n, 10_000_000n - swap.give.amount),
        give: [{ token: USDC, amount: 5_000_000n - swap.give.amount }, { token: HBAR, amount: paid }],
        range: first.range,
        into: first.enter.into,
      }),
    );
    expect(again.actions.map((a) => a.kind)).toEqual(['enter']);
    expect(again.enter).toMatchObject({ range: OWN, into: INTO, give: [{ token: USDC, amount: 5_000_000n - swap.give.amount }, { token: HBAR, amount: paid }] });
    const cut = planEnter(addition({ give: [{ token: USDC, amount: (5_000_000n - swap.give.amount) / 2n }, { token: HBAR, amount: paid / 2n }], range: again.range, into: again.enter.into }));
    expect(cut.enter.range).toEqual(OWN);
    expect(cut.enter.into).toEqual(INTO);
  });

  it.each([
    ['just below the lower edge', 37019],
    ['exactly on the lower edge', 37020],
    ['within the allowed move of the lower edge', 37050],
    ['within the allowed move of the upper edge', 38970],
    ['exactly on the upper edge', 39000],
    ['just above the upper edge', 39001],
  ])('refuses a price %s as out-of-range, before any swap is planned', (_where, tick) => {
    const state = poolState(tick);
    expect(refused(() => planEntry(addition({ state })))).toBe('out-of-range');
    expect(refused(() => planEntry(addition({ state, give: [{ token: HBAR, amount: 4n * ONE_HBAR }] })))).toBe('out-of-range');
    expect(refused(() => planEnter(addition({ state, give: [{ token: USDC, amount: 2_000_000n }, { token: HBAR, amount: ONE_HBAR }] })))).toBe('out-of-range');
  });

  it('goes ahead with the price a little more than the allowed move inside either edge', () => {
    // 70 ticks inside each edge, and off the multiples of the spacing, where the pool's liquidity can change.
    for (const tick of [37090, 38930]) {
      for (const give of [[usdcAmount('testnet', 5)], [{ token: HBAR, amount: 4n * ONE_HBAR }]]) {
        const plan = planEntry(addition({ state: poolState(tick), give }));
        expect(plan.enter).toMatchObject({ range: OWN, into: INTO });
      }
    }
  });

  it("tests the edge with the plan's own margin: a price within 50 bps of an edge is planned under a margin of 10", () => {
    for (const tick of [37050, 38970]) {
      expect(refused(() => planEntry(addition({ state: poolState(tick) })))).toBe('out-of-range');
      expect(planEntry(addition({ state: poolState(tick), slippageBps: 10 })).enter).toMatchObject({ range: OWN, into: INTO });
      expect(planEnter(addition({ state: poolState(tick), slippageBps: 10, give: [{ token: USDC, amount: 2_000_000n }, { token: HBAR, amount: ONE_HBAR }] })).enter.into).toEqual(INTO);
    }
  });

  it('refuses a swap whose own size would carry the price toward the lower edge into the allowed move, or past it', () => {
    // 100 ticks above the lower edge: inside with the margin to spare. Selling USDC lowers the price.
    const tick = 37120;
    const sold = planEntry(addition({ state: poolState(tick) })).swap!.give;
    expect(sold.token).toBe(USDC);
    // Where the pool's liquidity is thin enough that the swap ends 40 ticks above the edge, inside the margin of 50 bps.
    expect(refused(() => planEntry(addition({ state: poolState(tick, { liquidity: liquidityMoving(sold.amount, 0, tick, 37060) }) })))).toBe('out-of-range');
    expect(refused(() => planEntry(addition({ state: poolState(tick, { liquidity: liquidityMoving(sold.amount, 0, tick, 36900) }) })))).toBe('out-of-range');
    // With no liquidity in range to tell, it is not taken as inside.
    expect(refused(() => planEntry(addition({ state: poolState(tick, { liquidity: 0n }) })))).toBe('out-of-range');
    // Where the swap ends 70 ticks above the edge, past the margin and short of the multiple of the spacing at
    // 37080, the same swap is planned.
    const fits = planEntry(addition({ state: poolState(tick, { liquidity: liquidityMoving(sold.amount, 0, tick, 37090) }) }));
    expect(fits.swap!.give).toEqual(sold);
    expect(fits.enter.into).toEqual(INTO);
  });

  it('refuses a swap whose own size would carry the price toward the upper edge into the allowed move', () => {
    // 100 ticks below the upper edge. Selling HBAR raises the price.
    const tick = 38900;
    const give = [{ token: HBAR, amount: 4n * ONE_HBAR }];
    const sold = planEntry(addition({ state: poolState(tick), give })).swap!.give;
    expect(sold.token).toBe(HBAR);
    expect(refused(() => planEntry(addition({ state: poolState(tick, { liquidity: liquidityMoving(sold.amount, 1, tick, 38960) }), give })))).toBe('out-of-range');
    // 70 ticks below the edge, past the margin and short of the multiple at 38940: the same swap is planned.
    const fits = planEntry(addition({ state: poolState(tick, { liquidity: liquidityMoving(sold.amount, 1, tick, 38930) }), give }));
    expect(fits.swap!.give).toEqual(sold);
  });

  describe("a swap that would carry the price past a multiple of the tick spacing, where the pool's liquidity can change", () => {
    // The pool's tick is 37530 and its spacing 60, so the liquidity read holds between ticks 37500 and 37560.
    const tick = 37530;
    const HBAR_IN = [{ token: HBAR, amount: 4n * ONE_HBAR }];
    const soldUsdc = (): TokenAmount => planEntry(addition({ state: poolState(tick) })).swap!.give;
    const soldHbar = (): TokenAmount => planEntry(addition({ state: poolState(tick), give: HBAR_IN })).swap!.give;
    function refusal(run: () => unknown): PlanRefused {
      try {
        run();
      } catch (err) {
        expect(err).toBeInstanceOf(PlanRefused);
        return err as PlanRefused;
      }
      throw new Error('the plan was made');
    }

    it.each([
      ['selling USDC, past one multiple', USDC, 37530, 37400],
      ['selling USDC, past four multiples', USDC, 37930, 37700],
      ['selling HBAR, past one multiple', HBAR, 37530, 37580],
      ['selling HBAR, past three multiples', HBAR, 37530, 37700],
    ] as [string, string, number, number][])('refuses an addition whose swap ends far inside the range but %s', (_what, token, from, to) => {
      const give = token === HBAR ? HBAR_IN : [usdcAmount('testnet', 5)];
      const sell = token === HBAR ? 1 : 0;
      const sold = planEntry(addition({ state: poolState(from), give })).swap!.give;
      expect(sold.token).toBe(token);
      const liquidity = liquidityMoving(sold.amount, sell, from, to);
      // At the liquidity read, the swap would end about at `to`: far inside the range, with the allowed move to spare.
      const end = tickAtSqrtRatio(priceAfter(sqrtRatioAtTick(from), liquidity, sell, sold.amount));
      expect(Math.abs(end - to)).toBeLessThanOrEqual(1);
      const err = refusal(() => planEntry(addition({ state: poolState(from, { liquidity }), give })));
      expect(err.code).toBe('swap-crosses-tick');
      expect(err.message).toMatch(/past a tick where the pool's liquidity can change/);
      expect(err.message).toMatch(/cannot be worked out/);
      expect(err.message).not.toMatch(/inside ticks/);
    });

    it('plans a swap that ends between the two multiples around the price, the same swap as in a deep pool', () => {
      const usdc = soldUsdc();
      const down = planEntry(addition({ state: poolState(tick, { liquidity: liquidityMoving(usdc.amount, 0, tick, 37505) }) }));
      expect(down.swap!.give).toEqual(usdc);
      expect(down.enter).toMatchObject({ range: OWN, into: INTO });
      const hbar = soldHbar();
      const up = planEntry(addition({ state: poolState(tick, { liquidity: liquidityMoving(hbar.amount, 1, tick, 37555) }), give: HBAR_IN }));
      expect(up.swap!.give).toEqual(hbar);
      expect(up.enter).toMatchObject({ range: OWN, into: INTO });
    });

    it('refuses an estimate exactly on the multiple below, and plans one a unit above it', () => {
      const lower = sqrtRatioAtTick(37500);
      const sold = soldUsdc();
      const liquidity = liquidityMoving(sold.amount, 0, tick, 37500);
      const lessFee = (sold.amount * 997_000n) / 1_000_000n;
      // The least start price from which selling `sold` leaves the sqrt price at `target` or above.
      const startFor = (target: bigint): bigint => {
        const top = target * liquidity * Q96;
        const bottom = liquidity * Q96 - target * lessFee;
        return top / bottom + (top % bottom === 0n ? 0n : 1n);
      };
      const onEdge = startFor(lower);
      expect(priceAfter(onEdge, liquidity, 0, sold.amount)).toBe(lower);
      expect(priceAfter(onEdge - 1n, liquidity, 0, sold.amount) < lower).toBe(true);
      expect(tickAtSqrtRatio(onEdge)).toBe(tick); // the pool's tick, and so its stretch, is the same
      expect(planEntry(addition({ state: poolAt(onEdge, 120_000_000_000n) })).swap!.give).toEqual(sold); // and so is the swap
      expect(refused(() => planEntry(addition({ state: poolAt(onEdge, liquidity) })))).toBe('swap-crosses-tick');

      const aboveEdge = startFor(lower + 1n);
      expect(priceAfter(aboveEdge, liquidity, 0, sold.amount)).toBe(lower + 1n);
      const plan = planEntry(addition({ state: poolAt(aboveEdge, liquidity) }));
      expect(plan.swap!.give).toEqual(sold);
      expect(plan.enter.into).toEqual(INTO);
    });

    it('refuses an estimate exactly on the multiple above, and plans one a unit below it', () => {
      const upper = sqrtRatioAtTick(37560);
      // A start price 2^88 under the multiple, about 12 ticks; at a liquidity of what the swap pays in (less the
      // fee) times 2^8, the swap moves the sqrt price up by exactly 2^96 / 2^8 = 2^88.
      const start = upper - (1n << 88n);
      expect(Math.floor(tickAtSqrtRatio(start) / 60) * 60).toBe(37500);
      const sold = planEntry(addition({ state: poolAt(start, 120_000_000_000n), give: HBAR_IN })).swap!.give;
      expect(sold.token).toBe(HBAR);
      const liquidity = ((sold.amount * 997_000n) / 1_000_000n) << 8n;
      expect(priceAfter(start, liquidity, 1, sold.amount)).toBe(upper);
      expect(refused(() => planEntry(addition({ state: poolAt(start, liquidity), give: HBAR_IN })))).toBe('swap-crosses-tick');

      expect(priceAfter(start - 1n, liquidity, 1, sold.amount)).toBe(upper - 1n);
      const plan = planEntry(addition({ state: poolAt(start - 1n, liquidity), give: HBAR_IN }));
      expect(plan.swap!.give).toEqual(sold);
      expect(plan.enter.into).toEqual(INTO);
    });

    it("takes the stretch from the pool's own tick: a price that came down onto a multiple is in the stretch below it", () => {
      // A swap that ends exactly on 37500 going down leaves the pool at that price with tick 37499, and the
      // liquidity it reports is that of the ticks below 37500.
      const state = poolState(37499, { sqrtPriceX96: sqrtRatioAtTick(37500) });
      // Selling HBAR raises the price at once past 37500: refused, however deep the pool.
      expect(refused(() => planEntry(addition({ state, give: HBAR_IN })))).toBe('swap-crosses-tick');
      // Selling USDC lowers it into the ticks the liquidity read is for: planned.
      expect(planEntry(addition({ state })).enter).toMatchObject({ range: OWN, into: INTO });
    });

    it('rounds a negative tick down to its multiple: at tick -35 the liquidity read holds between -60 and 0', () => {
      // A price below 1, as a pair of dollar tokens can have; no dollar prices, so the pool price alone is used.
      const state: VenueState = { ...poolState(-35), priceUsd: {} };
      const around = { range: { tickLower: -600, tickUpper: 600 }, into: INTO };
      // Selling USDC lowers the price from -35, further from 0 and well short of -60: planned.
      const plan = planEntry(entry({ state, ...around }));
      expect(plan.swap!.give.token).toBe(USDC);
      expect(plan.enter).toMatchObject(around);
    });

    it('still plans the same swap for a new position, which names no position to add to', () => {
      // The pool of the first case above: thin enough that this swap, as an addition, would end near 37400.
      const sold = soldUsdc();
      const thin = poolState(tick, { liquidity: liquidityMoving(sold.amount, 0, tick, 37400) });
      // The same range and money without `into`: planned, and planned exactly as in a deep pool.
      const fresh = planEntry(entry({ state: thin, range: OWN }));
      expect(fresh).toEqual(planEntry(entry({ state: poolState(tick), range: OWN })));
      expect(fresh.swap!.give).toEqual(sold);
      expect('into' in fresh.enter).toBe(false);
      // And with the range the planner picks around the price.
      expect(planEntry(entry({ state: thin }))).toEqual(planEntry(entry({ state: poolState(tick) })));
    });
  });

  it('keeps the fee reserve when HBAR is offered, trimming the offer rather than the reserve', () => {
    const plan = planEntry(addition({ wallet: wallet(RESERVE + 3n * ONE_HBAR, 0n), give: [{ token: HBAR, amount: 4n * ONE_HBAR }] }));
    expect(plan.hbarLeftForFees).toBe(RESERVE);
    expect(plan.swap!.give.token).toBe(HBAR);
    expect(plan.swap!.give.amount + plan.enter.give.find((g) => g.token === HBAR)!.amount).toBe(3n * ONE_HBAR);
    expect(plan.notes.join(' ')).toMatch(/stays in the account for fees/);
    expect(plan.enter.into).toEqual(INTO);

    const bought = 100_000_000n;
    const fee = 500_000n;
    const again = planEnter(addition({ wallet: wallet(RESERVE + bought - fee, 2_500_000n), give: [{ token: USDC, amount: 2_500_000n }, { token: HBAR, amount: bought }] }));
    expect(again.enter.give).toEqual([{ token: USDC, amount: 2_500_000n }, { token: HBAR, amount: bought - fee }]);
    expect(again.hbarLeftForFees).toBe(RESERVE);
  });

  it.each([
    ['no range: an addition goes only into the position\'s own', { range: undefined }],
    ['a position that holds no liquidity', { into: { tokenSerial: 7, liquidity: 0n } }],
    ['a serial that is not one', { into: { tokenSerial: 0, liquidity: 1n } }],
    ['a range off the tick spacing', { range: { tickLower: 37021, tickUpper: 39000 } }],
  ] as [string, Partial<EntryInput>][])('refuses an addition with %s', (_what, extra) => {
    expect(refused(() => planEntry(addition(extra)))).toBe('bad-input');
    expect(refused(() => planEnter(addition({ give: [{ token: USDC, amount: 2_000_000n }, { token: HBAR, amount: ONE_HBAR }], ...extra })))).toBe('bad-input');
  });
});

describe('buying a token to hold', () => {
  const holding: VenueRef = { id: 'hedera:token:SAUCE', chain: 'hedera', network: 'testnet', kind: 'token-holding', name: 'SAUCE', contract: SAUCE, tokens: [SAUCE], exposure: 'moving' };
  const holdingState: VenueState = { venueId: holding.id, at: 'now', priceUsd: { [SAUCE]: 0.048, [HBAR]: 2.346 }, tvlUsd: 9_000 };
  const viaHbar: PoolQuote = { venueId: holding.id, token0: HBAR, token1: SAUCE, sqrtPriceX96: sqrtRatioAtTick(-7262), feePips: 3000 };
  const base = { venue: holding, state: holdingState, wallet: wallet(50n * ONE_HBAR, 10_000_000n), feeReserveTinybar: RESERVE, tradedThrough: viaHbar };

  it('plans the enter alone: it does the buying, with a minimum of the token', () => {
    const plan = planEntry({ ...base, give: [{ token: HBAR, amount: 30_000_000n }] });
    expect(plan.actions).toEqual([
      { kind: 'enter', venueId: holding.id, give: [{ token: HBAR, amount: 30_000_000n }], min: [{ token: SAUCE, amount: minOut(viaHbar, HBAR, 30_000_000n, LIMITS.slippageBps) }] },
    ]);
    expect(plan.swap).toBeNull();
    expect(plan.range).toBeUndefined();
    expect(plan.hbarLeftForFees).toBe(50n * ONE_HBAR - 30_000_000n);
  });

  it('reads a quote that names the wrapped token as the same pool', () => {
    const plan = planEntry({ ...base, tradedThrough: { ...viaHbar, token0: WHBAR }, give: [{ token: HBAR, amount: 30_000_000n }] });
    expect(plan.enter.give).toEqual([{ token: HBAR, amount: 30_000_000n }]);
  });

  it('keeps the fee reserve when it buys with HBAR', () => {
    const plan = planEntry({ ...base, wallet: wallet(RESERVE + 20_000_000n, 0n), give: [{ token: HBAR, amount: 30_000_000n }] });
    expect(plan.enter.give).toEqual([{ token: HBAR, amount: 20_000_000n }]);
    expect(plan.hbarLeftForFees).toBe(RESERVE);
  });

  it('refuses an addition: a held token is bought more of, and has no pool position to add to', () => {
    expect(refused(() => planEntry({ ...base, give: [{ token: HBAR, amount: 30_000_000n }], into: { tokenSerial: 7, liquidity: 1n } }))).toBe('wrong-venue-kind');
  });

  it('cannot be planned from USDC when the token trades against HBAR: that swap would be outside the venue', () => {
    expect(refused(() => planEntry({ ...base, give: [usdcAmount('testnet', 5)] }))).toBe('outside-the-venue');
  });

  it('buys with USDC when that is what the token trades against', () => {
    const viaUsdc: PoolQuote = { venueId: holding.id, token0: SAUCE, token1: USDC, sqrtPriceX96: sqrtRatioAtTick(-30000), feePips: 3000 };
    const plan = planEntry({ ...base, tradedThrough: viaUsdc, give: [usdcAmount('testnet', 5)] });
    expect(plan.enter).toEqual({ kind: 'enter', venueId: holding.id, give: [{ token: USDC, amount: 5_000_000n }], min: [{ token: SAUCE, amount: minOut(viaUsdc, USDC, 5_000_000n, LIMITS.slippageBps) }] });
    expect(refused(() => planEntry({ ...base, tradedThrough: viaUsdc, give: [usdcAmount('testnet', 11)] }))).toBe('not-enough');
  });

  it.each([
    ['no quote of its trading pool', { tradedThrough: undefined }, 'no-pool-price'],
    ['a quote of a pool that does not trade the token', { tradedThrough: quote }, 'bad-input'],
    ['two amounts', { give: [{ token: HBAR, amount: 1n }, { token: USDC, amount: 1n }] }, 'bad-input'],
    ['an amount that buys less than one unit', { give: [{ token: HBAR, amount: 1n }] }, 'too-small'],
  ] as [string, Partial<EntryInput>, PlanRefusal][])('refuses %s', (_what, extra, code) => {
    expect(refused(() => planEntry({ ...base, give: [{ token: HBAR, amount: 30_000_000n }], ...extra }))).toBe(code);
  });

  it('plans the sale of a share, and of everything, with a minimum of what it is sold for', () => {
    const position: PositionState = { venueId: holding.id, at: 'now', open: true, holdings: [{ token: SAUCE, amount: 14_000_000n }], unclaimed: [], valueUsd: 0.67 };
    expect(planExit({ venue: holding, position, fractionBps: 2_500, tradedThrough: viaHbar })).toEqual({
      kind: 'exit',
      venueId: holding.id,
      fractionBps: 2_500,
      min: [{ token: HBAR, amount: minOut(viaHbar, SAUCE, 3_500_000n, LIMITS.slippageBps) }],
    });
    expect(planFullExit({ venue: holding, position, tradedThrough: viaHbar, slippageBps: 100 })).toEqual({
      kind: 'exit',
      venueId: holding.id,
      fractionBps: 10_000,
      min: [{ token: HBAR, amount: minOut(viaHbar, SAUCE, 14_000_000n, 100) }],
    });
    expect(refused(() => planFullExit({ venue: holding, position: { ...position, holdings: [{ token: SAUCE, amount: 0n }] }, tradedThrough: viaHbar }))).toBe('no-position');
    expect(refused(() => planFullExit({ venue: holding, position }))).toBe('no-pool-price');
  });
});

describe('leaving a pool', () => {
  const range = { tokenSerial: 7, tickLower: 36540, tickUpper: 38580, liquidity: 327_000_000n, inRange: true };
  const position: PositionState = { venueId: pool.id, at: 'now', open: true, holdings: [], unclaimed: [], valueUsd: 5, range };
  const lower = sqrtRatioAtTick(range.tickLower);
  const upper = sqrtRatioAtTick(range.tickUpper);

  it('plans an exit of a fraction with the least that share still pays after the allowed price move', () => {
    const exit = planExit({ venue: pool, position, state: poolState(), fractionBps: 2_500 });
    const min = exitMinimums(PRICE, lower, upper, range.liquidity / 4n, LIMITS.slippageBps);
    expect(exit).toEqual({ kind: 'exit', venueId: pool.id, fractionBps: 2_500, min: [{ token: USDC, amount: min[0] }, { token: HBAR, amount: min[1] }] });
    const now = amountsForLiquidity(PRICE, lower, upper, range.liquidity / 4n, false);
    expect(min[0] > 0n && min[0] < now.amount0).toBe(true);
    expect(min[1] > 0n && min[1] < now.amount1).toBe(true);
  });

  it('plans a full exit of every unit of liquidity', () => {
    const exit = planFullExit({ venue: pool, position, state: poolState(), slippageBps: 100 });
    const min = exitMinimums(PRICE, lower, upper, range.liquidity, 100);
    expect(exit).toEqual({ kind: 'exit', venueId: pool.id, fractionBps: 10_000, min: [{ token: USDC, amount: min[0] }, { token: HBAR, amount: min[1] }] });
  });

  it('plans the exit of a position the price has left: one token, and an honest zero for the other', () => {
    const above = planFullExit({ venue: pool, position: { ...position, range: { ...range, inRange: false } }, state: poolState(40_000) });
    expect(above.min[0]).toEqual({ token: USDC, amount: 0n });
    expect(above.min[1]!.amount).toBe(amountsForLiquidity(sqrtRatioAtTick(40_000), lower, upper, range.liquidity, false).amount1);
    const below = planFullExit({ venue: pool, position, state: poolState(35_000) });
    expect(below.min[1]).toEqual({ token: HBAR, amount: 0n });
    expect(below.min[0]!.amount > 0n).toBe(true);
  });

  it('is not held up by dollar prices that disagree with the pool: leaving needs the pool price only', () => {
    const mixedUp: VenueState = { ...poolState(), priceUsd: { [USDC]: 1, [HBAR]: 0.1 } };
    expect(planFullExit({ venue: pool, position, state: mixedUp })).toEqual(planFullExit({ venue: pool, position, state: poolState() }));
    expect(planFullExit({ venue: { ...pool, tokens: [WHBAR, USDC] }, position, state: poolState() })).toEqual(planFullExit({ venue: pool, position, state: poolState() }));
  });

  it.each([
    ['a closed position', { position: { ...position, open: false } }, 'no-position'],
    ['a position with no range', { position: { ...position, range: undefined } }, 'no-position'],
    ['a position in another venue', { position: { ...position, venueId: 'hedera:token:SAUCE' } }, 'bad-input'],
    ['no pool price', { state: undefined }, 'no-pool-price'],
    ['a fraction of zero', { fractionBps: 0 }, 'bad-input'],
    ['more than everything', { fractionBps: 10_001 }, 'bad-input'],
    ['a share that pays out nothing', { position: { ...position, range: { ...range, liquidity: 3n } }, fractionBps: 1 }, 'too-small'],
  ] as [string, Partial<Parameters<typeof planExit>[0]>, PlanRefusal][])('refuses %s', (_what, extra, code) => {
    expect(refused(() => planExit({ venue: pool, position, state: poolState(), fractionBps: 5_000, ...extra }))).toBe(code);
  });
});

describe("the loss stop's sales", () => {
  const base = { network: 'testnet' as const, pools: [quote], feeReserveTinybar: RESERVE };

  it('cuts the HBAR side into the slices the rules part plans, each a sale into USDC inside the pool', () => {
    const plan = planStopSales({ ...base, wallet: wallet(30n * ONE_HBAR, 0n), sell: [{ token: HBAR, amount: 4n * ONE_HBAR + 3n }] });
    expect(plan.unsold).toEqual([]);
    expect(plan.actions).toHaveLength(LIMITS.stopSaleSlices);
    expect(plan.actions.map((a) => a.give.amount)).toEqual([ONE_HBAR, ONE_HBAR, ONE_HBAR, ONE_HBAR + 3n]);
    for (const action of plan.actions) {
      expect(action).toMatchObject({ kind: 'swap', venueId: pool.id, give: { token: HBAR }, min: { token: USDC } });
      expect(action.min.amount).toBe(minOut(quote, HBAR, action.give.amount, LIMITS.slippageBps));
      expect(action.min.amount > 0n).toBe(true);
    }
  });

  it('matches HBAR to a pool whichever way the pool or the holding names it', () => {
    const byId = { ...quote, token1: WHBAR };
    for (const [pools, token] of [[[byId], HBAR], [[quote], WHBAR], [[byId], WHBAR]] as [PoolQuote[], string][]) {
      const plan = planStopSales({ ...base, pools, wallet: wallet(30n * ONE_HBAR, 0n), sell: [{ token, amount: ONE_HBAR }], slices: 1 });
      expect(plan.actions).toEqual([{ kind: 'swap', venueId: pool.id, give: { token: HBAR, amount: ONE_HBAR }, min: { token: USDC, amount: minOut(quote, HBAR, ONE_HBAR, LIMITS.slippageBps) } }]);
    }
  });

  it('never sells the HBAR kept back for fees', () => {
    const plan = planStopSales({ ...base, wallet: wallet(RESERVE + 2n * ONE_HBAR, 0n), sell: [{ token: HBAR, amount: 5n * ONE_HBAR }], slices: 2 });
    expect(plan.actions.map((a) => a.give.amount)).toEqual([ONE_HBAR, ONE_HBAR]);
    expect(plan.notes.join(' ')).toMatch(/stays in the account for fees/);
    const none = planStopSales({ ...base, wallet: wallet(RESERVE, 0n), sell: [{ token: HBAR, amount: ONE_HBAR }] });
    expect(none).toMatchObject({ actions: [], unsold: [] });
  });

  it('plans again with fewer slices and what is left, as the caller does after each slice', () => {
    const second = planStopSales({ ...base, wallet: wallet(RESERVE + 3n * ONE_HBAR, 1_000_000n), sell: [{ token: HBAR, amount: 3n * ONE_HBAR }], slices: 3 });
    expect(second.actions.map((a) => a.give.amount)).toEqual([ONE_HBAR, ONE_HBAR, ONE_HBAR]);
  });

  it('sells another token through the pool that pairs it with USDC, up to what the wallet holds, and skips USDC', () => {
    const sauceUsdc: PoolQuote = { venueId: 'hedera:token:SAUCE', token0: SAUCE, token1: USDC, sqrtPriceX96: sqrtRatioAtTick(-30000), feePips: 3000 };
    const plan = planStopSales({
      ...base,
      pools: [quote, sauceUsdc],
      wallet: wallet(30n * ONE_HBAR, 9_000_000n, [{ token: SAUCE, amount: 8_000_000n }]),
      sell: [{ token: SAUCE, amount: 9_000_000n }, { token: USDC, amount: 9_000_000n }],
      slices: 2,
    });
    expect(plan.actions).toEqual([
      { kind: 'swap', venueId: 'hedera:token:SAUCE', give: { token: SAUCE, amount: 4_000_000n }, min: { token: USDC, amount: minOut(sauceUsdc, SAUCE, 4_000_000n, LIMITS.slippageBps) } },
      { kind: 'swap', venueId: 'hedera:token:SAUCE', give: { token: SAUCE, amount: 4_000_000n }, min: { token: USDC, amount: minOut(sauceUsdc, SAUCE, 4_000_000n, LIMITS.slippageBps) } },
    ]);
    expect(plan.notes.join(' ')).toMatch(/all the wallet holds/);
  });

  it('reports as unsold what no pool given can turn into USDC, and what is too little to sell', () => {
    const sauceHbar: PoolQuote = { venueId: 'hedera:token:SAUCE', token0: HBAR, token1: SAUCE, sqrtPriceX96: sqrtRatioAtTick(-7262), feePips: 3000 };
    const plan = planStopSales({
      ...base,
      pools: [quote, sauceHbar],
      wallet: wallet(30n * ONE_HBAR, 0n, [{ token: SAUCE, amount: 8_000_000n }]),
      sell: [{ token: SAUCE, amount: 8_000_000n }, { token: HBAR, amount: 40n }],
    });
    expect(plan.actions).toEqual([]);
    expect(plan.unsold).toEqual([{ token: SAUCE, amount: 8_000_000n }, { token: HBAR, amount: 40n }]);
  });

  it('refuses a pool quote with no price', () => {
    expect(refused(() => planStopSales({ ...base, pools: [{ ...quote, sqrtPriceX96: 0n }], wallet: wallet(30n * ONE_HBAR, 0n), sell: [{ token: HBAR, amount: ONE_HBAR }] }))).toBe('no-pool-price');
  });
});
