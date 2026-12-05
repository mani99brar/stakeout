// The plain rules. They are fixed code, not judgement: each decision they return is labelled
// `decidedBy.by = 'rule'` with the rule's name, so a reader of the public log can always tell a rule
// from the model. They are pure functions: no network, no clock, no keys.
//
//   range              price left a position's range: pull the liquidity
//   loss-stop          the book is at or under its start less the leash's stop: leave everything and
//                      sell the moving side for USDC in slices, each with a minimum out
//   log-slow           a call missed its publish deadline. An exit (PARTIAL or LEAVE) goes ahead exactly as
//                      called, and the late call is reported. Any other call moves nothing: the round is
//                      tried again. A slow log alone never causes an exit.
//   model-unavailable  the model did not answer: this round runs on the rules above alone
//   leash              in such a round, a venue under the leash's security floor is left; and in any round,
//                      money placed above the leash's cap on moving money or on the total comes out
import { NETWORKS, WORDS, type Network } from '../config.js';
import { isoToNanos } from '../log/time.js';
import { tickInRange } from '../score/clmath.js';
import type {
  DecidedBy,
  Decision,
  Evidence,
  Leash,
  LogMessage,
  LogRef,
  PositionState,
  RiskProfile,
  TokenAmount,
  VenueState,
  Word,
} from '../types.js';
import { NATIVE_HBAR, poolPairs, planStopSale, sumByToken, type PoolQuote, type SwapAction } from './sale.js';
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
  // What follows the sale, for the reason. Default: staying out until the owner re-arms (an exit-only leash).
  then?: string;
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
    const pool = input.pools.find((p) => poolPairs(p, sell.token, usdc, whbar));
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
    `and ${input.then ?? 'staying out until the owner re-arms'}. This is a price rule, not a security alarm.`;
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

// ---------- the leash's total and moving caps ----------

export interface CapsInput {
  // Every open placement at what it will hold after this round's other rules. `fixed` marks one that is not
  // trimmed here: another rule already spoke for it this round, or a market about it holds it.
  placements: { venueId: string; usd: number; grade?: 'A' | 'B' | 'C' | 'D'; moving: boolean; fixed?: boolean }[];
  leash: Pick<Leash, 'maxTotalUsd' | 'maxMovingUsd'>;
  minMoveUsd: number; // an excess under this is left alone
}

/**
 * What comes out of each placement so that the money placed fits the leash's cap on moving money and its cap
 * on the total. A leash that was cut leaves money above these caps where it is; the guard only refuses entries.
 * The moving cap is met first, from moving placements; then the total. Money comes out of the lowest grade
 * first (a placement with no grade before any), and within a grade out of the largest placement.
 */
export function capsRule(input: CapsInput): { venueId: string; outUsd: number; over: 'moving' | 'total' }[] {
  const { leash } = input;
  for (const [name, n] of [['maxTotalUsd', leash.maxTotalUsd], ['maxMovingUsd', leash.maxMovingUsd], ['minMoveUsd', input.minMoveUsd]] as const) {
    if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be zero or more: ${n}`);
  }
  const rank = (g: string | undefined): number => (g === undefined ? 0 : 'DCBA'.indexOf(g) + 1);
  const left = input.placements.map((p) => {
    if (!Number.isFinite(p.usd) || p.usd < 0) throw new Error(`the value placed in ${p.venueId} is not a dollar amount: ${p.usd}`);
    return { ...p };
  });
  const order = left.filter((p) => !p.fixed).sort((a, b) => rank(a.grade) - rank(b.grade) || b.usd - a.usd || a.venueId.localeCompare(b.venueId));
  const out = new Map<string, { outUsd: number; over: 'moving' | 'total' }>();
  const trim = (over: 'moving' | 'total', cap: number, counts: (p: (typeof left)[number]) => boolean): void => {
    let excess = left.filter(counts).reduce((sum, p) => sum + p.usd, 0) - cap;
    if (excess < input.minMoveUsd) return;
    for (const p of order) {
      if (!(excess > 0)) break;
      if (!counts(p) || !(p.usd > 0)) continue;
      const take = Math.min(p.usd, excess);
      p.usd -= take;
      excess -= take;
      out.set(p.venueId, { outUsd: (out.get(p.venueId)?.outUsd ?? 0) + take, over: out.get(p.venueId)?.over ?? over });
    }
  };
  trim('moving', leash.maxMovingUsd, (p) => p.moving);
  trim('total', leash.maxTotalUsd, () => true);
  return [...out].map(([venueId, o]) => ({ venueId, ...o }));
}

// ---------- log slow ----------

export const LATE_CALL = 'late-call'; // every late-call incident starts with this word

/** True for an incident the slow-log rule wrote: the agent reporting that an exit's call reached the log late. */
export function isLateCallReport(incident: Pick<IncidentMessage, 'what'>): boolean {
  return typeof incident.what === 'string' && incident.what.startsWith(`${LATE_CALL}:`);
}

/**
 * A call that was not confirmed on the public log within its deadline. Two cases arrive here and are
 * treated alike: the publish is still unconfirmed, and the publish failed in time but the message did
 * land, only late (`landed` then says where).
 */
export interface MissedPublish {
  // The decision behind the call, exactly as it was sent to the log. A Call fits here as it is.
  decision: Decision;
  seq?: number; // the call's number, when it has one
  deadlineMs: number; // how long the publish was given
  at: string; // when the deadline passed
  landed?: Pick<LogRef, 'consensusAt' | 'url'>; // the call's place on the log, once it is known to have landed late
}

export type LogSlowOutcome =
  // The missed call was an exit. It goes ahead exactly as decided, and the agent reports the late call.
  | { outcome: 'exit'; decision: Decision; incident: IncidentMessage }
  // The missed call was a STAY or a RE-ENTER. Nothing moves and nothing is reported: the round is tried again.
  | { outcome: 'retry'; decision: null; incident: null; why: string };

const isExit = (word: Word): boolean => word === 'LEAVE' || word === 'PARTIAL';

/** The link to the late call. Its time is added only in the one spelling the public log accepts in evidence. */
function lateCallLink(landed: NonNullable<MissedPublish['landed']>): Evidence {
  const link = { what: 'The call, where it reached the public log late', url: landed.url };
  return isoToNanos(landed.consensusAt) === null ? link : { ...link, at: landed.consensusAt };
}

/**
 * A call missed its publish deadline.
 *
 * An exit that is already due does not wait for the log. The decision comes back unchanged (the same
 * word, share, label, evidence and decider), so what moves is what the call says when it does land, and
 * whoever scores the exit later judges the decision behind it and nothing else: being late neither makes
 * an exit a false alarm nor excuses one. The incident is the agent's own report of the late call, to
 * publish as soon as the log answers.
 *
 * Any other call (STAY, RE-ENTER) moves nothing. The outcome is 'retry': run the round again and publish
 * a fresh call. The rule never turns such a call into an exit, so a slow log alone never moves money.
 */
export function logSlowRule(missed: MissedPublish, incidentEvidence: Evidence[] = []): LogSlowOutcome {
  const { decision } = missed;
  if (!Number.isFinite(missed.deadlineMs) || missed.deadlineMs < 0) throw new Error(`bad deadline: ${missed.deadlineMs}`);
  if (!(WORDS as readonly string[]).includes(decision.word)) throw new Error(`not one of the four words: ${String(decision.word)}`);
  const name = `${decision.word} call${missed.seq === undefined ? '' : ` #${missed.seq}`} for ${decision.venueId}`;
  const missedIt = `the ${name} did not reach the public log within ${missed.deadlineMs} ms`;
  if (!isExit(decision.word)) {
    return {
      outcome: 'retry',
      decision: null,
      incident: null,
      why: `Plain rule (log slow): ${missedIt}. It is not an exit, so nothing moves; the round is tried again.`,
    };
  }
  const landed = missed.landed;
  const incident: IncidentMessage = {
    v: 1,
    type: 'incident',
    what:
      `${LATE_CALL}: ${missedIt}` +
      (landed ? `; it reached the log late, at ${landed.consensusAt}. ` : '. ') +
      'The exit it called was already due and was not held back for the log, and the agent reports that here itself. ' +
      "The exit's own receipts are the record of what moved.",
    at: missed.at,
    evidence: landed ? [...incidentEvidence, lateCallLink(landed)] : incidentEvidence,
  };
  return { outcome: 'exit', decision: { ...decision, evidence: [...decision.evidence] }, incident };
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

export interface FloorInput {
  position: PositionState;
  profile: Pick<RiskProfile, 'venue' | 'scores' | 'factors'>; // the venue's latest risk profile
  securityFloor: number; // the leash's floor
  note?: string; // a sentence added to the reason, such as why the fixed rules are speaking this round
}

/**
 * The under-floor exit, labelled as the `leash` rule. The owner's security floor is a fixed limit, not a
 * judgement: a venue whose security score is under it holds no money, whatever its other scores are.
 * This is the one place that issues it. Returns null for a closed position and for a score at or above
 * the floor. A score that is not a number counts as under the floor: when in doubt the fixed rules leave.
 */
export function floorRule({ position, profile, securityFloor, note }: FloorInput): Decision | null {
  if (profile.venue.id !== position.venueId) {
    throw new Error(`the profile is for ${profile.venue.id}, the position is in ${position.venueId}`);
  }
  if (!Number.isFinite(securityFloor)) throw new Error(`the security floor is not a number: ${securityFloor}`);
  if (!position.open || profile.scores.security >= securityFloor) return null;
  const concerns = profile.factors.filter((f) => f.concern !== 'none').flatMap((f) => f.evidence);
  const linked = hasPublicRecord(concerns);
  return {
    venueId: position.venueId,
    word: 'LEAVE',
    reason:
      `Plain rule (leash): the venue's security score is ${profile.scores.security}, under the leash's floor of ${securityFloor}, ` +
      'and a venue under the floor holds no money.' +
      (note ? ` ${note}` : ''),
    // Labelled a security exit only with the public records behind the score.
    kind: linked ? 'security' : 'allocation',
    evidence: linked ? concerns : [],
    decidedBy: byRule('leash'),
  };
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
  // The floor holds with no model to apply it. It needs the leash's floor and the venue's profile to speak.
  const underFloor = (p: PositionState): Decision | null => {
    const profile = input.profiles?.find((r) => r.venue.id === p.venueId);
    if (floor === undefined || !profile) return null;
    return floorRule({ position: p, profile, securityFloor: floor, note: 'The model did not answer, so this round ran on the fixed rules alone.' });
  };
  const rest: Decision[] = input.positions.filter((p) => p.open && !decided.has(p.venueId)).map((p) => underFloor(p) ?? stay(p));
  return { ...fired, decisions: [...fired.decisions, ...rest] };
}
