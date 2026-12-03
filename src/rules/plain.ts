// The plain rules. They are fixed code, not judgement: each decision they return is labelled
// `decidedBy.by = 'rule'` with the rule's name, so a reader of the public log can always tell a rule
// from the model. They are pure functions: no network, no clock, no keys.
//
//   range              price left a position's range: pull the liquidity
//   loss-stop          the book is at or under its start less the leash's stop: leave everything and
//                      sell the moving side for USDC in slices, each with a minimum out
//   log-slow           a call missed its publish deadline: leave anyway, and report the late call
//   model-unavailable  the model did not answer: this round runs on the rules above alone
import { NETWORKS, type Network } from '../config.js';
import { tickInRange } from '../score/clmath.js';
import type {
  Call,
  DecidedBy,
  Decision,
  Evidence,
  Leash,
  LogMessage,
  PositionState,
  RiskProfile,
  TokenAmount,
  VenueState,
  Word,
} from '../types.js';
import { NATIVE_HBAR, pairs, planStopSale, sumByToken, type PoolQuote, type SwapAction } from './sale.js';
import { hasPublicRecord } from './snapback.js';

export type RuleName = Extract<DecidedBy, { by: 'rule' }>['rule'];
export type IncidentMessage = Extract<LogMessage, { type: 'incident' }>;

const byRule = (rule: RuleName): DecidedBy => ({ by: 'rule', rule });

// ---------- range ----------

export interface RangeInput {
  position: PositionState;
  venue?: VenueState; // the pool's state now; without it the position's own inRange flag is used
  evidence?: Evidence[]; // the public record of the pool's price, to go on the call
}

/** Price left the position's range: LEAVE. Returns null while the position is in range, closed or empty. */
export function rangeRule({ position, venue, evidence = [] }: RangeInput): Decision | null {
  const range = position.range;
  if (!position.open || !range || range.liquidity === 0n) return null;
  if (venue && venue.venueId !== position.venueId) {
    throw new Error(`venue state is for ${venue.venueId}, the position is in ${position.venueId}`);
  }
  const tick = venue?.pool?.tick;
  const inside = tick === undefined ? range.inRange : tickInRange(tick, range.tickLower, range.tickUpper);
  if (inside) return null;
  const where = tick === undefined ? 'the price is' : `the pool is at tick ${tick}, which is`;
  return {
    venueId: position.venueId,
    word: 'LEAVE',
    reason:
      `Plain rule (range): ${where} outside the position's range of ${range.tickLower} up to ${range.tickUpper}. ` +
      'The position earns no fees there, so the liquidity is pulled. This is a price move, not a security alarm.',
    kind: 'price',
    evidence,
    decidedBy: byRule('range'),
  };
}

// ---------- loss stop ----------

const MICRO_USD = 1_000_000;
// The stop is read to a millionth of a percent, far finer than anyone signs, so the percentage on the
// leash is the percentage applied: 6.004 is not quietly treated as 6.
const PCT_STEPS = 1_000_000;

function microUsd(name: string, usd: number): bigint {
  if (!Number.isFinite(usd)) throw new Error(`${name} is not a number: ${usd}`);
  return BigInt(Math.round(usd * MICRO_USD));
}

function stopSteps(pct: number): bigint {
  if (!Number.isFinite(pct) || pct <= 0 || pct >= 100) throw new Error(`loss stop must be above 0 and below 100 percent: ${pct}`);
  return BigInt(Math.round(pct * PCT_STEPS));
}

/** The dollar value at which the stop fires: the start less `pct` percent. */
export function lossStopFloorUsd(startUsd: number, pct: number): number {
  // Divided as integers first: the product is too large for a float to hold exactly.
  const floorMicro = (microUsd('startUsd', startUsd) * (BigInt(100 * PCT_STEPS) - stopSteps(pct))) / BigInt(100 * PCT_STEPS);
  return Number(floorMicro) / MICRO_USD;
}

/**
 * True when the book is at or under its start less `pct` percent. `pct` null means the owner switched
 * the stop off. The comparison runs in whole millionths of a dollar, so "at" is exact: a book of exactly
 * $465 fires a 7% stop on a $500 start, which the float product 500 * (1 - 0.07) = 464.99999999999994
 * would miss.
 */
export function lossStopFires(startUsd: number, bookUsd: number, pct: number | null): boolean {
  if (pct === null) return false;
  const start = microUsd('startUsd', startUsd);
  if (start <= 0n) throw new Error(`the book's starting value must be above zero: ${startUsd}`);
  const book = microUsd('bookUsd', bookUsd);
  return book * BigInt(100 * PCT_STEPS) <= start * (BigInt(100 * PCT_STEPS) - stopSteps(pct));
}

export interface StopInput {
  leash: Pick<Leash, 'lossStopPct'>;
  startUsd: number; // the book's dollar value when the stop was last armed
  bookUsd: number; // the book's dollar value now
  positions: PositionState[];
  // The network the book is on. It names the dollar token every sale pays out (its USDC, the only token
  // the action module lets a stop sale end in) and the wrapped-HBAR token its pools pair.
  network: Network;
  dollarTokens: string[]; // other tokens that count as a dollar and are not sold (the network's USDC always is one)
  pools: PoolQuote[]; // pools the sale may use, with their current prices
  idle?: TokenAmount[]; // book tokens outside any position that the stop should also sell; leave gas money out
  slices?: number;
  slippageBps?: number;
  evidence?: Evidence[];
}

export interface StopOutcome {
  floorUsd: number;
  decisions: Decision[]; // one LEAVE per venue with an open position or a planned sale
  // The sale, sized from what the positions hold now. Plan again with planStopSale once the exits have
  // paid out and the real amounts are known.
  // Each step gives one moving token (the HBAR side as 'HBAR') and names the network's USDC in `min`.
  sale: SwapAction[];
  // Moving tokens with no planned sale: no listed pool pairs them with USDC, the sale could not be
  // planned from the pool read or the settings given, or the amount is too small for a swap to have a
  // minimum. Not empty means the stop has not finished.
  unsold: TokenAmount[];
}

/**
 * What the stop has to sell, added up per asset. A pool position reports its HBAR side as 'HBAR', and
 * a record may name the wrapped token instead: both are one asset here, counted once, under 'HBAR'.
 */
function movingTokens(input: StopInput): TokenAmount[] {
  const { usdc, whbar } = NETWORKS[input.network].tokens;
  const steady = new Set([usdc, ...input.dollarTokens]);
  const all = [
    ...input.positions.filter((p) => p.open).flatMap((p) => [...p.holdings, ...p.unclaimed]),
    ...(input.idle ?? []),
  ].map((t) => (t.token === whbar ? { token: NATIVE_HBAR, amount: t.amount } : t));
  return sumByToken(all).filter((t) => !steady.has(t.token) && t.amount > 0n);
}

function planSales(input: StopInput): Pick<StopOutcome, 'sale' | 'unsold'> {
  const { usdc, whbar } = NETWORKS[input.network].tokens;
  const sale: SwapAction[] = [];
  const unsold: TokenAmount[] = [];
  for (const sell of movingTokens(input)) {
    // 'HBAR' finds the pool that pairs the wrapped token: the two names are one asset.
    const pool = input.pools.find((p) => pairs(p, sell.token, usdc, whbar));
    if (!pool) {
      unsold.push(sell);
      continue;
    }
    // A sale that cannot be planned (a pool read with no price, a setting the planner refuses) must not
    // stop the exits from being ordered. The token is reported as unsold and the withdrawals go ahead.
    try {
      const steps = planStopSale({ sell, forToken: usdc, pool, slices: input.slices, slippageBps: input.slippageBps, wrappedHbar: whbar });
      // No step at all means the amount is too small for any minimum: it stays in the account, and is reported.
      if (steps.length === 0) unsold.push(sell);
      else sale.push(...steps);
    } catch {
      unsold.push(sell);
    }
  }
  return { sale, unsold };
}

/** The loss stop. Returns null while the book is above the stop, or the stop is off. */
export function lossStopRule(input: StopInput): StopOutcome | null {
  const pct = input.leash.lossStopPct;
  if (!lossStopFires(input.startUsd, input.bookUsd, pct) || pct === null) return null;
  const floorUsd = lossStopFloorUsd(input.startUsd, pct);
  const reason =
    `Plain rule (loss stop): the book is worth $${input.bookUsd.toFixed(2)}, at or under the stop of $${floorUsd.toFixed(2)} ` +
    `(its start of $${input.startUsd.toFixed(2)} less ${pct}%). Leaving, selling the moving side for USDC in slices, ` +
    'and staying out until the owner re-arms. This is a price rule, not a security alarm.';
  const leave = (venueId: string): Decision => ({
    venueId,
    word: 'LEAVE',
    reason,
    kind: 'price',
    evidence: input.evidence ?? [],
    decidedBy: byRule('loss-stop'),
  });
  const sales = planSales(input);
  // Every money move needs a call for its venue. A sale of idle tokens through a pool the agent has no
  // position in gets its own LEAVE for that pool, so no swap is ever left without words before it.
  const venues = new Set(input.positions.filter((p) => p.open).map((p) => p.venueId));
  for (const swap of sales.sale) venues.add(swap.venueId);
  return { floorUsd, decisions: [...venues].map(leave), ...sales };
}

// ---------- log slow ----------

export const LATE_CALL = 'late-call'; // every late-call incident starts with this word

export interface MissedPublish {
  venueId: string;
  word: Word; // what the call said
  kind: Call['kind'];
  evidence: Evidence[];
  seq?: number;
  deadlineMs: number; // how long the publish was given
  at: string; // when the deadline passed
}

export interface LogSlowOutcome {
  decision: Decision | null; // LEAVE where money is in the venue; null where there is none to move
  incident: IncidentMessage; // to publish as soon as the log answers again
}

const isExit = (word: Word): boolean => word === 'LEAVE' || word === 'PARTIAL';

/**
 * A call missed its publish deadline. The agent cannot say what it is doing, so wherever it has money
 * it leaves anyway, and it reports the late call on the log itself. A missed RE-ENTER never enters.
 *
 * The exit keeps the label of the call it replaces only where that call was itself an exit: a security
 * exit stays one only if it carries its public records. Every other case is labelled an allocation move,
 * so a log outage is never dressed up as a security or a price alarm.
 */
export function logSlowRule(missed: MissedPublish, position?: PositionState, incidentEvidence: Evidence[] = []): LogSlowOutcome {
  if (position && position.venueId !== missed.venueId) {
    throw new Error(`position is in ${position.venueId}, the missed call was for ${missed.venueId}`);
  }
  if (!Number.isFinite(missed.deadlineMs) || missed.deadlineMs < 0) throw new Error(`bad deadline: ${missed.deadlineMs}`);
  const moves = position?.open === true;
  const keepsLabel = isExit(missed.word) && (missed.kind !== 'security' || hasPublicRecord(missed.evidence));
  const name = `${missed.word} call${missed.seq === undefined ? '' : ` #${missed.seq}`} for ${missed.venueId}`;
  const decision: Decision | null = moves
    ? {
        venueId: missed.venueId,
        word: 'LEAVE',
        reason:
          `Plain rule (log slow): the ${name} did not reach the public log within ${missed.deadlineMs} ms. ` +
          'Leaving anyway; the late call is reported on the log as an incident.',
        kind: keepsLabel ? missed.kind : 'allocation',
        evidence: keepsLabel ? missed.evidence : [],
        decidedBy: byRule('log-slow'),
      }
    : null;
  const incident: IncidentMessage = {
    v: 1,
    type: 'incident',
    what:
      `${LATE_CALL}: the ${name} did not reach the public log within ${missed.deadlineMs} ms. ` +
      (moves
        ? 'Its log-slow rule ordered an exit from the venue before a call was public, and the agent reports that here itself. ' +
          "The exit's own receipt is the record of what moved."
        : "The agent's last read showed no open position in the venue, so the rule ordered no move."),
    at: missed.at,
    evidence: incidentEvidence,
  };
  return { decision, incident };
}

// ---------- the rules together, and the model-unavailable round ----------

export interface RulesInput extends StopInput {
  venues: VenueState[];
  rangeEvidence?: Record<string, Evidence[]>; // by venue id
  // Used by the model-unavailable round only. Given the leash's security floor and the latest risk
  // profile of each venue, a venue whose security score is under the floor gets LEAVE instead of STAY.
  leash: Pick<Leash, 'lossStopPct'> & Partial<Pick<Leash, 'securityFloor'>>;
  profiles?: Pick<RiskProfile, 'venue' | 'scores' | 'factors'>[];
}

export interface RulesOutcome {
  stopFired: boolean;
  decisions: Decision[];
  sale: SwapAction[];
  unsold: TokenAmount[];
}

/** Runs the loss stop, then the range rule, and returns only what fired. The loss stop outranks the range rule. */
export function plainRules(input: RulesInput): RulesOutcome {
  const stop = lossStopRule(input);
  if (stop) return { stopFired: true, decisions: stop.decisions, sale: stop.sale, unsold: stop.unsold };
  const decisions: Decision[] = [];
  for (const position of input.positions) {
    const venue = input.venues.find((v) => v.venueId === position.venueId);
    const decision = rangeRule({ position, venue, evidence: input.rangeEvidence?.[position.venueId] });
    if (decision) decisions.push(decision);
  }
  return { stopFired: false, decisions, sale: [], unsold: [] };
}

/**
 * The model did not answer: the round runs on the plain rules alone. Every open position gets a decision.
 * Where no rule fires it is STAY, labelled `model-unavailable` so the log shows no model looked at it,
 * unless the venue's security score is under the leash's floor: that is LEAVE, labelled `leash`.
 * The rules never enter or re-enter a venue.
 */
export function rulesOnly(input: RulesInput): RulesOutcome {
  const fired = plainRules(input);
  const decided = new Set(fired.decisions.map((d) => d.venueId));
  const floor = input.leash.securityFloor;
  // A score that is not a number counts as under the floor: when in doubt the fixed rules leave.
  const underFloor = (venueId: string) =>
    floor === undefined ? undefined : input.profiles?.find((r) => r.venue.id === venueId && !(r.scores.security >= floor));
  const stay = (p: PositionState): Decision => ({
    venueId: p.venueId,
    word: 'STAY',
    reason:
      'The model did not answer, so this round ran on the plain rules alone. No rule fired: ' +
      (p.range ? "the price is inside the position's range" : 'the position has no range to leave') +
      (input.leash.lossStopPct === null ? ' and the loss stop is switched off.' : ' and the book is above the loss stop.'),
    kind: 'allocation',
    evidence: [],
    decidedBy: byRule('model-unavailable'),
  });
  // The owner's security floor is a fixed limit, not a judgement, so it holds with no model to apply it.
  const leaveUnderFloor = (p: PositionState, risky: NonNullable<ReturnType<typeof underFloor>>): Decision => {
    const concerns = risky.factors.filter((f) => f.concern !== 'none').flatMap((f) => f.evidence);
    const linked = hasPublicRecord(concerns);
    return {
      venueId: p.venueId,
      word: 'LEAVE',
      reason:
        `Plain rule (leash): the venue's security score is ${risky.scores.security}, under the leash's floor of ${floor}, ` +
        'and a venue under the floor holds no money. The model did not answer, so this round ran on the fixed rules alone.',
      // Labelled a security exit only with the public records behind the score.
      kind: linked ? 'security' : 'allocation',
      evidence: linked ? concerns : [],
      decidedBy: byRule('leash'),
    };
  };
  const rest: Decision[] = input.positions
    .filter((p) => p.open && !decided.has(p.venueId))
    .map((p) => {
      const risky = underFloor(p.venueId);
      return risky ? leaveUnderFloor(p, risky) : stay(p);
    });
  return { ...fired, decisions: [...fired.decisions, ...rest] };
}
