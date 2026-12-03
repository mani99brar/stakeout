import { describe, expect, it } from 'vitest';
import { SAMPLE_CASE } from '../../src/court/fixture.js';
import { FIELD_LIMITS, isPlainText } from '../../src/court/template.js';
import { logSlowRule } from '../../src/rules/plain.js';
import {
  checkPromise,
  incidentBlemish,
  parsePromise,
  PROMISE_KINDS,
  PROMISE_MAX_CHARS,
  PromiseError,
  promiseWords,
  renderPromise,
  type Blemish,
  type BooksRecord,
  type LeashPromise,
  type PromiseHistory,
  type ReceiptRecord,
} from '../../src/rules/promise.js';
import type { BookEntry, BooksSnapshot, Decision } from '../../src/types.js';
import { POOL, published, RECORD, STABLE } from './fixtures.js';

// Every request in these tests came into force at 10:00 on 4 December.
const START = '2026-12-04T10:00:00Z';
const at = (hhmm: string, day = '04'): string => `2026-12-${day}T${hhmm}:00Z`;

// Unless a test says otherwise, the record was read in full up to 12:00.
function history(change: Partial<PromiseHistory> = {}): PromiseHistory {
  return { readThrough: at('12:00'), startAt: START, calls: [], receipts: [], blemishes: [], books: [], ...change };
}

const receipt = (callSeq: number, action: ReceiptRecord['action'], consensusAt: string, venueId = POOL): ReceiptRecord => ({ callSeq, action, venueId, consensusAt });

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

describe('what every kind has in common', () => {
  it('is pending until the request is in force', () => {
    for (const p of EVERY) {
      expect(checkPromise(renderPromise(p), history({ startAt: undefined }))).toMatchObject({ state: 'pending', needsArbitrator: false });
    }
  });

  it('is never kept before the record has been read through the deadline', () => {
    // A record that would keep every kind once it reaches the deadline: a books line before the start and
    // one long after, fees already earned, and one clean cycle in each venue.
    const venue = 'hedera:saucerswap-v2:USDC[hts]-HBAR-1500';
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
        books: [
          books(at('09:00'), 500, []),
          books(at('11:00'), 500, [fee(at('10:30'), 20, 'a')], at('09:00')),
          books(at('23:00', '30'), 500, [], at('11:00')),
        ],
      });
    for (const p of EVERY) {
      const line = renderPromise(p);
      const justBefore = new Date(Date.parse(START) + p.withinHours * 3_600_000 - 1000).toISOString();
      expect(checkPromise(line, full(justBefore)).state).toBe('pending');
      expect(checkPromise(line, full(at('23:00', '30')))).toMatchObject({ state: 'kept', needsArbitrator: false });
    }
  });

  it('throws on a time it cannot read rather than letting it pass as clean', () => {
    const line = renderPromise({ kind: 'clean-hours', withinHours: 2 });
    expect(() => checkPromise(line, history({ readThrough: 'all of it' }))).toThrow();
    expect(() => checkPromise(line, history({ startAt: '10 o clock' }))).toThrow();
    expect(() => checkPromise(line, history({ blemishes: [{ at: 'soon', kind: 'incident' }] }))).toThrow();
    expect(() => checkPromise(line, history({ calls: [published(1, 'STAY', 'bad')] }))).toThrow();
    expect(() => checkPromise(line, history({ receipts: [receipt(1, 'exit', 'bad')] }))).toThrow();
    expect(() => checkPromise(line, history({ books: [books('yesterday', 500)] }))).toThrow();
  });
});

describe('no loss stop', () => {
  const p: LeashPromise = { kind: 'no-loss-stop', withinHours: 2 };

  it('is pending while the window runs and kept the moment the record reaches the deadline', () => {
    expect(state(p, history({ readThrough: at('11:59') }))).toBe('pending');
    expect(state(p, history({ readThrough: '2026-12-04T11:59:59.999999999Z' }))).toBe('pending');
    expect(state(p, history({ readThrough: at('12:00') }))).toBe('kept');
    expect(state(p, history({ readThrough: at('18:00') }))).toBe('kept');
  });

  it('is broken by a dated record of the stop firing inside the window', () => {
    const check = checkPromise(renderPromise(p), history({ readThrough: at('10:31'), blemishes: [{ at: at('10:30'), kind: 'loss-stop' }] }));
    expect(check).toMatchObject({ state: 'broken', needsArbitrator: false });
    expect(check.why).toContain('loss stop fired');
  });

  it('is broken by the loss-stop call itself on the log, and not by a labelled drill', () => {
    const stop = published(9, 'LEAVE', at('11:00'), { decidedBy: { by: 'rule', rule: 'loss-stop' } });
    expect(state(p, history({ calls: [stop] }))).toBe('broken');
    const drill = published(9, 'LEAVE', at('11:00'), { decidedBy: { by: 'rule', rule: 'loss-stop' }, drill: true });
    expect(state(p, history({ calls: [drill] }))).toBe('kept');
    const range = published(9, 'LEAVE', at('11:00'), { decidedBy: { by: 'rule', rule: 'range' } });
    expect(state(p, history({ calls: [range] }))).toBe('kept');
  });

  it('counts the last instant of the window, and nothing after it or before the start', () => {
    expect(state(p, history({ blemishes: [{ at: at('12:00'), kind: 'loss-stop' }] }))).toBe('broken');
    expect(state(p, history({ readThrough: at('13:00'), blemishes: [{ at: '2026-12-04T12:00:00.000000001Z', kind: 'loss-stop' }] }))).toBe('kept');
    expect(state(p, history({ blemishes: [{ at: at('09:59'), kind: 'loss-stop' }] }))).toBe('kept');
  });

  it('judges nothing dated after the record was last read in full', () => {
    const ahead = history({ readThrough: at('11:00'), blemishes: [{ at: at('11:30'), kind: 'loss-stop' }] });
    expect(state(p, ahead)).toBe('pending');
    expect(state(p, { ...ahead, readThrough: at('11:30') })).toBe('broken');
  });

  it('is not broken by the other things that can go wrong', () => {
    const others: Blemish[] = [
      { at: at('10:30'), kind: 'guilty-ruling' },
      { at: at('10:40'), kind: 'costly-false-alarm' },
      { at: at('10:50'), kind: 'incident' },
    ];
    expect(state(p, history({ blemishes: others }))).toBe('kept');
  });
});

describe('clean hours', () => {
  const p: LeashPromise = { kind: 'clean-hours', withinHours: 2 };

  it('is kept when the hours end with nothing on the record', () => {
    expect(state(p, history({ readThrough: at('11:59') }))).toBe('pending');
    expect(state(p, history())).toBe('kept');
  });

  it('is broken at once by anything that goes wrong inside the hours', () => {
    for (const kind of ['loss-stop', 'guilty-ruling', 'costly-false-alarm', 'incident'] as const) {
      expect(state(p, history({ readThrough: at('10:31'), blemishes: [{ at: at('10:30'), kind }] }))).toBe('broken');
    }
    const stop = published(9, 'LEAVE', at('11:00'), { decidedBy: { by: 'rule', rule: 'loss-stop' } });
    expect(state(p, history({ calls: [stop] }))).toBe('broken');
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
    expect(state(p, history({ blemishes: [{ at: at('12:00'), kind: 'incident' }] }))).toBe('broken');
    expect(state(p, history({ readThrough: at('13:00'), blemishes: [{ at: '2026-12-04T12:00:00.000000001Z', kind: 'incident' }] }))).toBe('kept');
    expect(state(p, history({ blemishes: [{ at: at('09:59'), kind: 'incident' }] }))).toBe('kept');
  });
});

describe('no late calls', () => {
  const p: LeashPromise = { kind: 'no-late-calls', withinHours: 6 };
  const cleanExit = { calls: [published(5, 'LEAVE', at('11:00'))], receipts: [receipt(5, 'exit', '2026-12-04T11:00:04Z')] };

  it('is pending while the window is open and kept when it closes clean', () => {
    expect(state(p, history({ ...cleanExit, readThrough: at('15:59') }))).toBe('pending');
    expect(state(p, history({ ...cleanExit, readThrough: at('16:00') }))).toBe('kept');
    expect(state(p, history({ readThrough: at('16:00') }))).toBe('kept');
  });

  it('is broken when an entry moved before its call was on the log, or at the very instant of it', () => {
    const early = history({ calls: [published(5, 'RE-ENTER', at('11:00'))], receipts: [receipt(5, 'enter', '2026-12-04T10:59:59Z')] });
    expect(state(p, early)).toBe('broken');
    const sameInstant = history({ calls: [published(5, 'RE-ENTER', at('11:00'))], receipts: [receipt(5, 'enter', at('11:00'))] });
    expect(state(p, sameInstant)).toBe('broken');
    const after = history({ readThrough: at('16:00'), calls: [published(5, 'RE-ENTER', at('11:00'))], receipts: [receipt(5, 'enter', '2026-12-04T11:00:00.000000001Z')] });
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
    expect(state(p, history({ readThrough: at('16:00'), receipts: [receipt(9, 'enter', at('09:00'))] }))).toBe('kept');
    expect(state(p, history({ readThrough: at('20:00'), receipts: [receipt(9, 'enter', at('17:00'))] }))).toBe('kept');
  });

  it('does not judge a receipt dated after the record was last read in full', () => {
    const ahead = history({ readThrough: at('12:00'), receipts: [receipt(9, 'enter', at('13:00'))] });
    expect(state(p, ahead)).toBe('pending');
    expect(state(p, { ...ahead, readThrough: at('13:00') })).toBe('broken');
  });

  it('matches a receipt inside the window to a call made before the window', () => {
    const h = history({ readThrough: at('16:00'), calls: [published(5, 'LEAVE', at('09:59'))], receipts: [receipt(5, 'exit', at('10:01'))] });
    expect(state(p, h)).toBe('kept');
  });
});

describe('an exit that did not wait for a slow log', () => {
  // The LEAVE was decided at 10:30 and missed its publish deadline. The exit went ahead at 10:30:05 and
  // the call itself reached the log at 10:31. The agent reported it.
  const decision: Decision = {
    venueId: POOL,
    word: 'LEAVE',
    reason: 'The freeze key of a token in the pool was used.',
    kind: 'security',
    evidence: [RECORD],
    decidedBy: { by: 'model', model: 'test-model', promptHash: 'p' },
  };
  const landedAt = at('10:31');
  const slow = logSlowRule({ decision, seq: 5, deadlineMs: 8000, at: '2026-12-04T10:30:08Z', landed: { consensusAt: landedAt, url: 'https://hashscan.io/testnet/topic/0.0.1/message/5' } });
  if (slow.outcome !== 'exit') throw new Error('the slow-log rule should let this exit go ahead');
  const late = {
    calls: [published(5, 'LEAVE', landedAt)],
    receipts: [receipt(5, 'exit', '2026-12-04T10:30:05Z')],
    blemishes: [incidentBlemish(slow.incident, at('10:32'))],
  };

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

  it('leaves the promises about a clean record and about late calls kept', () => {
    expect(state({ kind: 'clean-hours', withinHours: 2 }, history(late))).toBe('kept');
    expect(state({ kind: 'no-late-calls', withinHours: 2 }, history(late))).toBe('kept');
    expect(state({ kind: 'no-loss-stop', withinHours: 2 }, history(late))).toBe('kept');
  });

  it('covers the sale that follows a late loss-stop LEAVE: the stop is what counts, not the lateness', () => {
    const stopped = {
      calls: [published(5, 'LEAVE', landedAt, { decidedBy: { by: 'rule', rule: 'loss-stop' } })],
      receipts: [late.receipts[0]!, receipt(5, 'swap', '2026-12-04T10:30:40Z'), receipt(5, 'swap', '2026-12-04T10:31:30Z')],
      blemishes: late.blemishes,
    };
    expect(state({ kind: 'no-late-calls', withinHours: 2 }, history(stopped))).toBe('kept');
    // The stop firing breaks the promises that rule it out, exactly as it would have on a fast log.
    const onTime = { ...stopped, calls: [published(5, 'LEAVE', at('10:30'), { decidedBy: { by: 'rule', rule: 'loss-stop' } })], blemishes: [] };
    for (const kind of ['no-loss-stop', 'clean-hours'] as const) {
      expect(state({ kind, withinHours: 2 }, history(stopped))).toBe('broken');
      expect(state({ kind, withinHours: 2 }, history(onTime))).toBe('broken');
    }
  });

  it('is told apart from a late PARTIAL the same way, and from an incident of any other sort', () => {
    const partial = { ...late, calls: [published(5, 'PARTIAL', landedAt, { fractionBps: 5000 })] };
    expect(state({ kind: 'clean-hours', withinHours: 2 }, history(partial))).toBe('kept');
    // Another incident in the same hours still counts.
    const other: Blemish = { at: at('11:00'), kind: 'incident', what: 'a watcher was down for ten minutes' };
    expect(state({ kind: 'clean-hours', withinHours: 2 }, history({ ...late, blemishes: [...late.blemishes, other] }))).toBe('broken');
  });

  it('does not count toward a clean exit and re-entry', () => {
    const cycle = {
      calls: [...late.calls, published(6, 'RE-ENTER', at('11:00'))],
      receipts: [late.receipts[0]!, receipt(6, 'enter', '2026-12-04T11:00:05Z')],
    };
    const check = checkPromise(renderPromise({ kind: 'clean-exit-reentry', count: 1, withinHours: 2 }), history(cycle));
    expect(check.state).toBe('broken');
    expect(check.why).toContain('0 of 1');
  });

  it('is left unsettled while its call has not reached the record, and goes to the arbitrator if it never does', () => {
    // Read at 10:40, before the call landed: an exit receipt with no call on the record yet.
    const before = { calls: [], receipts: [late.receipts[0]!] };
    for (const kind of ['clean-hours', 'no-late-calls'] as const) {
      const open = checkPromise(renderPromise({ kind, withinHours: 2 }), history({ ...before, readThrough: at('10:40') }));
      expect(open).toMatchObject({ state: 'pending', needsArbitrator: false });
      expect(open.why).toContain('no call on the record yet');
      const closed = checkPromise(renderPromise({ kind, withinHours: 2 }), history({ ...before, readThrough: at('12:00') }));
      expect(closed).toMatchObject({ state: 'pending', needsArbitrator: true });
      // Once the call is read, the same record settles.
      expect(checkPromise(renderPromise({ kind, withinHours: 2 }), history({ ...late, readThrough: at('12:00') })).state).toBe('kept');
    }
  });
});

describe('clean exit and re-entry', () => {
  const p: LeashPromise = { kind: 'clean-exit-reentry', count: 1, withinHours: 6 };
  const closes = at('16:00');
  const cycle = {
    calls: [published(5, 'LEAVE', at('11:00')), published(6, 'RE-ENTER', at('11:30'))],
    receipts: [receipt(5, 'exit', '2026-12-04T11:00:05Z'), receipt(6, 'enter', '2026-12-04T11:30:05Z')],
  };
  const atClose = (h: Partial<PromiseHistory>): string => state(p, history({ ...h, readThrough: closes }));

  it('shows its progress while the window is open, and is kept once the record reaches the deadline', () => {
    const open = checkPromise(renderPromise(p), history({ ...cycle, readThrough: at('11:31') }));
    expect(open.state).toBe('pending');
    expect(open.why).toContain('1 of 1');
    expect(atClose(cycle)).toBe('kept');
  });

  it('is pending with only the exit done, and broken if the window closes that way', () => {
    const half = { calls: [cycle.calls[0]!], receipts: [cycle.receipts[0]!] };
    expect(state(p, history({ ...half, readThrough: at('15:59') }))).toBe('pending');
    const check = checkPromise(renderPromise(p), history({ ...half, readThrough: closes }));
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
    expect(state(two, history({ ...cycle, readThrough: closes }))).toBe('broken');
    expect(state(two, history({ ...second, readThrough: closes }))).toBe('kept');
    expect(state({ ...p, venueId: STABLE }, history({ ...cycle, readThrough: closes }))).toBe('broken');
    expect(state({ ...p, venueId: POOL }, history({ ...cycle, readThrough: closes }))).toBe('kept');
  });
});

// ---------- the money kinds, read from books records ----------

/** A books record: the book's value at a moment and, when lines are given, the lines since `periodStart`. */
function books(when: string, nowUsd: number, entries?: BookEntry[], periodStart?: string): BooksRecord {
  return entries === undefined ? { at: when, capital: { nowUsd } } : { at: when, capital: { nowUsd }, periodStart: periodStart ?? '2026-12-01T00:00:00Z', entries };
}
const fee = (when: string, usd: number, tx: string): BookEntry => ({ side: 'revenue', source: 'pool-fees', at: when, usd, token: 'USDC', amount: BigInt(Math.round(usd * 1e6)), txId: tx });
const sale = (when: string, usd: number, tx: string): BookEntry => ({ side: 'revenue', source: 'check-sale', at: when, usd, token: 'USDC', amount: BigInt(Math.round(usd * 1e6)), txId: tx, counterparty: '0.0.9' });
const data = (when: string, usd: number, tx: string): BookEntry => ({ side: 'cost', source: 'data-purchase', at: when, usd, token: 'USDC', amount: BigInt(Math.round(usd * 1e6)), txId: tx });

describe('drawdown under a percent', () => {
  // The book was worth $500 at the last books record before the request came into force. 7% under is $465.
  const p: LeashPromise = { kind: 'drawdown-under-pct', pct: 7, withinHours: 4 };
  const base = books(at('09:30'), 500);
  const closes = at('14:00');

  it('is kept when the books run to the deadline and never show the fall', () => {
    const h = history({ readThrough: at('15:00'), books: [base, books(at('11:00'), 480), books(at('13:00'), 466), books(closes, 470)] });
    expect(checkPromise(renderPromise(p), h)).toMatchObject({ state: 'kept', needsArbitrator: false });
  });

  it('is broken the moment a books record shows the book at the promised percent below, or lower', () => {
    const exact = checkPromise(renderPromise(p), history({ books: [base, books(at('11:00'), 465)] }));
    expect(exact.state).toBe('broken');
    expect(exact.why).toContain('$465.00');
    expect(exact.why).toContain('$500.00');
    expect(state(p, history({ books: [base, books(at('11:00'), 465.000001)] }))).toBe('pending');
    expect(state(p, history({ books: [base, books(at('11:00'), 300)] }))).toBe('broken');
    // A float product would miss it: 500 * (1 - 0.07) is 464.99999999999994.
    expect(500 * (1 - 0.07)).toBeLessThan(465);
  });

  it('measures from the last books record at or before the start, not from an older or a later one', () => {
    const older = books(at('08:00'), 600); // 7% under 600 would be 558
    expect(state(p, history({ books: [older, base, books(at('11:00'), 550)] }))).toBe('pending');
    expect(state(p, history({ books: [older, books(at('11:00'), 550)] }))).toBe('broken');
    // A record dated at the very start is the value at that moment.
    expect(state(p, history({ books: [base, books(START, 1000), books(at('11:00'), 930)] }))).toBe('broken');
  });

  it('cannot be judged by code without a books record from before the start', () => {
    const check = checkPromise(renderPromise(p), history({ readThrough: at('15:00'), books: [books(at('11:00'), 100), books(closes, 100)] }));
    expect(check).toMatchObject({ state: 'pending', needsArbitrator: true });
    expect(check.why).toContain('no books record');
    expect(checkPromise(renderPromise(p), history({ books: [books(at('09:30'), 0), books(at('11:00'), 0)] }))).toMatchObject({ state: 'pending', needsArbitrator: true });
  });

  it('ignores a fall after the deadline, and one the record has not been read up to', () => {
    const after = history({ readThrough: at('16:00'), books: [base, books(at('13:00'), 490), books(at('15:00'), 100)] });
    expect(state(p, after)).toBe('kept');
    const unread = history({ readThrough: at('11:00'), books: [base, books(at('11:30'), 100)] });
    expect(state(p, unread)).toBe('pending');
    expect(state(p, { ...unread, readThrough: at('11:30') })).toBe('broken');
    expect(state(p, history({ readThrough: at('15:00'), books: [base, books(closes, 465)] }))).toBe('broken');
  });

  it('is not kept on silence: the books must reach the deadline', () => {
    const silent = history({ readThrough: at('18:00'), books: [base, books(at('11:00'), 490)] });
    const check = checkPromise(renderPromise(p), silent);
    expect(check).toMatchObject({ state: 'pending', needsArbitrator: false });
    expect(check.why).toContain('no books record at or after the deadline');
    expect(state(p, { ...silent, books: [...silent.books, books(at('14:30'), 490)] })).toBe('kept');
  });

  it('takes a whole books snapshot as it is', () => {
    const snapshot: BooksSnapshot = {
      at: at('11:00'),
      periodStart: at('10:00'),
      entries: [],
      totals: { revenueUsd: 0, costUsd: 0, operatingProfitUsd: 0 },
      capital: { startUsd: 500, nowUsd: 460, holdUsd: 470, ghostUsd: 470, twinUsd: 470 },
    };
    expect(state(p, history({ books: [base, snapshot] }))).toBe('broken');
  });
});

describe('fees of at least an amount', () => {
  const p: LeashPromise = { kind: 'fees-at-least-usd', usd: 10, withinHours: 4 };
  const closes = at('14:00');

  it('adds up the pool-fee lines dated inside the window, and nothing else', () => {
    const lines = [
      fee(at('09:00'), 50, 'before'), // before the request came into force
      fee(at('10:30'), 4, 'a'),
      fee(at('12:00'), 5.99, 'b'),
      sale(at('12:30'), 100, 'c'), // a sale is revenue, not a pool fee
      data(at('12:40'), 100, 'd'),
      fee(at('14:30'), 50, 'after'), // after the deadline
    ];
    const short = checkPromise(renderPromise(p), history({ readThrough: at('15:00'), books: [books(at('15:00'), 500, lines)] }));
    expect(short.state).toBe('broken');
    expect(short.why).toContain('$9.99 of $10.00');
    const enough = [...lines, fee(closes, 0.01, 'e')]; // dated at the last instant of the window
    expect(state(p, history({ readThrough: at('15:00'), books: [books(at('15:00'), 500, enough)] }))).toBe('kept');
  });

  it('is not called kept before the deadline even with the amount already earned', () => {
    const early = checkPromise(renderPromise(p), history({ readThrough: at('11:00'), books: [books(at('11:00'), 500, [fee(at('10:30'), 25, 'a')])] }));
    expect(early).toMatchObject({ state: 'pending', needsArbitrator: false });
    expect(early.why).toContain('already');
    expect(state(p, history({ readThrough: closes, books: [books(at('11:00'), 500, [fee(at('10:30'), 25, 'a')])] }))).toBe('kept');
  });

  it('counts a line once however many overlapping records repeat it', () => {
    const first = books(at('11:00'), 500, [fee(at('10:30'), 6, 'a')]);
    const second = books(closes, 500, [fee(at('10:30'), 6, 'a'), fee(at('13:00'), 3, 'b')]);
    const check = checkPromise(renderPromise(p), history({ readThrough: closes, books: [first, second] }));
    expect(check.state).toBe('broken');
    expect(check.why).toContain('$9.00 of $10.00');
  });

  it('is not called broken while the lines read do not cover the whole window', () => {
    // Hourly records with one hour missing: 12:00 to 13:00 was never read.
    const gappy = [
      books(at('11:00'), 500, [fee(at('10:30'), 3, 'a')], at('09:00')),
      books(at('12:00'), 500, [fee(at('11:30'), 3, 'b')], at('11:00')),
      books(closes, 500, [fee(at('13:30'), 3, 'd')], at('13:00')),
    ];
    const check = checkPromise(renderPromise(p), history({ readThrough: closes, books: gappy }));
    expect(check).toMatchObject({ state: 'pending', needsArbitrator: false });
    expect(check.why).toContain('do not cover');
    const whole = [...gappy, books(at('13:00'), 500, [fee(at('12:30'), 0.5, 'c')], at('12:00'))];
    expect(state(p, history({ readThrough: closes, books: whole }))).toBe('broken');
    expect(state(p, history({ readThrough: closes, books: [...gappy, books(at('13:00'), 500, [fee(at('12:30'), 1, 'c')], at('12:00'))] }))).toBe('kept');
    // Records that carry a value and no lines say nothing about fees.
    expect(state(p, history({ readThrough: closes, books: [books(at('09:00'), 500), books(closes, 500)] }))).toBe('pending');
  });
});

describe('data spend of at most an amount per day', () => {
  // A 48-hour window from 10:00 on the 4th touches three UTC days.
  const p: LeashPromise = { kind: 'data-spend-at-most-usd-per-day', usd: 3, withinHours: 48 };
  const closes = at('10:00', '06');
  const upTo = (lines: BookEntry[], when = closes): PromiseHistory => history({ readThrough: when, books: [books(when, 500, lines)] });

  it('is kept when no UTC day in the window passes the amount', () => {
    const lines = [data(at('11:00'), 2, 'a'), data(at('23:59'), 1, 'b'), data(at('00:01', '05'), 3, 'c'), data(at('09:00', '06'), 3, 'd')];
    expect(checkPromise(renderPromise(p), upTo(lines))).toMatchObject({ state: 'kept', needsArbitrator: false });
  });

  it('is broken by one day over the amount, as soon as the books show it', () => {
    const lines = [data(at('11:00'), 2, 'a'), data(at('23:59'), 1.01, 'b')];
    const check = checkPromise(renderPromise(p), upTo(lines, at('00:30', '05')));
    expect(check.state).toBe('broken');
    expect(check.why).toContain('$3.01');
    expect(check.why).toContain('2026-12-04');
  });

  it('adds up a day by the UTC calendar, and only lines for paid data inside the window', () => {
    // $2 late on the 4th and $2 early on the 5th are two days.
    expect(state(p, upTo([data(at('23:00'), 2, 'a'), data(at('01:00', '05'), 2, 'b')]))).toBe('kept');
    // Spend from before the request came into force, or after the deadline, is not part of it.
    expect(state(p, upTo([data(at('09:00'), 50, 'a'), data(at('11:00'), 3, 'b'), data(at('10:01', '06'), 50, 'c')], at('12:00', '06')))).toBe('kept');
    // A network fee is a cost, not paid data.
    const networkFee: BookEntry = { side: 'cost', source: 'network-fee', at: at('11:00'), usd: 50, token: 'HBAR', amount: 5n, txId: 'n' };
    expect(state(p, upTo([networkFee]))).toBe('kept');
  });

  it('is pending while the window is open, and at the deadline until the books lines cover the window', () => {
    expect(state(p, upTo([data(at('11:00'), 1, 'a')], at('12:00', '05')))).toBe('pending');
    const partial = history({ readThrough: closes, books: [books(at('10:00', '05'), 500, [data(at('11:00'), 1, 'a')])] });
    const check = checkPromise(renderPromise(p), partial);
    expect(check).toMatchObject({ state: 'pending', needsArbitrator: false });
    expect(check.why).toContain('do not cover');
  });
});
