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
// times, receipts of money moves with theirs, dated blemishes, and books records that match a message on
// the books topic. It never trusts the agent's account of itself (a late call is found by comparing a
// receipt's time with its call's time on the log).
//
// It says "kept" or "broken" only with the whole public record behind the answer. PROMISE_COVERAGE states,
// kind by kind, which records that is. Where a record that should exist is missing, the answer is
// "pending" for the arbitrator, with the reason in plain words. Every answer lists the records it rests on,
// each with a link, so a juror can open them one by one.
//
// One rule runs through every kind: an exit that was due and did not wait for a slow log breaks no
// promise, as long as the agent said so itself. Its call reaches the log after its money moved and the
// agent's late-call report names that call. With both on the record, neither the late call nor the report
// counts against it here. With no report it is a late call like any other.
import { snapshotHash } from '../log/books.js';
import type { ActionReceipt, BookEntry, BooksSnapshot, LogMessage, LogRef, PublishedCall } from '../types.js';
import { isLateCallReport, LATE_CALL } from './plain.js';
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
  // For an incident, the text of the agent's report. A late-call report for an exit is recognised by it:
  // it is not counted against any promise, and it is what excuses the exit it names.
  what?: string;
  // Where anyone can open the record: its message on a public topic, or a link to it. A blemish with
  // neither cannot stand behind "kept" or "broken".
  ref?: LogRef;
  url?: string;
}

/**
 * The blemish for an incident message read from the agent's log. Pass the message's place on the log, so
 * the record can be opened; a bare consensus time still dates it, and leaves it without a link.
 */
export function incidentBlemish(incident: Extract<LogMessage, { type: 'incident' }>, where: string | LogRef): Blemish {
  return typeof where === 'string' ? { at: where, kind: 'incident', what: incident.what } : { at: where.consensusAt, kind: 'incident', what: incident.what, ref: where };
}

/**
 * A money move as its receipt records it. `consensusAt` is when the money moved. `ref` is the receipt
 * message on the agent's log and `url` a link to the transaction: a move with neither cannot stand behind
 * "kept" or "broken". A receipt message read from the log, with its place on the log as `ref`, fits here
 * as it is.
 */
export type ReceiptRecord = Pick<ActionReceipt, 'callSeq' | 'action' | 'venueId' | 'consensusAt'> & {
  txId?: string;
  url?: string;
  ref?: LogRef;
};

/** One line of the books, as far as a promise reads it. A BookEntry fits here as it is. */
export type BooksLine = Pick<BookEntry, 'at' | 'usd' | 'token' | 'amount' | 'txId' | 'url'> & { side: string; source: string };

/**
 * One books record, tied to one message on the books topic.
 *
 * `ref` is that message. Passing it is the caller's statement that the record was checked against it:
 * `at` and `capital.nowUsd` are the message's own, and where the record also holds the lines (`entries`,
 * covering `periodStart` to `at`), the sha-256 of the whole snapshot is the hash in that message.
 * booksRecord() builds a record this way. A record without `ref` is not counted for anything.
 *
 * The record is dated by the message's consensus time: that is when the figure became public. Its lines
 * speak for the time from `periodStart` to `at`, and never for a moment later than the message itself.
 */
export interface BooksRecord {
  at: string;
  capital: { nowUsd: number };
  periodStart?: string;
  entries?: BooksLine[];
  ref?: LogRef;
}

/**
 * The books record for one message on the books topic. With the snapshot the agent kept for that hour,
 * the record carries its lines too, but only when the snapshot's hash is the one in the message and both
 * give the same time; a snapshot that does not match adds nothing, and the record speaks for the book's
 * value alone.
 */
export function booksRecord(
  msg: Extract<LogMessage, { type: 'books' }>,
  ref: LogRef,
  snapshot?: Omit<BooksSnapshot, 'entries'> & { entries: BooksLine[] },
): BooksRecord {
  const value: BooksRecord = { at: msg.at, capital: { nowUsd: msg.capital.nowUsd }, ref };
  if (snapshot === undefined || snapshot.at !== msg.at) return value;
  if (snapshotHash(snapshot as Parameters<typeof snapshotHash>[0]) !== msg.hash) return value;
  return { ...value, periodStart: snapshot.periodStart, entries: snapshot.entries };
}

export interface PromiseHistory {
  // The consensus time up to which every list below was read in full, from the first message of each
  // topic. Nothing dated after it is judged. Take this time before reading the topics, not after: a
  // message that lands in between must not be covered by a list that does not hold it.
  readThrough: string;
  startAt?: string; // when the request came into force; absent while it is still waiting or disputed
  // Every call the agent published up to `readThrough`, not only those inside the window: a receipt is matched to its call.
  calls: PublishedCall[];
  // Every receipt of a money move the agent published up to `readThrough`. Money the agent moved and never
  // published a receipt for is not on this list, and so is not seen by the check.
  receipts: ReceiptRecord[];
  // What went wrong up to `readThrough`. Incidents are the agent's own reports from its log, every one of
  // them: a late-call report among them is what excuses an exit that ran ahead of a slow log.
  blemishes: Blemish[];
  // The kinds of blemish that were looked for, in full, up to `readThrough`. A promise of a clean record
  // is only called kept when incidents, guilty rulings and costly false alarms are all named here.
  blemishesRead?: readonly Blemish['kind'][];
  // Books records checked against the books topic (see BooksRecord). Unchecked records do not belong here.
  books: BooksRecord[];
}

export type PromiseState = 'kept' | 'broken' | 'pending';

/** One public record an answer rests on. It always has a `url`, or a topic and a sequence number, or both. */
export interface PromiseReference {
  record: 'call' | 'receipt' | 'books' | 'book-line' | Blemish['kind'];
  at: string; // the record's time, as it was given
  what: string; // what the record is and what the check took from it, in plain words
  url?: string;
  topicId?: string;
  sequenceNumber?: number;
  txId?: string;
}

export interface PromiseCheck {
  state: PromiseState;
  why: string; // the reason, in plain words
  // True when code cannot settle the promise and a person has to: the text is not a promise this module
  // can read, or a record the answer needs is missing and waiting will not bring it. Only ever true
  // together with 'pending'.
  needsArbitrator: boolean;
  promise?: LeashPromise; // the promise as read; absent when the text could not be read
  needs?: string; // which records this kind of promise needs before code may answer (PROMISE_COVERAGE)
  // The records this answer rests on, oldest first, each one openable. Empty when it rests on none: a
  // promise that could not be read, a request not in force, or a window in which nothing happened.
  references: PromiseReference[];
}

// ---------- what each kind needs ----------

/** The books topic carries a record at least this often. Two records further apart leave a hole. */
export const BOOKS_EVERY_MINUTES = 60;
/**
 * How long after the deadline the record is read before an answer that rests on nothing more having
 * happened is final. A receipt reaches the log after its money moved, a late call after its exit, and a
 * fee is sometimes booked after its transaction.
 */
export const SETTLE_MINUTES = 60;
/**
 * How long an exit that ran ahead of its call is left undecided, waiting for the call and the agent's
 * late-call report. After that, with no report on the record, it is a late call. A report that lands
 * later still excuses the exit from then on.
 */
export const LATE_REPORT_WAIT_MINUTES = 60;

interface Coverage {
  needs: string; // the records that must exist, in plain words
  settles: boolean; // whether the answer at the close waits SETTLE_MINUTES past the deadline
}

const LOG_READ = `every call and every receipt on the agent's log, read in full from its first message to ${SETTLE_MINUTES} minutes after the deadline`;
const RAN_AHEAD =
  'An exit that moved before its call is excused only with both that call and the late-call report naming it on the log; ' +
  `they are waited for until ${LATE_REPORT_WAIT_MINUTES} minutes after the last record of that exit to reach the log.`;
const HOURLY = `a books record on the books topic at or within ${BOOKS_EVERY_MINUTES} minutes after the start, then no two more than ${BOOKS_EVERY_MINUTES} minutes apart`;
const LINES = 'books lines, in snapshots whose hash is on that topic, that cover every moment of the window';

/**
 * Which public records must exist before code may say "kept" or "broken", kind by kind. "Broken" on a
 * record that shows the breach needs the record whole up to that point; "kept", and "broken" for a
 * target that was not reached, need it whole to the end. checkPromise holds itself to this table: where
 * the record falls short and waiting will not mend it, the promise goes to the arbitrator. For every kind,
 * each record the answer rests on must also be one anyone can open: it has a link, or a place on a topic.
 */
export const PROMISE_COVERAGE = {
  'no-loss-stop': {
    needs: `${LOG_READ}. The stop fires when the loss-stop rule's call, other than a drill, reaches the log or when its first money moves, whichever is earlier. An exit whose call never reached the log cannot be told from a stop.`,
    settles: true,
  },
  'drawdown-under-pct': {
    needs:
      `A books record on the books topic at or before the start and no more than ${BOOKS_EVERY_MINUTES} minutes before the next one, then no two more than ${BOOKS_EVERY_MINUTES} minutes apart, ` +
      'up to the first at or after the deadline. A fall is read from the first record that shows it, with no hole before it. A fall between two records is not on the public record.',
    settles: false,
  },
  'fees-at-least-usd': {
    needs:
      `${HOURLY}, up to the first at or after the deadline; and ${LINES}. ` +
      `To call the promise broken, both must run on to ${SETTLE_MINUTES} minutes after the deadline: a fee is sometimes booked after its transaction.`,
    settles: true,
  },
  'data-spend-at-most-usd-per-day': {
    needs:
      `${HOURLY}, and ${LINES}. A day over the amount is read as soon as both reach the purchase that tips it over. ` +
      `To call the promise kept, both must run on to ${SETTLE_MINUTES} minutes after the deadline.`,
    settles: true,
  },
  'clean-hours': {
    needs: `${LOG_READ}, with every incident report on that log, every ruling against the agent and every costly false alarm up to the same time. ${RAN_AHEAD}`,
    settles: true,
  },
  'clean-exit-reentry': {
    needs: `${LOG_READ}. A cycle counts only when each of its two calls was on the log before its money moved.`,
    settles: true,
  },
  'no-late-calls': {
    needs: `${LOG_READ}, with every incident report on that log. ${RAN_AHEAD}`,
    settles: true,
  },
} as const satisfies Record<PromiseKind, Coverage>;

/** What a promise of a clean record needs to have been looked for (the loss stop is read from the calls). */
const CLEAN_RECORD_KINDS = ['incident', 'guilty-ruling', 'costly-false-alarm'] as const satisfies readonly Blemish['kind'][];

// ---------- checking ----------

const MICRO = 1_000_000;
const PCT_STEPS = 1_000_000n;
const NANOS_PER_MINUTE = 60_000_000_000n;
const NANOS_PER_DAY = 86_400_000_000_000n;
const BOOKS_GAP = BigInt(BOOKS_EVERY_MINUTES) * NANOS_PER_MINUTE;
const SETTLE = BigInt(SETTLE_MINUTES) * NANOS_PER_MINUTE;
const REPORT_WAIT = BigInt(LATE_REPORT_WAIT_MINUTES) * NANOS_PER_MINUTE;

function microUsd(usd: number, what: string): bigint {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) throw new Error(`${what} is not a number: ${String(usd)}`);
  return BigInt(Math.round(usd * MICRO));
}
const dollars = (micro: bigint): string => `$${(Number(micro) / MICRO).toFixed(2)}`;
/** A computed moment, for a reason in plain words. Whole milliseconds are enough there. */
const iso = (nanos: bigint): string => new Date(Number(nanos / 1_000_000n)).toISOString();
const later = (...times: (bigint | undefined)[]): bigint => times.reduce<bigint>((max, t) => (t !== undefined && t > max ? t : max), 0n);

interface Timed<T> {
  t: bigint;
  v: T;
}
const byTime = <T>(a: Timed<T>, b: Timed<T>): number => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0);

// ---------- the records an answer rests on ----------

/** A record the answer rests on, before it is known whether it can be opened. */
interface Relied {
  record: PromiseReference['record'];
  at: string;
  t: bigint;
  what: string;
  txId?: string;
  link?: Pick<PromiseReference, 'url' | 'topicId' | 'sequenceNumber'>;
}

const isLink = (url: unknown): url is string => typeof url === 'string' && url.trim().length > 0;

/** Where a record can be opened: its place on a topic, a link, or both. Undefined when it has neither. */
function linkOf(ref: LogRef | undefined, url?: string): Relied['link'] {
  const onTopic = ref !== undefined && typeof ref.topicId === 'string' && ref.topicId.length > 0 && Number.isInteger(ref.sequenceNumber) && ref.sequenceNumber > 0;
  const link = isLink(url) ? url : ref !== undefined && isLink(ref.url) ? ref.url : undefined;
  if (onTopic) return { topicId: ref.topicId, sequenceNumber: ref.sequenceNumber, ...(link === undefined ? {} : { url: link }) };
  return link === undefined ? undefined : { url: link };
}

type MoveReading =
  | 'in-time' // its call for that venue was on the log before the money moved
  | 'reported' // an exit that ran ahead of a slow log: its own call landed after the money, and the agent's late-call report names it
  | 'waiting' // an exit that ran ahead, whose call or report may still be on its way
  | 'unreported' // an exit that ran ahead with no late-call report for it once the wait was over: a late call
  | 'reported-uncalled' // the agent reported a late call, and the call itself never reached the log
  | 'early'; // anything else: money moved with no call for it on the log first

interface Move extends Timed<ReceiptRecord> {
  reading: MoveReading;
  call?: Timed<PublishedCall>; // the call it answers to: the one on the log before it, or its own late exit call
  report?: Timed<Blemish>; // the agent's late-call report naming that call
  judgedAt: bigint; // for an exit that ran ahead: when the wait for its call and report is over
}

const isExitWord = (word: string): boolean => word === 'LEAVE' || word === 'PARTIAL';
const leavesVenue = (action: ReceiptRecord['action']): boolean => action === 'exit' || action === 'swap';

/**
 * How the slow-log rule opens its report of one late call. The report names the word, the number and the
 * venue of the call, and that is what ties it to one exit and no other.
 */
const lateCallOpening = (word: string, seq: number, venueId: string): string => `${LATE_CALL}: the ${word} call #${seq} for ${venueId} did not reach the public log within `;

const citeCall = (c: Timed<PublishedCall>, what: string): Relied => ({ record: 'call', at: c.v.ref.consensusAt, t: c.t, what, link: linkOf(c.v.ref) });
const citeBlemish = (b: Timed<Blemish>, what: string): Relied => ({ record: b.v.kind, at: b.v.at, t: b.t, what, link: linkOf(b.v.ref, b.v.url) });
const citeReceipt = (m: Timed<ReceiptRecord>, what: string): Relied => ({
  record: 'receipt',
  at: m.v.consensusAt,
  t: m.t,
  what,
  ...(m.v.txId === undefined ? {} : { txId: m.v.txId }),
  link: linkOf(m.v.ref, m.v.url),
});

/** A money move with the records that explain it: its receipt, its call, and its late-call report if it has one. */
function citeMove(m: Move): Relied[] {
  const name = `call #${m.v.callSeq}`;
  const cited = [citeReceipt(m, `the receipt of the ${m.v.action} in ${m.v.venueId} under ${name}: the money moved at ${m.v.consensusAt}`)];
  if (m.call) {
    const when = m.call.t < m.t ? 'on the log before the money moved' : 'on the log after the money moved';
    cited.push(citeCall(m.call, `the ${m.call.v.call.word} ${name} for ${m.call.v.call.venueId}, ${when}`));
  }
  if (m.report) cited.push(citeBlemish(m.report, `the agent's own report that ${name} reached the log late`));
  return cited;
}

interface Book extends Timed<BooksRecord> {
  from?: bigint; // where its lines begin; undefined for a record that carries no lines
  reach: bigint; // the last moment its lines speak for
  lines: Timed<BooksLine>[];
}

const citeBooks = (b: Book, what: string): Relied => ({ record: 'books', at: b.v.ref!.consensusAt, t: b.t, what, link: linkOf(b.v.ref) });

/** Everything the checks need, cut off at what the record can speak for. */
function readHistory(history: PromiseHistory) {
  const seen = toNanos(history.readThrough);
  // Read every time up front, so a malformed record throws instead of slipping past a comparison.
  const calls = history.calls.map((c) => ({ t: toNanos(c.ref.consensusAt), v: c })).filter((c) => c.t <= seen);
  const receipts = history.receipts
    .map((r) => ({ t: toNanos(r.consensusAt), v: r, logged: r.ref === undefined ? undefined : toNanos(r.ref.consensusAt) }))
    // A receipt is on the record once its message is: one that reached the log after `seen` has not been read.
    .filter((r) => r.t <= seen && (r.logged === undefined || r.logged <= seen))
    .sort(byTime);
  const blemishes = history.blemishes.map((b) => ({ t: toNanos(b.at), v: b })).filter((b) => b.t <= seen).sort(byTime);

  // Books: only records tied to a message on the books topic count, dated by that message.
  const allBooks = history.books.map((b) => {
    const at = toNanos(b.at);
    const from = b.periodStart === undefined || b.entries === undefined ? undefined : toNanos(b.periodStart);
    const lines = (b.entries ?? []).map((e) => ({ t: toNanos(e.at), v: e }));
    const t = b.ref === undefined ? undefined : toNanos(b.ref.consensusAt);
    return { t, v: b, from, at, lines };
  });
  const unverified = allBooks.filter((b) => b.t === undefined).length;
  const books: Book[] = allBooks
    .flatMap((b) => {
      if (b.t === undefined) return [];
      const reach = b.at < b.t ? b.at : b.t; // lines never speak for a moment after their record was public
      // A line outside the span its record states is not vouched for by that record.
      const lines = b.from === undefined ? [] : b.lines.filter((line) => line.t >= b.from! && line.t <= reach);
      return [{ t: b.t, v: b.v, from: b.from, reach, lines }];
    })
    .filter((b) => b.t <= seen)
    .sort(byTime);

  const bySeq = new Map<number, Timed<PublishedCall>[]>();
  for (const c of [...calls].sort(byTime)) bySeq.set(c.v.call.seq, [...(bySeq.get(c.v.call.seq) ?? []), c]);
  const reports = blemishes.filter((b) => b.v.kind === 'incident' && typeof b.v.what === 'string');
  const reportOf = (words: string[], seq: number, venueId: string): Timed<Blemish> | undefined =>
    reports.find((b) => words.some((word) => b.v.what!.startsWith(lateCallOpening(word, seq, venueId))));

  const read = (r: (typeof receipts)[number]): Move => {
    const said = bySeq.get(r.v.callSeq) ?? [];
    const here = said.filter((c) => c.v.call.venueId === r.v.venueId);
    const before = here.find((c) => c.t < r.t);
    if (before) return { t: r.t, v: r.v, reading: 'in-time', call: before, judgedAt: r.t };
    // Only an exit may run ahead of a slow log, and only under an exit call of its own, or one still missing.
    const lateCall = here.find((c) => isExitWord(c.v.call.word));
    if (!leavesVenue(r.v.action) || (lateCall === undefined && said.length > 0)) return { t: r.t, v: r.v, reading: 'early', judgedAt: r.t };
    const report = reportOf(lateCall ? [lateCall.v.call.word] : ['LEAVE', 'PARTIAL'], r.v.callSeq, r.v.venueId);
    const move = { t: r.t, v: r.v, ...(lateCall ? { call: lateCall } : {}), ...(report ? { report } : {}) };
    // Both on the record excuse the exit, whenever they landed.
    if (lateCall && report) return { ...move, reading: 'reported', judgedAt: r.t };
    // Otherwise the wait runs from the last record of the exit that is public so far.
    const judgedAt = later(r.t, r.logged, lateCall?.t, report?.t) + REPORT_WAIT;
    if (seen < judgedAt) return { ...move, reading: 'waiting', judgedAt };
    return { ...move, reading: report ? 'reported-uncalled' : 'unreported', judgedAt };
  };
  const moves = receipts.map(read);

  // The loss stop firing is itself on the log: a call the loss-stop rule made. A drill is a rehearsal.
  // It fires when that call lands or when its first money moves, whichever is earlier: a stop whose call
  // ran late still fired when the money left.
  const isStopCall = (c: Timed<PublishedCall>): boolean => c.v.call.decidedBy.by === 'rule' && c.v.call.decidedBy.rule === 'loss-stop';
  const stopCalls = calls.filter(isStopCall);
  const stops: Stop[] = [];
  for (const c of stopCalls.filter((s) => s.v.call.drill !== true)) {
    const first = moves.find((m) => m.v.callSeq === c.v.call.seq && m.v.venueId === c.v.call.venueId && m.t < c.t);
    const onCall = { t: c.t, v: c.v.ref.consensusAt, cited: [citeCall(c, `the loss-stop rule's ${c.v.call.word} call #${c.v.call.seq} for ${c.v.call.venueId}`)] };
    if (!first) stops.push(onCall);
    else stops.push({ t: first.t, v: first.v.consensusAt, cited: [citeReceipt(first, `the first money to move under loss-stop call #${c.v.call.seq}, before that call reached the log`), ...onCall.cited], onCall });
  }
  // A stop recorded some other way. One dated at the very moment of a loss-stop call on the list is that
  // call, already read above, where its own label says whether it was a drill.
  for (const b of blemishes.filter((x) => x.v.kind === 'loss-stop' && !stopCalls.some((c) => c.t === x.t))) {
    stops.push({ t: b.t, v: b.v.at, cited: [citeBlemish(b, 'a record of the loss stop firing')] });
  }
  stops.sort(byTime);
  // What else counts against a clean record. The agent's own report of a late exit call does not.
  const faults = blemishes.filter((b) => b.v.kind !== 'loss-stop' && !(b.v.kind === 'incident' && b.v.what !== undefined && isLateCallReport({ what: b.v.what })));
  return { seen, calls, moves, stops, faults, books, unverified };
}

/** One firing of the loss stop, dated by its earliest record. */
interface Stop extends Timed<string> {
  cited: Relied[];
  // Where the money moved first: the stop's call alone, at its own later time. It can stand as the record
  // of a stop that fired inside the window when the call landed inside the window too.
  onCall?: Timed<string> & { cited: Relied[] };
}

type Records = ReturnType<typeof readHistory>;

/**
 * Full clean cycles inside [from, to], counted per venue, in the order promised: a LEAVE said inside the
 * window, then its full exit, then a RE-ENTER said after that exit, then its entry.
 */
function cleanCycles(records: Records, from: bigint, to: bigint, venueId?: string): { exit: Move; entry: Move }[] {
  const out = new Map<string, Move>(); // venues with a clean exit waiting for its re-entry
  const cycles: { exit: Move; entry: Move }[] = [];
  for (const move of records.moves) {
    const r = move.v;
    if ((r.action !== 'exit' && r.action !== 'enter') || (venueId !== undefined && r.venueId !== venueId)) continue;
    if (move.t < from || move.t > to) continue;
    const said = move.reading === 'in-time' ? move.call : undefined;
    if (r.action === 'exit') {
      // A late or partial exit, or one whose LEAVE was said before the window, does not start a clean cycle.
      if (said && said.v.call.word === 'LEAVE' && said.t >= from) out.set(r.venueId, move);
      else out.delete(r.venueId);
    } else {
      const exit = out.get(r.venueId);
      if (exit === undefined) continue;
      out.delete(r.venueId);
      // The RE-ENTER must have been said after the exit it follows.
      if (said && said.v.call.word === 'RE-ENTER' && said.t > exit.t) cycles.push({ exit, entry: move });
    }
  }
  return cycles;
}

interface Chain {
  state: 'whole' | 'waiting' | 'hole';
  why: string; // for a hole, where it is; for waiting, what is waited for
  used: Book[]; // the records that make up the run, oldest first
  base?: Book; // the last record at or before the start, when one was asked for
}

/**
 * The run of books records from `from` towards `to`, with no two more than BOOKS_EVERY_MINUTES apart.
 * It is whole once a record at or after `to` is reached. It has a hole when two records are too far
 * apart, or when the record was read past the time the next one was due and none came. Otherwise the
 * next record is simply not due yet. With `withBase`, the run starts from the last record at or before
 * `from`, which must exist.
 */
function booksRun(records: Records, from: bigint, to: bigint, withBase: boolean): Chain {
  const used: Book[] = [];
  const uncounted = records.unverified === 0 ? '' : ` (${records.unverified} books ${records.unverified === 1 ? 'record was' : 'records were'} passed without a message on the books topic and not counted)`;
  let last = from;
  let lastName = `the request came into force at ${iso(from)}`;
  let base: Book | undefined;
  if (withBase) {
    base = [...records.books].reverse().find((b) => b.t <= from);
    if (!base) return { state: 'hole', why: `no books record on the books topic shows what the book was worth when the request came into force${uncounted}`, used };
    used.push(base);
    last = base.t;
    lastName = `the books record of ${base.v.ref!.consensusAt}`;
  }
  const whole = (): Chain => ({ state: 'whole', why: '', used, ...(base ? { base } : {}) });
  if (last >= to) return whole();
  const rest = base ? records.books.slice(records.books.indexOf(base) + 1) : records.books.filter((b) => b.t >= from);
  for (const book of rest) {
    if (book.t - last > BOOKS_GAP) {
      return { state: 'hole', why: `the books have a hole: more than ${BOOKS_EVERY_MINUTES} minutes lie between ${lastName} and the next books record, at ${book.v.ref!.consensusAt}${uncounted}`, used, ...(base ? { base } : {}) };
    }
    used.push(book);
    last = book.t;
    lastName = `the books record of ${book.v.ref!.consensusAt}`;
    if (last >= to) return whole();
  }
  if (records.seen >= last + BOOKS_GAP) {
    return { state: 'hole', why: `the books have a hole: no books record in the ${BOOKS_EVERY_MINUTES} minutes after ${lastName}${uncounted}`, used, ...(base ? { base } : {}) };
  }
  return { state: 'waiting', why: `the next books record is due by ${iso(last + BOOKS_GAP)}`, used, ...(base ? { base } : {}) };
}

/** True when the lines of the books records, laid end to end, cover every moment from `from` to `to`. */
function linesCover(records: Records, from: bigint, to: bigint): boolean {
  const spans = records.books.filter((b) => b.from !== undefined).sort((a, b) => (a.from! < b.from! ? -1 : a.from! > b.from! ? 1 : 0));
  let reach: bigint | undefined;
  for (const span of spans) {
    if (reach === undefined) {
      if (span.from! > from) return false;
      if (span.reach >= from) reach = span.reach;
    } else if (span.from! <= reach) {
      if (span.reach > reach) reach = span.reach;
    } else {
      break;
    }
    if (reach !== undefined && reach >= to) return true;
  }
  return reach !== undefined && reach >= to;
}

interface Line extends Timed<BooksLine> {
  book: Book; // the first record that carries it
}

/** Every book line of one kind dated inside [from, to], oldest first, each counted once however many records repeat it. */
function linesOf(records: Records, side: string, source: string, from: bigint, to: bigint): Line[] {
  const seen = new Set<string>();
  const lines: Line[] = [];
  for (const book of records.books) {
    for (const line of book.lines) {
      if (line.v.side !== side || line.v.source !== source || line.t < from || line.t > to) continue;
      const key = [line.v.txId ?? '', line.v.token, line.v.at, String(line.v.amount), String(line.v.usd)].join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push({ ...line, book });
    }
  }
  return lines.sort(byTime);
}

/** The records behind a sum of book lines: each snapshot that carries some, and each line that has a link of its own. */
function citeLines(lines: Line[], what: string): Relied[] {
  const cited: Relied[] = [];
  for (const book of new Set(lines.map((line) => line.book))) {
    const mine = lines.filter((line) => line.book === book);
    const sum = mine.reduce((total, line) => total + microUsd(line.v.usd, 'a book line'), 0n);
    cited.push(citeBooks(book, `the books snapshot covering ${book.v.periodStart} to ${book.v.at}, its hash on the books topic: ${mine.length} ${what} ${mine.length === 1 ? 'line' : 'lines'}, ${dollars(sum)}`));
  }
  for (const line of lines) {
    if (!isLink(line.v.url)) continue;
    cited.push({ record: 'book-line', at: line.v.at, t: line.t, what: `a ${what} line of ${dollars(microUsd(line.v.usd, 'a book line'))}`, ...(line.v.txId === undefined ? {} : { txId: line.v.txId }), link: { url: line.v.url } });
  }
  return cited;
}

const citeRun = (run: Chain): Relied[] => run.used.map((b) => citeBooks(b, `a books record on the books topic, the book at ${dollars(microUsd(b.v.capital.nowUsd, 'the book value'))}`));

/**
 * The references of an answer: each record once, oldest first, saying everything the check took from it;
 * and apart from them the records that cannot be opened.
 */
function references(relied: Relied[]): { references: PromiseReference[]; unopened: string[] } {
  const byKey = new Map<string, PromiseReference & { t: bigint }>();
  const unopened: string[] = [];
  for (const r of relied) {
    if (!r.link) {
      if (!unopened.includes(r.what)) unopened.push(r.what);
      continue;
    }
    const key = [r.record, r.at, r.link.topicId ?? '', r.link.sequenceNumber ?? '', r.link.url ?? '', r.txId ?? ''].join('|');
    const known = byKey.get(key);
    if (!known) byKey.set(key, { record: r.record, at: r.at, what: r.what, ...r.link, ...(r.txId === undefined ? {} : { txId: r.txId }), t: r.t });
    else if (!known.what.split('; ').includes(r.what)) known.what = `${known.what}; ${r.what}`;
  }
  const out = [...byKey.values()].sort((x, y) => (x.t < y.t ? -1 : x.t > y.t ? 1 : 0));
  return { references: out.map(({ t: _t, ...reference }) => reference), unopened };
}

/**
 * Checks the promise in `text` against the public record in `history`.
 *
 * - broken: a record dated inside the promise's window, and no later than `history.readThrough`, shows the
 *   breach, and the record is whole up to that point; or the window closed, the record is whole to the
 *   end, and what was promised did not happen.
 * - kept: the record is whole to the end and shows the promise held. Never earlier, even for a promise
 *   whose target is already met.
 * - pending: everything else. `needsArbitrator` is set when waiting will not help: the text is not a
 *   promise this module can read (free text, another format, words that do not match the head), a record
 *   the answer needs is missing for good, or a record behind the answer was passed without a link anyone
 *   can open. Such a promise is for the arbitrator; it is never counted as kept or broken.
 *
 * PROMISE_COVERAGE says what "whole" means for each kind. `references` lists the records the answer
 * rests on.
 *
 * Throws if a time or a dollar figure in the history cannot be read: a record that cannot be dated or
 * valued must not pass as clean.
 */
export function checkPromise(text: string, history: PromiseHistory): PromiseCheck {
  const parsed = read(text);
  if (!parsed.ok) return { state: 'pending', why: `${parsed.why}; a person has to judge it`, needsArbitrator: true, references: [] };
  const promise = parsed.promise;
  const rule: Coverage = PROMISE_COVERAGE[promise.kind];
  const records = readHistory(history);

  const answer = (state: PromiseState, why: string, relied: Relied[], needsArbitrator: boolean): PromiseCheck => {
    const { references: list, unopened } = references(relied);
    if (state !== 'pending' && unopened.length > 0) {
      // "Kept" and "broken" are only said on records anyone can open.
      const which = unopened.length === 1 ? `one record behind that (${unopened[0]}) was` : `${unopened.length} records behind that (the first: ${unopened[0]}) were`;
      const held = `the record reads as ${state} (${why}), but ${which} passed without a link anyone can open; a person has to judge it`;
      return { state: 'pending', why: held, needsArbitrator: true, promise, needs: rule.needs, references: list };
    }
    return { state, why, needsArbitrator, promise, needs: rule.needs, references: list };
  };
  const kept = (why: string, relied: Relied[] = []): PromiseCheck => answer('kept', why, relied, false);
  const broken = (why: string, relied: Relied[] = []): PromiseCheck => answer('broken', why, relied, false);
  const wait = (why: string, relied: Relied[] = []): PromiseCheck => answer('pending', why, relied, false);
  const ask = (why: string, relied: Relied[] = []): PromiseCheck => answer('pending', `${why}; a person has to judge it`, relied, true);

  if (history.startAt === undefined) return wait('the request is not in force yet');
  const start = toNanos(history.startAt);
  const end = nanosAfterHours(history.startAt, promise.withinHours);
  const { seen } = records;
  if (seen < start) return wait('the record has not been read up to the moment the request came into force');
  const closed = seen >= end; // the record reaches the deadline
  const upTo = closed ? end : seen;
  const within = (t: bigint): boolean => t >= start && t <= upTo;
  const open = 'the window is still open';
  // The answer at the close: for most kinds the record is read a while past the deadline first.
  const finalAt = rule.settles ? end + SETTLE : end;
  const final = seen >= finalAt;
  const settling = `the window closed at ${iso(end)}; the answer is final once the record has been read through ${iso(finalAt)}`;
  const notYet = (): PromiseCheck => wait(closed ? settling : open);

  // Money moves inside the window, by how each stands to its call.
  const moves = records.moves.filter((m) => within(m.t));
  const early = moves.find((m) => m.reading === 'early');
  const unreported = moves.find((m) => m.reading === 'unreported');
  const waiting = moves.find((m) => m.reading === 'waiting');
  const uncalled = moves.find((m) => m.reading === 'reported-uncalled');
  const earlyWhy = (m: Move): string => `money moved in ${m.v.venueId} at ${m.v.consensusAt} (${m.v.action}) with no call for it on the log first`;
  const lateWhy = (m: Move): string =>
    m.call
      ? `the ${m.v.action} in ${m.v.venueId} at ${m.v.consensusAt} went ahead of its call #${m.v.callSeq}, which reached the log at ${m.call.v.ref.consensusAt}, and no late-call report for that call is on the record: a late call`
      : `money left ${m.v.venueId} at ${m.v.consensusAt} (${m.v.action}) under call #${m.v.callSeq}, and neither that call nor a late-call report for it is on the record`;
  const waitingWhy = (m: Move): string =>
    `the ${m.v.action} in ${m.v.venueId} at ${m.v.consensusAt} went ahead of its call #${m.v.callSeq}; ` +
    `${m.call ? 'the late-call report for it is' : m.report ? 'the call itself is' : 'the call and the late-call report for it are'} not on the record yet, and waited for until ${iso(m.judgedAt)}`;
  const uncalledWhy = (m: Move): string =>
    `the agent reported that call #${m.v.callSeq} for ${m.v.venueId} was late, and money left there at ${m.v.consensusAt}, but the call itself never reached the log, so the record does not show what was called`;
  /** What the moves have to say to a promise that no money moves before its call. */
  const movesAnswer = (): PromiseCheck | undefined => {
    if (early) return broken(earlyWhy(early), citeMove(early));
    if (unreported) return broken(lateWhy(unreported), citeMove(unreported));
    if (waiting) return wait(waitingWhy(waiting), citeMove(waiting));
    if (uncalled) return ask(uncalledWhy(uncalled), citeMove(uncalled));
    return undefined;
  };
  // A stop counts when its earliest record is inside the window. Where the receipt that dates it cannot be
  // opened and its call landed inside the window as well, the call alone is the record.
  const fired = records.stops.find((s) => within(s.t));
  const stop = fired === undefined || fired.onCall === undefined || !within(fired.onCall.t) || fired.cited.every((c) => c.link !== undefined) ? fired : fired.onCall;

  switch (promise.kind) {
    case 'no-loss-stop': {
      if (stop) return broken(`the loss stop fired at ${stop.v}`, stop.cited);
      if (!final) return notYet();
      // Money that left under a call nobody can read may have been the stop.
      const unknown = moves.find((m) => leavesVenue(m.v.action) && m.call === undefined && m.reading !== 'early');
      if (unknown?.reading === 'waiting') return wait(waitingWhy(unknown), citeMove(unknown));
      if (unknown) {
        return ask(`money left ${unknown.v.venueId} at ${unknown.v.consensusAt} under call #${unknown.v.callSeq}, which is not on the log, so the record does not show whether the loss stop fired`, citeMove(unknown));
      }
      return kept(`${promise.withinHours} hours passed and the loss stop did not fire`);
    }

    case 'clean-hours': {
      if (stop) return broken(`the loss stop fired at ${stop.v}`, stop.cited);
      const fault = records.faults.find((f) => within(f.t));
      if (fault) return broken(`${fault.v.kind} at ${fault.v.at}`, [citeBlemish(fault, fault.v.kind === 'incident' ? "the agent's own incident report" : `a record of a ${fault.v.kind.replaceAll('-', ' ')}`)]);
      const moved = movesAnswer();
      if (moved) return moved;
      if (!final) return notYet();
      const unread = CLEAN_RECORD_KINDS.filter((kind) => !(history.blemishesRead ?? []).includes(kind));
      if (unread.length > 0) {
        return ask(`nothing on the record passed in breaks the promise, but it does not say that these were looked for: ${unread.map((kind) => kind.replaceAll('-', ' ')).join(', ')}`, moves.flatMap(citeMove));
      }
      return kept(`${promise.withinHours} hours passed with nothing on the record`, moves.flatMap(citeMove));
    }

    case 'no-late-calls': {
      const moved = movesAnswer();
      if (moved) return moved;
      if (!final) return notYet();
      return kept('the window closed with no money moved before its call', moves.flatMap(citeMove));
    }

    case 'clean-exit-reentry': {
      const done = cleanCycles(records, start, upTo, promise.venueId);
      const cited = done.flatMap((cycle) => [...citeMove(cycle.exit), ...citeMove(cycle.entry)]);
      const progress = `${done.length} of ${promise.count} clean exit and re-entry cycles on the record`;
      if (!final) return wait(`${progress}; ${closed ? settling : open}`, cited);
      return done.length >= promise.count ? kept(progress, cited) : broken(`the window closed with ${progress}`, cited);
    }

    case 'drawdown-under-pct': {
      // "Its value at that moment" is the last books record at or before the request came into force.
      const run = booksRun(records, start, end, true);
      const base = run.base;
      if (!base) return ask(run.why);
      const baseMicro = microUsd(base.v.capital.nowUsd, `the book value at ${base.v.at}`);
      if (baseMicro <= 0n) return ask(`the books record of ${base.v.ref!.consensusAt} shows no value for the book when the request came into force`, citeRun(run));
      const pctSteps = BigInt(Math.round(promise.pct * Number(PCT_STEPS)));
      const low = (b: Book): boolean => microUsd(b.v.capital.nowUsd, `the book value at ${b.v.at}`) * 100n * PCT_STEPS <= baseMicro * (100n * PCT_STEPS - pctSteps);
      // Only the unbroken run is read: a record beyond a hole is not judged by code.
      const fell = run.used.find((b) => b.t > start && b.t <= upTo && low(b));
      if (fell) {
        const upToFall = { ...run, used: run.used.slice(0, run.used.indexOf(fell) + 1) };
        return broken(
          `the books at ${fell.v.ref!.consensusAt} show the book at ${dollars(microUsd(fell.v.capital.nowUsd, 'the book value'))}, ` +
            `${promise.pct}% or more below the ${dollars(baseMicro)} it was worth at ${base.v.ref!.consensusAt}`,
          citeRun(upToFall),
        );
      }
      if (run.state === 'hole') {
        const beyond = records.books.find((b) => b.t > start && b.t <= upTo && !run.used.includes(b) && low(b));
        return ask(run.why + (beyond ? `; a later record, at ${beyond.v.ref!.consensusAt}, shows the book ${promise.pct}% or more below its value at the start` : ''), [...citeRun(run), ...(beyond ? citeRun({ ...run, used: [beyond] }) : [])]);
      }
      if (run.state === 'waiting') return wait(closed ? `no books record at or after the deadline has been read yet; ${run.why}` : open, citeRun(run));
      return kept(`books records no more than ${BOOKS_EVERY_MINUTES} minutes apart run from the start to the deadline, and none shows the book ${promise.pct}% or more below ${dollars(baseMicro)}`, citeRun(run));
    }

    case 'fees-at-least-usd': {
      const target = microUsd(promise.usd, 'the promised fees');
      const lines = linesOf(records, 'revenue', 'pool-fees', start, upTo);
      const earned = lines.reduce((sum, line) => sum + microUsd(line.v.usd, 'a fee line'), 0n);
      const progress = `${dollars(earned)} of ${dollars(target)} in pool fees on the books`;
      const met = earned >= target;
      // Fees already on the books cannot be taken back, so "kept" is read at the deadline. A shortfall is
      // only final once the books have had time to take in a fee that was booked after its transaction.
      const through = met ? end : finalAt;
      const run = booksRun(records, start, through, false);
      const cited = [...citeRun(run), ...citeLines(lines, 'pool-fee')];
      if (run.state === 'hole') return ask(`${progress}, but ${run.why}`, cited);
      if (!closed) return wait(`${progress}${met ? ' already' : ''}; ${open}`, cited);
      if (run.state === 'waiting') return wait(`${progress}; the window closed at ${iso(end)}, and the books have to run on to ${iso(through)} before the answer is final (${run.why})`, cited);
      if (!linesCover(records, start, through)) return ask(`${progress}, but the books lines passed in do not cover every moment from the start to ${iso(through)}`, cited);
      return met ? kept(progress, cited) : broken(`the window closed with ${progress}`, cited);
    }

    case 'data-spend-at-most-usd-per-day': {
      const limit = microUsd(promise.usd, 'the promised limit');
      const lines = linesOf(records, 'cost', 'data-purchase', start, upTo);
      // The purchase that takes a UTC day over the amount, if there is one: the earliest such.
      const perDay = new Map<bigint, bigint>();
      const tip = lines.find((line) => {
        const day = line.t / NANOS_PER_DAY;
        const spent = (perDay.get(day) ?? 0n) + microUsd(line.v.usd, 'a data purchase line');
        perDay.set(day, spent);
        return spent > limit;
      });
      if (tip) {
        const day = tip.t / NANOS_PER_DAY;
        const ofDay = lines.filter((line) => line.t / NANOS_PER_DAY === day);
        const spent = ofDay.reduce((sum, line) => sum + microUsd(line.v.usd, 'a data purchase line'), 0n);
        const shown = `${dollars(spent)} was spent on paid data on ${new Date(Number(day) * 86_400_000).toISOString().slice(0, 10)} (UTC), over the promised ${dollars(limit)}`;
        const run = booksRun(records, start, tip.t, false);
        const cited = [...citeRun(run), ...citeLines(ofDay, 'paid-data')];
        if (run.state === 'hole') return ask(`the books show that ${shown}, but ${run.why}`, cited);
        if (run.state === 'waiting') return wait(`the books show that ${shown}; ${run.why}`, cited);
        if (!linesCover(records, start, tip.t)) return ask(`the books show that ${shown}, but the books lines passed in do not cover every moment from the start to that purchase`, cited);
        return broken(shown, cited);
      }
      const run = booksRun(records, start, finalAt, false);
      const cited = [...citeRun(run), ...citeLines(lines, 'paid-data')];
      if (run.state === 'hole') return ask(run.why, cited);
      if (!closed) return wait(open, cited);
      if (run.state === 'waiting') return wait(`the window closed at ${iso(end)}, and the books have to run on to ${iso(finalAt)} before the answer is final (${run.why})`, cited);
      if (!linesCover(records, start, finalAt)) return ask(`the books lines passed in do not cover every moment from the start to ${iso(finalAt)}`, cited);
      return kept(`no UTC day in the window shows more than ${dollars(limit)} spent on paid data`, cited);
    }
  }
}
