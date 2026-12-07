// The checks of the top-up rehearsal (scripts/rehearsal-top-up.ts), apart from it so that each can be tried on
// made-up evidence. They are pure: they read nothing, hold no key and send nothing. Each takes what the story read
// (the chain through the mirror node, the round's report, the calls topic, the books) and returns what failed, in
// words, under the name of the check. An empty list is a pass, and evidence that is missing is a failure.
//
// Amounts are decimal strings in each token's smallest unit: the evidence is kept in the story's JSON journal
// between runs, and JSON holds no bigint.
import { planEntry, usdcAmount } from '../src/actions/plan.js';
import type { RoundReport } from '../src/app/agent.js';
import type { ActionReceipt, TokenAmount, VenueRef, VenueState } from '../src/types.js';
import type { PoolActionReceipt } from '../src/venues/exec.js';
import { Q96, amount0ForLiquidity, priceToken1PerToken0, sqrtRatioAtTick } from '../src/venues/v3-math.js';

const HBAR = 'HBAR';

/** One check that did not hold: its name, and what was found. */
export interface Failure {
  check: string;
  why: string;
}

export interface Amount {
  token: string;
  amount: string;
}

/** A position NFT of the agent's own in the pool, as the position manager records it. */
export interface OwnPosition {
  serial: number;
  tickLower: number;
  tickUpper: number;
  liquidity: string;
}

/** A receipt of one action, as the journal keeps it. */
export interface Moved {
  callSeq: number;
  action: string;
  venueId: string;
  txId: string;
  consensusAt: string;
  url: string;
  /** Every transaction the action sent, with the network fee it paid. */
  steps: { txId: string; feeTinybar: string }[];
  networkFee: string;
  venueFee?: string;
  spent: Amount[];
  received: Amount[];
  /** The position the action opened or changed, with the liquidity it holds after. */
  position?: OwnPosition;
  /** The amounts the contract call itself returned: for an enter, what went into the position. */
  contractSays?: Amount[];
}

/** A call the round said. `by` is 'model' or 'rule'. */
export interface SaidCall {
  seq: number;
  word: string;
  venueId: string;
  by: string;
}

/** What one round said and what it moved. */
export interface RoundEvidence {
  calls: SaidCall[];
  moved: Moved[];
}

/** The first entry, as the story counted it. */
export interface FirstEntryRecord {
  serial: number;
  tickLower: number;
  tickUpper: number;
  liquidity: string;
  callSeq: number;
  txId: string;
}

/** The addition's round, as the story kept it. */
export interface AdditionRecord {
  callSeq: number;
  swap: Moved;
  enter: Moved;
  /** The story's own read of the position just before the round. */
  before: { liquidity: string; unclaimed: Amount[] };
  /** Its own read just after the round, before anything else could collect the fees. */
  after?: { unclaimed: Amount[] };
  /** What the agent sized the addition for: the room the model was shown in that round, and what was placed beside it. */
  shown?: { roomUsd: number; placedUsd: number };
}

export interface PoolToken {
  id: string;
  label: string;
  decimals: number;
  isDollar: boolean;
  isHbar: boolean;
}

/** Everything the checks after the addition look at. */
export interface AdditionEvidence {
  venueId: string;
  usdc: string;
  pool: { tokens: PoolToken[]; feePips: number; positionManager: string };
  slippageBps: number;
  first: FirstEntryRecord;
  addition: AdditionRecord;
  now: {
    /** The agent's own open positions in the pool. */
    open: OwnPosition[];
    wrappedHbar: string;
    allowances: { token: string; spender: string; amount: string }[];
    hbar: string;
    feeReserve: string;
  };
  /** The calls topic, the agent's own messages only. */
  topic: { calls: SaidCall[]; receipts: { callSeq: number; action: string; venueId: string; txId: string }[] };
  books: { source: string; token: string; txId?: string; amount: string }[];
  /** When the agent published its books on the books topic. */
  booksPublishedAt: string[];
}

/** What the planner check before the addition looks at: reads made just before the round. */
export interface PlanEvidence {
  venue: VenueRef;
  state: VenueState;
  wallet: readonly TokenAmount[];
  feeReserveTinybar: bigint;
  usdc: string;
  /** The least of the leash's caps that hold the pool: its grade's, the total and the cap on moving money. */
  capUsd: number;
  /** The open position's value as read now. */
  placedUsd: number;
  /** The HBAR that belongs to the book, as the agent counts it, never more than it holds above its fee reserve. */
  bookHbar: bigint;
  position: OwnPosition;
}

/** What each check after the addition holds, for the story to print beside its result. */
export const ADDITION_CHECKS: Record<string, string> = {
  'one-position': "exactly one position NFT of the agent's own is open in the pool",
  'same-serial': "it is the NFT the first entry opened, and the addition's receipt names it",
  'same-range': "it spans the first entry's ticks, and the addition's receipt names them",
  liquidity: 'it held what the first entry left before the addition, and holds what the receipt says after it',
  amounts: 'what the addition paid in is what the liquidity it added takes at one price inside the range',
  value: 'what the addition placed, at the price when it moved, is within the tolerance of the room the agent sized for it',
  'fees-earned': 'the fees the position had earned are not lower after the addition',
  'wrapped-hbar': 'the agent holds no wrapped HBAR',
  allowances: 'no allowance to the position manager or the swap router is left',
  'hbar-reserve': 'the agent holds at least the HBAR kept for fees',
  'enter-under-call': "the swap and the addition went out under the model's RE-ENTER",
  'network-fees': "the books carry each network fee of the swap and of the addition, at the receipts' amounts",
  'venue-fee': "the books carry the venue's fee for the addition, at the receipt's amount",
  'calls-topic': "the calls topic holds the model's RE-ENTER with the swap's and the addition's receipts under it, and the pool's two enters",
  'books-topic': 'the agent published its books after the addition',
};

/** One spelling of a transaction id, whichever of the two forms it came in. */
export const sameTx = (id: string): string => id.replace('@', '-').replace(/\.(\d+)$/, '-$1');

/** A whole number from its decimal string; null when it is missing or not one. */
function whole(text: string | undefined): bigint | null {
  return typeof text === 'string' && /^-?\d+$/.test(text) ? BigInt(text) : null;
}

const amountsOf = (list: readonly TokenAmount[] | undefined): Amount[] => (list ?? []).map((t) => ({ token: t.token, amount: t.amount.toString() }));

/** A receipt as the journal keeps it. */
export function movedOf(r: ActionReceipt): Moved {
  const pool = r as Partial<PoolActionReceipt>;
  return {
    callSeq: r.callSeq,
    action: r.action,
    venueId: r.venueId,
    txId: r.txId,
    consensusAt: r.consensusAt,
    url: r.url,
    steps: (pool.steps ?? []).map((s) => ({ txId: s.txId, feeTinybar: s.feeTinybar.toString() })),
    networkFee: r.networkFee.amount.toString(),
    ...(pool.venueFee ? { venueFee: pool.venueFee.amount.toString() } : {}),
    spent: amountsOf(r.spent),
    received: amountsOf(r.received),
    ...(pool.position
      ? { position: { serial: pool.position.tokenSerial, tickLower: pool.position.tickLower, tickUpper: pool.position.tickUpper, liquidity: pool.position.liquidity.toString() } }
      : {}),
    ...(pool.contractSays ? { contractSays: amountsOf(pool.contractSays) } : {}),
  };
}

/** What a round's report said and moved. */
export function roundEvidence(report: Pick<RoundReport, 'said' | 'moved'>): RoundEvidence {
  return {
    calls: report.said.flatMap((m) => (m.type === 'call' ? [{ seq: m.call.seq, word: m.call.word, venueId: m.call.venueId, by: m.call.decidedBy.by }] : [])),
    moved: report.moved.map(movedOf),
  };
}

const modelReEnters = (venueId: string, round: RoundEvidence): SaidCall[] =>
  round.calls.filter((c) => c.venueId === venueId && c.word === 'RE-ENTER' && c.by === 'model');
const serials = (list: readonly OwnPosition[]): string => list.map((p) => `#${p.serial}`).join(', ') || 'none';

// ---------- the first entry ----------

/** Before the first entry: no position of the agent's own may be open in the pool, or the entry would add to it. */
export function alreadyOpen(open: readonly OwnPosition[]): Failure[] {
  if (open.length === 0) return [];
  return [
    {
      check: 'nothing-open-before',
      why: `position NFT ${serials(open)} of the agent's own ${open.length === 1 ? 'is' : 'are'} already open in the pool. The first entry must open the only one, or it would add to that one instead: leave it first`,
    },
  ];
}

/**
 * After the first entry's round: it counts only when the round moved one enter into the pool under the model's
 * RE-ENTER, and the one position open now is the one that receipt names, holding what the mint put in.
 */
export function firstEntryFailures(venueId: string, round: RoundEvidence, openAfter: readonly OwnPosition[]): Failure[] {
  const out: Failure[] = [];
  const fail = (check: string, why: string): void => {
    out.push({ check, why });
  };
  const said = new Set(modelReEnters(venueId, round).map((c) => c.seq));
  const enters = round.moved.filter((r) => r.venueId === venueId && r.action === 'enter');
  if (said.size === 0) fail('model-word', 'the model said no RE-ENTER for the pool this round');
  if (enters.length !== 1) fail('enter-receipt', `the round moved ${enters.length} enters into the pool, not one`);
  const enter = enters.length === 1 ? enters[0] : undefined;
  if (enter && !said.has(enter.callSeq)) fail('enter-under-call', `the enter went out under call #${enter.callSeq}, which is not the model's RE-ENTER for the pool`);
  if (openAfter.length !== 1) fail('one-position', `${openAfter.length} positions of the agent's own are open in the pool after the round (${serials(openAfter)}), not one`);
  const open = openAfter.length === 1 ? openAfter[0] : undefined;
  if (enter && open) {
    const p = enter.position;
    if (!p) {
      fail('enter-serial', "the enter's receipt names no position");
    } else {
      if (p.serial !== open.serial) fail('enter-serial', `the open position is NFT #${open.serial}; the enter's receipt names #${p.serial}`);
      if (p.tickLower !== open.tickLower || p.tickUpper !== open.tickUpper) {
        fail('enter-range', `the open position spans ticks ${open.tickLower}..${open.tickUpper}; the enter's receipt names ${p.tickLower}..${p.tickUpper}`);
      }
      const minted = whole(p.liquidity);
      if (minted === null || minted !== whole(open.liquidity)) fail('enter-liquidity', `the open position holds ${open.liquidity}; the mint's receipt says ${p.liquidity}`);
    }
  }
  return out;
}

// ---------- before the addition ----------

/** Before the addition's round: the one open position is the first entry's, as the first entry left it. */
export function additionStartFailures(first: FirstEntryRecord, open: readonly OwnPosition[]): Failure[] {
  const out: Failure[] = [];
  if (open.length !== 1) out.push({ check: 'one-position', why: `${open.length} positions of the agent's own are open in the pool (${serials(open)}), not one` });
  const now = open.find((p) => p.serial === first.serial);
  if (!now) return [...out, { check: 'same-serial', why: `position NFT #${first.serial}, the first entry's, is not open` }];
  if (now.tickLower !== first.tickLower || now.tickUpper !== first.tickUpper) {
    out.push({ check: 'same-range', why: `position #${first.serial} spans ticks ${now.tickLower}..${now.tickUpper}, not the first entry's ${first.tickLower}..${first.tickUpper}` });
  }
  if (whole(now.liquidity) === null || whole(now.liquidity) !== whole(first.liquidity)) {
    out.push({ check: 'liquidity', why: `position #${first.serial} holds ${now.liquidity}, not the ${first.liquidity} the first entry left: something else added to it or took from it` });
  }
  return out;
}

const heldOf = (wallet: readonly TokenAmount[], token: string): bigint => wallet.find((w) => w.token === token)?.amount ?? 0n;

/**
 * Before the addition's round: the money left free for the addition is USDC, and the agent's own planner, given
 * what the agent would offer, swaps part of it before it adds. What is offered follows the agent's split for a
 * pool of USDC and HBAR (gapGive in src/app/agent.ts): the room the leash leaves, paid from idle USDC, with the
 * book's own HBAR paying at most half. Where that HBAR pays nearly its half, the agent puts both in side by side
 * and swaps nothing, so the story would not go the long way: that is refused here.
 */
export function swapFirstFailures(e: PlanEvidence): Failure[] {
  const hbarUsd = e.state.priceUsd[HBAR];
  if (typeof hbarUsd !== 'number' || !(hbarUsd > 0)) return [{ check: 'plan', why: 'the read of the pool gives no HBAR price' }];
  const idleUsdc = heldOf(e.wallet, e.usdc);
  const idleUsd = Number(idleUsdc) / 1e6;
  const bookHbarUsd = (Number(e.bookHbar) / 1e8) * hbarUsd;
  const room = Math.floor(Math.min(e.capUsd - e.placedUsd, idleUsd + bookHbarUsd) * 100 + 1e-6) / 100;
  if (!(room > 0)) {
    return [{ check: 'room', why: `the leash's $${e.capUsd} less the $${e.placedUsd.toFixed(2)} placed, with $${(idleUsd + bookHbarUsd).toFixed(2)} idle, leaves no room for an addition` }];
  }
  const half = room / 2;
  const hbarShare = Math.min(half, bookHbarUsd);
  if (hbarShare >= 0.8 * half) {
    return [
      {
        check: 'free-money',
        why: `the book's own HBAR is worth $${bookHbarUsd.toFixed(2)}, enough to pay its half of a $${room.toFixed(2)} addition: the agent would put HBAR and USDC in side by side and swap nothing`,
      },
    ];
  }
  const fromUsdc = Math.min(room - hbarShare, idleUsd);
  const fromHbar = Math.min(room - fromUsdc, bookHbarUsd);
  const give: TokenAmount[] = [];
  if (fromUsdc >= 0.01) {
    const amount = usdcAmount(e.venue.network, fromUsdc).amount;
    give.push({ token: e.usdc, amount: amount > idleUsdc ? idleUsdc : amount });
  }
  if (fromHbar > 0.005 && e.bookHbar > 0n) {
    const wanted = BigInt(Math.floor((fromHbar / hbarUsd) * 1e8));
    give.push({ token: HBAR, amount: wanted > e.bookHbar ? e.bookHbar : wanted });
  }
  let plan: ReturnType<typeof planEntry>;
  try {
    plan = planEntry({
      venue: e.venue,
      state: e.state,
      wallet: e.wallet,
      give,
      feeReserveTinybar: e.feeReserveTinybar,
      into: { tokenSerial: e.position.serial, liquidity: BigInt(e.position.liquidity) },
      range: { tickLower: e.position.tickLower, tickUpper: e.position.tickUpper },
    });
  } catch (err) {
    return [{ check: 'plan', why: `the agent's planner refuses the addition on this read: ${err instanceof Error ? err.message : String(err)}` }];
  }
  if (!plan.swap) return [{ check: 'swap-planned', why: `the agent's planner plans no swap before adding ${give.map((g) => `${g.amount} ${g.token}`).join(' and ')}` }];
  if (plan.swap.give.token !== e.usdc) return [{ check: 'swap-sells-usdc', why: `the swap the planner plans sells ${plan.swap.give.token}, not USDC` }];
  return [];
}

// ---------- the addition's round ----------

/**
 * After the addition's round: the model said RE-ENTER for the pool, and under that one call the round moved one
 * balancing swap that sold USDC and one enter into the first entry's position, in its range, and nothing else there.
 */
export function additionRoundFailures(venueId: string, usdc: string, round: RoundEvidence, first: FirstEntryRecord): Failure[] {
  const out: Failure[] = [];
  const fail = (check: string, why: string): void => {
    out.push({ check, why });
  };
  const words = modelReEnters(venueId, round);
  if (words.length === 0) {
    const pool = round.calls.filter((c) => c.venueId === venueId).map((c) => `#${c.seq} ${c.word} by ${c.by}`);
    fail('model-word', `the model said no RE-ENTER for the pool this round (${pool.join(', ') || 'no call for the pool'})`);
  }
  const moves = round.moved.filter((r) => r.venueId === venueId);
  const enters = moves.filter((r) => r.action === 'enter');
  const swaps = moves.filter((r) => r.action === 'swap');
  if (enters.length !== 1) fail('enter-receipt', `the round moved ${enters.length} enters into the pool, not one`);
  if (swaps.length !== 1) fail('swap-receipt', `the round moved ${swaps.length} swaps in the pool, not one: the addition did not go the long way, a balancing swap and then the addition`);
  const others = moves.filter((r) => r.action !== 'enter' && r.action !== 'swap');
  if (others.length > 0) fail('other-moves', `the round also moved ${others.map((r) => `${r.action} under call #${r.callSeq}`).join(', ')} in the pool`);
  const seqs = new Set(words.map((w) => w.seq));
  const enter = enters.length === 1 ? enters[0] : undefined;
  const swap = swaps.length === 1 ? swaps[0] : undefined;
  if (enter && !seqs.has(enter.callSeq)) fail('enter-under-call', `the enter went out under call #${enter.callSeq}, which is not the model's RE-ENTER for the pool`);
  if (enter && swap && swap.callSeq !== enter.callSeq) {
    fail('enter-under-call', `the swap went out under call #${swap.callSeq} and the enter under call #${enter.callSeq}; both belong under the one RE-ENTER`);
  }
  if (swap) {
    const sold = whole(swap.spent.find((t) => t.token === usdc)?.amount) ?? 0n;
    if (sold <= 0n) fail('swap-sells-usdc', `the swap sold ${swap.spent.map((t) => `${t.amount} ${t.token}`).join(' and ') || 'nothing'}, not USDC`);
  }
  if (enter) {
    const p = enter.position;
    if (!p || p.serial !== first.serial || p.tickLower !== first.tickLower || p.tickUpper !== first.tickUpper) {
      fail(
        'enter-serial',
        `the enter's receipt names ${p ? `#${p.serial}, ticks ${p.tickLower}..${p.tickUpper}` : 'no position'}; the first entry opened #${first.serial}, ticks ${first.tickLower}..${first.tickUpper}`,
      );
    }
  }
  return out;
}

// ---------- after the addition ----------

/**
 * How far what the addition placed may fall from the room the agent sized for it, in dollars. The agent sizes
 * the addition to that room, and three things the code allows take it away from that figure:
 *   - the swap's fee: the pool keeps `feePips` of what the balancing swap sells, which is never more than the
 *     room, nor more than room and position together;
 *   - the allowed price move, LIMITS.slippageBps, counted three times on the room and the position beside it:
 *     the swap may pay out as little as its minimum; the price may move that far before the addition lands (the
 *     addition's minimums let it), which changes what it takes of each token; and the position beside it is
 *     valued again at the price when the money moves, so the room it leaves moves with it;
 *   - a cent: the room is floored to the cent, and every cut to it is made a millionth under.
 * The venue's fee is no part of it. The venue takes its fee from the call's value on top of the HBAR side, so it
 * is not in what the addition placed, and the books check holds it to the receipt's exact amount. On testnet that
 * fee is about 1.03 HBAR, about two thirds of a $2 addition at the test pool's price (near $1.30 an HBAR): a
 * tolerance that held it would let nearly any addition pass. Where the agent cut the HBAR side so that the account can still pay the fee and
 * leaving afterwards (it says so in the round's notes), the addition falls short by more, and this check says so.
 */
export function additionTolerance(sizedUsd: number, placedUsd: number, feePips: number, slippageBps: number): number {
  return (sizedUsd + placedUsd) * (feePips / 1_000_000 + (3 * slippageBps) / 10_000) + 0.01;
}

/**
 * The price an addition moved at, worked out from what the pool took for the liquidity added, as the pool takes
 * it: token1 = ceil(added * (sqrtPrice - sqrtLower) / 2^96), so the sqrt price lies in a narrow band, and token0 =
 * what that liquidity takes from the price to the upper edge, rounded up, must lie between its two ends. A string
 * says why the amounts are not what that liquidity takes at any one price inside the range.
 */
function priceItMovedAt(added: bigint, took: [bigint, bigint], tickLower: number, tickUpper: number): bigint | string {
  const [a0, a1] = took;
  if (added <= 0n) return 'no liquidity was added';
  if (a0 <= 0n || a1 <= 0n) return `it took ${a0} and ${a1}: inside its range an addition takes some of both tokens`;
  const lower = sqrtRatioAtTick(tickLower);
  const upper = sqrtRatioAtTick(tickUpper);
  const low = lower + ((a1 - 1n) * Q96) / added;
  const high = lower + (a1 * Q96) / added;
  if (high >= upper) return `${a1} of token1 for ${added} of liquidity puts the price at or past the range's upper edge`;
  const most = amount0ForLiquidity(low, upper, added, true);
  const least = amount0ForLiquidity(high, upper, added, true);
  if (a0 < least || a0 > most) {
    return `${added} of liquidity that took ${a1} of token1 takes between ${least} and ${most} of token0, and the receipt says ${a0}`;
  }
  return high;
}

/** Each pool token's dollar price at a sqrt price: the network's dollar token at one dollar, the other by the pool. */
function dollarPrices(tokens: readonly PoolToken[], sqrtPriceX96: bigint): [number, number] | null {
  const [a, b] = tokens;
  if (!a || !b) return null;
  const oneForZero = priceToken1PerToken0(sqrtPriceX96, a.decimals, b.decimals);
  if (!(oneForZero > 0) || !Number.isFinite(oneForZero)) return null;
  if (a.isDollar) return [1, 1 / oneForZero];
  if (b.isDollar) return [oneForZero, 1];
  return null;
}

/**
 * Network-fee lines a receipt books, by transaction: one per transaction of its steps when they add up to the
 * fee it states, else the stated fee whole on the transaction that moved the money (src/log/book-lines.ts).
 */
function feeLinesOf(m: Moved): Map<string, bigint> | null {
  const fee = whole(m.networkFee);
  if (fee === null) return null;
  const byTx = new Map<string, bigint>();
  for (const step of m.steps) {
    const paid = whole(step.feeTinybar);
    if (paid === null) return null;
    byTx.set(sameTx(step.txId), (byTx.get(sameTx(step.txId)) ?? 0n) + paid);
  }
  const listed = [...byTx.values()].reduce((sum, x) => sum + x, 0n);
  if (byTx.size > 0 && listed === fee) {
    for (const [tx, paid] of byTx) if (paid <= 0n) byTx.delete(tx);
    return byTx;
  }
  return fee > 0n ? new Map([[sameTx(m.txId), fee]]) : new Map();
}

/** Every check after the addition, on the evidence the story collected. */
export function additionFailures(e: AdditionEvidence): Failure[] {
  const out: Failure[] = [];
  const fail = (check: string, why: string): void => {
    out.push({ check, why });
  };
  const { first, addition } = e;
  const { enter, swap } = addition;

  // The position, as the position manager records it, and as the addition's receipt names it.
  if (e.now.open.length !== 1) fail('one-position', `${e.now.open.length} positions of the agent's own are open in the pool (${serials(e.now.open)}), not one`);
  const now = e.now.open.find((p) => p.serial === first.serial);
  if (!now) fail('same-serial', `position NFT #${first.serial}, the first entry's, is not open (open: ${serials(e.now.open)})`);
  if (enter.position?.serial !== first.serial) fail('same-serial', `the addition's receipt names NFT #${enter.position?.serial ?? 'none'}, not #${first.serial}`);
  const ticks = (p: OwnPosition | undefined): string => (p ? `${p.tickLower}..${p.tickUpper}` : 'none');
  if (now && (now.tickLower !== first.tickLower || now.tickUpper !== first.tickUpper)) fail('same-range', `#${first.serial} spans ticks ${ticks(now)}, not the first entry's ${ticks(first)}`);
  if (enter.position && (enter.position.tickLower !== first.tickLower || enter.position.tickUpper !== first.tickUpper)) {
    fail('same-range', `the addition's receipt names ticks ${ticks(enter.position)}, not the first entry's ${ticks(first)}`);
  }

  // The liquidity: what the position held before, what it holds now, and what the receipt says it holds after.
  const firstL = whole(first.liquidity);
  const beforeL = whole(addition.before.liquidity);
  const receiptL = whole(enter.position?.liquidity);
  const nowL = now ? whole(now.liquidity) : null;
  if (beforeL === null || beforeL !== firstL) fail('liquidity', `before the addition the position held ${addition.before.liquidity}, not the ${first.liquidity} the first entry left`);
  if (nowL === null || receiptL === null || nowL !== receiptL) fail('liquidity', `the position holds ${now?.liquidity ?? 'nothing'} now; the addition's receipt says it holds ${enter.position?.liquidity ?? 'nothing'} after`);
  const added = nowL !== null && beforeL !== null ? nowL - beforeL : null;
  if (added === null || added <= 0n) fail('liquidity', `the liquidity did not rise: ${addition.before.liquidity} before, ${now?.liquidity ?? 'nothing'} now`);

  // What the addition paid in, against the liquidity it added, and its dollar value against the room sized for it.
  const tokens = e.pool.tokens;
  const took = tokens.map((t) => whole(enter.contractSays?.find((c) => c.token === t.label)?.amount));
  let movedAt: bigint | null = null;
  if (added === null || added <= 0n || tokens.length !== 2 || took.some((x) => x === null)) {
    fail('amounts', "the addition's receipt does not state what went into the position for each token, or no liquidity was added");
  } else {
    const at = priceItMovedAt(added, [took[0]!, took[1]!], first.tickLower, first.tickUpper);
    if (typeof at === 'string') fail('amounts', at);
    else movedAt = at;
  }
  const shown = addition.shown;
  const prices = movedAt === null ? null : dollarPrices(tokens, movedAt);
  if (!shown || !Number.isFinite(shown.roomUsd) || !Number.isFinite(shown.placedUsd)) {
    fail('value', 'there is no record of the room the agent sized the addition for');
  } else if (!prices) {
    fail('value', 'what the addition placed cannot be valued: the price it moved at is not known from its receipt');
  } else {
    const placed = tokens.reduce((sum, t, i) => sum + (Number(took[i]!) / 10 ** t.decimals) * prices[i]!, 0);
    const tolerance = additionTolerance(shown.roomUsd, shown.placedUsd, e.pool.feePips, e.slippageBps);
    if (Math.abs(placed - shown.roomUsd) > tolerance) {
      fail('value', `the addition placed $${placed.toFixed(4)} at the price it moved at; the agent sized it for $${shown.roomUsd.toFixed(2)}, and the tolerance is $${tolerance.toFixed(4)}`);
    }
  }

  // The fees the position had earned: an addition settles them into what the position is owed, and loses none.
  const after = addition.after;
  if (!after) {
    fail('fees-earned', 'the fees the position had earned were not read after the addition');
  } else {
    for (const t of tokens) {
      const was = whole(addition.before.unclaimed.find((u) => u.token === t.label)?.amount);
      const is = whole(after.unclaimed.find((u) => u.token === t.label)?.amount);
      if (was === null || is === null) fail('fees-earned', `the fees earned in ${t.label} were not read both before and after the addition`);
      else if (is < was) fail('fees-earned', `the fees earned in ${t.label} fell from ${was} to ${is} across the addition`);
    }
  }

  // The account.
  const wrapped = whole(e.now.wrappedHbar);
  if (wrapped === null || wrapped !== 0n) fail('wrapped-hbar', `the agent holds ${e.now.wrappedHbar} of wrapped HBAR`);
  for (const t of tokens) {
    if (!e.now.allowances.some((a) => a.token === t.id && a.spender === e.pool.positionManager)) fail('allowances', `the allowance of ${t.id} to the position manager was not read`);
  }
  for (const a of e.now.allowances) {
    const left = whole(a.amount);
    if (left === null || left !== 0n) fail('allowances', `an allowance of ${a.amount} ${a.token} to ${a.spender} is left`);
  }
  const hbar = whole(e.now.hbar);
  const reserve = whole(e.now.feeReserve);
  if (hbar === null || reserve === null || hbar < reserve) fail('hbar-reserve', `the agent holds ${e.now.hbar} tinybars, less than the ${e.now.feeReserve} kept for fees`);

  // Both receipts under the one call.
  if (swap.callSeq !== addition.callSeq || enter.callSeq !== addition.callSeq) {
    fail('enter-under-call', `the swap is under call #${swap.callSeq} and the addition under call #${enter.callSeq}; both belong under the RE-ENTER #${addition.callSeq}`);
  }

  // The books: each network fee of the swap and of the addition, and the venue's fee, at the receipts' amounts.
  for (const [what, m] of [['swap', swap], ['addition', enter]] as const) {
    const wanted = feeLinesOf(m);
    if (!wanted || wanted.size === 0) {
      fail('network-fees', `the ${what}'s receipt states no network fee to look for`);
      continue;
    }
    for (const [tx, amount] of wanted) {
      const booked = e.books
        .filter((l) => l.source === 'network-fee' && l.txId !== undefined && sameTx(l.txId) === tx)
        .reduce((sum, l) => sum + (whole(l.amount) ?? 0n), 0n);
      if (booked !== amount) fail('network-fees', `the books carry ${booked} tinybars of network fee for ${tx} of the ${what}; its receipt states ${amount}`);
    }
  }
  const venueFee = whole(enter.venueFee);
  const venueLines = e.books.filter((l) => l.source === 'venue-fee' && l.txId !== undefined && sameTx(l.txId) === sameTx(enter.txId));
  if (venueFee === null || venueFee <= 0n) fail('venue-fee', "the addition's receipt states no venue fee");
  else if (venueLines.length !== 1 || whole(venueLines[0]!.amount) !== venueFee) {
    fail('venue-fee', `the books carry ${venueLines.map((l) => l.amount).join(' and ') || 'no'} venue-fee line for the addition's ${enter.txId}; its receipt states ${venueFee}`);
  }

  // The calls topic: the model's RE-ENTER, the swap's and the addition's receipts under it and nothing else, and
  // the pool's enter receipts, which are the first entry's and the addition's.
  const call = e.topic.calls.find((c) => c.seq === addition.callSeq);
  if (!call || call.word !== 'RE-ENTER' || call.venueId !== e.venueId || call.by !== 'model') {
    fail('calls-topic', `call #${addition.callSeq} on the calls topic is ${call ? `${call.word} by ${call.by} for ${call.venueId}` : 'not there'}, not the model's RE-ENTER for the pool`);
  }
  const under = e.topic.receipts.filter((r) => r.callSeq === addition.callSeq);
  const swapUnder = under.filter((r) => r.action === 'swap' && sameTx(r.txId) === sameTx(swap.txId));
  const enterUnder = under.filter((r) => r.action === 'enter' && sameTx(r.txId) === sameTx(enter.txId));
  if (under.length !== 2 || swapUnder.length !== 1 || enterUnder.length !== 1) {
    fail('calls-topic', `under call #${addition.callSeq} the calls topic holds ${under.map((r) => `${r.action} ${r.txId}`).join(', ') || 'no receipt'}; it should hold the swap ${swap.txId} and the addition ${enter.txId}, and nothing else`);
  }
  const enters = e.topic.receipts.filter((r) => r.action === 'enter' && r.venueId === e.venueId).map((r) => sameTx(r.txId));
  const expected = [sameTx(first.txId), sameTx(enter.txId)];
  if (enters.length !== 2 || !expected.every((tx) => enters.includes(tx))) {
    fail('calls-topic', `the calls topic holds the enter receipts ${enters.join(', ') || 'none'} for the pool; it should hold the first entry's ${first.txId} and the addition's ${enter.txId}`);
  }

  // The books topic: published after the addition.
  if (!e.booksPublishedAt.some((at) => Date.parse(at) > Date.parse(enter.consensusAt))) fail('books-topic', `no books were published on the books topic after the addition at ${enter.consensusAt}`);
  return out;
}
