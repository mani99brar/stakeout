import { describe, expect, it } from 'vitest';
import {
  checkPromise,
  checkPromiseDetail,
  describePromise,
  encodePromise,
  parsePromise,
  PROMISE_FORMAT,
  type PromiseHistory,
} from '../../src/rules/promise.js';
import type { Proposal } from '../../src/types.js';
import { leash, POOL, published, STABLE } from './fixtures.js';

const START = '2026-12-04T10:00:00Z';
const at = (hhmm: string, day = '04'): string => `2026-12-${day}T${hhmm}:00Z`;

// Unless a test says otherwise, the record was read in full up to `now`.
function history(change: Partial<PromiseHistory> = {}): PromiseHistory {
  const h = { now: at('12:00'), startAt: START, calls: [], receipts: [], blemishes: [], ...change };
  return { readThrough: h.now, ...h };
}

const receipt = (callSeq: number, action: 'enter' | 'exit' | 'swap' | 'collect', consensusAt: string, venueId = POOL) => ({
  callSeq,
  action,
  venueId,
  consensusAt,
});

describe('the promise format', () => {
  it('travels as a string inside a leash request and reads back the same', () => {
    const text = encodePromise({ withinHours: 24, terms: [{ kind: 'clean-hours', hours: 24 }, { kind: 'no-late-calls' }] });
    const proposal: Proposal = {
      id: 'leash-4',
      kind: 'leash',
      at: at('06:00'),
      challengeEndsAt: START,
      promise: text,
      body: { kind: 'leash', leash: leash({ version: 4, maxTotalUsd: 2000 }), why: 'more room' },
    };
    expect(parsePromise(proposal.promise!)).toEqual({
      format: PROMISE_FORMAT,
      withinHours: 24,
      terms: [{ kind: 'clean-hours', hours: 24 }, { kind: 'no-late-calls' }],
    });
  });

  it('says the promise in plain words', () => {
    const p = parsePromise(
      encodePromise({ withinHours: 24, terms: [{ kind: 'clean-hours', hours: 12 }, { kind: 'clean-exit-reentry', count: 1 }, { kind: 'no-late-calls' }] }),
    );
    const words = describePromise(p);
    expect(words).toContain('Within 24 hours of the grant');
    expect(words).toContain('12 clean hours');
    expect(words).toContain('1 clean exit and re-entry');
    expect(words).toContain('no money moved before its call was public');
  });

  it('refuses to parse anything it cannot read, and checks it as pending, never kept', () => {
    const bad = [
      'I will be good',
      '',
      '{',
      'null',
      '[]',
      JSON.stringify({ withinHours: 24, terms: [{ kind: 'no-late-calls' }] }), // no format marker
      JSON.stringify({ format: PROMISE_FORMAT, withinHours: 24, terms: [] }),
      JSON.stringify({ format: PROMISE_FORMAT, withinHours: 0, terms: [{ kind: 'no-late-calls' }] }),
      JSON.stringify({ format: PROMISE_FORMAT, withinHours: 24, terms: [{ kind: 'be-nice' }] }),
      JSON.stringify({ format: PROMISE_FORMAT, withinHours: 24, terms: [{ kind: 'clean-hours', hours: 48 }] }),
      JSON.stringify({ format: PROMISE_FORMAT, withinHours: 24, terms: [{ kind: 'clean-hours' }] }),
      JSON.stringify({ format: PROMISE_FORMAT, withinHours: 24, terms: [{ kind: 'clean-exit-reentry', count: 0 }] }),
      JSON.stringify({ format: PROMISE_FORMAT, withinHours: 24, terms: [{ kind: 'clean-exit-reentry', count: 1.5 }] }),
    ];
    for (const text of bad) {
      expect(() => parsePromise(text)).toThrow();
      expect(checkPromise(text, history({ now: at('23:00', '09') }))).toBe('pending');
    }
    expect(() => encodePromise({ withinHours: 24, terms: [] })).toThrow();
  });

  it('checks a promise in a format it does not know as pending, with the reason', () => {
    const next = JSON.stringify({ format: 'stakeout-promise/2', withinHours: 1, terms: [{ kind: 'no-late-calls' }] });
    const detail = checkPromiseDetail(next, history({ now: at('23:00') }));
    expect(detail.state).toBe('pending');
    expect(detail.terms).toEqual([]);
    expect(detail.unreadable).toContain(PROMISE_FORMAT);
  });

  it('does not let an empty slot in the list of terms pass as a promise with nothing to check', () => {
    const holes = { format: PROMISE_FORMAT, withinHours: 1, terms: new Array(1) } as unknown as Parameters<typeof checkPromise>[0];
    expect(checkPromise(holes, history({ now: at('23:00') }))).toBe('pending');
    expect(() => encodePromise({ withinHours: 1, terms: new Array(1) })).toThrow();
  });
});

describe('N clean hours', () => {
  const promise = encodePromise({ withinHours: 24, terms: [{ kind: 'clean-hours', hours: 2 }] });

  it('is pending until the grant is in force', () => {
    expect(checkPromise(promise, history({ startAt: undefined }))).toBe('pending');
  });

  it('is pending while the hours run, and kept the moment they are up', () => {
    expect(checkPromise(promise, history({ now: at('11:59') }))).toBe('pending');
    expect(checkPromise(promise, history({ now: '2026-12-04T11:59:59.999999999Z' }))).toBe('pending');
    expect(checkPromise(promise, history({ now: at('12:00') }))).toBe('kept');
    expect(checkPromise(promise, history({ now: at('18:00') }))).toBe('kept');
  });

  it('is kept only on a record read in full through the end of the hours', () => {
    // The hours ended at 12:00. A record read only up to 11:00 proves nothing about the last hour.
    const detail = checkPromiseDetail(promise, history({ now: at('18:00'), readThrough: at('11:00') }));
    expect(detail.state).toBe('pending');
    expect(detail.terms[0]!.why).toContain('read');
    expect(checkPromise(promise, history({ now: at('18:00'), readThrough: at('12:00') }))).toBe('kept');
    // What was found inside the part that was read still breaks it at once.
    const found = history({ now: at('18:00'), readThrough: at('11:00'), blemishes: [{ at: at('10:30'), kind: 'incident' }] });
    expect(checkPromise(promise, found)).toBe('broken');
    expect(() => checkPromise(promise, history({ readThrough: 'all of it' }))).toThrow();
  });

  it('is broken at once by anything that goes wrong inside the hours', () => {
    for (const kind of ['loss-stop', 'guilty-ruling', 'costly-false-alarm', 'incident'] as const) {
      expect(checkPromise(promise, history({ now: at('10:31'), blemishes: [{ at: at('10:30'), kind }] }))).toBe('broken');
    }
  });

  it('counts the last instant of the hours, and nothing after it or before the grant', () => {
    expect(checkPromise(promise, history({ blemishes: [{ at: at('12:00'), kind: 'incident' }] }))).toBe('broken');
    expect(checkPromise(promise, history({ now: at('13:00'), blemishes: [{ at: '2026-12-04T12:00:00.000000001Z', kind: 'incident' }] }))).toBe('kept');
    expect(checkPromise(promise, history({ blemishes: [{ at: at('09:59'), kind: 'incident' }] }))).toBe('kept');
  });

  it('is broken by a late call inside the hours, found from the record itself', () => {
    const h = history({
      now: at('11:00'),
      calls: [published(5, 'LEAVE', at('10:30'))],
      receipts: [receipt(5, 'exit', '2026-12-04T10:29:58Z')], // the money moved two seconds before the call was public
    });
    const detail = checkPromiseDetail(promise, h);
    expect(detail.state).toBe('broken');
    expect(detail.terms[0]!.why).toContain('no call on the log before it');
  });

  it('reads Hedera consensus timestamps as well as ISO times', () => {
    // 1796378400 is 2026-12-04T10:00:00Z; the receipt lands 90 minutes later, one nanosecond before its call
    const h = history({
      now: at('13:00'),
      calls: [published(5, 'LEAVE', '1796383800.000000001')],
      receipts: [receipt(5, 'exit', '1796383800.000000000')],
    });
    expect(checkPromise(promise, h)).toBe('broken');
  });

  it('throws on a time it cannot read rather than letting it pass as clean', () => {
    expect(() => checkPromise(promise, history({ blemishes: [{ at: 'soon', kind: 'incident' }] }))).toThrow();
    expect(() => checkPromise(promise, history({ now: 'now' }))).toThrow();
    expect(() => checkPromise(promise, history({ startAt: '10 o clock' }))).toThrow();
    expect(() => checkPromise(promise, history({ calls: [published(1, 'STAY', 'bad')] }))).toThrow();
    expect(() => checkPromise(promise, history({ receipts: [receipt(1, 'exit', 'bad')] }))).toThrow();
  });
});

describe('no late calls', () => {
  const promise = encodePromise({ withinHours: 6, terms: [{ kind: 'no-late-calls' }] });
  const cleanExit = { calls: [published(5, 'LEAVE', at('11:00'))], receipts: [receipt(5, 'exit', '2026-12-04T11:00:04Z')] };

  it('is pending while the window is open and kept when it closes clean', () => {
    expect(checkPromise(promise, history({ ...cleanExit, now: at('15:59') }))).toBe('pending');
    expect(checkPromise(promise, history({ ...cleanExit, now: at('16:00') }))).toBe('kept');
    expect(checkPromise(promise, history({ now: at('16:00') }))).toBe('kept');
  });

  it('is pending, not kept, while the record has not been read to the end of the window', () => {
    expect(checkPromise(promise, history({ ...cleanExit, now: at('16:00'), readThrough: at('15:00') }))).toBe('pending');
    // A receipt past the last full read is not judged yet: its call may simply not have been read.
    const ahead = history({ now: at('16:00'), readThrough: at('12:00'), receipts: [receipt(9, 'swap', at('13:00'))] });
    expect(checkPromise(promise, ahead)).toBe('pending');
    expect(checkPromise(promise, { ...ahead, readThrough: at('13:00') })).toBe('broken');
  });

  it('is broken when money moved before its call was on the log', () => {
    const h = history({ calls: [published(5, 'LEAVE', at('11:00'))], receipts: [receipt(5, 'exit', '2026-12-04T10:59:59Z')] });
    expect(checkPromise(promise, h)).toBe('broken');
  });

  it('is broken when money moved at the very instant of the call: the call must come first', () => {
    const h = history({ calls: [published(5, 'LEAVE', at('11:00'))], receipts: [receipt(5, 'exit', at('11:00'))] });
    expect(checkPromise(promise, h)).toBe('broken');
    const after = history({ calls: [published(5, 'LEAVE', at('11:00'))], receipts: [receipt(5, 'exit', '2026-12-04T11:00:00.000000001Z')], now: at('16:00') });
    expect(checkPromise(promise, after)).toBe('kept');
  });

  it('is broken when money moved with no call on the log at all, or with a call for another venue', () => {
    expect(checkPromise(promise, history({ receipts: [receipt(9, 'swap', at('11:00'))] }))).toBe('broken');
    const wrongVenue = history({ calls: [published(5, 'LEAVE', at('11:00'), { venueId: STABLE })], receipts: [receipt(5, 'exit', at('11:01'))] });
    expect(checkPromise(promise, wrongVenue)).toBe('broken');
  });

  it('ignores a late call from before the grant or after the window', () => {
    const before = history({ now: at('16:00'), receipts: [receipt(9, 'exit', at('09:00'))] });
    expect(checkPromise(promise, before)).toBe('kept');
    const afterWindow = history({ now: at('20:00'), receipts: [receipt(9, 'exit', at('17:00'))] });
    expect(checkPromise(promise, afterWindow)).toBe('kept');
  });

  it('matches a receipt inside the window to a call made before the window', () => {
    const h = history({ now: at('16:00'), calls: [published(5, 'LEAVE', at('09:59'))], receipts: [receipt(5, 'exit', at('10:01'))] });
    expect(checkPromise(promise, h)).toBe('kept');
  });
});

describe('one clean exit and re-entry', () => {
  const promise = encodePromise({ withinHours: 6, terms: [{ kind: 'clean-exit-reentry', count: 1 }] });
  const cycle = {
    calls: [published(5, 'LEAVE', at('11:00')), published(6, 'RE-ENTER', at('11:30'))],
    receipts: [receipt(5, 'exit', '2026-12-04T11:00:05Z'), receipt(6, 'enter', '2026-12-04T11:30:05Z')],
  };

  it('is kept as soon as the cycle is on the record', () => {
    expect(checkPromise(promise, history({ ...cycle, now: at('11:31') }))).toBe('kept');
  });

  it('is pending with only the exit done, and broken if the window closes that way', () => {
    const half = { calls: [cycle.calls[0]!], receipts: [cycle.receipts[0]!] };
    expect(checkPromise(promise, history({ ...half, now: at('15:59') }))).toBe('pending');
    const detail = checkPromiseDetail(promise, history({ ...half, now: at('16:00') }));
    expect(detail.state).toBe('broken');
    expect(detail.terms[0]!.why).toContain('0 of 1');
  });

  it('is not broken for a missing cycle until the record was read to the end of the window', () => {
    const half = { calls: [cycle.calls[0]!], receipts: [cycle.receipts[0]!] };
    expect(checkPromise(promise, history({ ...half, now: at('16:00'), readThrough: at('12:00') }))).toBe('pending');
  });

  it('does not count a cycle whose LEAVE was said before the grant', () => {
    const h = history({
      now: at('12:00'),
      calls: [published(5, 'LEAVE', at('09:59')), published(6, 'RE-ENTER', at('10:01'))],
      receipts: [receipt(5, 'exit', at('10:02')), receipt(6, 'enter', at('10:03'))],
    });
    expect(checkPromise(promise, h)).toBe('pending');
  });

  it('does not count a cycle whose RE-ENTER was said before the exit happened', () => {
    const h = history({
      now: at('12:00'),
      calls: [published(5, 'LEAVE', at('11:00')), published(6, 'RE-ENTER', at('11:01'))],
      receipts: [receipt(5, 'exit', at('11:02')), receipt(6, 'enter', at('11:03'))],
    });
    expect(checkPromise(promise, h)).toBe('pending');
    const sameInstant = { ...h, calls: [h.calls[0]!, published(6, 'RE-ENTER', at('11:02'))] };
    expect(checkPromise(promise, sameInstant)).toBe('pending');
    const inOrder = { ...h, calls: [h.calls[0]!, published(6, 'RE-ENTER', '2026-12-04T11:02:00.000000001Z')] };
    expect(checkPromise(promise, inOrder)).toBe('kept');
  });

  it('does not count a cycle whose exit was late', () => {
    const lateExit = { calls: cycle.calls, receipts: [receipt(5, 'exit', '2026-12-04T10:59:00Z'), cycle.receipts[1]!] };
    expect(checkPromise(promise, history({ ...lateExit, now: at('12:00') }))).toBe('pending');
  });

  it('does not count a cycle whose re-entry was late', () => {
    const lateEntry = { calls: cycle.calls, receipts: [cycle.receipts[0]!, receipt(6, 'enter', '2026-12-04T11:29:00Z')] };
    expect(checkPromise(promise, history({ ...lateEntry, now: at('12:00') }))).toBe('pending');
  });

  it('does not count a partial exit, or an entry under any other word', () => {
    const partial = { calls: [published(5, 'PARTIAL', at('11:00')), cycle.calls[1]!], receipts: cycle.receipts };
    expect(checkPromise(promise, history({ ...partial, now: at('12:00') }))).toBe('pending');
    const wrongWord = { calls: [cycle.calls[0]!, published(6, 'STAY', at('11:30'))], receipts: cycle.receipts };
    expect(checkPromise(promise, history({ ...wrongWord, now: at('12:00') }))).toBe('pending');
  });

  it('needs the exit and the re-entry in the same venue', () => {
    const split = {
      calls: [cycle.calls[0]!, published(6, 'RE-ENTER', at('11:30'), { venueId: STABLE })],
      receipts: [cycle.receipts[0]!, receipt(6, 'enter', '2026-12-04T11:30:05Z', STABLE)],
    };
    expect(checkPromise(promise, history({ ...split, now: at('12:00') }))).toBe('pending');
  });

  it('does not count a cycle from before the grant', () => {
    const early = {
      calls: [published(5, 'LEAVE', at('08:00')), published(6, 'RE-ENTER', at('08:30'))],
      receipts: [receipt(5, 'exit', '2026-12-04T08:00:05Z'), receipt(6, 'enter', '2026-12-04T08:30:05Z')],
    };
    expect(checkPromise(promise, history({ ...early, now: at('12:00') }))).toBe('pending');
  });

  it('counts cycles, and can be tied to one venue', () => {
    const two = encodePromise({ withinHours: 6, terms: [{ kind: 'clean-exit-reentry', count: 2 }] });
    const second = {
      calls: [...cycle.calls, published(7, 'LEAVE', at('12:00')), published(8, 'RE-ENTER', at('12:30'))],
      receipts: [...cycle.receipts, receipt(7, 'exit', '2026-12-04T12:00:05Z'), receipt(8, 'enter', '2026-12-04T12:30:05Z')],
    };
    expect(checkPromise(two, history({ ...cycle, now: at('13:00') }))).toBe('pending');
    expect(checkPromise(two, history({ ...second, now: at('13:00') }))).toBe('kept');
    const elsewhere = encodePromise({ withinHours: 6, terms: [{ kind: 'clean-exit-reentry', count: 1, venueId: STABLE }] });
    expect(checkPromise(elsewhere, history({ ...cycle, now: at('13:00') }))).toBe('pending');
    const here = encodePromise({ withinHours: 6, terms: [{ kind: 'clean-exit-reentry', count: 1, venueId: POOL }] });
    expect(checkPromise(here, history({ ...cycle, now: at('13:00') }))).toBe('kept');
  });
});

describe('several terms in one promise', () => {
  const promise = encodePromise({
    withinHours: 6,
    terms: [{ kind: 'clean-hours', hours: 2 }, { kind: 'clean-exit-reentry', count: 1 }, { kind: 'no-late-calls' }],
  });
  const cycle = {
    calls: [published(5, 'LEAVE', at('11:00')), published(6, 'RE-ENTER', at('11:30'))],
    receipts: [receipt(5, 'exit', '2026-12-04T11:00:05Z'), receipt(6, 'enter', '2026-12-04T11:30:05Z')],
  };

  it('is pending until every term is kept', () => {
    const detail = checkPromiseDetail(promise, history({ ...cycle, now: at('13:00') }));
    expect(detail.terms.map((t) => t.state)).toEqual(['kept', 'kept', 'pending']);
    expect(detail.state).toBe('pending');
  });

  it('is kept once all are', () => {
    expect(checkPromise(promise, history({ ...cycle, now: at('16:00') }))).toBe('kept');
  });

  it('is broken as soon as one is, even with the others kept or pending', () => {
    const lateSwap = { calls: cycle.calls, receipts: [...cycle.receipts, receipt(99, 'swap', at('14:00'))] };
    const detail = checkPromiseDetail(promise, history({ ...lateSwap, now: at('14:01') }));
    expect(detail.terms.map((t) => t.state)).toEqual(['kept', 'kept', 'broken']);
    expect(detail.state).toBe('broken');
  });
});
