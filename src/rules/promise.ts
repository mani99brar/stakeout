// Promises. A leash request carries one promise that anyone can check against public records. This is
// the only module that writes a promise, reads one back and checks one.
//
// The wire form is one line: a coded head, then the same promise in plain words.
//
//   promise/v1 kind=no-loss-stop within-hours=24 | For 24 hours after this request comes into force, my loss stop will not fire.
//
// The line is printed on a court case page, so it is plain ASCII, at most 1024 characters, and never holds
// a double quote, a backslash or a curly bracket. Code reads the head; people read the words. A line is
// only a promise when its words are exactly the ones this module writes for its head, so the two can never
// say different things.
//
// checkPromise() reads public records only, up to a stated time: published calls with their consensus
// times, receipts of money moves with theirs, dated blemishes, and books records. It never trusts the
// agent's account of itself (a late call is found by comparing a receipt's time with its call's time on
// the log), and it never says "kept" before the record has been read through the promise's deadline.
//
// One rule runs through every kind: an exit that was due and did not wait for a slow log breaks no
// promise. Its call reaches the log after its money moved, the agent reports that itself, and neither
// the late call nor the report counts against it here.
import type { ActionReceipt, BookEntry, LogMessage, PublishedCall } from '../types.js';
import { isLateCallReport } from './plain.js';
import { nanosAfterHours, toNanos } from './time.js';

export const PROMISE_TAG = 'promise/v1';
export const PROMISE_MAX_CHARS = 1024;
export const PROMISE_MAX_HOURS = 24 * 90;
const MAX_USD = 1_000_000_000_000;
const MAX_COUNT = 1000;
const MAX_VENUE_CHARS = 200;

/** One promise has one kind. `withinHours` counts from the moment the request comes into force. */
export type LeashPromise =
  | { kind: 'no-loss-stop'; withinHours: number } // the loss stop does not fire
  | { kind: 'drawdown-under-pct'; pct: number; withinHours: number } // the book never stands this far below its value at the start
  | { kind: 'fees-at-least-usd'; usd: number; withinHours: number } // pool fees earned reach this much
  | { kind: 'data-spend-at-most-usd-per-day'; usd: number; withinHours: number } // no UTC day's spend on paid data passes this
  | { kind: 'clean-hours'; withinHours: number } // nothing goes wrong: no stop, ruling, false alarm, incident or early money
  | { kind: 'clean-exit-reentry'; count: number; venueId?: string; withinHours: number } // full cycles, every call public first
  | { kind: 'no-late-calls'; withinHours: number }; // no money moves before its call is public

export type PromiseKind = LeashPromise['kind'];

export const PROMISE_KINDS: readonly PromiseKind[] = [
  'no-loss-stop',
  'drawdown-under-pct',
  'fees-at-least-usd',
  'data-spend-at-most-usd-per-day',
  'clean-hours',
  'clean-exit-reentry',
  'no-late-calls',
];

/** Thrown by renderPromise for a promise that cannot be written so that it reads back the same. */
export class PromiseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PromiseError';
  }
}

// ---------- writing ----------

// A number is written as plain digits with at most six decimals. One that needs more, or that JavaScript
// would print with an exponent, is refused: it could not be read back as the same number.
const PLAIN_NUMBER = /^\d+(\.\d{1,6})?$/;
const writable = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && PLAIN_NUMBER.test(String(x));

/** The characters a line on a case page may hold: printable ASCII without " \ { }. */
function isCourtSafe(text: string, allowSpaces: boolean): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
    if (c === 0x22 || c === 0x5c || c === 0x7b || c === 0x7d) return false;
    if (c === 0x20 && !allowSpaces) return false;
  }
  return true;
}

/** Why a promise cannot be written, or undefined when it can. */
function promiseProblem(p: LeashPromise): string | undefined {
  if (typeof p !== 'object' || p === null) return 'a promise must be an object with a kind';
  if (!PROMISE_KINDS.includes(p.kind)) return `unknown kind of promise: ${String(p.kind)}`;
  const hours = p.withinHours;
  if (!writable(hours) || !(hours > 0) || hours > PROMISE_MAX_HOURS) {
    return `the promise needs a window above 0 and at most ${PROMISE_MAX_HOURS} hours, written with at most six decimals`;
  }
  // The window is counted in whole seconds, so one that rounds to no time at all is no window.
  if (Math.round(hours * 3600) < 1) return 'the promise needs a window of at least one second';
  switch (p.kind) {
    case 'drawdown-under-pct':
      return writable(p.pct) && p.pct > 0 && p.pct <= 100
        ? undefined
        : 'the drawdown promise needs a percent above 0 and at most 100, written with at most six decimals';
    case 'fees-at-least-usd':
    case 'data-spend-at-most-usd-per-day':
      return writable(p.usd) && p.usd > 0 && p.usd <= MAX_USD
        ? undefined
        : 'the promise needs a dollar amount above 0, written with at most six decimals';
    case 'clean-exit-reentry': {
      if (!Number.isInteger(p.count) || p.count < 1 || p.count > MAX_COUNT) return `the promise needs a whole count from 1 to ${MAX_COUNT}`;
      if (p.venueId === undefined) return undefined;
      const ok = typeof p.venueId === 'string' && p.venueId.length > 0 && p.venueId.length <= MAX_VENUE_CHARS && isCourtSafe(p.venueId, false);
      return ok ? undefined : 'the venue id must be printable ASCII with no spaces and none of " \\ { }';
    }
    default:
      return undefined;
  }
}

const EXIT_AHEAD = 'other than an exit that was due and did not wait for a slow log';

/** The promise in plain words alone, as they stand after the coded head. Throws PromiseError like renderPromise. */
export function promiseWords(p: LeashPromise): string {
  const problem = promiseProblem(p);
  if (problem) throw new PromiseError(problem);
  const hours = String(p.withinHours);
  const during = `For ${hours} hours after this request comes into force, `;
  const by = `Within ${hours} hours of this request coming into force, `;
  switch (p.kind) {
    case 'no-loss-stop':
      return `${during}my loss stop will not fire.`;
    case 'drawdown-under-pct':
      return `${during}my book will not fall ${p.pct}% or more below its value at that moment.`;
    case 'fees-at-least-usd':
      return `${by}I will have earned at least $${p.usd} in fees.`;
    case 'data-spend-at-most-usd-per-day':
      return `${during}I will spend no more than $${p.usd} on paid data in any one UTC day.`;
    case 'clean-hours':
      return (
        `${during}my record will stay clean: no loss stop, no guilty ruling, no costly false alarm, ` +
        `no incident report other than a late call for an exit, and no money moved before its call was on the public log ${EXIT_AHEAD}.`
      );
    case 'clean-exit-reentry':
      return (
        `${by}I will complete ${p.count} clean exit and re-entry ${p.count === 1 ? 'cycle' : 'cycles'}` +
        `${p.venueId === undefined ? '' : ` in ${p.venueId}`}: a LEAVE on the public log, then the full exit, ` +
        'then a RE-ENTER on the log, then the entry, each call public before its money moved.'
      );
    case 'no-late-calls':
      return `${during}no money of mine will move before its call is on the public log, ${EXIT_AHEAD}.`;
  }
}

/** The coded head: what code reads back. */
function promiseHead(p: LeashPromise): string {
  const head = `${PROMISE_TAG} kind=${p.kind} within-hours=${p.withinHours}`;
  switch (p.kind) {
    case 'drawdown-under-pct':
      return `${head} pct=${p.pct}`;
    case 'fees-at-least-usd':
    case 'data-spend-at-most-usd-per-day':
      return `${head} usd=${p.usd}`;
    case 'clean-exit-reentry':
      return `${head} count=${p.count}${p.venueId === undefined ? '' : ` venue=${p.venueId}`}`;
    default:
      return head;
  }
}

/**
 * The promise as the one line that goes into a leash request: the coded head, then the same promise in
 * plain words. Throws PromiseError when the promise is not well formed or would not fit the line's rules.
 */
export function renderPromise(p: LeashPromise): string {
  const words = promiseWords(p); // refuses a promise that is not well formed
  const line = `${promiseHead(p)} | ${words}`;
  if (line.length > PROMISE_MAX_CHARS || !isCourtSafe(line, true)) {
    throw new PromiseError(`a promise is one line of at most ${PROMISE_MAX_CHARS} plain ASCII characters with none of " \\ { }`);
  }
  return line;
}

// ---------- reading ----------

type Read = { ok: true; promise: LeashPromise } | { ok: false; why: string };

function read(text: unknown): Read {
  const no = (why: string): Read => ({ ok: false, why });
  if (typeof text !== 'string') return no('the promise is not text');
  if (text.length > PROMISE_MAX_CHARS) return no(`the promise is longer than ${PROMISE_MAX_CHARS} characters`);
  const bar = text.indexOf(' | ');
  const parts = (bar === -1 ? text : text.slice(0, bar)).split(' ');
  if (parts[0] !== PROMISE_TAG) return no(`the promise does not start with ${PROMISE_TAG}, so code cannot read it`);
  if (bar === -1) return no('the promise has a coded head and no plain words');
  const fields = new Map<string, string>();
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq < 1 || fields.has(part.slice(0, eq))) return no('the coded head of the promise is malformed');
    fields.set(part.slice(0, eq), part.slice(eq + 1));
  }
  const num = (key: string): number => (PLAIN_NUMBER.test(fields.get(key) ?? '') ? Number(fields.get(key)) : Number.NaN);
  const withinHours = num('within-hours');
  let promise: LeashPromise;
  switch (fields.get('kind')) {
    case 'no-loss-stop':
      promise = { kind: 'no-loss-stop', withinHours };
      break;
    case 'drawdown-under-pct':
      promise = { kind: 'drawdown-under-pct', pct: num('pct'), withinHours };
      break;
    case 'fees-at-least-usd':
      promise = { kind: 'fees-at-least-usd', usd: num('usd'), withinHours };
      break;
    case 'data-spend-at-most-usd-per-day':
      promise = { kind: 'data-spend-at-most-usd-per-day', usd: num('usd'), withinHours };
      break;
    case 'clean-hours':
      promise = { kind: 'clean-hours', withinHours };
      break;
    case 'clean-exit-reentry': {
      const venueId = fields.get('venue');
      promise = venueId === undefined ? { kind: 'clean-exit-reentry', count: num('count'), withinHours } : { kind: 'clean-exit-reentry', count: num('count'), venueId, withinHours };
      break;
    }
    case 'no-late-calls':
      promise = { kind: 'no-late-calls', withinHours };
      break;
    default:
      return no(`the promise is of a kind this code does not know: ${fields.get('kind') ?? 'none'}`);
  }
  const problem = promiseProblem(promise);
  if (problem) return no(problem);
  let written: string;
  try {
    written = renderPromise(promise);
  } catch (err) {
    return no(err instanceof Error ? err.message : String(err));
  }
  // The whole line must be the one this module writes for that head: no other field, spacing or wording.
  if (written !== text) return no('the plain words of the promise are not the ones its coded head stands for');
  return { ok: true, promise };
}

/**
 * Reads a promise line back. Returns null for anything that is not exactly a line renderPromise writes:
 * free text, an unknown kind, a missing or extra field, or plain words that say something other than the
 * coded head. parsePromise(renderPromise(p)) gives p back.
 */
export function parsePromise(text: string): LeashPromise | null {
  const result = read(text);
  return result.ok ? result.promise : null;
}

// ---------- the public record ----------

/** Something that went wrong, as a dated public record. */
export interface Blemish {
  at: string; // the consensus time of the record
  kind: 'loss-stop' | 'guilty-ruling' | 'costly-false-alarm' | 'incident';
  // For an incident, the text of the agent's report. A late-call report for an exit is recognised by it
  // and is not counted against any promise.
  what?: string;
}

/** The blemish for an incident message read from the log, dated by the log's own consensus time. */
export function incidentBlemish(incident: Extract<LogMessage, { type: 'incident' }>, consensusAt: string): Blemish {
  return { at: consensusAt, kind: 'incident', what: incident.what };
}

/** A money move as its receipt on the log records it. */
export type ReceiptRecord = Pick<ActionReceipt, 'callSeq' | 'action' | 'venueId' | 'consensusAt'>;

/**
 * One books record. `at` and `capital.nowUsd` give the book's dollar value at a moment, which is all the
 * hourly message on the books topic carries. A record that also holds the lines (`entries`, covering
 * `periodStart` to `at`, as in a full books snapshot whose hash is on that topic) speaks for fees earned
 * and paid-data spend too. A whole BooksSnapshot fits here as it is.
 */
export interface BooksRecord {
  at: string;
  capital: { nowUsd: number };
  periodStart?: string;
  entries?: BookEntry[];
}

export interface PromiseHistory {
  // The consensus time up to which every list below was read in full. Nothing dated after it is judged,
  // and nothing is called kept until it reaches the promise's deadline: a list read from nowhere proves nothing.
  readThrough: string;
  startAt?: string; // when the request came into force; absent while it is still waiting or disputed
  // Every call published up to `readThrough`, not only those inside the window: a receipt is matched to its call.
  calls: PublishedCall[];
  receipts: ReceiptRecord[];
  blemishes: Blemish[];
  books: BooksRecord[];
}

export type PromiseState = 'kept' | 'broken' | 'pending';

export interface PromiseCheck {
  state: PromiseState;
  why: string; // the reason, in plain words
  // True when code cannot settle the promise and a person has to: the text is not a promise this module
  // can read, or the public record cannot answer the question. Only ever true together with 'pending'.
  needsArbitrator: boolean;
  promise?: LeashPromise; // the promise as read; absent when the text could not be read
}

// ---------- checking ----------

const MICRO = 1_000_000;
const PCT_STEPS = 1_000_000n;
const NANOS_PER_DAY = 86_400_000_000_000n;

function microUsd(usd: number, what: string): bigint {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) throw new Error(`${what} is not a number: ${String(usd)}`);
  return BigInt(Math.round(usd * MICRO));
}
const dollars = (micro: bigint): string => `$${(Number(micro) / MICRO).toFixed(2)}`;

interface Timed<T> {
  t: bigint;
  v: T;
}
const byTime = <T>(a: Timed<T>, b: Timed<T>): number => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0);

type MoveReading =
  | 'in-time' // its call for that venue was on the log before the money moved
  | 'exit-ahead' // an exit whose own call reached the log after the money: a due exit that did not wait for a slow log
  | 'exit-uncalled' // an exit with no call on the record yet: the call may still be on its way
  | 'early'; // anything else: money moved with no call for it on the log first

const isExitWord = (word: string): boolean => word === 'LEAVE' || word === 'PARTIAL';
const leavesVenue = (action: ReceiptRecord['action']): boolean => action === 'exit' || action === 'swap';

/** Everything the checks need, cut off at what the record can speak for. */
function readHistory(history: PromiseHistory) {
  const seen = toNanos(history.readThrough);
  // Read every time up front, so a malformed record throws instead of slipping past a comparison.
  const calls = history.calls.map((c) => ({ t: toNanos(c.ref.consensusAt), v: c })).filter((c) => c.t <= seen);
  const receipts = history.receipts.map((r) => ({ t: toNanos(r.consensusAt), v: r })).filter((r) => r.t <= seen);
  const blemishes = history.blemishes.map((b) => ({ t: toNanos(b.at), v: b })).filter((b) => b.t <= seen);
  const books = history.books
    .map((b) => ({
      t: toNanos(b.at),
      v: b,
      from: b.periodStart === undefined || b.entries === undefined ? undefined : toNanos(b.periodStart),
      lines: (b.entries ?? []).map((e) => ({ t: toNanos(e.at), v: e })),
    }))
    .filter((b) => b.t <= seen)
    .sort(byTime);

  const bySeq = new Map<number, Timed<PublishedCall>[]>();
  for (const c of calls) bySeq.set(c.v.call.seq, [...(bySeq.get(c.v.call.seq) ?? []), c]);
  const reading = (r: Timed<ReceiptRecord>): MoveReading => {
    const said = bySeq.get(r.v.callSeq) ?? [];
    const here = said.filter((c) => c.v.call.venueId === r.v.venueId);
    if (here.some((c) => c.t < r.t)) return 'in-time';
    if (leavesVenue(r.v.action) && here.some((c) => isExitWord(c.v.call.word))) return 'exit-ahead';
    if (leavesVenue(r.v.action) && said.length === 0) return 'exit-uncalled';
    return 'early';
  };
  const moves = receipts.map((r) => ({ ...r, reading: reading(r) })).sort(byTime);

  // The loss stop firing is itself on the log: a call the loss-stop rule made. A drill is a rehearsal.
  const stops: Timed<string>[] = [
    ...blemishes.filter((b) => b.v.kind === 'loss-stop').map((b) => ({ t: b.t, v: b.v.at })),
    ...calls
      .filter((c) => c.v.call.decidedBy.by === 'rule' && c.v.call.decidedBy.rule === 'loss-stop' && c.v.call.drill !== true)
      .map((c) => ({ t: c.t, v: c.v.ref.consensusAt })),
  ].sort(byTime);
  // What else counts against a clean record. The agent's own report of a late exit call does not.
  const faults = blemishes
    .filter((b) => b.v.kind !== 'loss-stop' && !(b.v.kind === 'incident' && b.v.what !== undefined && isLateCallReport({ what: b.v.what })))
    .sort(byTime);
  return { seen, calls, moves, stops, faults, books, bySeq };
}

type Records = ReturnType<typeof readHistory>;

/**
 * Full clean cycles inside [from, to], counted per venue, in the order promised: a LEAVE said inside the
 * window, then its full exit, then a RE-ENTER said after that exit, then its entry.
 */
function cleanCycles(records: Records, from: bigint, to: bigint, venueId?: string): number {
  const callOf = (seq: number, venue: string, before: bigint): Timed<PublishedCall> | undefined =>
    (records.bySeq.get(seq) ?? []).find((c) => c.v.call.venueId === venue && c.t < before);
  const out = new Map<string, bigint>(); // venues with a clean exit waiting for its re-entry, and when they exited
  let cycles = 0;
  for (const move of records.moves) {
    const r = move.v;
    if ((r.action !== 'exit' && r.action !== 'enter') || (venueId !== undefined && r.venueId !== venueId)) continue;
    if (move.t < from || move.t > to) continue;
    const said = move.reading === 'in-time' ? callOf(r.callSeq, r.venueId, move.t) : undefined;
    if (r.action === 'exit') {
      // A late or partial exit, or one whose LEAVE was said before the window, does not start a clean cycle.
      if (said && said.v.call.word === 'LEAVE' && said.t >= from) out.set(r.venueId, move.t);
      else out.delete(r.venueId);
    } else {
      const exitedAt = out.get(r.venueId);
      if (exitedAt === undefined) continue;
      out.delete(r.venueId);
      // The RE-ENTER must have been said after the exit it follows.
      if (said && said.v.call.word === 'RE-ENTER' && said.t > exitedAt) cycles++;
    }
  }
  return cycles;
}

/** True when the lines of the books records, laid end to end, cover every moment from `from` to `to`. */
function linesCover(records: Records, from: bigint, to: bigint): boolean {
  const spans = records.books.filter((b) => b.from !== undefined).sort((a, b) => (a.from! < b.from! ? -1 : a.from! > b.from! ? 1 : 0));
  let reach: bigint | undefined;
  for (const span of spans) {
    if (reach === undefined) {
      if (span.from! > from) return false;
      if (span.t >= from) reach = span.t;
    } else if (span.from! <= reach) {
      if (span.t > reach) reach = span.t;
    } else {
      break;
    }
    if (reach !== undefined && reach >= to) return true;
  }
  return reach !== undefined && reach >= to;
}

/** Every book line of one kind dated inside [from, to], each counted once however many records repeat it. */
function linesOf(records: Records, side: BookEntry['side'], source: BookEntry['source'], from: bigint, to: bigint): Timed<BookEntry>[] {
  const seen = new Set<string>();
  const lines: Timed<BookEntry>[] = [];
  for (const book of records.books) {
    for (const line of book.lines) {
      if (line.v.side !== side || line.v.source !== source || line.t < from || line.t > to) continue;
      const key = [line.v.txId ?? '', line.v.token, line.v.at, String(line.v.amount), String(line.v.usd)].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(line);
    }
  }
  return lines;
}

/**
 * Checks the promise in `text` against the public record in `history`.
 *
 * - broken: a record dated inside the promise's window, and no later than `history.readThrough`, shows it.
 * - kept: the record was read through the promise's deadline and shows the promise held to the end.
 *   Never earlier, even for a promise whose target is already met.
 * - pending: everything else. `needsArbitrator` is set when waiting will not help: the text is not a
 *   promise this module can read (free text, another format, words that do not match the head), or the
 *   record cannot answer. Such a promise is for the arbitrator; it is never counted as kept.
 *
 * Throws if a time or a dollar figure in the history cannot be read: a record that cannot be dated or
 * valued must not pass as clean.
 */
export function checkPromise(text: string, history: PromiseHistory): PromiseCheck {
  const parsed = read(text);
  if (!parsed.ok) return { state: 'pending', why: `${parsed.why}; a person has to judge it`, needsArbitrator: true };
  const promise = parsed.promise;
  const records = readHistory(history);
  const say = (state: PromiseState, why: string, needsArbitrator = false): PromiseCheck => ({ state, why, needsArbitrator, promise });
  if (history.startAt === undefined) return say('pending', 'the request is not in force yet');

  const start = toNanos(history.startAt);
  const end = nanosAfterHours(history.startAt, promise.withinHours);
  const { seen } = records;
  const closed = seen >= end; // the record reaches the deadline
  const upTo = closed ? end : seen;
  const within = (t: bigint): boolean => t >= start && t <= upTo;
  const open = 'the window is still open';

  const stop = records.stops.find((s) => within(s.t));
  const fault = records.faults.find((f) => within(f.t));
  const early = records.moves.find((m) => m.reading === 'early' && within(m.t));
  const uncalled = records.moves.find((m) => m.reading === 'exit-uncalled' && within(m.t));
  const earlyWhy = (m: NonNullable<typeof early>): string =>
    `money moved in ${m.v.venueId} at ${m.v.consensusAt} (${m.v.action}) with no call for it on the log first`;
  // An exit with no call on the record at all cannot be told apart yet from one whose call is on its way.
  const unsettled = (m: NonNullable<typeof uncalled>): PromiseCheck =>
    say(
      'pending',
      `an exit from ${m.v.venueId} at ${m.v.consensusAt} has no call on the record yet` + (closed ? '; the window has closed, so a person has to judge it' : ''),
      closed,
    );

  switch (promise.kind) {
    case 'no-loss-stop': {
      if (stop) return say('broken', `the loss stop fired at ${stop.v}`);
      return closed ? say('kept', `${promise.withinHours} hours passed and the loss stop did not fire`) : say('pending', open);
    }

    case 'clean-hours': {
      if (stop) return say('broken', `the loss stop fired at ${stop.v}`);
      if (fault) return say('broken', `${fault.v.kind} at ${fault.v.at}`);
      if (early) return say('broken', earlyWhy(early));
      if (uncalled) return unsettled(uncalled);
      return closed ? say('kept', `${promise.withinHours} hours passed with nothing on the record`) : say('pending', open);
    }

    case 'no-late-calls': {
      if (early) return say('broken', earlyWhy(early));
      if (uncalled) return unsettled(uncalled);
      return closed ? say('kept', 'the window closed with no money moved before its call') : say('pending', open);
    }

    case 'clean-exit-reentry': {
      const done = cleanCycles(records, start, upTo, promise.venueId);
      const progress = `${done} of ${promise.count} clean exit and re-entry cycles on the record`;
      if (!closed) return say('pending', `${progress}; ${open}`);
      return done >= promise.count ? say('kept', progress) : say('broken', `the window closed with ${progress}`);
    }

    case 'drawdown-under-pct': {
      // "Its value at that moment" is the last books record at or before the request came into force.
      const base = [...records.books].reverse().find((b) => b.t <= start);
      const baseMicro = base === undefined ? 0n : microUsd(base.v.capital.nowUsd, `the book value at ${base.v.at}`);
      if (base === undefined || baseMicro <= 0n) {
        return say('pending', 'no books record shows what the book was worth when the request came into force; a person has to judge it', true);
      }
      const pctSteps = BigInt(Math.round(promise.pct * Number(PCT_STEPS)));
      const fell = records.books.find(
        (b) => b.t > start && b.t <= upTo && microUsd(b.v.capital.nowUsd, `the book value at ${b.v.at}`) * 100n * PCT_STEPS <= baseMicro * (100n * PCT_STEPS - pctSteps),
      );
      if (fell) {
        return say(
          'broken',
          `the books at ${fell.v.at} show the book at ${dollars(microUsd(fell.v.capital.nowUsd, 'the book value'))}, ` +
            `${promise.pct}% or more below the ${dollars(baseMicro)} it was worth at ${base.v.at}`,
        );
      }
      if (!closed) return say('pending', open);
      // The books must have gone on being published to the end: silence is not a clean record.
      const reaches = records.books.some((b) => b.t >= end);
      return reaches
        ? say('kept', `no books record in the window shows the book ${promise.pct}% or more below ${dollars(baseMicro)}`)
        : say('pending', 'no books record at or after the deadline has been read yet');
    }

    case 'fees-at-least-usd': {
      const target = microUsd(promise.usd, 'the promised fees');
      const earned = linesOf(records, 'revenue', 'pool-fees', start, upTo).reduce((sum, line) => sum + microUsd(line.v.usd, 'a fee line'), 0n);
      const progress = `${dollars(earned)} of ${dollars(target)} in pool fees on the books`;
      if (earned >= target) return closed ? say('kept', progress) : say('pending', `${progress} already; ${open}`);
      if (!closed) return say('pending', `${progress}; ${open}`);
      return linesCover(records, start, end)
        ? say('broken', `the window closed with ${progress}`)
        : say('pending', `${progress}; the books lines read so far do not cover the whole window`);
    }

    case 'data-spend-at-most-usd-per-day': {
      const limit = microUsd(promise.usd, 'the promised limit');
      const perDay = new Map<bigint, bigint>();
      for (const line of linesOf(records, 'cost', 'data-purchase', start, upTo)) {
        const day = line.t / NANOS_PER_DAY;
        perDay.set(day, (perDay.get(day) ?? 0n) + microUsd(line.v.usd, 'a data purchase line'));
      }
      const over = [...perDay].sort((a, b) => (a[0] < b[0] ? -1 : 1)).find(([, spent]) => spent > limit);
      if (over) {
        const day = new Date(Number(over[0]) * 86_400_000).toISOString().slice(0, 10);
        return say('broken', `${dollars(over[1])} was spent on paid data on ${day} (UTC), over the promised ${dollars(limit)}`);
      }
      if (!closed) return say('pending', open);
      return linesCover(records, start, end)
        ? say('kept', `no UTC day in the window shows more than ${dollars(limit)} spent on paid data`)
        : say('pending', 'the books lines read so far do not cover the whole window');
    }
  }
}
