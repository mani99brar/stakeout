// The leash's tier ladder, and the record that earns the next tier.
//
// The leash grows in fixed tiers. A tier is a set of money caps and nothing else: it adds room, and the agent
// places only what it holds. The ladder, in mainnet dollars:
//
//   tier 1   $500     grade A and B pools on Hedera only (grade C holds nothing)
//   tier 2   $1,000   adds grade C money and more pools
//   tier 3   $2,500   adds token holdings
//   tier 4   $5,000   adds other chains and paid data
//   tier 5+  double the tier before, with no ceiling: adds hiring other x402 agents and shorter windows
//
// A test network uses the same ladder scaled down. What a tier adds beyond its caps is written here in words
// only: venues and paid data still come through a request that names them.
//
// The next tier is earned over a window (six hours unless set longer) by three tests, all of which must hold:
//   1. it beat just holding: the book gained on the hold line of the books;
//   2. it is net positive: pool fees earned, less every cost that left the account, less what its exits lost;
//   3. its record is clean: no cut to the leash in the window.
// The model's cost is shown beside the figures and is not counted: the model runs on the owner's plan.
//
// After a cut the leash drops one tier, by the agent's own leash message (a cut counts at once). On the lowest
// tier there is no tier to drop to, and the older rule for that cut applies.
//
// This module is pure: it reads no clock, no file and no network. The settings live here.
import type { Network } from '../config.js';
import type { Leash } from '../types.js';

// ---------- the settings ----------

/** The window the record is judged over, in hours. A setting may lengthen it; on mainnet it is never shorter. */
export const TIER_WINDOW_HOURS = 6;
/** What a test network multiplies the ladder's dollars by: tier 1 is $5 there. */
export const TESTNET_TIER_SCALE = 0.01;

const TIER_TOTALS_USD = [500, 1_000, 2_500, 5_000]; // tiers 1 to 4; every later tier doubles the one before
const GRADE_B_SHARE = 0.6; // of the tier's total, the most one grade B venue may hold
const GRADE_C_SHARE = 0.2; // the same for grade C, from tier 2 on
const MOVING_SHARE = 0.6; // of the tier's total, the most that may sit in placements whose value moves
const MAX_TIER = 60; // where the walk up the ladder stops: its dollars are still a plain number there

const TIER_ADDS = [
  'grade A and B pools on Hedera only',
  'grade C money and more pools',
  'token holdings',
  'other chains and paid data',
  'hiring other x402 agents and shorter windows',
];

export interface TierSettings {
  scale: number; // 1 on mainnet
  windowHours: number;
}

type Env = Record<string, string | undefined>;

/**
 * The settings for a network. STAKEOUT_TIER_WINDOW_HOURS lengthens the window; a shorter one is read on a
 * test network only. STAKEOUT_TIER_SCALE is for a test network only. A value that is not a number above
 * zero is not used.
 */
export function tierSettings(network: Network, env: Env = {}): TierSettings {
  const read = (name: string): number | undefined => {
    const n = Number((env[name] ?? '').trim() || NaN);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const hours = read('STAKEOUT_TIER_WINDOW_HOURS');
  const scale = read('STAKEOUT_TIER_SCALE');
  if (network === 'mainnet') return { scale: 1, windowHours: Math.max(TIER_WINDOW_HOURS, hours ?? TIER_WINDOW_HOURS) };
  return { scale: scale !== undefined && scale <= 1 ? scale : TESTNET_TIER_SCALE, windowHours: hours ?? TIER_WINDOW_HOURS };
}

// ---------- the ladder ----------

export interface Tier {
  n: number; // 1, 2, 3 ...
  maxTotalUsd: number;
  maxUsdByGrade: { A: number; B: number; C: number };
  maxMovingUsd: number;
  adds: string; // what this tier adds, in words
}

const cents = (usd: number): number => Math.round(usd * 100) / 100;

/** Tier `n` of the ladder. Throws for a number that is not a tier. */
export function tier(n: number, settings: TierSettings): Tier {
  if (!Number.isInteger(n) || n < 1 || n > MAX_TIER) throw new Error(`there is no tier ${n}`);
  if (!Number.isFinite(settings.scale) || !(settings.scale > 0)) throw new Error('the tier scale must be a number above zero');
  const total = (n <= TIER_TOTALS_USD.length ? TIER_TOTALS_USD[n - 1]! : TIER_TOTALS_USD[TIER_TOTALS_USD.length - 1]! * 2 ** (n - TIER_TOTALS_USD.length)) * settings.scale;
  return {
    n,
    maxTotalUsd: cents(total),
    maxUsdByGrade: { A: cents(total), B: cents(total * GRADE_B_SHARE), C: n === 1 ? 0 : cents(total * GRADE_C_SHARE) },
    maxMovingUsd: cents(total * MOVING_SHARE),
    adds: TIER_ADDS[Math.min(n, TIER_ADDS.length) - 1]!,
  };
}

function totalOf(leash: Pick<Leash, 'maxTotalUsd'>): number {
  if (!Number.isFinite(leash.maxTotalUsd) || leash.maxTotalUsd < 0) throw new Error("the leash's total is not a dollar amount");
  return leash.maxTotalUsd;
}

/** The tier a leash stands on: the highest tier whose total it reaches. 0 for a leash under tier 1. */
export function tierOf(leash: Pick<Leash, 'maxTotalUsd'>, settings: TierSettings): number {
  const total = totalOf(leash);
  let n = 0;
  while (n < MAX_TIER && tier(n + 1, settings).maxTotalUsd <= total) n += 1;
  return n;
}

/** The next tier up: the lowest tier whose total is above the leash's. Null at the top of the walk. */
export function tierAbove(leash: Pick<Leash, 'maxTotalUsd'>, settings: TierSettings): Tier | null {
  const n = tierOf(leash, settings) + 1;
  return n > MAX_TIER ? null : tier(n, settings);
}

/** The next tier down: the highest tier whose total is under the leash's. Null on the lowest tier and under it. */
export function tierBelow(leash: Pick<Leash, 'maxTotalUsd'>, settings: TierSettings): Tier | null {
  const total = totalOf(leash);
  let n = tierOf(leash, settings);
  while (n >= 1 && !(tier(n, settings).maxTotalUsd < total)) n -= 1;
  return n >= 1 ? tier(n, settings) : null;
}

/** The caps a request for `to` asks for. No cap is asked lower than the leash in force already gives. */
export function tierWish(leash: Leash, to: Tier): { maxTotalUsd: number; maxUsdByGrade: { A: number; B: number; C: number }; maxMovingUsd: number } {
  return {
    maxTotalUsd: Math.max(leash.maxTotalUsd, to.maxTotalUsd),
    maxUsdByGrade: {
      A: Math.max(leash.maxUsdByGrade.A, to.maxUsdByGrade.A),
      B: Math.max(leash.maxUsdByGrade.B, to.maxUsdByGrade.B),
      C: Math.max(leash.maxUsdByGrade.C, to.maxUsdByGrade.C),
    },
    maxMovingUsd: Math.max(leash.maxMovingUsd, to.maxMovingUsd),
  };
}

/**
 * The leash one tier down: every money cap is the lower of its own and the lower tier's, and the version goes
 * up by one. Nothing is raised and nothing else changes, so the public log's rules take it as a cut from the
 * agent. Null when there is no tier below.
 */
export function dropOneTier(leash: Leash, settings: TierSettings): Leash | null {
  const lower = tierBelow(leash, settings);
  if (!lower) return null;
  return {
    ...leash,
    version: leash.version + 1,
    maxTotalUsd: Math.min(leash.maxTotalUsd, lower.maxTotalUsd),
    maxUsdByGrade: {
      A: Math.min(leash.maxUsdByGrade.A, lower.maxUsdByGrade.A),
      B: Math.min(leash.maxUsdByGrade.B, lower.maxUsdByGrade.B),
      C: Math.min(leash.maxUsdByGrade.C, lower.maxUsdByGrade.C),
      D: Math.min(leash.maxUsdByGrade.D, 0),
    },
    maxMovingUsd: Math.min(leash.maxMovingUsd, lower.maxMovingUsd),
  };
}

// ---------- the record ----------

/** The book's capital lines at one moment, as the hourly books publish them. */
export interface RecordSample {
  at: string;
  since: string; // the arming the hold line is measured from; two samples compare only under the same one
  nowUsd: number; // what the book is worth
  holdUsd: number; // what the starting book would be worth if just held
  unclaimedUsd: number; // pool fees earned and not yet collected
}

export interface RecordInput {
  now: string;
  windowMs: number;
  armedSince: string; // the arming the live figures are measured from
  leashSince: string; // when the leash in force came into force
  samples: readonly RecordSample[];
  live: Omit<RecordSample, 'at' | 'since'>; // the same figures now
  lines: readonly { at: string; side: string; source: string; usd: number }[]; // the book lines
  scoredExits: readonly { seq: number; at: string; savedUsd: number }[]; // exits scored against staying put
  unscoredExits: readonly { seq: number; at: string }[]; // exits whose score is not known yet
  cuts: readonly { at: string; what: string }[]; // every cut to the leash on the public log
}

export interface RecordFigures {
  from: string; // where the window starts: the last published books at or before `now` less the window
  hours: number;
  beatHoldUsd: number; // the book's gain on the hold line, money the owner put in left out
  poolFeesUsd: number;
  costsUsd: number;
  exitLossesUsd: number;
  netUsd: number;
  cuts: number;
  modelCostUsd: number; // an estimate, shown beside the figures and not counted
}

export type RecordVerdict =
  | { ok: true; figures: RecordFigures }
  // `figures` is absent when the record does not cover the window yet.
  | { ok: false; why: string[]; figures?: RecordFigures };

const micro = (usd: number): number => Math.round(usd * 1_000_000);
const ms = (at: string): number => Date.parse(at);

/**
 * Judges the record over the window that ends now. The three tests are in the note at the top. A figure that
 * cannot be read fails; nothing is assumed.
 */
export function judgeRecord(input: RecordInput): RecordVerdict {
  const now = ms(input.now);
  if (!Number.isFinite(now) || !Number.isFinite(input.windowMs) || !(input.windowMs > 0)) return { ok: false, why: ['the time or the window cannot be read'] };
  const start = now - input.windowMs;
  const older = input.samples.filter((s) => Number.isFinite(ms(s.at)) && ms(s.at) <= start).sort((a, b) => ms(a.at) - ms(b.at));
  const base = older[older.length - 1];
  const hoursText = `${input.windowMs / 3_600_000} h`;
  if (!base) return { ok: false, why: [`the books do not go back the whole window of ${hoursText} yet`] };
  if (base.since !== input.armedSince) return { ok: false, why: ["the loss stop's measure was set again inside the window"] };
  if (!(ms(input.leashSince) <= ms(base.at))) return { ok: false, why: [`the leash in force is younger than the window of ${hoursText}`] };
  const numbers = [base.nowUsd, base.holdUsd, base.unclaimedUsd, input.live.nowUsd, input.live.holdUsd, input.live.unclaimedUsd];
  if (!numbers.every((n) => Number.isFinite(n))) return { ok: false, why: ['a figure of the books cannot be read'] };

  const from = ms(base.at);
  const inWindow = (at: string): boolean => ms(at) > from && ms(at) <= now;
  const sum = { fees: 0, costs: 0, model: 0, funding: 0 };
  for (const line of input.lines) {
    if (!inWindow(line.at)) continue;
    if (!Number.isFinite(line.usd) || line.usd < 0) return { ok: false, why: ['a book line of the window has no readable amount'] };
    if (line.side === 'revenue' && line.source === 'pool-fees') sum.fees += micro(line.usd);
    else if (line.side === 'cost') sum.costs += micro(line.usd);
    else if (line.side === 'disclosed') sum.model += micro(line.usd);
    else if (line.side === 'not-revenue' && line.source === 'owner-funding') sum.funding += micro(line.usd);
  }
  let losses = 0;
  for (const exit of input.scoredExits) {
    if (!inWindow(exit.at)) continue;
    if (!Number.isFinite(exit.savedUsd)) return { ok: false, why: [`the score of exit #${exit.seq} cannot be read`] };
    if (exit.savedUsd < 0) losses += micro(-exit.savedUsd);
  }
  // Fees earned are the fees collected, plus what the uncollected fees grew by.
  const fees = sum.fees + micro(input.live.unclaimedUsd) - micro(base.unclaimedUsd);
  // Money the owner put in raises the book and not the hold line: it is no gain of the agent's.
  const beat = micro(input.live.nowUsd - input.live.holdUsd) - micro(base.nowUsd - base.holdUsd) - sum.funding;
  const net = fees - sum.costs - losses;
  const cuts = input.cuts.filter((c) => inWindow(c.at));
  const usd = (millionths: number): number => millionths / 1_000_000;
  const figures: RecordFigures = {
    from: base.at,
    hours: Math.round(((now - from) / 3_600_000) * 10) / 10,
    beatHoldUsd: usd(beat),
    poolFeesUsd: usd(fees),
    costsUsd: usd(sum.costs),
    exitLossesUsd: usd(losses),
    netUsd: usd(net),
    cuts: cuts.length,
    modelCostUsd: usd(sum.model),
  };

  const why: string[] = [];
  const waiting = input.unscoredExits.filter((e) => inWindow(e.at));
  if (waiting.length > 0) why.push(`exit #${waiting[0]!.seq} of the window is not scored yet`);
  if (!(beat > 0)) why.push(`it did not beat holding (${dollars(figures.beatHoldUsd)} against the hold line)`);
  if (!(net > 0)) why.push(`it is not net positive (${dollars(figures.netUsd)})`);
  if (cuts.length > 0) why.push(`its record is not clean (${cuts[0]!.what} at ${cuts[0]!.at})`);
  return why.length > 0 ? { ok: false, why, figures } : { ok: true, figures };
}

/** Dollars for a sentence: cents, or as many places as a figure under a cent needs to show at all. */
function dollars(usd: number): string {
  const abs = Math.abs(usd);
  const text = abs === 0 || abs >= 0.01 ? abs.toFixed(2) : abs.toFixed(6).replace(/0+$/, '');
  return (usd < 0 ? '-$' : '$') + text;
}

/** The reason a request for the next tier states: the three figures, and the model's cost beside them. */
export function requestWhy(input: { from: number; to: Tier; leashTotalUsd: number; figures: RecordFigures; holdsUsd: number }): string {
  const f = input.figures;
  const standing = input.from >= 1 ? `Tier ${input.from} ($${input.leashTotalUsd} in all)` : `A leash of $${input.leashTotalUsd} in all, under tier 1,`;
  return (
    `${standing} asks for tier ${input.to.n} ($${input.to.maxTotalUsd} in all). Record since ${f.from} (${f.hours} h): ` +
    `1. beat holding by ${dollars(f.beatHoldUsd)}. ` +
    `2. net ${dollars(f.netUsd)}: pool fees ${dollars(f.poolFeesUsd)}, less costs ${dollars(f.costsUsd)}, less exit losses ${dollars(f.exitLossesUsd)}. ` +
    `3. clean: no cut to the leash. ` +
    `Model cost beside these, not counted (an estimate, on the owner's plan): ${dollars(f.modelCostUsd)}. ` +
    `The agent holds ${dollars(input.holdsUsd)}; a tier adds room only.`
  );
}
