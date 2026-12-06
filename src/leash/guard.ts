// The leash check. The action module runs it on every action and refuses on ok=false.
//
// Leaving is always allowed: an exit, a collect, or a swap that ends in the network's dollar token.
// Putting money in (an enter, or any other swap) must pass every line of the owner's signed leash.
// Each comparison is written so that a missing or broken number refuses.
import type { Action, ActionGuard, GuardContext, TokenAmount, Verdict } from '../types.js';
import { NETWORKS } from '../config.js';
import { cashToken, isLater, latestPositions, latestProfiles, NATIVE, usdOf, type VenueStateWithDecimals } from './value.js';

export interface GuardOptions {
  /** Decimals of tokens the network config does not name, by token id. */
  decimals?: Record<string, number>;
}

// A new object each time: a caller that changes the verdict it was given changes no one else's.
const yes = (): Verdict => ({ ok: true });
const refuse = (why: string): Verdict => ({ ok: false, why });
const usd = (n: number): string => '$' + n.toFixed(2);

export function makeGuard(opts: GuardOptions = {}): ActionGuard {
  return (action: Action, ctx: GuardContext): Verdict => {
    try {
      return check(action, ctx, opts);
    } catch {
      // Leaving must never be blocked by a broken record; anything else that cannot be checked is refused.
      const kind = (action as { kind?: unknown } | null | undefined)?.kind;
      return kind === 'exit' || kind === 'collect' ? yes() : refuse('the leash check could not read its inputs');
    }
  };
}

/** The guard with default options. */
export const checkAction: ActionGuard = makeGuard();

function check(action: Action, ctx: GuardContext, opts: GuardOptions): Verdict {
  if (action.kind === 'exit' || action.kind === 'collect') return yes();
  if (action.kind !== 'enter' && action.kind !== 'swap') return refuse('the action is not one the leash knows');

  const { leash } = ctx;
  // A swap that sells another token for the dollar token takes money toward the agent's own cash: it is leaving.
  const cash = cashToken(leash.network);
  if (action.kind === 'swap' && action.min.token === cash && action.give.token !== cash) return yes();

  const venueId = action.venueId;
  if (!leash.allowedVenues.includes(venueId)) return refuse('the leash does not list ' + venueId);
  if (leash.exitOnly !== false) return refuse('the leash is exit-only: it may leave, never enter');

  const profiles = latestProfiles(ctx.profiles);
  const profile = profiles.get(venueId);
  if (!profile) return refuse(venueId + ' has no risk profile');
  if (profile.venue.network !== leash.network) {
    return refuse(venueId + ' is on ' + profile.venue.network + ', the leash is for ' + leash.network);
  }
  if (!Number.isFinite(profile.scores.security) || !Number.isFinite(leash.securityFloor)) {
    return refuse('the security score of ' + venueId + " or the leash's floor is not a number");
  }
  if (!(profile.scores.security >= leash.securityFloor)) {
    return refuse(
      'the security score of ' + venueId + ' (' + profile.scores.security + ") is under the leash's floor (" + leash.securityFloor + ')',
    );
  }
  if (profile.grade === 'D') return refuse(venueId + ' is graded D: no money goes there');
  if (action.kind === 'swap') {
    // What a swap buys must be a token this venue's profile lists. The caps below are judged by that profile,
    // so a swap into any other token would be checked as one exposure and bought as another.
    const out = action.min.token;
    const whbar = NETWORKS[leash.network].tokens.whbar;
    const isOut = (t: string): boolean => t === out || (t === whbar && out === NATIVE) || (t === NATIVE && out === whbar);
    if (!profile.venue.tokens.some(isOut)) return refuse(out + ' is not a token of ' + venueId + ': a swap there may not end in it');
  }

  // What this action would add, in dollars, at the venue's own prices.
  const state = latestState(ctx, venueId);
  if (!state) return refuse(venueId + ' has no venue state to value the action with');
  const giving = action.kind === 'enter' ? action.give : [action.give];
  if (giving.length === 0) return refuse('the action gives nothing');
  let addUsd = 0;
  for (const amount of giving) {
    const v = usdOf(amount, state, leash.network, opts.decimals);
    if (!v.ok) return refuse(v.why);
    addUsd += v.usd;
  }

  // What is already placed. A position whose value cannot be read stops every entry.
  let here = 0;
  let total = 0;
  let moving = 0;
  for (const [id, p] of latestPositions(ctx.positions)) {
    if (!Number.isFinite(p.valueUsd) || p.valueUsd < 0) return refuse('the value of the position in ' + id + ' cannot be read');
    total += p.valueUsd;
    if (id === venueId) here += p.valueUsd;
    // A held venue with no profile has unknown exposure: count it as moving.
    if (profiles.get(id)?.venue.exposure !== 'steady') moving += p.valueUsd;
  }

  const cap = leash.maxUsdByGrade[profile.grade];
  // Each cap must be a real dollar amount: a cap of Infinity would pass every comparison below.
  if (![cap, leash.maxTotalUsd, leash.maxMovingUsd].every((limit) => Number.isFinite(limit) && limit >= 0)) {
    return refuse('a cap in the leash is not a dollar amount');
  }
  if (!(here + addUsd <= cap)) {
    return refuse(venueId + ' would hold ' + usd(here + addUsd) + ', over the ' + usd(cap) + ' a grade ' + profile.grade + ' venue may hold');
  }
  if (!(total + addUsd <= leash.maxTotalUsd)) {
    return refuse('all positions would hold ' + usd(total + addUsd) + ", over the leash's total of " + usd(leash.maxTotalUsd));
  }
  if (profile.venue.exposure !== 'steady' && !(moving + addUsd <= leash.maxMovingUsd)) {
    return refuse('moving placements would hold ' + usd(moving + addUsd) + ", over the leash's " + usd(leash.maxMovingUsd));
  }
  return yes();
}

/**
 * What the amounts of an enter are worth to the check above, and the most one more enter may add to the venue
 * under the three caps: the same prices, the same positions and the same caps the check reads, so an enter
 * worth no more than `roomUsd` passes those three lines. It decides nothing. The agent uses it to cut an enter
 * that was planned again after a swap down to what the check will let in.
 *
 * Undefined when anything the sums need cannot be read; the check then refuses the enter by itself.
 */
export function enterRoom(give: TokenAmount[], ctx: GuardContext, venueId: string, opts: GuardOptions = {}): { worthUsd: number; roomUsd: number } | undefined {
  try {
    const { leash } = ctx;
    const profiles = latestProfiles(ctx.profiles);
    const profile = profiles.get(venueId);
    const state = latestState(ctx, venueId);
    if (!profile || !state || give.length === 0) return undefined;
    let worthUsd = 0;
    for (const amount of give) {
      const v = usdOf(amount, state, leash.network, opts.decimals);
      if (!v.ok) return undefined;
      worthUsd += v.usd;
    }
    let here = 0;
    let total = 0;
    let moving = 0;
    for (const [id, p] of latestPositions(ctx.positions)) {
      if (!Number.isFinite(p.valueUsd) || p.valueUsd < 0) return undefined;
      total += p.valueUsd;
      if (id === venueId) here += p.valueUsd;
      if (profiles.get(id)?.venue.exposure !== 'steady') moving += p.valueUsd;
    }
    const cap = leash.maxUsdByGrade[profile.grade];
    if (![cap, leash.maxTotalUsd, leash.maxMovingUsd].every((limit) => Number.isFinite(limit) && limit >= 0)) return undefined;
    const rooms = [cap - here, leash.maxTotalUsd - total];
    if (profile.venue.exposure !== 'steady') rooms.push(leash.maxMovingUsd - moving);
    const roomUsd = Math.min(...rooms);
    return Number.isFinite(worthUsd) && Number.isFinite(roomUsd) ? { worthUsd, roomUsd } : undefined;
  } catch {
    return undefined;
  }
}

function latestState(ctx: GuardContext, venueId: string): VenueStateWithDecimals | undefined {
  let best: VenueStateWithDecimals | undefined;
  for (const v of ctx.venues) if (v.venueId === venueId && (!best || isLater(v.at, best.at))) best = v;
  return best;
}
