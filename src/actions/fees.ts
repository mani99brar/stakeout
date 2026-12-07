// What an action costs in network and venue fees, step by step, and how much HBAR the account must hold
// before its first step so that no step is refused half way.
//
// Hedera sets its fees in dollars and charges them in HBAR at the network's exchange rate. The figures here
// were measured on Hedera testnet in December 2026, when that rate was about $0.0492 per HBAR, and are kept
// as dollars. They become HBAR at the network's rate of the moment; where that rate could not be read, at
// the pool's HBAR price with a margin.
//
// A step can be charged one amount and still need more to be sent. A node refuses a contract call at
// precheck unless the payer holds what its whole gas limit could cost, plus the HBAR it sends; on testnet a
// swap was refused that way after its allowance had gone through. So each step has two figures: what it is
// charged, and the most the node may ask the payer to hold for it.
import type { Action, TokenAmount } from '../types.js';
import { GAS } from '../venues/exec.js';

/** The network's rate when the figures below were measured, in dollars per HBAR. */
export const MEASURED_USD_PER_HBAR = 0.0492;
const usd = (hbar: number): number => hbar * MEASURED_USD_PER_HBAR;

/** Charged fees measured on testnet, in dollars. */
export const FEE_USD = {
  allowance: usd(1.02), // setting or taking back a token allowance
  newPosition: usd(1.02), // the venue's own charge, sent with the call: the same for a new pool position and for an addition to one
  mint: usd(1.24), // the mint call itself: a pool entry is about 6.0 HBAR all in with its swap, allowances and the charge above
  // The call that adds to an open pool position. On testnet it was charged 0.67 HBAR (396,227 gas, December
  // 2026), about half of a mint there. It is kept at the mint's figure: on mainnet a mint used about twice the
  // gas it used on testnet, and no addition has been measured there.
  increase: usd(1.24),
  poolLeave: usd(1.7),
  collect: usd(1.5),
  swapPayingHbar: usd(0.4), // HBAR in, a token out: a token buy
  swapIntoHbar: usd(1.7), // a token in, HBAR out (unwrapped in the same call): a token sale is 2.7 with its allowance
  swapTokens: usd(0.4), // a token in, a token out
  messages: usd(0.3), // the call and its receipts on the public log
} as const;

/** The gas price at the time of measuring: 173 tinybars a gas at $0.0492 per HBAR. It is set in dollars too. */
export const GAS_PRICE_USD = (173 * MEASURED_USD_PER_HBAR) / 1e8;

/** Where the network's rate could not be read: the pool's HBAR price, with this margin on every figure. */
export const NO_RATE_MARGIN = 1.25;

/** One transaction of an action: what it is charged, the most the node may want held for it, and the HBAR it sends. */
export interface FeeStep {
  what: string;
  chargeUsd: number;
  holdUsd: number; // at least chargeUsd
  sendsTinybar: bigint;
  venueUsd?: number; // a charge of the venue's own, sent with the step as HBAR
  onLog?: boolean; // a message on the public log, not a transaction of the move itself
  receivesTinybar?: bigint; // HBAR the step pays back at least, which later steps may send on
  onlyIfFails?: boolean; // sent only when a step before it fails or leaves something over: paid for, not counted as spent
  // Sent too when the step before it went through and left part of an allowance unused (a position often
  // takes less of one token than was allowed): counted as spent, so what an entry leaves is not overstated.
  afterSuccessToo?: boolean;
}

const contract = (what: string, chargeUsd: number, gas: number, sendsTinybar = 0n): FeeStep => ({
  what,
  chargeUsd,
  holdUsd: Math.max(chargeUsd, gas * GAS_PRICE_USD),
  sendsTinybar,
});
const allowance = (what: string): FeeStep => ({ what, chargeUsd: FEE_USD.allowance, holdUsd: FEE_USD.allowance, sendsTinybar: 0n });
const messages = (): FeeStep => ({ what: 'the call and its receipts on the log', chargeUsd: FEE_USD.messages, holdUsd: FEE_USD.messages, sendsTinybar: 0n, onLog: true });

const HBAR = 'HBAR';
const hbarIn = (list: TokenAmount[]): bigint => list.filter((t) => t.token === HBAR).reduce((sum, t) => sum + t.amount, 0n);

/** A swap through a pool: an allowance for a token given, then the swap; HBAR given goes with the call. */
function swapSteps(give: TokenAmount, takes: TokenAmount): FeeStep[] {
  if (give.token === HBAR) return [contract('the swap', FEE_USD.swapPayingHbar, GAS.swap, give.amount)];
  const swap = takes.token === HBAR ? { ...contract('the swap', FEE_USD.swapIntoHbar, GAS.swapToHbar), receivesTinybar: takes.amount } : contract('the swap', FEE_USD.swapTokens, GAS.swap);
  return [
    allowance('the allowance for the swap'),
    swap,
    // If the swap is refused or fails, the allowance is taken back.
    { ...allowance('taking back the allowance'), onlyIfFails: true },
  ];
}

/**
 * The transactions one action sends, in order, with what each may cost. `kind` is the venue's kind. A pool
 * entry opens a new position, or with `into` adds to the open one; the venue charges the same for both, so
 * both carry its charge. Only the call itself differs: its name, its gas limit and its network fee.
 */
export function feeStepsOf(action: Action, kind: 'pool' | 'token'): FeeStep[] {
  switch (action.kind) {
    case 'collect':
      return [contract('collecting the fees', FEE_USD.collect, GAS.collect)];
    case 'swap':
      return swapSteps(action.give, action.min);
    case 'exit':
      // A held token's sale; what it pays back is not counted on, as nothing after it in the move sends it.
      if (kind === 'token') return swapSteps({ token: 'the held token', amount: 0n }, { token: action.min[0]?.token ?? HBAR, amount: 0n });
      return [contract('leaving the pool', FEE_USD.poolLeave, GAS.exit)];
    case 'enter': {
      if (kind === 'token') {
        const give = action.give[0];
        if (!give) return [];
        return swapSteps(give, { token: 'the held token', amount: 0n });
      }
      const tokens = action.give.filter((t) => t.token !== HBAR && t.amount > 0n);
      const call = action.into
        ? contract('adding to the position', FEE_USD.increase, GAS.increase, hbarIn(action.give))
        : contract('the position', FEE_USD.mint, GAS.mint, hbarIn(action.give));
      return [
        ...tokens.map(() => allowance('an allowance for the position')),
        { ...call, venueUsd: FEE_USD.newPosition },
        // Only when the position took less than was allowed, or the call failed.
        ...tokens.map(() => ({ ...allowance('taking back an unused allowance'), onlyIfFails: true, afterSuccessToo: true })),
      ];
    }
  }
}

const venueChargeUsd = (step: FeeStep): number => step.venueUsd ?? 0;

/** Dollars into tinybars, rounded up: at the network's rate, or at the pool's price with a margin. */
export function usdToTinybar(amountUsd: number, rate: { networkHbarUsd?: number; hbarUsd: number }): bigint {
  const network = rate.networkHbarUsd;
  const perHbar = network !== undefined && network > 0 ? network : rate.hbarUsd > 0 ? rate.hbarUsd / NO_RATE_MARGIN : 0;
  if (!(perHbar > 0) || !Number.isFinite(amountUsd)) return BigInt(Number.MAX_SAFE_INTEGER);
  return BigInt(Math.ceil((amountUsd / perHbar) * 1e8));
}

/**
 * The HBAR the account must hold before the first step so that every step can be sent: for each step, what
 * the steps before it were charged and sent, plus the most this one may need held and what it sends. The
 * largest of those over all steps.
 */
export function hbarNeeded(steps: FeeStep[], rate: { networkHbarUsd?: number; hbarUsd: number }): bigint {
  let spent = 0n;
  let need = 0n;
  for (const step of steps) {
    const venue = usdToTinybar(venueChargeUsd(step), rate);
    const here = spent + usdToTinybar(step.holdUsd, rate) + step.sendsTinybar + venue;
    if (here > need) need = here;
    spent += usdToTinybar(step.chargeUsd, rate) + step.sendsTinybar + venue - (step.receivesTinybar ?? 0n);
  }
  return need;
}

/**
 * What the steps are charged and send in all, venue charges included: the HBAR they take from the account
 * when they go through. A take-back that may follow a step that went through is counted.
 */
export function hbarSpent(steps: FeeStep[], rate: { networkHbarUsd?: number; hbarUsd: number }): bigint {
  return steps.reduce((sum, step) => (step.onlyIfFails && !step.afterSuccessToo ? sum : sum + usdToTinybar(step.chargeUsd + venueChargeUsd(step), rate) + step.sendsTinybar - (step.receivesTinybar ?? 0n)), 0n);
}

/** The steps of leaving one placement: a pool's exit, or a held token's sale (for HBAR when its pool pairs HBAR). */
export function leaveSteps(kind: 'pool' | 'token', soldForHbar: boolean): FeeStep[] {
  if (kind === 'pool') return [messages(), contract('leaving the pool', FEE_USD.poolLeave, GAS.exit)];
  return [messages(), ...swapSteps({ token: 'the held token', amount: 0n }, { token: soldForHbar ? HBAR : 'its money', amount: 0n })];
}

/** The steps of a whole call: its messages on the log, then each action's transactions in order. */
export function callSteps(actions: { action: Action; kind: 'pool' | 'token' }[]): FeeStep[] {
  return [messages(), ...actions.flatMap(({ action, kind }) => feeStepsOf(action, kind))];
}

/** Going into a venue and out again, in dollars of network and venue fees (the pool's own swap fee apart). */
export function roundTripUsd(kind: 'pool' | 'token', paysWithHbar: boolean): number {
  if (kind === 'token') {
    const buy = paysWithHbar ? FEE_USD.swapPayingHbar : FEE_USD.allowance + FEE_USD.swapTokens;
    return buy + FEE_USD.allowance + (paysWithHbar ? FEE_USD.swapIntoHbar : FEE_USD.swapTokens);
  }
  // A swap to balance the two sides with its allowance, an allowance for the position, the position and
  // leaving: about 6.6 HBAR of network fees as measured, plus the venue's charge for the new position.
  return FEE_USD.allowance + FEE_USD.swapIntoHbar + FEE_USD.allowance + FEE_USD.mint + FEE_USD.poolLeave + FEE_USD.newPosition;
}

/**
 * What an addition to an open pool position costs on its own, in dollars. When part of it is swapped first:
 * that swap with its allowance, counted as roundTripUsd counts it (a token in, HBAR out), and the pool's own
 * fee on the part swapped. Then an allowance for the position, the call that adds, and the venue's charge for
 * it. No leaving: the position is left once whatever it holds, so an addition adds no exit.
 *
 * `swappedUsd` is the dollar value of what the balancing swap sells, not the whole addition; with nothing
 * swapped there are no swap steps. `feePips` is the pool's fee, taken as 0.3% when it was not read.
 */
export function additionCostUsd(swappedUsd: number, feePips?: number): number {
  const swapped = Number.isFinite(swappedUsd) && swappedUsd > 0 ? swappedUsd : 0;
  const fee = typeof feePips === 'number' && feePips > 0 ? feePips / 1_000_000 : 0.003;
  const swap = swapped > 0 ? FEE_USD.allowance + FEE_USD.swapIntoHbar + swapped * fee : 0;
  return swap + FEE_USD.allowance + FEE_USD.increase + FEE_USD.newPosition;
}

/** Tinybars as HBAR with two decimals, for notes. */
export const hbarText = (tinybar: bigint): string => (Number(tinybar) / 1e8).toFixed(2);
