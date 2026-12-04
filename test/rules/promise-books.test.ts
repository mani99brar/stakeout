// The promises about money are read from the books topic. These tests hold the check to its own table of
// what must be on the public record before it may say "kept" or "broken" (PROMISE_COVERAGE), and to the
// list of records it returns with every answer.
import { describe, expect, it } from 'vitest';
import { booksMessage, snapshotHash } from '../../src/log/books.js';
import { logSlowRule } from '../../src/rules/plain.js';
import {
  booksRecord,
  checkPromise,
  incidentBlemish,
  PROMISE_COVERAGE,
  renderPromise,
  type BooksRecord,
  type LeashPromise,
  type PromiseCheck,
  type PromiseHistory,
  type ReceiptRecord,
} from '../../src/rules/promise.js';
import type { BookEntry, BooksSnapshot, LogRef } from '../../src/types.js';
import { POOL, published, RECORD } from './fixtures.js';

// Every request in these tests came into force at 10:00 on 4 December.
const START = '2026-12-04T10:00:00Z';
const at = (hhmm: string, day = '04'): string => `2026-12-${day}T${hhmm}:00Z`;
const OPENED = at('09:00'); // the books were opened then: every whole snapshot starts there

function history(change: Partial<PromiseHistory> = {}): PromiseHistory {
  return { readThrough: at('12:00'), startAt: START, calls: [], receipts: [], blemishes: [], blemishesRead: ['incident', 'guilty-ruling', 'costly-false-alarm'], books: [], ...change };
}
const check = (p: LeashPromise, h: PromiseHistory): PromiseCheck => checkPromise(renderPromise(p), h);
const state = (p: LeashPromise, h: PromiseHistory): string => check(p, h).state;

let booksSeq = 0;
const onBooksTopic = (consensusAt: string): LogRef => {
  const sequenceNumber = ++booksSeq;
  return { topicId: '0.0.2', sequenceNumber, consensusAt, url: `https://hashscan.io/testnet/topic/0.0.2/message/${sequenceNumber}` };
};
/** A message on the books topic, published at `when`: the book's value then. */
const value = (when: string, nowUsd: number): BooksRecord => ({ at: when, capital: { nowUsd }, ref: onBooksTopic(when) });
/** A whole snapshot whose hash is on the books topic: the value at `when` and the lines from `periodStart` to `when`. */
const snapshot = (when: string, entries: BookEntry[], periodStart = OPENED, nowUsd = 500): BooksRecord => ({ at: when, capital: { nowUsd }, periodStart, entries, ref: onBooksTopic(when) });

const minutes = (from: string, to: string, every: number): string[] => {
  const times: string[] = [];
  for (let t = Date.parse(from); t <= Date.parse(to); t += every * 60_000) times.push(new Date(t).toISOString().replace('.000Z', 'Z'));
  return times;
};
/** The value of the book, published every hour from `from` to `to`. */
const hourlyValues = (from: string, to: string, nowUsd = 500): BooksRecord[] => minutes(from, to, 60).map((when) => value(when, nowUsd));
/** Whole snapshots published every hour from `from` to `to`, each holding the lines booked so far that are dated up to its own time. */
const hourlySnapshots = (from: string, to: string, lines: BookEntry[]): BooksRecord[] =>
  minutes(from, to, 60).map((when) => snapshot(when, lines.filter((line) => Date.parse(line.at) <= Date.parse(when))));

const fee = (when: string, usd: number, tx: string): BookEntry => ({ side: 'revenue', source: 'pool-fees', at: when, usd, token: 'USDC', amount: BigInt(Math.round(usd * 1e6)), txId: tx });
const sale = (when: string, usd: number, tx: string): BookEntry => ({ side: 'revenue', source: 'check-sale', at: when, usd, token: 'USDC', amount: BigInt(Math.round(usd * 1e6)), txId: tx, counterparty: '0.0.9' });
const data = (when: string, usd: number, tx: string): BookEntry => ({ side: 'cost', source: 'data-purchase', at: when, usd, token: 'USDC', amount: BigInt(Math.round(usd * 1e6)), txId: tx });

describe('drawdown under a percent', () => {
  // The book was worth $500 at the last books record before the request came into force. 7% under is $465.
  // The window runs from 10:00 to 14:00, and the books are published at half past each hour.
  const p: LeashPromise = { kind: 'drawdown-under-pct', pct: 7, withinHours: 4 };
  const base = value(at('09:30'), 500);
  const closes = at('14:00');
  /** One record at half past each hour from 10:30, with the values given. */
  const halfPast = (...usd: number[]): BooksRecord[] => usd.map((nowUsd, i) => value(at(`${String(10 + i).padStart(2, '0')}:30`), nowUsd));

  it('is kept when the books run hour by hour to the deadline and never show the fall', () => {
    const all = [base, ...halfPast(480, 470, 466, 470, 470)];
    const kept = check(p, history({ readThrough: at('14:30'), books: all }));
    expect(kept).toMatchObject({ state: 'kept', needsArbitrator: false });
    expect(kept.why).toContain('no more than 60 minutes apart');
    // It rests on the base and on every record up to the first one at or after the deadline.
    expect(kept.references.map((r) => [r.record, r.at, r.topicId])).toEqual(all.map((b) => ['books', b.at, '0.0.2']));
    expect(kept.references.every((r) => r.sequenceNumber !== undefined && r.url?.startsWith('https://'))).toBe(true);
  });

  it('is broken the moment a books record shows the book at the promised percent below, or lower', () => {
    const exact = check(p, history({ readThrough: at('10:30'), books: [base, ...halfPast(465)] }));
    expect(exact).toMatchObject({ state: 'broken', needsArbitrator: false });
    expect(exact.why).toContain('$465.00');
    expect(exact.why).toContain('$500.00');
    expect(exact.references.map((r) => r.at)).toEqual([at('09:30'), at('10:30')]);
    expect(state(p, history({ readThrough: at('10:30'), books: [base, ...halfPast(465.000001)] }))).toBe('pending');
    expect(state(p, history({ readThrough: at('10:30'), books: [base, ...halfPast(300)] }))).toBe('broken');
    // A float product would miss it: 500 * (1 - 0.07) is 464.99999999999994.
    expect(500 * (1 - 0.07)).toBeLessThan(465);
  });

  it('measures from the last books record at or before the start, not from an older or a later one', () => {
    const older = value(at('09:20'), 600); // 7% under 600 would be 558
    const last = value(at('09:50'), 500);
    const inside = value(at('10:20'), 550);
    expect(state(p, history({ readThrough: at('10:30'), books: [older, last, inside] }))).toBe('pending');
    expect(state(p, history({ readThrough: at('10:30'), books: [older, inside] }))).toBe('broken');
    // A record dated at the very start is the value at that moment.
    expect(state(p, history({ readThrough: at('10:30'), books: [last, value(START, 1000), value(at('10:20'), 930)] }))).toBe('broken');
  });

  it('cannot be judged by code without a books record from before the start, or with one that shows no value', () => {
    const none = check(p, history({ readThrough: at('15:00'), books: [value(at('10:30'), 100), value(closes, 100)] }));
    expect(none).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(none.why).toContain('no books record');
    expect(none.why).toContain('a person has to judge it');
    expect(check(p, history({ books: [value(at('09:30'), 0), ...halfPast(0)] }))).toMatchObject({ state: 'pending', needsArbitrator: true });
  });

  it('ignores a fall after the deadline, and one the record has not been read up to', () => {
    const after = history({ readThrough: at('16:00'), books: [base, ...halfPast(490, 490, 490, 490, 100)] });
    expect(state(p, after)).toBe('kept');
    const unread = history({ readThrough: at('10:20'), books: [base, ...halfPast(100)] });
    expect(state(p, unread)).toBe('pending');
    expect(state(p, { ...unread, readThrough: at('10:30') })).toBe('broken');
    // A record dated at the last instant of the window still counts.
    expect(state(p, history({ readThrough: at('15:00'), books: [base, ...halfPast(490, 490, 490, 490), value(closes, 465)] }))).toBe('broken');
  });

  it('is never kept on a record with a missing hour: that goes to the arbitrator with the hole named', () => {
    const [h1, h2, h3, h4, h5] = halfPast(490, 490, 490, 490, 490) as [BooksRecord, BooksRecord, BooksRecord, BooksRecord, BooksRecord];
    const holed = check(p, history({ readThrough: at('15:00'), books: [base, h1, h2, h4, h5] })); // 12:30 was never published
    expect(holed).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(holed.why).toContain('the books have a hole');
    expect(holed.why).toContain(at('11:30'));
    expect(holed.why).toContain(at('13:30'));
    expect(state(p, history({ readThrough: at('15:00'), books: [base, h1, h2, h3, h4, h5] }))).toBe('kept');
    // One record after the deadline does not stand for the hours before it.
    expect(check(p, history({ readThrough: at('15:00'), books: [base, h5] }))).toMatchObject({ state: 'pending', needsArbitrator: true });
    // Nor does a base from long before the start show what the book was worth at the start.
    expect(check(p, history({ readThrough: at('15:00'), books: [value(at('08:00'), 500), h1, h2, h3, h4, h5] }))).toMatchObject({ state: 'pending', needsArbitrator: true });
  });

  it('is never broken across a hole either: a fall on the far side of it is named for the arbitrator', () => {
    const beyond = check(p, history({ readThrough: at('13:00'), books: [base, ...halfPast(490), value(at('12:30'), 300)] }));
    expect(beyond).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(beyond.why).toContain('the books have a hole');
    expect(beyond.why).toContain(`a later record, at ${at('12:30')}, shows the book 7% or more below`);
    expect(beyond.references.map((r) => r.at)).toEqual([at('09:30'), at('10:30'), at('12:30')]);
    // A fall on the near side of the hole is on a whole record, and is broken.
    expect(state(p, history({ readThrough: at('13:00'), books: [base, ...halfPast(300), value(at('12:30'), 490)] }))).toBe('broken');
  });

  it('tells a record that is not due yet from one that never came', () => {
    const upTo1330 = [base, ...halfPast(490, 490, 490, 490)];
    // At 14:10 the window has closed and the next record is due by 14:30.
    const waiting = check(p, history({ readThrough: at('14:10'), books: upTo1330 }));
    expect(waiting).toMatchObject({ state: 'pending', needsArbitrator: false });
    expect(waiting.why).toContain('no books record at or after the deadline has been read yet');
    // At 14:30 it was due and is not there.
    const missed = check(p, history({ readThrough: at('14:30'), books: upTo1330 }));
    expect(missed).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(missed.why).toContain(`no books record in the 60 minutes after the books record of ${at('13:30')}`);
    // While the window is open the same holds: on time is plain pending, a hole behind the read is the arbitrator's.
    expect(check(p, history({ readThrough: at('11:29'), books: [base, ...halfPast(490)] }))).toMatchObject({ state: 'pending', needsArbitrator: false, why: 'the window is still open' });
    expect(check(p, history({ readThrough: at('11:30'), books: [base, ...halfPast(490)] }))).toMatchObject({ state: 'pending', needsArbitrator: true });
  });

  it('allows exactly an hour between two records, and not a nanosecond more', () => {
    const late = { ...value(at('11:30'), 490), ref: onBooksTopic('2026-12-04T11:30:00.000000001Z') };
    expect(check(p, history({ readThrough: at('12:00'), books: [base, ...halfPast(490), late] }))).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(check(p, history({ readThrough: at('12:00'), books: [base, ...halfPast(490, 490)] }))).toMatchObject({ state: 'pending', needsArbitrator: false });
  });

  it('counts only records tied to a message on the books topic, and dates each by that message', () => {
    const all = [base, ...halfPast(490, 490, 490, 490, 490)];
    // The same figures with no message behind them are not a public record.
    const loose = check(p, history({ readThrough: at('15:00'), books: all.map(({ ref: _ref, ...rest }) => rest) }));
    expect(loose).toMatchObject({ state: 'pending', needsArbitrator: true, references: [] });
    expect(loose.why).toContain('6 books records were passed without a message on the books topic and not counted');
    // A loose record that would show a fall breaks nothing.
    expect(state(p, history({ readThrough: at('10:30'), books: [base, { at: at('10:30'), capital: { nowUsd: 100 } }] }))).toBe('pending');
    // A record that says 11:30 and was published at 13:00 does not fill the 11:30 hour.
    const backdated = all.map((b) => (b.at === at('11:30') ? { ...b, ref: onBooksTopic(at('13:00')) } : b));
    expect(check(p, history({ readThrough: at('15:00'), books: backdated }))).toMatchObject({ state: 'pending', needsArbitrator: true });
  });
});

describe('fees of at least an amount', () => {
  // The window runs from 10:00 to 14:00. A shortfall is final at 15:00.
  const p: LeashPromise = { kind: 'fees-at-least-usd', usd: 10, withinHours: 4 };
  const closes = at('14:00');
  const settled = at('15:00');
  const lines = [
    fee(at('09:30'), 50, 'before'), // before the request came into force
    fee(at('10:30'), 4, 'a'),
    fee(at('12:00'), 5.99, 'b'),
    sale(at('12:30'), 100, 'c'), // a sale is revenue, not a pool fee
    data(at('12:40'), 100, 'd'),
    fee(at('14:30'), 50, 'after'), // after the deadline
  ];

  it('adds up the pool-fee lines dated inside the window, and nothing else', () => {
    const short = check(p, history({ readThrough: settled, books: hourlySnapshots(START, settled, lines) }));
    expect(short).toMatchObject({ state: 'broken', needsArbitrator: false });
    expect(short.why).toContain('$9.99 of $10.00');
    const enough = [...lines, fee(closes, 0.01, 'e')]; // dated at the last instant of the window
    expect(check(p, history({ readThrough: closes, books: hourlySnapshots(START, closes, enough) }))).toMatchObject({ state: 'kept', needsArbitrator: false });
  });

  it('is not called kept before the deadline even with the amount already earned', () => {
    const early = check(p, history({ readThrough: at('11:00'), books: hourlySnapshots(START, at('11:00'), [fee(at('10:30'), 25, 'a')]) }));
    expect(early).toMatchObject({ state: 'pending', needsArbitrator: false });
    expect(early.why).toContain('already');
    expect(state(p, history({ readThrough: closes, books: hourlySnapshots(START, closes, [fee(at('10:30'), 25, 'a')]) }))).toBe('kept');
  });

  it('counts a line once however many overlapping records repeat it', () => {
    // Every hourly snapshot since 11:00 repeats the 10:30 line.
    const repeated = check(p, history({ readThrough: settled, books: hourlySnapshots(START, settled, [fee(at('10:30'), 6, 'a'), fee(at('13:00'), 3, 'b')]) }));
    expect(repeated.state).toBe('broken');
    expect(repeated.why).toContain('$9.00 of $10.00');
  });

  it('is not called broken at the deadline: a fee can be booked after its transaction', () => {
    const booked = [fee(at('10:30'), 6, 'a')];
    const atDeadline = check(p, history({ readThrough: closes, books: hourlySnapshots(START, closes, booked) }));
    expect(atDeadline).toMatchObject({ state: 'pending', needsArbitrator: false });
    expect(atDeadline.why).toContain('$6.00 of $10.00');
    expect(atDeadline.why).toContain('2026-12-04T15:00:00.000Z');
    expect(state(p, history({ readThrough: settled, books: hourlySnapshots(START, settled, booked) }))).toBe('broken');
    // A fee collected at 13:50 and only booked after the deadline shows in the 15:00 snapshot, and keeps the promise.
    const lateBooking = [...hourlySnapshots(START, closes, booked), snapshot(settled, [...booked, fee(at('13:50'), 4, 'late')])];
    expect(state(p, history({ readThrough: settled, books: lateBooking }))).toBe('kept');
  });

  it('needs a books record every hour, whatever the lines cover', () => {
    // One whole snapshot at 15:00 covers every line of the window, but nothing was published in between.
    const alone = check(p, history({ readThrough: settled, books: [snapshot(settled, lines)] }));
    expect(alone).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(alone.why).toContain('$9.99 of $10.00');
    expect(alone.why).toContain('the books have a hole');
    // The same snapshot with the value published every hour is whole: not every hourly record has to carry lines.
    const withValues = [...hourlyValues(START, settled), snapshot(settled, lines)];
    expect(state(p, history({ readThrough: settled, books: withValues }))).toBe('broken');
    // A hole is the arbitrator's as soon as it is behind the read, also while the window is open and the target is met.
    const metButHoled = check(p, history({ readThrough: at('12:30'), books: [snapshot(START, []), snapshot(at('12:30'), [fee(at('10:30'), 25, 'a')])] }));
    expect(metButHoled).toMatchObject({ state: 'pending', needsArbitrator: true });
  });

  it('needs lines that cover the whole window, and takes none from a record that says nothing about lines', () => {
    // Hourly snapshots that each hold one hour, with 12:00 to 13:00 never passed in.
    const perHour = [
      snapshot(START, [], at('09:00')),
      snapshot(at('11:00'), [fee(at('10:30'), 3, 'a')], START),
      snapshot(at('12:00'), [fee(at('11:30'), 3, 'b')], at('11:00')),
      value(at('13:00'), 500),
      snapshot(closes, [fee(at('13:30'), 3, 'd')], at('13:00')),
      snapshot(settled, [], closes),
    ];
    const gappy = check(p, history({ readThrough: settled, books: perHour }));
    expect(gappy).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(gappy.why).toContain('$9.00 of $10.00');
    expect(gappy.why).toContain('do not cover every moment');
    const whole = perHour.map((b) => (b.at === at('13:00') ? snapshot(at('13:00'), [fee(at('12:30'), 0.5, 'c')], at('12:00')) : b));
    expect(state(p, history({ readThrough: settled, books: whole }))).toBe('broken');
    const enough = perHour.map((b) => (b.at === at('13:00') ? snapshot(at('13:00'), [fee(at('12:30'), 1, 'c')], at('12:00')) : b));
    expect(state(p, history({ readThrough: settled, books: enough }))).toBe('kept');
    // Records that carry a value and no lines say nothing about fees.
    expect(check(p, history({ readThrough: settled, books: hourlyValues(START, settled) }))).toMatchObject({ state: 'pending', needsArbitrator: true });
  });

  it('takes a line only from a record that vouches for its moment', () => {
    // A line dated outside the span its snapshot states, and one dated after the snapshot was public.
    const stray = [...hourlyValues(START, closes), snapshot(closes, [fee(at('10:30'), 25, 'outside')], at('12:00'))];
    expect(check(p, history({ readThrough: closes, books: stray })).why).toContain('$0.00 of $10.00');
    const ahead: BooksRecord = { ...snapshot(at('13:00'), [fee(at('13:30'), 25, 'ahead')]), at: closes };
    const aheadCheck = check(p, history({ readThrough: closes, books: [...hourlyValues(START, closes), ahead] }));
    expect(aheadCheck.why).toContain('$0.00 of $10.00');
    // Lines with no message on the books topic behind them are not counted at all.
    const loose: BooksRecord = { at: closes, capital: { nowUsd: 500 }, periodStart: OPENED, entries: [fee(at('10:30'), 25, 'loose')] };
    expect(check(p, history({ readThrough: closes, books: [...hourlyValues(START, closes), loose] })).why).toContain('$0.00 of $10.00');
  });

  it('names the snapshots and the fee lines it added up', () => {
    const linked = [{ ...fee(at('10:30'), 6, '0.0.7@1'), url: 'https://hashscan.io/testnet/transaction/1' }, fee(at('11:30'), 5, '0.0.7@2')];
    const kept = check(p, history({ readThrough: closes, books: [...hourlyValues(START, closes), snapshot(closes, linked)] }));
    expect(kept.state).toBe('kept');
    const refs = kept.references;
    expect(refs.filter((r) => r.record === 'books')).toHaveLength(6); // five hourly values and the snapshot
    expect(refs.find((r) => r.what.includes('2 pool-fee lines, $11.00'))).toMatchObject({ record: 'books', at: closes, topicId: '0.0.2' });
    // A line with a link of its own is listed too; one without is covered by its snapshot.
    expect(refs.filter((r) => r.record === 'book-line')).toEqual([{ record: 'book-line', at: at('10:30'), what: 'a pool-fee line of $6.00', txId: '0.0.7@1', url: 'https://hashscan.io/testnet/transaction/1' }]);
  });
});

describe('data spend of at most an amount per day', () => {
  // A 48-hour window from 10:00 on the 4th touches three UTC days. "Kept" is final at 11:00 on the 6th.
  const p: LeashPromise = { kind: 'data-spend-at-most-usd-per-day', usd: 3, withinHours: 48 };
  const closes = at('10:00', '06');
  const settled = at('11:00', '06');
  const upTo = (lines: BookEntry[], when = settled): PromiseHistory => history({ readThrough: when, books: hourlySnapshots(START, when, lines) });

  it('is kept when no UTC day in the window passes the amount', () => {
    const lines = [data(at('11:00'), 2, 'a'), data(at('23:59'), 1, 'b'), data(at('00:01', '05'), 3, 'c'), data(at('09:00', '06'), 3, 'd')];
    expect(check(p, upTo(lines))).toMatchObject({ state: 'kept', needsArbitrator: false });
  });

  it('is broken by one day over the amount, as soon as the books show it', () => {
    const lines = [data(at('11:00'), 2, 'a'), data(at('23:59'), 1.01, 'b')];
    const over = check(p, upTo(lines, at('00:00', '05')));
    expect(over).toMatchObject({ state: 'broken', needsArbitrator: false });
    expect(over.why).toContain('$3.01');
    expect(over.why).toContain('2026-12-04');
    // Each purchase is named with the first snapshot that carries it.
    expect(over.references.filter((r) => r.what.includes('paid-data')).map((r) => [r.at, r.what.split('its hash on the books topic: ')[1]])).toEqual([
      [at('11:00'), '1 paid-data line, $2.00'],
      ['2026-12-05T00:00:00Z', '1 paid-data line, $1.01'],
    ]);
    // Before the snapshot that carries the second purchase has been read, nothing shows it.
    expect(state(p, upTo(lines, at('23:00')))).toBe('pending');
  });

  it('is not called broken across a hole in the books before the purchase that tips the day over', () => {
    const lines = [data(at('11:00'), 2, 'a'), data(at('15:30'), 1.01, 'b')];
    const holed = [...hourlySnapshots(START, at('12:00'), lines), snapshot(at('16:00'), lines)]; // nothing at 13:00, 14:00, 15:00
    const over = check(p, history({ readThrough: at('16:00'), books: holed }));
    expect(over).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(over.why).toContain('$3.01');
    expect(over.why).toContain('the books have a hole');
    expect(state(p, history({ readThrough: at('16:00'), books: hourlySnapshots(START, at('16:00'), lines) }))).toBe('broken');
  });

  it('adds up a day by the UTC calendar, and only lines for paid data inside the window', () => {
    // $2 late on the 4th and $2 early on the 5th are two days.
    expect(state(p, upTo([data(at('23:00'), 2, 'a'), data(at('01:00', '05'), 2, 'b')]))).toBe('kept');
    // Spend from before the request came into force, or after the deadline, is not part of it.
    expect(state(p, upTo([data(at('09:30'), 50, 'a'), data(at('11:00'), 3, 'b'), data(at('10:01', '06'), 50, 'c')], at('12:00', '06')))).toBe('kept');
    // A network fee is a cost, not paid data.
    const networkFee: BookEntry = { side: 'cost', source: 'network-fee', at: at('11:00'), usd: 50, token: 'HBAR', amount: 5n, txId: 'n' };
    expect(state(p, upTo([networkFee]))).toBe('kept');
  });

  it('is pending while the window is open and for the hour after, and never kept on books that stop short or carry no lines', () => {
    expect(state(p, upTo([data(at('11:00'), 1, 'a')], at('12:00', '05')))).toBe('pending');
    const atDeadline = check(p, upTo([data(at('11:00'), 1, 'a')], closes));
    expect(atDeadline).toMatchObject({ state: 'pending', needsArbitrator: false });
    expect(atDeadline.why).toContain('2026-12-06T11:00:00.000Z');
    // The books stopped a day early.
    const stopped = check(p, history({ readThrough: settled, books: hourlySnapshots(START, at('10:00', '05'), [data(at('11:00'), 1, 'a')]) }));
    expect(stopped).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(stopped.why).toContain('the books have a hole');
    // The value was published every hour, but no lines were passed in for the second day.
    const noLines = [...hourlyValues(START, settled), snapshot(at('10:00', '05'), [data(at('11:00'), 1, 'a')])];
    const uncovered = check(p, history({ readThrough: settled, books: noLines }));
    expect(uncovered).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(uncovered.why).toContain('do not cover every moment');
  });
});

describe('a books record built from the books topic', () => {
  const full: BooksSnapshot = {
    at: at('11:00'),
    periodStart: OPENED,
    entries: [fee(at('10:30'), 25, 'a')],
    totals: { revenueUsd: 25, costUsd: 0, operatingProfitUsd: 25 },
    capital: { startUsd: 500, nowUsd: 460, holdUsd: 470, ghostUsd: 470, twinUsd: 470 },
  };
  const msg = booksMessage(full);
  const ref = onBooksTopic('2026-12-04T11:00:04Z');

  it('speaks for the value from the message alone, and for the lines only when the snapshot has the hash on the topic', () => {
    expect(booksRecord(msg, ref)).toEqual({ at: at('11:00'), capital: { nowUsd: 460 }, ref });
    expect(booksRecord(msg, ref, full)).toEqual({ at: at('11:00'), capital: { nowUsd: 460 }, ref, periodStart: OPENED, entries: full.entries });
    expect(msg.hash).toBe(snapshotHash(full));
    // A snapshot with a line more, a line changed, or another time is not the one that was published.
    const padded = { ...full, entries: [...full.entries, fee(at('10:40'), 25, 'b')] };
    const edited = { ...full, entries: [fee(at('10:30'), 26, 'a')] };
    const moved = { ...full, at: at('11:30') };
    for (const other of [padded, edited, moved]) expect(booksRecord(msg, ref, other)).toEqual({ at: at('11:00'), capital: { nowUsd: 460 }, ref });
    expect(booksRecord({ ...msg, hash: snapshotHash(moved) }, ref, moved).entries).toBeUndefined();
  });

  it('is what the check reads: the value for a drawdown, the lines for fees', () => {
    const drawdown: LeashPromise = { kind: 'drawdown-under-pct', pct: 7, withinHours: 4 };
    const base = value(at('09:30'), 500);
    // $460 is 8% under $500, published four seconds past the hour.
    expect(state(drawdown, history({ readThrough: at('11:01'), books: [base, value(at('10:20'), 490), booksRecord(msg, ref)] }))).toBe('broken');
    const fees: LeashPromise = { kind: 'fees-at-least-usd', usd: 10, withinHours: 1 };
    const withLines = [value(START, 500), booksRecord(msg, ref, full)];
    // The snapshot was published four seconds more than an hour after the record before it: a hole.
    expect(check(fees, history({ readThrough: at('11:01'), books: withLines }))).toMatchObject({ state: 'pending', needsArbitrator: true });
    const onTime = [value('2026-12-04T10:00:04Z', 500), booksRecord(msg, ref, full)];
    expect(state(fees, history({ readThrough: at('11:01'), books: onTime }))).toBe('kept');
    // Without the snapshot the same message says nothing about fees.
    const valuesOnly = [value('2026-12-04T10:00:04Z', 500), booksRecord(msg, ref), value('2026-12-04T12:00:04Z', 500)];
    const silent = check(fees, history({ readThrough: at('12:01'), books: valuesOnly }));
    expect(silent).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(silent.why).toContain('do not cover every moment');
  });
});

describe('the records behind an answer', () => {
  const noLink = (r: ReceiptRecord): ReceiptRecord => ({ callSeq: r.callSeq, action: r.action, venueId: r.venueId, consensusAt: r.consensusAt });
  const receipt = (callSeq: number, action: ReceiptRecord['action'], consensusAt: string): ReceiptRecord => ({ callSeq, action, venueId: POOL, consensusAt, txId: `0.0.7@${callSeq}`, url: `https://hashscan.io/testnet/transaction/${callSeq}` });
  const lateCalls: LeashPromise = { kind: 'no-late-calls', withinHours: 2 };
  const settled = at('13:00');

  it('are returned on every path, also where there are none', () => {
    expect(checkPromise('I will be careful.', history())).toMatchObject({ state: 'pending', needsArbitrator: true, references: [] });
    expect(check(lateCalls, history({ startAt: undefined })).references).toEqual([]);
    expect(check(lateCalls, history({ readThrough: at('11:00') })).references).toEqual([]);
    expect(check(lateCalls, history({ readThrough: settled })).references).toEqual([]);
    expect(checkPromise('I will be careful.', history()).needs).toBeUndefined();
  });

  it('can each be opened: a link, or a topic and a sequence number, and each is listed once, oldest first', () => {
    const leave = published(5, 'LEAVE', at('10:10'));
    const reenter = published(6, 'RE-ENTER', at('10:20'));
    const h = history({
      readThrough: settled,
      calls: [reenter, leave],
      receipts: [receipt(6, 'enter', at('10:21')), receipt(5, 'exit', at('10:11')), receipt(5, 'swap', at('10:12'))],
    });
    for (const kind of ['no-late-calls', 'clean-hours'] as const) {
      const kept = check({ kind, withinHours: 2 }, h);
      expect(kept.state).toBe('kept');
      expect(kept.references.map((r) => [r.record, r.at])).toEqual([
        ['call', at('10:10')],
        ['receipt', at('10:11')],
        ['receipt', at('10:12')],
        ['call', at('10:20')],
        ['receipt', at('10:21')],
      ]);
      for (const r of kept.references) {
        expect(r.url !== undefined || (r.topicId !== undefined && r.sequenceNumber !== undefined)).toBe(true);
        expect(r.what.length).toBeGreaterThan(10);
      }
      expect(kept.references[0]).toEqual({ record: 'call', at: at('10:10'), what: `the LEAVE call #5 for ${POOL}, on the log before the money moved`, topicId: '0.0.1', sequenceNumber: 5, url: leave.ref.url });
      expect(kept.references[1]).toMatchObject({ record: 'receipt', txId: '0.0.7@5', url: 'https://hashscan.io/testnet/transaction/5' });
    }
  });

  it('never stand behind kept or broken without a link: such an answer goes to the arbitrator', () => {
    const early = receipt(9, 'enter', at('11:00'));
    expect(state(lateCalls, history({ receipts: [early] }))).toBe('broken');
    const unlinked = check(lateCalls, history({ receipts: [noLink(early)] }));
    expect(unlinked).toMatchObject({ state: 'pending', needsArbitrator: true, references: [] });
    expect(unlinked.why).toContain('the record reads as broken');
    expect(unlinked.why).toContain('without a link anyone can open');
    // The receipt's own message on the log is a link, and so is a link to the transaction alone.
    const onLog = { ...noLink(early), ref: { topicId: '0.0.1', sequenceNumber: 12, consensusAt: at('11:01'), url: '' } };
    expect(check(lateCalls, history({ receipts: [onLog] }))).toMatchObject({ state: 'broken', references: [{ record: 'receipt', topicId: '0.0.1', sequenceNumber: 12 }] });
    expect(state(lateCalls, history({ receipts: [{ ...noLink(early), url: 'https://hashscan.io/testnet/transaction/9' }] }))).toBe('broken');
    // The same holds for "kept": a clean move whose receipt cannot be opened does not make a clean record.
    const clean = { calls: [published(5, 'LEAVE', at('10:10'))], receipts: [receipt(5, 'exit', at('10:11'))] };
    expect(state(lateCalls, history({ ...clean, readThrough: settled }))).toBe('kept');
    const keptUnlinked = check(lateCalls, history({ calls: clean.calls, receipts: clean.receipts.map(noLink), readThrough: settled }));
    expect(keptUnlinked).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(keptUnlinked.why).toContain('the record reads as kept');
    expect(keptUnlinked.references.map((r) => r.record)).toEqual(['call']);
  });

  it('hold for blemishes too: a dated record with no link breaks nothing by code', () => {
    const clean: LeashPromise = { kind: 'clean-hours', withinHours: 2 };
    const bare = check(clean, history({ blemishes: [{ at: at('10:30'), kind: 'guilty-ruling' }] }));
    expect(bare).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(bare.why).toContain('without a link anyone can open');
    expect(state(clean, history({ blemishes: [{ at: at('10:30'), kind: 'guilty-ruling', url: 'https://hashscan.io/testnet/topic/0.0.3/message/4' }] }))).toBe('broken');
    expect(state(clean, history({ blemishes: [{ at: at('10:30'), kind: 'guilty-ruling', ref: { topicId: '0.0.3', sequenceNumber: 4, consensusAt: at('10:30'), url: 'https://hashscan.io/testnet/topic/0.0.3/message/4' } }] }))).toBe('broken');
  });

  it('take an incident with its place on the log, or with its time alone', () => {
    const slow = logSlowRule({
      decision: { venueId: POOL, word: 'LEAVE', reason: 'r', kind: 'security', evidence: [RECORD], decidedBy: { by: 'model', model: 'm', promptHash: 'p' } },
      seq: 5,
      deadlineMs: 8000,
      at: at('10:30'),
    });
    if (slow.outcome !== 'exit') throw new Error('an exit goes ahead');
    const ref: LogRef = { topicId: '0.0.1', sequenceNumber: 8, consensusAt: at('10:32'), url: 'https://hashscan.io/testnet/topic/0.0.1/message/8' };
    expect(incidentBlemish(slow.incident, ref)).toEqual({ at: at('10:32'), kind: 'incident', what: slow.incident.what, ref });
    expect(incidentBlemish(slow.incident, at('10:32'))).toEqual({ at: at('10:32'), kind: 'incident', what: slow.incident.what });
    // A report with no place on the log still excuses nothing by code: the answer that rests on it cannot be opened.
    const ranAhead = { calls: [published(5, 'LEAVE', at('10:31'))], receipts: [receipt(5, 'exit', at('10:30'))] };
    expect(state(lateCalls, history({ ...ranAhead, blemishes: [incidentBlemish(slow.incident, ref)], readThrough: settled }))).toBe('kept');
    const bare = check(lateCalls, history({ ...ranAhead, blemishes: [incidentBlemish(slow.incident, at('10:32'))], readThrough: settled }));
    expect(bare).toMatchObject({ state: 'pending', needsArbitrator: true });
  });

  it('come with the rule the answer was held to', () => {
    for (const kind of ['no-late-calls', 'clean-hours', 'no-loss-stop'] as const) expect(check({ kind, withinHours: 2 }, history()).needs).toBe(PROMISE_COVERAGE[kind].needs);
  });
});
