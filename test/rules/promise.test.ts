import { describe, expect, it } from 'vitest';
import { SAMPLE_CASE } from '../../src/court/fixture.js';
import { FIELD_LIMITS, isPlainText } from '../../src/court/template.js';
import { logSlowRule } from '../../src/rules/plain.js';
import {
  BOOKS_EVERY_MINUTES,
  checkPromise,
  incidentBlemish,
  LATE_REPORT_WAIT_MINUTES,
  parsePromise,
  PROMISE_COVERAGE,
  PROMISE_KINDS,
  PROMISE_MAX_CHARS,
  PromiseError,
  promiseWords,
  renderPromise,
  SETTLE_MINUTES,
  type Blemish,
  type BooksRecord,
  type LeashPromise,
  type PromiseHistory,
  type ReceiptRecord,
} from '../../src/rules/promise.js';
import type { BookEntry, Decision } from '../../src/types.js';
import { POOL, published, RECORD, STABLE } from './fixtures.js';

// Every request in these tests came into force at 10:00 on 4 December.
const START = '2026-12-04T10:00:00Z';
const at = (hhmm: string, day = '04'): string => `2026-12-${day}T${hhmm}:00Z`;

// Unless a test says otherwise, the record was read in full up to 12:00, and every kind of blemish was looked for.
function history(change: Partial<PromiseHistory> = {}): PromiseHistory {
  return { readThrough: at('12:00'), startAt: START, calls: [], receipts: [], blemishes: [], blemishesRead: ['incident', 'guilty-ruling', 'costly-false-alarm', 'loss-stop'], books: [], ...change };
}

// Every record in these tests can be opened: a receipt by its transaction, a blemish by its link.
const receipt = (callSeq: number, action: ReceiptRecord['action'], consensusAt: string, venueId = POOL): ReceiptRecord => ({
  callSeq,
  action,
  venueId,
  consensusAt,
  txId: `0.0.7@${consensusAt}`,
  url: `https://hashscan.io/testnet/transaction/${callSeq}-${action}-${consensusAt}`,
});
const blemish = (when: string, kind: Blemish['kind'], what?: string): Blemish => ({ at: when, kind, url: `https://hashscan.io/testnet/topic/0.0.1/message/${kind}-${when}`, ...(what === undefined ? {} : { what }) });

// One of each kind, with a six-hour window unless the kind says otherwise.
const EVERY: LeashPromise[] = [
  { kind: 'no-loss-stop', withinHours: 24 },
  { kind: 'drawdown-under-pct', pct: 4.5, withinHours: 72 },
  { kind: 'fees-at-least-usd', usd: 12.5, withinHours: 168 },
  { kind: 'data-spend-at-most-usd-per-day', usd: 3, withinHours: 24 },
  { kind: 'clean-hours', withinHours: 2 },
  { kind: 'clean-exit-reentry', count: 1, withinHours: 6 },
  { kind: 'clean-exit-reentry', count: 2, venueId: 'hedera:saucerswap-v2:USDC[hts]-HBAR-1500', withinHours: 6 },
  { kind: 'no-late-calls', withinHours: 6 },
];

const state = (p: LeashPromise, h: PromiseHistory): string => checkPromise(renderPromise(p), h).state;

describe('the promise line', () => {
  it('is a coded head, then the same promise in plain words', () => {
    expect(EVERY.map(renderPromise)).toEqual([
      'promise/v1 kind=no-loss-stop within-hours=24 | For 24 hours after this request comes into force, my loss stop will not fire.',
      'promise/v1 kind=drawdown-under-pct within-hours=72 pct=4.5 | For 72 hours after this request comes into force, my book will not fall 4.5% or more below its value at that moment.',
      'promise/v1 kind=fees-at-least-usd within-hours=168 usd=12.5 | Within 168 hours of this request coming into force, I will have earned at least $12.5 in fees.',
      'promise/v1 kind=data-spend-at-most-usd-per-day within-hours=24 usd=3 | For 24 hours after this request comes into force, I will spend no more than $3 on paid data in any one UTC day.',
      'promise/v1 kind=clean-hours within-hours=2 | For 2 hours after this request comes into force, my record will stay clean: no loss stop, no guilty ruling, no costly false alarm, no incident report other than a late call for an exit, and no money moved before its call was on the public log other than an exit that was due and did not wait for a slow log.',
      'promise/v1 kind=clean-exit-reentry within-hours=6 count=1 | Within 6 hours of this request coming into force, I will complete 1 clean exit and re-entry cycle: a LEAVE on the public log, then the full exit, then a RE-ENTER on the log, then the entry, each call public before its money moved.',
      'promise/v1 kind=clean-exit-reentry within-hours=6 count=2 venue=hedera:saucerswap-v2:USDC[hts]-HBAR-1500 | Within 6 hours of this request coming into force, I will complete 2 clean exit and re-entry cycles in hedera:saucerswap-v2:USDC[hts]-HBAR-1500: a LEAVE on the public log, then the full exit, then a RE-ENTER on the log, then the entry, each call public before its money moved.',
      'promise/v1 kind=no-late-calls within-hours=6 | For 6 hours after this request comes into force, no money of mine will move before its call is on the public log, other than an exit that was due and did not wait for a slow log.',
    ]);
  });

  it('covers every kind, and reads each one back exactly as it was written', () => {
    expect(new Set(EVERY.map((p) => p.kind))).toEqual(new Set(PROMISE_KINDS));
    expect(PROMISE_KINDS).toHaveLength(7);
    for (const p of EVERY) {
      const line = renderPromise(p);
      expect(parsePromise(line)).toEqual(p);
      expect(line.endsWith(` | ${promiseWords(p)}`)).toBe(true);
    }
    const half: LeashPromise = { kind: 'no-loss-stop', withinHours: 0.5 };
    expect(parsePromise(renderPromise(half))).toEqual(half);
  });

  it('is one line a court case page can print: plain ASCII, at most 1024 characters, none of " \\ { }', () => {
    expect(PROMISE_MAX_CHARS).toBe(FIELD_LIMITS.promise);
    const longest: LeashPromise = { kind: 'clean-exit-reentry', count: 1000, venueId: 'v'.repeat(200), withinHours: 2159.999999 };
    for (const p of [...EVERY, longest]) {
      const line = renderPromise(p);
      expect(line.length).toBeLessThanOrEqual(1024);
      expect(isPlainText(line, true)).toBe(true);
      expect(line).not.toMatch(/["\\{}\n\r\t]/);
      expect(line).toMatch(/^[\x20-\x7e]+$/);
    }
  });

  it('refuses to write a number that would not read back the same', () => {
    const bad: LeashPromise[] = [
      { kind: 'no-loss-stop', withinHours: 0 },
      { kind: 'no-loss-stop', withinHours: -5 },
      { kind: 'no-loss-stop', withinHours: Number.NaN },
      { kind: 'no-loss-stop', withinHours: 0.0000004 }, // would be written with an exponent
      { kind: 'no-loss-stop', withinHours: 0.1 + 0.2 }, // needs more than six decimals
      { kind: 'no-loss-stop', withinHours: 0.0001 }, // rounds to no whole second
      { kind: 'no-loss-stop', withinHours: 24 * 90 + 1 },
      { kind: 'drawdown-under-pct', pct: 0, withinHours: 72 },
      { kind: 'drawdown-under-pct', pct: 100.5, withinHours: 72 },
      { kind: 'fees-at-least-usd', usd: 0.0000001, withinHours: 24 },
      { kind: 'fees-at-least-usd', usd: 1e21, withinHours: 24 },
      { kind: 'data-spend-at-most-usd-per-day', usd: Number.POSITIVE_INFINITY, withinHours: 24 },
      { kind: 'clean-exit-reentry', count: 0, withinHours: 6 },
      { kind: 'clean-exit-reentry', count: 1.5, withinHours: 6 },
    ];
    for (const p of bad) expect(() => renderPromise(p)).toThrow(PromiseError);
  });

  it('refuses a venue id the line could not carry, and a kind it does not know', () => {
    for (const venueId of ['', 'two words', 'quote"d', 'back\\slash', 'curly{', 'curly}', 'caf\u00e9', 'line\nbreak', 'v'.repeat(201)]) {
      expect(() => renderPromise({ kind: 'clean-exit-reentry', count: 1, venueId, withinHours: 6 })).toThrow(PromiseError);
    }
    expect(() => renderPromise({ kind: 'be-careful', withinHours: 10 } as unknown as LeashPromise)).toThrow(PromiseError);
    expect(() => renderPromise(null as unknown as LeashPromise)).toThrow(PromiseError);
  });

  it('does not read back anything that is not exactly a line it writes', () => {
    const honest = renderPromise({ kind: 'drawdown-under-pct', pct: 4, withinHours: 72 });
    const head = honest.split(' | ')[0]!;
    const notPromises = [
      'I will be careful.',
      '',
      SAMPLE_CASE.promise, // free text, as a challenger might quote it
      head, // a head and no words
      `${head} | I promise nothing at all.`,
      honest.replace('will not fall 4%', 'will not fall 40%'), // the words say more than the head
      honest.replace('pct=4', 'pct=40'), // the head says more than the words
      honest.replace('within-hours=72', 'within-hours=072'),
      honest.replace(' pct=4', ' pct=4 extra=1'),
      honest.replace(' pct=4', ' pct=4 pct=4'),
      honest.replace(' pct=4', ''),
      honest.replace('kind=drawdown-under-pct', 'kind=trust-me'),
      honest.replace('promise/v1', 'promise/v2'),
      `${honest} `,
      `${honest}\n`,
      ` ${honest}`,
      honest.replace(' | ', '  |  '),
      JSON.stringify({ format: 'stakeout-promise/1', withinHours: 24, terms: [{ kind: 'no-late-calls' }] }),
      'promise/v1 kind=no-loss-stop within-hours=-5 | For -5 hours after this request comes into force, my loss stop will not fire.',
      `${honest}${' '.repeat(1100)}`,
    ];
    expect(parsePromise(honest)).not.toBeNull();
    for (const text of notPromises) expect(parsePromise(text)).toBeNull();
    expect(parsePromise(42 as unknown as string)).toBeNull();
  });
});

describe('a promise code cannot read', () => {
  it('is pending and flagged for the arbitrator, never kept, however long ago its window would have closed', () => {
    const longAfter = history({ readThrough: at('23:00', '30') });
    const honest = renderPromise({ kind: 'no-loss-stop', withinHours: 1 });
    for (const text of [SAMPLE_CASE.promise, 'I will be good', '', honest.replace('will not fire', 'will not fire much'), `${honest} `]) {
      const check = checkPromise(text, longAfter);
      expect(check).toMatchObject({ state: 'pending', needsArbitrator: true });
      expect(check.promise).toBeUndefined();
      expect(check.why).toContain('a person has to judge it');
    }
    // The same record, with a line the module can read, is settled by code.
    expect(checkPromise(honest, longAfter)).toMatchObject({ state: 'kept', needsArbitrator: false, promise: { kind: 'no-loss-stop', withinHours: 1 } });
  });
});

// ---------- shared records ----------

/** One message on the books topic, published at `when`, with the book's value then and, when lines are given, the lines since `periodStart`. */
let booksSeq = 0;
function books(when: string, nowUsd: number, entries?: BookEntry[], periodStart = '2026-12-04T09:00:00Z'): BooksRecord {
  const sequenceNumber = ++booksSeq;
  const ref = { topicId: '0.0.2', sequenceNumber, consensusAt: when, url: `https://hashscan.io/testnet/topic/0.0.2/message/${sequenceNumber}` };
  return entries === undefined ? { at: when, capital: { nowUsd }, ref } : { at: when, capital: { nowUsd }, periodStart, entries, ref };
}
const fee = (when: string, usd: number, tx: string): BookEntry => ({ side: 'revenue', source: 'pool-fees', at: when, usd, token: 'USDC', amount: BigInt(Math.round(usd * 1e6)), txId: tx });

/** The books published on the hour for `hours` hours from 09:00 on the 4th, each a whole snapshot since then. */
function hourlyBooks(hours: number, lines: BookEntry[] = []): BooksRecord[] {
  const first = Date.parse('2026-12-04T09:00:00Z');
  return Array.from({ length: hours + 1 }, (_, i) => {
    const when = new Date(first + i * 3_600_000).toISOString();
    return books(when, 500, lines.filter((line) => Date.parse(line.at) <= Date.parse(when)));
  });
}

const hoursAfterStart = (hours: number, lessMs = 0): string => new Date(Date.parse(START) + hours * 3_600_000 - lessMs).toISOString();

describe('what every kind has in common', () => {
  it('is pending until the request is in force, and rests on no record', () => {
    for (const p of EVERY) {
      const check = checkPromise(renderPromise(p), history({ startAt: undefined }));
      expect(check).toMatchObject({ state: 'pending', needsArbitrator: false, references: [] });
    }
  });

  it('is pending while the record has not been read up to the start', () => {
    for (const p of EVERY) {
      expect(checkPromise(renderPromise(p), history({ readThrough: at('09:59'), books: hourlyBooks(2) }))).toMatchObject({ state: 'pending', needsArbitrator: false });
    }
  });

  it('is never kept before the record has been read through the deadline, nor before the hour after it where later records can still change the answer', () => {
    // A record that keeps every kind once it is whole: books on the hour with a fee already earned, and
    // clean cycles in each venue.
    const venue = 'hedera:saucerswap-v2:USDC[hts]-HBAR-1500';
    const allBooks = hourlyBooks(172, [fee(at('10:30'), 20, 'a')]);
    const full = (readThrough: string): PromiseHistory =>
      history({
        readThrough,
        calls: [
          published(5, 'LEAVE', at('10:10')),
          published(6, 'RE-ENTER', at('10:20')),
          published(7, 'LEAVE', at('10:10'), { venueId: venue }),
          published(8, 'RE-ENTER', at('10:20'), { venueId: venue }),
          published(9, 'LEAVE', at('10:30'), { venueId: venue }),
          published(10, 'RE-ENTER', at('10:40'), { venueId: venue }),
        ],
        receipts: [
          receipt(5, 'exit', at('10:11')),
          receipt(6, 'enter', at('10:21')),
          receipt(7, 'exit', at('10:11'), venue),
          receipt(8, 'enter', at('10:21'), venue),
          receipt(9, 'exit', at('10:31'), venue),
          receipt(10, 'enter', at('10:41'), venue),
        ],
        books: allBooks,
      });
    for (const p of EVERY) {
      const line = renderPromise(p);
      expect(checkPromise(line, full(hoursAfterStart(p.withinHours, 1000)))).toMatchObject({ state: 'pending', needsArbitrator: false });
      // The kinds read from the agent's log wait an hour past the deadline: a receipt reaches the log after its money moved.
      if (!['drawdown-under-pct', 'fees-at-least-usd'].includes(p.kind)) {
        const atDeadline = checkPromise(line, full(hoursAfterStart(p.withinHours)));
        expect(atDeadline).toMatchObject({ state: 'pending', needsArbitrator: false });
        expect(checkPromise(line, full(hoursAfterStart(p.withinHours + 1, 1000)))).toMatchObject({ state: 'pending', needsArbitrator: false });
      }
      expect(PROMISE_COVERAGE[p.kind].settles).toBe(p.kind !== 'drawdown-under-pct');
      expect(checkPromise(line, full(hoursAfterStart(p.withinHours + 1)))).toMatchObject({ state: 'kept', needsArbitrator: false });
      expect(checkPromise(line, full(at('23:00', '30')))).toMatchObject({ state: 'kept', needsArbitrator: false });
    }
  });

  it('throws on a time it cannot read rather than letting it pass as clean', () => {
    const line = renderPromise({ kind: 'clean-hours', withinHours: 2 });
    expect(() => checkPromise(line, history({ readThrough: 'all of it' }))).toThrow();
    expect(() => checkPromise(line, history({ startAt: '10 o clock' }))).toThrow();
    expect(() => checkPromise(line, history({ blemishes: [blemish('soon', 'incident')] }))).toThrow();
    expect(() => checkPromise(line, history({ calls: [published(1, 'STAY', 'bad')] }))).toThrow();
    expect(() => checkPromise(line, history({ receipts: [receipt(1, 'exit', 'bad')] }))).toThrow();
    expect(() => checkPromise(line, history({ receipts: [{ ...receipt(1, 'exit', at('11:00')), ref: { topicId: '0.0.1', sequenceNumber: 3, consensusAt: 'later', url: 'https://hashscan.io/x' } }] }))).toThrow();
    expect(() => checkPromise(line, history({ books: [books('yesterday', 500)] }))).toThrow();
    expect(() => checkPromise(line, history({ books: [{ at: 'yesterday', capital: { nowUsd: 500 } }] }))).toThrow();
    expect(() => checkPromise(line, history({ books: [{ ...books(at('11:00'), 500), ref: { topicId: '0.0.2', sequenceNumber: 3, consensusAt: 'later', url: 'https://hashscan.io/x' } }] }))).toThrow();
  });

  it('states for every kind, in plain words, which records it needs, and returns that with the answer', () => {
    expect(Object.keys(PROMISE_COVERAGE).sort()).toEqual([...PROMISE_KINDS].sort());
    for (const p of EVERY) {
      const needs = PROMISE_COVERAGE[p.kind].needs;
      expect(needs.length).toBeGreaterThan(40);
      expect(needs).toMatch(/^[\x20-\x7e]+$/);
      expect(checkPromise(renderPromise(p), history()).needs).toBe(needs);
    }
    expect(PROMISE_COVERAGE['drawdown-under-pct'].needs).toContain(`${BOOKS_EVERY_MINUTES} minutes`);
    expect(PROMISE_COVERAGE['no-late-calls'].needs).toContain('late-call report');
    expect([BOOKS_EVERY_MINUTES, SETTLE_MINUTES, LATE_REPORT_WAIT_MINUTES]).toEqual([60, 60, 60]);
  });
});

describe('no loss stop', () => {
  // The window runs from 10:00 to 12:00. The answer at the close is final at 13:00.
  const p: LeashPromise = { kind: 'no-loss-stop', withinHours: 2 };
  const settled = at('13:00');

  it('is pending while the window runs and for the hour after it, and kept once the record has been read through that hour', () => {
    expect(state(p, history({ readThrough: at('11:59') }))).toBe('pending');
    const atDeadline = checkPromise(renderPromise(p), history({ readThrough: at('12:00') }));
    expect(atDeadline).toMatchObject({ state: 'pending', needsArbitrator: false });
    expect(atDeadline.why).toContain('final once the record has been read through 2026-12-04T13:00:00.000Z');
    expect(state(p, history({ readThrough: '2026-12-04T12:59:59.999999999Z' }))).toBe('pending');
    expect(checkPromise(renderPromise(p), history({ readThrough: settled }))).toMatchObject({ state: 'kept', needsArbitrator: false, references: [] });
    expect(state(p, history({ readThrough: at('18:00') }))).toBe('kept');
  });

  it('is broken at once by a dated record of the stop firing inside the window', () => {
    const check = checkPromise(renderPromise(p), history({ readThrough: at('10:31'), blemishes: [blemish(at('10:30'), 'loss-stop')] }));
    expect(check).toMatchObject({ state: 'broken', needsArbitrator: false });
    expect(check.why).toContain('loss stop fired');
    expect(check.references).toEqual([expect.objectContaining({ record: 'loss-stop', at: at('10:30'), url: expect.stringContaining('https://') })]);
  });

  it('is broken by the loss-stop call itself on the log, and not by a labelled drill', () => {
    const stop = published(9, 'LEAVE', at('11:00'), { decidedBy: { by: 'rule', rule: 'loss-stop' } });
    const check = checkPromise(renderPromise(p), history({ readThrough: at('11:00'), calls: [stop] }));
    expect(check.state).toBe('broken');
    expect(check.references).toEqual([expect.objectContaining({ record: 'call', topicId: '0.0.1', sequenceNumber: 9, url: stop.ref.url })]);
    const drill = published(9, 'LEAVE', at('11:00'), { decidedBy: { by: 'rule', rule: 'loss-stop' }, drill: true });
    expect(state(p, history({ readThrough: settled, calls: [drill] }))).toBe('kept');
    const range = published(9, 'LEAVE', at('11:00'), { decidedBy: { by: 'rule', rule: 'range' } });
    expect(state(p, history({ readThrough: settled, calls: [range] }))).toBe('kept');
  });

  it('reads a stop record dated at the very moment of a loss-stop call as that call, so a drill stays a drill', () => {
    const drill = published(9, 'LEAVE', at('11:00'), { decidedBy: { by: 'rule', rule: 'loss-stop' }, drill: true });
    const sameRecord = history({ readThrough: settled, calls: [drill], blemishes: [blemish(at('11:00'), 'loss-stop')] });
    expect(state(p, sameRecord)).toBe('kept');
    // A stop recorded at any other moment is a record of its own.
    expect(state(p, { ...sameRecord, blemishes: [blemish(at('11:05'), 'loss-stop')] })).toBe('broken');
  });

  it('counts the last instant of the window, and nothing after it or before the start', () => {
    expect(state(p, history({ blemishes: [blemish(at('12:00'), 'loss-stop')] }))).toBe('broken');
    expect(state(p, history({ readThrough: settled, blemishes: [blemish('2026-12-04T12:00:00.000000001Z', 'loss-stop')] }))).toBe('kept');
    expect(state(p, history({ readThrough: settled, blemishes: [blemish(at('09:59'), 'loss-stop')] }))).toBe('kept');
  });

  it('judges nothing dated after the record was last read in full', () => {
    const ahead = history({ readThrough: at('11:00'), blemishes: [blemish(at('11:30'), 'loss-stop')] });
    expect(state(p, ahead)).toBe('pending');
    expect(state(p, { ...ahead, readThrough: at('11:30') })).toBe('broken');
  });

  it('is not broken by the other things that can go wrong', () => {
    const others: Blemish[] = [blemish(at('10:30'), 'guilty-ruling'), blemish(at('10:40'), 'costly-false-alarm'), blemish(at('10:50'), 'incident')];
    expect(state(p, history({ readThrough: settled, blemishes: others }))).toBe('kept');
  });

  it('fired when its money moved, even if its call only reached the log after the deadline', () => {
    // The stop's exit left at 11:59:50. Its LEAVE reached the log at 12:00:20, after the window had closed.
    const lateStop = {
      calls: [published(9, 'LEAVE', '2026-12-04T12:00:20Z', { decidedBy: { by: 'rule', rule: 'loss-stop' } })],
      receipts: [receipt(9, 'exit', '2026-12-04T11:59:50Z')],
    };
    const check = checkPromise(renderPromise(p), history({ ...lateStop, readThrough: at('12:01') }));
    expect(check.state).toBe('broken');
    expect(check.why).toContain('loss stop fired at 2026-12-04T11:59:50Z');
    expect(check.references.map((r) => r.record)).toEqual(['receipt', 'call']);
    // Before that call has been read, the hour after the deadline is what keeps "kept" from being said.
    expect(state(p, history({ receipts: lateStop.receipts, readThrough: at('12:00') }))).toBe('pending');
    // The same call for a drill, or money that moved under it in another venue, is no stop.
    const drill = { ...lateStop, calls: [published(9, 'LEAVE', '2026-12-04T12:00:20Z', { decidedBy: { by: 'rule', rule: 'loss-stop' }, drill: true })] };
    expect(state(p, history({ ...drill, readThrough: at('12:01') }))).toBe('pending');
  });

  it('did not fire inside the window when its money moved before the start and only its call landed inside', () => {
    // The stop's exit left five seconds before the request came into force. Its LEAVE landed ten seconds after.
    const before = {
      calls: [published(9, 'LEAVE', '2026-12-04T10:00:10Z', { decidedBy: { by: 'rule', rule: 'loss-stop' } })],
      receipts: [receipt(9, 'exit', '2026-12-04T09:59:55Z')],
    };
    for (const kind of ['no-loss-stop', 'clean-hours'] as const) {
      expect(checkPromise(renderPromise({ kind, withinHours: 2 }), history({ ...before, readThrough: at('10:05') }))).toMatchObject({ state: 'pending', needsArbitrator: false });
      expect(state({ kind, withinHours: 2 }, history({ ...before, readThrough: settled }))).toBe('kept');
    }
    // The same holds when the receipt cannot be opened: the call alone does not move the stop into the window.
    const bare = before.receipts.map((r) => ({ callSeq: r.callSeq, action: r.action, venueId: r.venueId, consensusAt: r.consensusAt }));
    expect(state(p, history({ calls: before.calls, receipts: bare, readThrough: settled }))).toBe('kept');
    // With the money inside the window by a second, it fired inside.
    expect(state(p, history({ calls: before.calls, receipts: [receipt(9, 'exit', '2026-12-04T10:00:01Z')], readThrough: at('10:05') }))).toBe('broken');
  });

  it('rests on the call alone when the receipt of a late stop cannot be opened, as long as the call is inside the window', () => {
    const bare = (r: ReceiptRecord): ReceiptRecord => ({ callSeq: r.callSeq, action: r.action, venueId: r.venueId, consensusAt: r.consensusAt });
    const stopCall = (when: string) => published(9, 'LEAVE', when, { decidedBy: { by: 'rule', rule: 'loss-stop' } });
    // The exit left at 11:00:00 and its call landed at 11:00:30, both inside the window.
    const inside = checkPromise(renderPromise(p), history({ calls: [stopCall('2026-12-04T11:00:30Z')], receipts: [bare(receipt(9, 'exit', at('11:00')))] }));
    expect(inside.state).toBe('broken');
    expect(inside.why).toContain('loss stop fired at 2026-12-04T11:00:30Z');
    expect(inside.references.map((r) => r.record)).toEqual(['call']);
    // With only the money inside the window, the answer rests on the receipt, and that has to be openable.
    const straddling = { calls: [stopCall('2026-12-04T12:00:20Z')], receipts: [bare(receipt(9, 'exit', '2026-12-04T11:59:50Z'))] };
    const unlinked = checkPromise(renderPromise(p), history({ ...straddling, readThrough: at('12:01') }));
    expect(unlinked).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(unlinked.why).toContain('without a link anyone can open');
  });

  it('still breaks on the stop\'s own call for a caller that passes bare receipts and repeats each stop call as a dated record', () => {
    // A caller may pass receipts with no link, and every loss-stop call again as a blemish dated at the call.
    const bare = (r: ReceiptRecord): ReceiptRecord => ({ callSeq: r.callSeq, action: r.action, venueId: r.venueId, consensusAt: r.consensusAt });
    const asBlemish = (c: ReturnType<typeof published>): Blemish => ({ at: c.ref.consensusAt, kind: 'loss-stop' });
    const real = published(9, 'LEAVE', at('11:00'), { decidedBy: { by: 'rule', rule: 'loss-stop' } });
    const receipts = [bare(receipt(9, 'exit', '2026-12-04T11:00:05Z')), bare(receipt(9, 'swap', '2026-12-04T11:00:20Z'))];
    const fired = checkPromise(renderPromise(p), { readThrough: at('11:05'), startAt: START, calls: [real], receipts, blemishes: [asBlemish(real)], books: [] });
    expect(fired).toMatchObject({ state: 'broken', needsArbitrator: false });
    expect(fired.references).toEqual([expect.objectContaining({ record: 'call', sequenceNumber: 9 })]);
    // The same for a rehearsal breaks nothing, at any time.
    const drill = published(9, 'LEAVE', at('11:00'), { decidedBy: { by: 'rule', rule: 'loss-stop' }, drill: true });
    for (const readThrough of [at('11:05'), settled, at('18:00')]) {
      const rehearsed = checkPromise(renderPromise(p), { readThrough, startAt: START, calls: [drill], receipts, blemishes: [asBlemish(drill)], books: [] });
      expect(rehearsed.state).not.toBe('broken');
      expect(rehearsed.needsArbitrator).toBe(false);
    }
  });

  it('is not called kept while money left under a call that never reached the log: nobody can tell whether that was the stop', () => {
    const silent = { receipts: [receipt(9, 'exit', at('11:00'))] };
    expect(checkPromise(renderPromise(p), history({ ...silent, readThrough: at('11:30') }))).toMatchObject({ state: 'pending', needsArbitrator: false });
    const check = checkPromise(renderPromise(p), history({ ...silent, readThrough: settled }));
    expect(check).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(check.why).toContain('does not show whether the loss stop fired');
    expect(check.references).toEqual([expect.objectContaining({ record: 'receipt' })]);
    // Once the call is on the record and is not the stop's, the answer is code's again.
    expect(state(p, history({ ...silent, calls: [published(9, 'LEAVE', at('11:20'))], readThrough: settled }))).toBe('kept');
  });
});

describe('clean hours', () => {
  const p: LeashPromise = { kind: 'clean-hours', withinHours: 2 };
  const settled = at('13:00');

  it('is kept when the hours end with nothing on the record, an hour after they end', () => {
    expect(state(p, history({ readThrough: at('11:59') }))).toBe('pending');
    expect(checkPromise(renderPromise(p), history({ readThrough: at('12:30') }))).toMatchObject({ state: 'pending', needsArbitrator: false });
    expect(state(p, history({ readThrough: settled }))).toBe('kept');
  });

  it('is broken at once by anything that goes wrong inside the hours', () => {
    for (const kind of ['loss-stop', 'guilty-ruling', 'costly-false-alarm', 'incident'] as const) {
      const check = checkPromise(renderPromise(p), history({ readThrough: at('10:31'), blemishes: [blemish(at('10:30'), kind)] }));
      expect(check.state).toBe('broken');
      expect(check.references).toEqual([expect.objectContaining({ record: kind, at: at('10:30') })]);
    }
    const stop = published(9, 'LEAVE', at('11:00'), { decidedBy: { by: 'rule', rule: 'loss-stop' } });
    expect(state(p, history({ calls: [stop] }))).toBe('broken');
  });

  it('is only called kept when incidents, rulings and costly false alarms were all looked for', () => {
    for (const blemishesRead of [undefined, [], ['incident'], ['incident', 'guilty-ruling'], ['guilty-ruling', 'costly-false-alarm']] as const) {
      const check = checkPromise(renderPromise(p), history({ readThrough: settled, blemishesRead }));
      expect(check).toMatchObject({ state: 'pending', needsArbitrator: true });
      expect(check.why).toContain('does not say that these were looked for');
      // What is on the record still breaks it.
      expect(state(p, history({ readThrough: settled, blemishesRead, blemishes: [blemish(at('10:30'), 'incident')] }))).toBe('broken');
    }
    expect(state(p, history({ readThrough: settled, blemishesRead: ['incident', 'guilty-ruling', 'costly-false-alarm'] }))).toBe('kept');
    // The other kinds do not read those records, and do not ask for them.
    expect(state({ kind: 'no-loss-stop', withinHours: 2 }, history({ readThrough: settled, blemishesRead: undefined }))).toBe('kept');
    expect(state({ kind: 'no-late-calls', withinHours: 2 }, history({ readThrough: settled, blemishesRead: undefined }))).toBe('kept');
  });

  it('is broken by an entry made before its call was public, found from the record itself', () => {
    const h = history({
      readThrough: at('11:00'),
      calls: [published(5, 'RE-ENTER', at('10:30'))],
      receipts: [receipt(5, 'enter', '2026-12-04T10:29:58Z')], // the money moved two seconds before the call was public
    });
    const check = checkPromise(renderPromise(p), h);
    expect(check.state).toBe('broken');
    expect(check.why).toContain('no call for it on the log first');
  });

  it('reads Hedera consensus timestamps as well as ISO times', () => {
    // 1796378400 is 2026-12-04T10:00:00Z; the entry lands 90 minutes later, one nanosecond before its call.
    const h = history({
      readThrough: at('13:00'),
      calls: [published(5, 'RE-ENTER', '1796383800.000000001')],
      receipts: [receipt(5, 'enter', '1796383800.000000000')],
    });
    expect(state(p, h)).toBe('broken');
  });

  it('counts the last instant of the hours, and nothing after it or before the start', () => {
    expect(state(p, history({ blemishes: [blemish(at('12:00'), 'incident')] }))).toBe('broken');
    expect(state(p, history({ readThrough: settled, blemishes: [blemish('2026-12-04T12:00:00.000000001Z', 'incident')] }))).toBe('kept');
    expect(state(p, history({ readThrough: settled, blemishes: [blemish(at('09:59'), 'incident')] }))).toBe('kept');
  });
});

describe('no late calls', () => {
  // The window runs from 10:00 to 16:00. The answer at the close is final at 17:00.
  const p: LeashPromise = { kind: 'no-late-calls', withinHours: 6 };
  const settled = at('17:00');
  const cleanExit = { calls: [published(5, 'LEAVE', at('11:00'))], receipts: [receipt(5, 'exit', '2026-12-04T11:00:04Z')] };

  it('is pending while the window is open and for the hour after, then kept when it closed clean', () => {
    expect(state(p, history({ ...cleanExit, readThrough: at('15:59') }))).toBe('pending');
    expect(state(p, history({ ...cleanExit, readThrough: at('16:00') }))).toBe('pending');
    expect(state(p, history({ ...cleanExit, readThrough: settled }))).toBe('kept');
    expect(state(p, history({ readThrough: settled }))).toBe('kept');
  });

  it('is not called kept at the deadline: a receipt for money that moved just before it may not be on the log yet', () => {
    // The entry moved at 15:59:50 with no call. Its receipt message reached the log at 16:05.
    const lateReceipt = { ...receipt(9, 'enter', '2026-12-04T15:59:50Z'), ref: { topicId: '0.0.1', sequenceNumber: 40, consensusAt: at('16:05'), url: 'https://hashscan.io/testnet/topic/0.0.1/message/40' } };
    expect(state(p, history({ receipts: [lateReceipt], readThrough: at('16:00') }))).toBe('pending');
    expect(state(p, history({ receipts: [lateReceipt], readThrough: at('16:05') }))).toBe('broken');
  });

  it('is broken when an entry moved before its call was on the log, or at the very instant of it', () => {
    const early = history({ calls: [published(5, 'RE-ENTER', at('11:00'))], receipts: [receipt(5, 'enter', '2026-12-04T10:59:59Z')] });
    expect(state(p, early)).toBe('broken');
    const sameInstant = history({ calls: [published(5, 'RE-ENTER', at('11:00'))], receipts: [receipt(5, 'enter', at('11:00'))] });
    expect(state(p, sameInstant)).toBe('broken');
    const after = history({ readThrough: settled, calls: [published(5, 'RE-ENTER', at('11:00'))], receipts: [receipt(5, 'enter', '2026-12-04T11:00:00.000000001Z')] });
    expect(state(p, after)).toBe('kept');
  });

  it('is broken when money went in or fees were collected with no call on the log at all', () => {
    expect(state(p, history({ receipts: [receipt(9, 'enter', at('11:00'))] }))).toBe('broken');
    expect(state(p, history({ receipts: [receipt(9, 'collect', at('11:00'))] }))).toBe('broken');
  });

  it('is broken when the only call is for another venue, or is not an exit call', () => {
    const wrongVenue = history({ calls: [published(5, 'LEAVE', at('11:00'), { venueId: STABLE })], receipts: [receipt(5, 'exit', at('11:01'))] });
    expect(state(p, wrongVenue)).toBe('broken');
    // Money left under a STAY that only reached the log afterwards: that is not a due exit running ahead.
    const underStay = history({ calls: [published(5, 'STAY', at('11:00'))], receipts: [receipt(5, 'exit', at('10:59'))] });
    expect(state(p, underStay)).toBe('broken');
    // An entry under a late LEAVE is no exit either.
    const entryUnderLeave = history({ calls: [published(5, 'LEAVE', at('11:00'))], receipts: [receipt(5, 'enter', at('10:59'))] });
    expect(state(p, entryUnderLeave)).toBe('broken');
  });

  it('ignores an early move from before the start or after the window', () => {
    expect(state(p, history({ readThrough: settled, receipts: [receipt(9, 'enter', at('09:00'))] }))).toBe('kept');
    expect(state(p, history({ readThrough: at('20:00'), receipts: [receipt(9, 'enter', at('16:30'))] }))).toBe('kept');
  });

  it('does not judge a receipt dated after the record was last read in full', () => {
    const ahead = history({ readThrough: at('12:00'), receipts: [receipt(9, 'enter', at('13:00'))] });
    expect(state(p, ahead)).toBe('pending');
    expect(state(p, { ...ahead, readThrough: at('13:00') })).toBe('broken');
  });

  it('matches a receipt inside the window to a call made before the window', () => {
    const h = history({ readThrough: settled, calls: [published(5, 'LEAVE', at('09:59'))], receipts: [receipt(5, 'exit', at('10:01'))] });
    expect(state(p, h)).toBe('kept');
  });
});

describe('an exit that did not wait for a slow log', () => {
  // The LEAVE was decided at 10:30 and missed its publish deadline. The exit went ahead at 10:30:05 and
  // the call itself reached the log at 10:31. The agent reported it at 10:32.
  const decision: Decision = {
    venueId: POOL,
    word: 'LEAVE',
    reason: 'The freeze key of a token in the pool was used.',
    kind: 'security',
    evidence: [RECORD],
    decidedBy: { by: 'model', model: 'test-model', promptHash: 'p' },
  };
  const landedAt = at('10:31');
  const onLog = (sequenceNumber: number, consensusAt: string) => ({ topicId: '0.0.1', sequenceNumber, consensusAt, url: `https://hashscan.io/testnet/topic/0.0.1/message/${sequenceNumber}` });
  /** The agent's own report, exactly as the slow-log rule writes it. */
  function report(change: Partial<Decision> = {}, seq: number | null = 5, when = at('10:32')): Blemish {
    const slow = logSlowRule({ decision: { ...decision, ...change }, ...(seq === null ? {} : { seq }), deadlineMs: 8000, at: '2026-12-04T10:30:08Z', landed: { consensusAt: landedAt, url: 'https://hashscan.io/testnet/topic/0.0.1/message/5' } });
    if (slow.outcome !== 'exit') throw new Error('the slow-log rule should let this exit go ahead');
    return incidentBlemish(slow.incident, onLog(60, when));
  }
  const ranAhead = { calls: [published(5, 'LEAVE', landedAt)], receipts: [receipt(5, 'exit', '2026-12-04T10:30:05Z')] };
  const late = { ...ranAhead, blemishes: [report()] };
  const settled = at('13:00');
  const two = (kind: 'clean-hours' | 'no-late-calls'): LeashPromise => ({ kind, withinHours: 2 });

  it('changes the verdict on no promise of any kind: the same record without it reads the same', () => {
    for (const p of EVERY) {
      const line = renderPromise(p);
      for (const readThrough of [at('10:45'), at('23:00', '30')]) {
        const without = checkPromise(line, history({ readThrough }));
        const withIt = checkPromise(line, history({ ...late, readThrough }));
        expect(withIt.state).toBe(without.state);
        expect(withIt.needsArbitrator).toBe(without.needsArbitrator);
      }
      // And while the window runs, nothing is broken.
      expect(checkPromise(line, history({ ...late, readThrough: at('10:45') })).state).toBe('pending');
    }
  });

  it('leaves the promises about a clean record and about late calls kept, and names the call and the report it rests on', () => {
    for (const kind of ['clean-hours', 'no-late-calls'] as const) {
      const check = checkPromise(renderPromise(two(kind)), history({ ...late, readThrough: settled }));
      expect(check).toMatchObject({ state: 'kept', needsArbitrator: false });
      expect(check.references.map((r) => [r.record, r.at, r.sequenceNumber])).toEqual([
        ['receipt', '2026-12-04T10:30:05Z', undefined],
        ['call', landedAt, 5],
        ['incident', at('10:32'), 60],
      ]);
    }
    expect(state({ kind: 'no-loss-stop', withinHours: 2 }, history({ ...late, readThrough: settled }))).toBe('kept');
  });

  it('is a late call when the report for it is not on the record: undecided for an hour, then broken', () => {
    // The wait runs from the last public record of the exit: here its call, on the log at 10:31.
    for (const kind of ['clean-hours', 'no-late-calls'] as const) {
      const line = renderPromise(two(kind));
      const soon = checkPromise(line, history({ ...ranAhead, readThrough: at('10:45') }));
      expect(soon).toMatchObject({ state: 'pending', needsArbitrator: false });
      expect(soon.why).toContain('the late-call report for it is not on the record yet');
      expect(soon.why).toContain('2026-12-04T11:31:00.000Z');
      expect(checkPromise(line, history({ ...ranAhead, readThrough: '2026-12-04T11:30:59Z' })).state).toBe('pending');
      const after = checkPromise(line, history({ ...ranAhead, readThrough: at('11:31') }));
      expect(after).toMatchObject({ state: 'broken', needsArbitrator: false });
      expect(after.why).toContain('no late-call report for that call is on the record: a late call');
      expect(after.references.map((r) => r.record)).toEqual(['receipt', 'call']);
      expect(checkPromise(line, history({ ...ranAhead, readThrough: settled })).state).toBe('broken');
    }
    // The loss stop did not fire, whatever was or was not reported.
    expect(state({ kind: 'no-loss-stop', withinHours: 2 }, history({ ...ranAhead, readThrough: settled }))).toBe('kept');
  });

  it('is excused only by the report for that same call: not one for another number, another venue or another word', () => {
    const others = [
      report({}, 6), // another call number
      report({}, 55), // a number that only starts the same
      report({}, null), // no number at all
      report({ venueId: STABLE }), // another venue
      report({ venueId: `${POOL}-2` }), // a venue whose id only starts the same
      report({ word: 'PARTIAL', fractionBps: 5000 }), // a call of another word
      blemish(at('10:32'), 'incident', `note: late-call: the LEAVE call #5 for ${POOL} did not reach the public log within 8000 ms`), // not a report the rule wrote
      blemish(at('10:32'), 'incident', 'late-call: something was late'),
    ];
    for (const other of others) {
      expect(state(two('no-late-calls'), history({ ...ranAhead, blemishes: [other], readThrough: settled }))).toBe('broken');
    }
    // An exit in the longer-named venue is not excused by the report for the shorter one.
    const elsewhere = { calls: [published(5, 'LEAVE', landedAt, { venueId: `${POOL}-2` })], receipts: [receipt(5, 'exit', '2026-12-04T10:30:05Z', `${POOL}-2`)] };
    expect(state(two('no-late-calls'), history({ ...elsewhere, blemishes: [report()], readThrough: settled }))).toBe('broken');
    expect(state(two('no-late-calls'), history({ ...elsewhere, blemishes: [report({ venueId: `${POOL}-2` })], readThrough: settled }))).toBe('kept');
    // A report that is not the agent's own incident does not count, whatever its words.
    const notAnIncident: Blemish = { ...report(), kind: 'costly-false-alarm' };
    expect(state(two('no-late-calls'), history({ ...ranAhead, blemishes: [notAnIncident], readThrough: settled }))).toBe('broken');
  });

  it('is excused by its report whenever that lands, also after the hour', () => {
    const lateReport = { ...ranAhead, blemishes: [report({}, 5, at('11:50'))] };
    for (const kind of ['clean-hours', 'no-late-calls'] as const) {
      expect(state(two(kind), history({ ...lateReport, readThrough: at('11:40') }))).toBe('broken');
      expect(state(two(kind), history({ ...lateReport, readThrough: at('11:50') }))).toBe('pending');
      expect(state(two(kind), history({ ...lateReport, readThrough: settled }))).toBe('kept');
    }
  });

  it('covers the sale that follows a late loss-stop LEAVE: the stop is what counts, not the lateness', () => {
    const stopped = {
      calls: [published(5, 'LEAVE', landedAt, { decidedBy: { by: 'rule', rule: 'loss-stop' } })],
      receipts: [late.receipts[0]!, receipt(5, 'swap', '2026-12-04T10:30:40Z'), receipt(5, 'swap', '2026-12-04T10:31:30Z')],
      blemishes: late.blemishes,
    };
    expect(state(two('no-late-calls'), history({ ...stopped, readThrough: settled }))).toBe('kept');
    // The stop firing breaks the promises that rule it out, exactly as it would have on a fast log.
    const onTime = { ...stopped, calls: [published(5, 'LEAVE', at('10:30'), { decidedBy: { by: 'rule', rule: 'loss-stop' } })], blemishes: [] };
    for (const kind of ['no-loss-stop', 'clean-hours'] as const) {
      expect(state({ kind, withinHours: 2 }, history(stopped))).toBe('broken');
      expect(state({ kind, withinHours: 2 }, history(onTime))).toBe('broken');
    }
    // Without the report, the sale that ran ahead is a late call like the exit.
    expect(state(two('no-late-calls'), history({ ...stopped, blemishes: [], readThrough: settled }))).toBe('broken');
  });

  it('is told apart from a late PARTIAL the same way, and from an incident of any other sort', () => {
    const partial = { ...ranAhead, calls: [published(5, 'PARTIAL', landedAt, { fractionBps: 5000 })], blemishes: [report({ word: 'PARTIAL', fractionBps: 5000 })] };
    expect(state(two('clean-hours'), history({ ...partial, readThrough: settled }))).toBe('kept');
    // Another incident in the same hours still counts.
    const other = blemish(at('11:00'), 'incident', 'a watcher was down for ten minutes');
    expect(state(two('clean-hours'), history({ ...late, blemishes: [...late.blemishes, other] }))).toBe('broken');
  });

  it('does not count toward a clean exit and re-entry', () => {
    const cycle = {
      calls: [...late.calls, published(6, 'RE-ENTER', at('11:00'))],
      receipts: [late.receipts[0]!, receipt(6, 'enter', '2026-12-04T11:00:05Z')],
      blemishes: late.blemishes,
    };
    const check = checkPromise(renderPromise({ kind: 'clean-exit-reentry', count: 1, withinHours: 2 }), history({ ...cycle, readThrough: settled }));
    expect(check.state).toBe('broken');
    expect(check.why).toContain('0 of 1');
  });

  it('with no call on the record at all is undecided for an hour, then money that moved with no call', () => {
    const silent = { receipts: [late.receipts[0]!] };
    for (const kind of ['clean-hours', 'no-late-calls'] as const) {
      const line = renderPromise(two(kind));
      const soon = checkPromise(line, history({ ...silent, readThrough: at('10:40') }));
      expect(soon).toMatchObject({ state: 'pending', needsArbitrator: false });
      expect(soon.why).toContain('the call and the late-call report for it are not on the record yet');
      expect(checkPromise(line, history({ ...silent, readThrough: '2026-12-04T11:30:04Z' })).state).toBe('pending');
      // Once the hour has been read through, it is never left pending: the record is whole and shows no call.
      const after = checkPromise(line, history({ ...silent, readThrough: '2026-12-04T11:30:05Z' }));
      expect(after).toMatchObject({ state: 'broken', needsArbitrator: false });
      expect(after.why).toContain('neither that call nor a late-call report for it is on the record');
      // Once the call and the report are read, the same exit is excused.
      expect(checkPromise(line, history({ ...late, readThrough: settled })).state).toBe('kept');
    }
  });

  it('goes to the arbitrator when the agent reported a late call that never reached the log', () => {
    const reportedOnly = { receipts: [late.receipts[0]!], blemishes: [report()] };
    for (const kind of ['clean-hours', 'no-late-calls'] as const) {
      const line = renderPromise(two(kind));
      // The wait runs from the report, the last public record of the exit: 10:32.
      const soon = checkPromise(line, history({ ...reportedOnly, readThrough: at('11:31') }));
      expect(soon).toMatchObject({ state: 'pending', needsArbitrator: false });
      expect(soon.why).toContain('the call itself is not on the record yet');
      const after = checkPromise(line, history({ ...reportedOnly, readThrough: at('11:32') }));
      expect(after).toMatchObject({ state: 'pending', needsArbitrator: true });
      expect(after.why).toContain('the call itself never reached the log');
      expect(after.references.map((r) => r.record)).toEqual(['receipt', 'incident']);
      expect(checkPromise(line, history({ ...reportedOnly, readThrough: settled }))).toMatchObject({ state: 'pending', needsArbitrator: true });
    }
  });

  it('waits from the moment the receipt itself reached the log, when that is known', () => {
    // The log was down: the exit moved at 10:30:05 and its receipt message only landed at 12:00.
    const slowReceipt = { ...late.receipts[0]!, ref: onLog(70, at('12:00')) };
    const p: LeashPromise = { kind: 'no-late-calls', withinHours: 6 };
    expect(state(p, history({ receipts: [slowReceipt], readThrough: at('11:45') }))).toBe('pending'); // the receipt is not on the record yet
    expect(checkPromise(renderPromise(p), history({ receipts: [slowReceipt], readThrough: at('12:59') }))).toMatchObject({ state: 'pending', needsArbitrator: false });
    expect(state(p, history({ receipts: [slowReceipt], readThrough: at('13:00') }))).toBe('broken');
    expect(state(p, history({ ...late, receipts: [slowReceipt], readThrough: at('17:00') }))).toBe('kept');
  });
});

describe('clean exit and re-entry', () => {
  // The window runs from 10:00 to 16:00. The answer at the close is final at 17:00.
  const p: LeashPromise = { kind: 'clean-exit-reentry', count: 1, withinHours: 6 };
  const closes = at('16:00');
  const settled = at('17:00');
  const cycle = {
    calls: [published(5, 'LEAVE', at('11:00')), published(6, 'RE-ENTER', at('11:30'))],
    receipts: [receipt(5, 'exit', '2026-12-04T11:00:05Z'), receipt(6, 'enter', '2026-12-04T11:30:05Z')],
  };
  const atClose = (h: Partial<PromiseHistory>): string => state(p, history({ ...h, readThrough: settled }));

  it('shows its progress while the window is open, and is kept an hour after the deadline, on the four records of the cycle', () => {
    const open = checkPromise(renderPromise(p), history({ ...cycle, readThrough: at('11:31') }));
    expect(open.state).toBe('pending');
    expect(open.why).toContain('1 of 1');
    expect(state(p, history({ ...cycle, readThrough: closes }))).toBe('pending');
    const check = checkPromise(renderPromise(p), history({ ...cycle, readThrough: settled }));
    expect(check).toMatchObject({ state: 'kept', needsArbitrator: false });
    expect(check.references.map((r) => [r.record, r.at])).toEqual([
      ['call', at('11:00')],
      ['receipt', '2026-12-04T11:00:05Z'],
      ['call', at('11:30')],
      ['receipt', '2026-12-04T11:30:05Z'],
    ]);
  });

  it('is pending with only the exit done, and broken only once the hour after the deadline has been read', () => {
    const half = { calls: [cycle.calls[0]!], receipts: [cycle.receipts[0]!] };
    expect(state(p, history({ ...half, readThrough: at('15:59') }))).toBe('pending');
    // At the deadline itself the receipt of an entry made in the last minute may not be on the log yet.
    const atDeadline = checkPromise(renderPromise(p), history({ ...half, readThrough: closes }));
    expect(atDeadline).toMatchObject({ state: 'pending', needsArbitrator: false });
    expect(atDeadline.why).toContain('0 of 1');
    const check = checkPromise(renderPromise(p), history({ ...half, readThrough: settled }));
    expect(check.state).toBe('broken');
    expect(check.why).toContain('0 of 1');
  });

  it('does not count a cycle whose LEAVE was said before the start', () => {
    expect(
      atClose({
        calls: [published(5, 'LEAVE', at('09:59')), published(6, 'RE-ENTER', at('10:03'))],
        receipts: [receipt(5, 'exit', at('10:02')), receipt(6, 'enter', at('10:04'))],
      }),
    ).toBe('broken');
  });

  it('does not count a cycle whose RE-ENTER was said before the exit happened', () => {
    const h = {
      calls: [published(5, 'LEAVE', at('11:00')), published(6, 'RE-ENTER', at('11:01'))],
      receipts: [receipt(5, 'exit', at('11:02')), receipt(6, 'enter', at('11:03'))],
    };
    expect(atClose(h)).toBe('broken');
    expect(atClose({ ...h, calls: [h.calls[0]!, published(6, 'RE-ENTER', at('11:02'))] })).toBe('broken');
    expect(atClose({ ...h, calls: [h.calls[0]!, published(6, 'RE-ENTER', '2026-12-04T11:02:00.000000001Z')] })).toBe('kept');
  });

  it('does not count a cycle whose exit or re-entry was late', () => {
    expect(atClose({ calls: cycle.calls, receipts: [receipt(5, 'exit', '2026-12-04T10:59:00Z'), cycle.receipts[1]!] })).toBe('broken');
    expect(atClose({ calls: cycle.calls, receipts: [cycle.receipts[0]!, receipt(6, 'enter', '2026-12-04T11:29:00Z')] })).toBe('broken');
  });

  it('does not count a partial exit, or an entry under any other word', () => {
    expect(atClose({ calls: [published(5, 'PARTIAL', at('11:00')), cycle.calls[1]!], receipts: cycle.receipts })).toBe('broken');
    expect(atClose({ calls: [cycle.calls[0]!, published(6, 'STAY', at('11:30'))], receipts: cycle.receipts })).toBe('broken');
  });

  it('needs the exit and the re-entry in the same venue', () => {
    expect(
      atClose({
        calls: [cycle.calls[0]!, published(6, 'RE-ENTER', at('11:30'), { venueId: STABLE })],
        receipts: [cycle.receipts[0]!, receipt(6, 'enter', '2026-12-04T11:30:05Z', STABLE)],
      }),
    ).toBe('broken');
  });

  it('does not count a cycle from before the start, or one that ends after the deadline', () => {
    expect(
      atClose({
        calls: [published(5, 'LEAVE', at('08:00')), published(6, 'RE-ENTER', at('08:30'))],
        receipts: [receipt(5, 'exit', '2026-12-04T08:00:05Z'), receipt(6, 'enter', '2026-12-04T08:30:05Z')],
      }),
    ).toBe('broken');
    const tooLate = { calls: [cycle.calls[0]!, published(6, 'RE-ENTER', at('16:01'))], receipts: [cycle.receipts[0]!, receipt(6, 'enter', at('16:02'))] };
    expect(state(p, history({ ...tooLate, readThrough: at('18:00') }))).toBe('broken');
  });

  it('counts cycles, and can be tied to one venue', () => {
    const two: LeashPromise = { kind: 'clean-exit-reentry', count: 2, withinHours: 6 };
    const second = {
      calls: [...cycle.calls, published(7, 'LEAVE', at('12:00')), published(8, 'RE-ENTER', at('12:30'))],
      receipts: [...cycle.receipts, receipt(7, 'exit', '2026-12-04T12:00:05Z'), receipt(8, 'enter', '2026-12-04T12:30:05Z')],
    };
    expect(state(two, history({ ...cycle, readThrough: settled }))).toBe('broken');
    expect(state(two, history({ ...second, readThrough: settled }))).toBe('kept');
    expect(state({ ...p, venueId: STABLE }, history({ ...cycle, readThrough: settled }))).toBe('broken');
    expect(state({ ...p, venueId: POOL }, history({ ...cycle, readThrough: settled }))).toBe('kept');
  });
});
