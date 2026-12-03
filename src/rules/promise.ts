// Promises. A leash request states a promise anyone can check against the public record, for example
// "24 clean hours", "one clean exit and re-entry" or "no late calls". The shared Proposal type holds the
// promise as a string, so the structured form below travels as JSON inside that string.
//
// checkPromise() reads only public facts: published calls with their consensus times, receipts of money
// moves with theirs, and the dated events that shorten a leash. It never trusts the agent's own account
// of itself: a late call is found by comparing a receipt's time with its call's time on the log.
import type { ActionReceipt, PublishedCall } from '../types.js';
import { nanosAfterHours, toNanos } from './time.js';

export const PROMISE_FORMAT = 'stakeout-promise/1';

export type PromiseTerm =
  // Nothing goes wrong for this many hours after the grant: no late call, no loss stop, no guilty
  // ruling, no costly false alarm, no incident.
  | { kind: 'clean-hours'; hours: number }
  // This many full cycles inside the window: a LEAVE on the log, then the exit, then a RE-ENTER on the
  // log, then the entry, all in one venue and each call public before its money moved.
  | { kind: 'clean-exit-reentry'; count: number; venueId?: string }
  // Inside the window no money moves before its call is on the log.
  | { kind: 'no-late-calls' };

export interface LeashPromise {
  format: typeof PROMISE_FORMAT;
  withinHours: number; // the window, counted from the moment the grant comes into force
  terms: PromiseTerm[];
}

export type PromiseState = 'kept' | 'broken' | 'pending';

/** What went wrong, and when. Each one is a dated public record. */
export interface Blemish {
  at: string;
  kind: 'loss-stop' | 'guilty-ruling' | 'costly-false-alarm' | 'incident';
}

export interface PromiseHistory {
  now: string;
  // The consensus time up to which the calls, the receipts and the blemish records below were all read
  // in full. Nothing after it is judged. "Kept", and "broken" for something that never happened, are
  // only said once this reaches the deadline in question: an empty list read from nowhere proves nothing.
  readThrough: string;
  startAt?: string; // when the grant came into force; absent while it is still waiting or disputed
  // Every call published up to `readThrough`, not only those inside the window: a receipt is matched to its call.
  calls: PublishedCall[];
  receipts: Pick<ActionReceipt, 'callSeq' | 'action' | 'venueId' | 'consensusAt'>[];
  blemishes: Blemish[];
}

function isWholePositive(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n > 0;
}

function checkTerm(term: unknown, withinHours: number): PromiseTerm {
  if (typeof term !== 'object' || term === null) throw new Error('a promise term must be an object');
  const t = term as Record<string, unknown>;
  switch (t.kind) {
    case 'clean-hours':
      if (typeof t.hours !== 'number' || !Number.isFinite(t.hours) || t.hours <= 0) throw new Error('clean-hours needs hours above zero');
      if (t.hours > withinHours) throw new Error('clean-hours cannot run past the promise window');
      return { kind: 'clean-hours', hours: t.hours };
    case 'clean-exit-reentry':
      if (!isWholePositive(t.count)) throw new Error('clean-exit-reentry needs a whole count of 1 or more');
      if (t.venueId !== undefined && typeof t.venueId !== 'string') throw new Error('venueId must be a string');
      return t.venueId === undefined
        ? { kind: 'clean-exit-reentry', count: t.count }
        : { kind: 'clean-exit-reentry', count: t.count, venueId: t.venueId };
    case 'no-late-calls':
      return { kind: 'no-late-calls' };
    default:
      throw new Error(`unknown promise term: ${String(t.kind)}`);
  }
}

function validate(value: unknown): LeashPromise {
  if (typeof value !== 'object' || value === null) throw new Error('a promise must be an object');
  const p = value as Record<string, unknown>;
  if (p.format !== PROMISE_FORMAT) throw new Error(`not a ${PROMISE_FORMAT} promise`);
  if (typeof p.withinHours !== 'number' || !Number.isFinite(p.withinHours) || p.withinHours <= 0) {
    throw new Error('a promise needs withinHours above zero');
  }
  if (!Array.isArray(p.terms) || p.terms.length === 0) throw new Error('a promise needs at least one term');
  const withinHours = p.withinHours;
  // Array.from visits every index, so an empty slot reaches checkTerm and is refused; map() would skip it.
  return { format: PROMISE_FORMAT, withinHours, terms: Array.from(p.terms as unknown[], (t) => checkTerm(t, withinHours)) };
}

/** The string to put in a leash request. Throws if the promise is not well formed. */
export function encodePromise(promise: Omit<LeashPromise, 'format'>): string {
  return JSON.stringify(validate({ format: PROMISE_FORMAT, ...promise }));
}

/**
 * Reads a promise back from a leash request. Throws on anything that is not a well-formed promise:
 * free text, broken JSON, an unknown term. A promise that cannot be read is never treated as kept.
 */
export function parsePromise(text: string): LeashPromise {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('the promise is not in the structured format, so code cannot check it');
  }
  return validate(value);
}

/** The promise in plain words, for the log and the page. */
export function describePromise(promise: LeashPromise): string {
  const parts = promise.terms.map((t) => {
    switch (t.kind) {
      case 'clean-hours':
        return `${t.hours} clean hour${t.hours === 1 ? '' : 's'} (no late call, loss stop, guilty ruling, costly false alarm or incident)`;
      case 'clean-exit-reentry':
        return `${t.count} clean exit and re-entry${t.count === 1 ? '' : ' cycles'}${t.venueId ? ` in ${t.venueId}` : ''}, each call public before its money moved`;
      case 'no-late-calls':
        return 'no money moved before its call was public';
    }
  });
  return `Within ${promise.withinHours} hour${promise.withinHours === 1 ? '' : 's'} of the grant: ${parts.join('; ')}.`;
}

interface Timed<T> {
  t: bigint;
  v: T;
}

/** Receipts whose money moved with no call for that venue already on the log. */
function lateReceipts(history: PromiseHistory): Timed<PromiseHistory['receipts'][number]>[] {
  const calls = new Map<number, PublishedCall>();
  for (const c of history.calls) calls.set(c.call.seq, c);
  const late: Timed<PromiseHistory['receipts'][number]>[] = [];
  for (const r of history.receipts) {
    const moved = toNanos(r.consensusAt);
    const said = calls.get(r.callSeq);
    const inTime = said !== undefined && said.call.venueId === r.venueId && toNanos(said.ref.consensusAt) < moved;
    if (!inTime) late.push({ t: moved, v: r });
  }
  return late;
}

/**
 * Full clean cycles inside [from, to], counted per venue, in the order promised: a LEAVE said inside the
 * window, then its exit, then a RE-ENTER said after that exit, then its entry.
 */
function cleanCycles(history: PromiseHistory, from: bigint, to: bigint, venueId?: string): number {
  const calls = new Map<number, PublishedCall>();
  for (const c of history.calls) calls.set(c.call.seq, c);
  const lateSet = new Set(lateReceipts(history).map((l) => l.v));
  const moves = history.receipts
    .filter((r) => (r.action === 'exit' || r.action === 'enter') && (venueId === undefined || r.venueId === venueId))
    .map((r) => ({ t: toNanos(r.consensusAt), v: r }))
    .filter((m) => m.t >= from && m.t <= to)
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  const out = new Map<string, bigint>(); // venues with a clean exit waiting for its re-entry, and when they exited
  let cycles = 0;
  for (const { t, v: r } of moves) {
    const said = calls.get(r.callSeq);
    const word = said?.call.word;
    const saidAt = said === undefined ? undefined : toNanos(said.ref.consensusAt);
    const clean = !lateSet.has(r);
    if (r.action === 'exit') {
      // A late or partial exit, or one whose LEAVE was said before the window, does not start a clean cycle.
      if (clean && word === 'LEAVE' && saidAt !== undefined && saidAt >= from) out.set(r.venueId, t);
      else out.delete(r.venueId);
    } else {
      const exitedAt = out.get(r.venueId);
      if (exitedAt === undefined) continue;
      out.delete(r.venueId);
      // The RE-ENTER must have been said after the exit it follows.
      if (clean && word === 'RE-ENTER' && saidAt !== undefined && saidAt > exitedAt) cycles++;
    }
  }
  return cycles;
}

export interface TermResult {
  term: PromiseTerm;
  state: PromiseState;
  why: string;
}

export interface PromiseResult {
  state: PromiseState;
  terms: TermResult[];
  unreadable?: string; // set when code could not read the promise: why, with no terms checked
}

/**
 * The promise checked term by term, with the reason for each state.
 *
 * A promise code cannot read (free text, a format this version does not know, a malformed term) is
 * pending with the reason in `unreadable`: it is never kept, and it is for a person to judge.
 */
export function checkPromiseDetail(promise: string | LeashPromise, history: PromiseHistory): PromiseResult {
  let p: LeashPromise;
  try {
    p = typeof promise === 'string' ? parsePromise(promise) : validate(promise);
  } catch (err) {
    return { state: 'pending', terms: [], unreadable: err instanceof Error ? err.message : String(err) };
  }
  const now = toNanos(history.now);
  const read = toNanos(history.readThrough);
  const seen = read < now ? read : now; // the latest moment the record can speak for
  // Read every time up front, so a malformed record throws instead of slipping past a comparison.
  const late = lateReceipts(history);
  const blemishes = history.blemishes.map((b) => ({ t: toNanos(b.at), v: b }));
  for (const c of history.calls) toNanos(c.ref.consensusAt);

  if (history.startAt === undefined) {
    const why = 'the grant is not in force yet';
    return { state: 'pending', terms: p.terms.map((term) => ({ term, state: 'pending', why })) };
  }
  const start = toNanos(history.startAt);
  const end = nanosAfterHours(history.startAt, p.withinHours);
  const within = (t: bigint, to: bigint): boolean => t >= start && t <= to && t <= seen;
  const notRead = 'the record has not been read in full up to that moment yet';

  const terms: TermResult[] = p.terms.map((term): TermResult => {
    switch (term.kind) {
      case 'clean-hours': {
        const to = nanosAfterHours(history.startAt!, term.hours);
        const bad = blemishes.find((b) => within(b.t, to));
        if (bad) return { term, state: 'broken', why: `${bad.v.kind} at ${bad.v.at}` };
        const lateOne = late.find((l) => within(l.t, to));
        if (lateOne) return { term, state: 'broken', why: `money moved in ${lateOne.v.venueId} at ${lateOne.v.consensusAt} with no call on the log before it` };
        if (seen >= to) return { term, state: 'kept', why: `${term.hours} hours passed with nothing on the record` };
        return { term, state: 'pending', why: now >= to ? `the clean hours are over, but ${notRead}` : 'the clean hours are still running' };
      }
      case 'no-late-calls': {
        const lateOne = late.find((l) => within(l.t, end));
        if (lateOne) return { term, state: 'broken', why: `money moved in ${lateOne.v.venueId} at ${lateOne.v.consensusAt} with no call on the log before it` };
        if (seen >= end) return { term, state: 'kept', why: 'the window closed with every call public before its money moved' };
        return { term, state: 'pending', why: now >= end ? `the window has closed, but ${notRead}` : 'the window is still open' };
      }
      case 'clean-exit-reentry': {
        const done = cleanCycles(history, start, seen < end ? seen : end, term.venueId);
        if (done >= term.count) return { term, state: 'kept', why: `${done} clean exit and re-entry on the record` };
        if (seen >= end) return { term, state: 'broken', why: `the window closed with ${done} of ${term.count} done` };
        return {
          term,
          state: 'pending',
          why: now >= end ? `${done} of ${term.count} done; the window has closed, but ${notRead}` : `${done} of ${term.count} done, the window is still open`,
        };
      }
    }
  });

  const state: PromiseState = terms.some((t) => t.state === 'broken')
    ? 'broken'
    : terms.every((t) => t.state === 'kept')
      ? 'kept'
      : 'pending';
  return { state, terms };
}

/**
 * kept, broken or pending. Broken as soon as any term is broken; kept only once every term is kept on a
 * record read through its deadline. A promise code cannot read is pending. Throws if any time in the
 * history cannot be read.
 */
export function checkPromise(promise: string | LeashPromise, history: PromiseHistory): PromiseState {
  return checkPromiseDetail(promise, history).state;
}
