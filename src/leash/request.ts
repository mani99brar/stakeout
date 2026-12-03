// Asking for a longer leash.
//
// The agent cannot lengthen its own leash. It posts a request in public, with a promise anyone can check
// against public records, and a challenge period follows. One request may add several venues, raise caps
// and ask for paid data with its daily price. A request changes those things and nothing else: the
// security floor, the loss stop, the network and exit-only mode are the owner's alone.
import { createHash } from 'node:crypto';
import type { Leash, Proposal } from '../types.js';

export const CHALLENGE_HOURS = 4;

// ---------- the promise ----------

/** A promise in a form code can check. `withinHours` counts from the moment the request comes into force. */
export type LeashPromise =
  | { kind: 'no-loss-stop'; withinHours: number } // the loss stop does not fire
  | { kind: 'drawdown-under-pct'; pct: number; withinHours: number } // the book never falls this far below its value at the start
  | { kind: 'fees-at-least-usd'; usd: number; withinHours: number } // fees earned reach this much
  | { kind: 'data-spend-at-most-usd-per-day'; usd: number; withinHours: number }; // no day's spend on paid data passes this

/**
 * What public records show for the promise's own window: from the moment the request came into force until
 * the window ended, or until now while it is still running. Whoever fills this in must leave out everything
 * after the window's end. A loss stop that fires later does not break the promise, and fees earned later do
 * not keep it; checkPromise cannot tell early from late in a total, so it trusts these numbers to stop there.
 */
export interface PromiseFacts {
  hoursSinceInForce: number;
  lossStopFired: boolean;
  worstDrawdownPct: number; // the deepest fall of the book below its starting value, as a positive percent
  feesEarnedUsd: number;
  mostDataSpentInOneDayUsd: number;
}

const PROMISE_TAG = 'promise/v1';
const MAX_WINDOW_HOURS = 24 * 90;
const n = (x: number): string => String(+x.toFixed(6));

// Numbers are judged as they will be written (six decimals), so a promise that passes here reads back the same.
const written = (x: number): number => (typeof x === 'number' && Number.isFinite(x) ? Number(n(x)) : NaN);

function promiseProblem(p: LeashPromise): string | undefined {
  const hours = written(p.withinHours);
  if (!(hours > 0) || !(hours <= MAX_WINDOW_HOURS)) return 'the promise needs a window between 0 and ' + MAX_WINDOW_HOURS + ' hours';
  if (p.kind === 'no-loss-stop') return undefined;
  if (p.kind === 'drawdown-under-pct') {
    const pct = written(p.pct);
    return pct > 0 && pct <= 100 ? undefined : 'the drawdown promise needs a percent above 0 and at most 100';
  }
  if (p.kind === 'fees-at-least-usd' || p.kind === 'data-spend-at-most-usd-per-day') {
    return written(p.usd) > 0 ? undefined : 'the promise needs a dollar amount above 0';
  }
  return 'the promise is of an unknown kind';
}

/** The promise as one line: a part code reads back, then the same thing in plain words. */
export function renderPromise(p: LeashPromise): string {
  const problem = promiseProblem(p);
  if (problem) throw new LeashRequestError(problem);
  const hours = n(p.withinHours);
  const head = PROMISE_TAG + ' kind=' + p.kind + ' within-hours=' + hours;
  const since = 'For ' + hours + ' hours after this request comes into force, ';
  switch (p.kind) {
    case 'no-loss-stop':
      return head + ' | ' + since + 'my loss stop will not fire.';
    case 'drawdown-under-pct':
      return head + ' pct=' + n(p.pct) + ' | ' + since + 'my book will not fall ' + n(p.pct) + '% or more below its value at that moment.';
    case 'fees-at-least-usd':
      return head + ' usd=' + n(p.usd) + ' | Within ' + hours + ' hours of this request coming into force, I will have earned at least $' + n(p.usd) + ' in fees.';
    case 'data-spend-at-most-usd-per-day':
      return head + ' usd=' + n(p.usd) + ' | ' + since + 'I will spend no more than $' + n(p.usd) + ' on paid data in any one day.';
  }
}

/**
 * Reads a rendered promise back. Returns null for anything that is not one, and for a line whose plain words
 * are not exactly the ones renderPromise writes for its coded part: people and code must read the same promise.
 */
export function parsePromise(text: string): LeashPromise | null {
  if (typeof text !== 'string') return null;
  const head = text.split(' | ')[0] ?? '';
  const parts = head.trim().split(/\s+/);
  if (parts[0] !== PROMISE_TAG) return null;
  const fields = new Map<string, string>();
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq < 1 || fields.has(part.slice(0, eq))) return null;
    fields.set(part.slice(0, eq), part.slice(eq + 1));
  }
  const num = (key: string): number => (/^\d+(\.\d+)?$/.test(fields.get(key) ?? '') ? Number(fields.get(key)) : NaN);
  const withinHours = num('within-hours');
  let p: LeashPromise;
  switch (fields.get('kind')) {
    case 'no-loss-stop':
      p = { kind: 'no-loss-stop', withinHours };
      break;
    case 'drawdown-under-pct':
      p = { kind: 'drawdown-under-pct', pct: num('pct'), withinHours };
      break;
    case 'fees-at-least-usd':
      p = { kind: 'fees-at-least-usd', usd: num('usd'), withinHours };
      break;
    case 'data-spend-at-most-usd-per-day':
      p = { kind: 'data-spend-at-most-usd-per-day', usd: num('usd'), withinHours };
      break;
    default:
      return null;
  }
  if (promiseProblem(p)) return null;
  return renderPromise(p) === text.trim() ? p : null;
}

/**
 * Was the promise kept? 'open' means the window is still running and nothing has broken it yet.
 * Throws RangeError when a fact it needs is not a number: an unreadable record is neither kept nor broken.
 */
export function checkPromise(p: LeashPromise, facts: PromiseFacts): 'kept' | 'broken' | 'open' {
  const need = (value: number, name: string): number => {
    if (!Number.isFinite(value) || value < 0) throw new RangeError('the promise check needs ' + name);
    return value;
  };
  const over = need(facts.hoursSinceInForce, 'the hours since the request came into force') >= p.withinHours;
  switch (p.kind) {
    case 'no-loss-stop':
      if (typeof facts.lossStopFired !== 'boolean') throw new RangeError('the promise check needs to know whether the loss stop fired');
      return facts.lossStopFired ? 'broken' : over ? 'kept' : 'open';
    case 'drawdown-under-pct':
      return need(facts.worstDrawdownPct, 'the worst drawdown') >= p.pct ? 'broken' : over ? 'kept' : 'open';
    case 'fees-at-least-usd':
      return need(facts.feesEarnedUsd, 'the fees earned') >= p.usd ? 'kept' : over ? 'broken' : 'open';
    case 'data-spend-at-most-usd-per-day':
      return need(facts.mostDataSpentInOneDayUsd, 'the data spend') > p.usd ? 'broken' : over ? 'kept' : 'open';
  }
}

// ---------- the request ----------

/** What the agent wishes for. Every number is the new, higher value, not the increase. */
export interface LeashWish {
  addVenues?: string[]; // several venues or tokens in one request
  maxTotalUsd?: number;
  maxUsdByGrade?: Partial<Record<'A' | 'B' | 'C', number>>;
  maxMovingUsd?: number;
  /** Paid data: the sources to add, and what they cost per day. The daily data budget rises by that price. */
  paidData?: { sources: string[]; usdPerDay: number };
  why: string;
  promise: LeashPromise;
}

export class LeashRequestError extends Error {}

const MAX_WHY = 500;

function raised(name: string, wished: number | undefined, current: number): number {
  if (wished === undefined) return current;
  if (!Number.isFinite(wished) || wished < 0) throw new LeashRequestError(name + ' must be a dollar amount of 0 or more');
  if (wished < current) throw new LeashRequestError(name + ' is lower than the leash in force: a request can only lengthen the leash');
  return wished;
}

/** Key order never changes the fingerprint. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (typeof value === 'object' && value !== null) {
    const o = value as Record<string, unknown>;
    return '{' + Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => JSON.stringify(k) + ':' + stable(o[k])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

/** The changes between two leashes, one plain line each. */
export function describeLeashChange(from: Leash, to: Leash): string[] {
  const lines: string[] = [];
  const added = to.allowedVenues.filter((v) => !from.allowedVenues.includes(v));
  if (added.length) lines.push('adds ' + added.length + (added.length === 1 ? ' venue: ' : ' venues: ') + added.join(', '));
  if (to.maxTotalUsd !== from.maxTotalUsd) lines.push('total cap $' + from.maxTotalUsd + ' -> $' + to.maxTotalUsd);
  for (const g of ['A', 'B', 'C', 'D'] as const) {
    if (to.maxUsdByGrade[g] !== from.maxUsdByGrade[g]) lines.push('grade ' + g + ' cap $' + from.maxUsdByGrade[g] + ' -> $' + to.maxUsdByGrade[g]);
  }
  if (to.maxMovingUsd !== from.maxMovingUsd) lines.push('moving cap $' + from.maxMovingUsd + ' -> $' + to.maxMovingUsd);
  const sources = to.paidSources.filter((s) => !from.paidSources.includes(s));
  if (sources.length) lines.push('adds paid data: ' + sources.join(', '));
  if (to.dataBudgetUsdPerDay !== from.dataBudgetUsdPerDay) lines.push('data budget $' + from.dataBudgetUsdPerDay + ' -> $' + to.dataBudgetUsdPerDay + ' a day');
  return lines;
}

/**
 * Builds the public request. Throws LeashRequestError when the wish asks for nothing, asks for less,
 * or carries a promise code cannot check. The result is only a proposal: it moves no limit until it is
 * in force, and the leash check keeps reading the signed leash, not this.
 */
export function buildLeashRequest(current: Leash, wish: LeashWish, opts: { now: string; challengeHours?: number }): Proposal {
  const at = Date.parse(opts.now);
  if (!Number.isFinite(at)) throw new LeashRequestError('the time of the request is not a date');
  // The period may be longer than the standard one, never shorter. Ending it early is the owner's public
  // bypass message on the log, not something a request can ask for itself.
  const hours = opts.challengeHours ?? CHALLENGE_HOURS;
  if (!Number.isFinite(hours) || hours < CHALLENGE_HOURS) {
    throw new LeashRequestError('the challenge period cannot be shorter than ' + CHALLENGE_HOURS + ' hours');
  }
  const why = (wish.why ?? '').trim();
  if (!why || why.length > MAX_WHY) throw new LeashRequestError('the request needs a reason of at most ' + MAX_WHY + ' characters');
  const promise = renderPromise(wish.promise);

  const allowedVenues = [...current.allowedVenues];
  for (const raw of wish.addVenues ?? []) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || /\s/.test(id)) throw new LeashRequestError('a venue id is empty or has a space in it');
    if (!allowedVenues.includes(id)) allowedVenues.push(id);
  }

  const maxUsdByGrade = { ...current.maxUsdByGrade, D: 0 };
  for (const [grade, value] of Object.entries(wish.maxUsdByGrade ?? {})) {
    if (grade !== 'A' && grade !== 'B' && grade !== 'C') throw new LeashRequestError('only grades A, B and C have a cap to raise');
    maxUsdByGrade[grade] = raised('the grade ' + grade + ' cap', value, current.maxUsdByGrade[grade]);
  }

  const paidSources = [...current.paidSources];
  let dataBudgetUsdPerDay = current.dataBudgetUsdPerDay;
  let costUsdPerDay: number | undefined;
  if (wish.paidData) {
    const { sources, usdPerDay } = wish.paidData;
    if (!Array.isArray(sources) || sources.length === 0) throw new LeashRequestError('paid data needs at least one named source');
    if (!Number.isFinite(usdPerDay) || !(usdPerDay > 0)) throw new LeashRequestError('paid data needs its price per day');
    for (const raw of sources) {
      const source = typeof raw === 'string' ? raw.trim() : '';
      if (!source || /\s/.test(source)) throw new LeashRequestError('a data source name is empty or has a space in it');
      if (!paidSources.includes(source)) paidSources.push(source);
    }
    costUsdPerDay = usdPerDay;
    dataBudgetUsdPerDay = current.dataBudgetUsdPerDay + usdPerDay;
  }

  const leash: Leash = {
    ...current,
    version: current.version + 1,
    allowedVenues,
    maxTotalUsd: raised('the total cap', wish.maxTotalUsd, current.maxTotalUsd),
    maxUsdByGrade,
    maxMovingUsd: raised('the moving cap', wish.maxMovingUsd, current.maxMovingUsd),
    dataBudgetUsdPerDay,
    paidSources,
  };
  // Grade D is held at 0 whatever the old leash said; that alone is not something to ask for.
  const asked = describeLeashChange(current, leash).filter((line) => !line.startsWith('grade D'));
  if (asked.length === 0) throw new LeashRequestError('the request asks for nothing the leash does not already give');

  const body: Proposal['body'] = { kind: 'leash', leash, why, ...(costUsdPerDay === undefined ? {} : { costUsdPerDay }) };
  const atIso = new Date(at).toISOString();
  const challengeEndsAt = new Date(at + hours * 3_600_000).toISOString();
  // The deadline is part of the fingerprint: two requests that differ only in when they come into force are two requests.
  const id = 'leash-v' + leash.version + '-' + createHash('sha256').update(stable({ at: atIso, body, challengeEndsAt, promise })).digest('hex').slice(0, 12);
  return { id, kind: 'leash', at: atIso, challengeEndsAt, promise, body };
}
