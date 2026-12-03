import { describe, expect, it } from 'vitest';
import { fieldProblems } from '../../src/court/template.js';
import { checkAction } from '../../src/leash/guard.js';
import * as request from '../../src/leash/request.js';
import { buildLeashRequest, describeLeashChange, LeashRequestError, type LeashWish } from '../../src/leash/request.js';
import { ProposalSchema } from '../../src/log/schema.js';
import { checkPromise, parsePromise, PROMISE_KINDS, renderPromise, type LeashPromise } from '../../src/rules/promise.js';
import { AT, context, leash, POOL, profile, STABLE, TOKEN, usdc, USDC, venueState } from './fixtures.js';

const promise: LeashPromise = { kind: 'drawdown-under-pct', pct: 4, withinHours: 72 };
const wish = (over: Partial<LeashWish> = {}): LeashWish => ({ why: 'The first $500 earned fees for three days with no alarm.', promise, ...over });
describe('a leash request', () => {
  it('is a proposal of kind leash with a four-hour challenge period', () => {
    const p = buildLeashRequest(leash(), wish({ maxTotalUsd: 2000 }), { now: AT });
    expect(p.kind).toBe('leash');
    expect(p.body.kind).toBe('leash');
    expect(p.at).toBe(AT);
    expect(p.challengeEndsAt).toBe('2026-12-04T14:00:00.000Z');
    expect(p.id).toMatch(/^leash-v2-[0-9a-f]{12}$/);
  });

  it('may add several tokens, raise caps and ask for paid data in one request', () => {
    const p = buildLeashRequest(
      leash(),
      wish({
        addVenues: [TOKEN, 'hedera:token:HBARX'],
        maxTotalUsd: 2000,
        maxUsdByGrade: { A: 1000, B: 600 },
        maxMovingUsd: 900,
        paidData: { sources: ['x'], usdPerDay: 3 },
      }),
      { now: AT },
    );
    if (p.body.kind !== 'leash') throw new Error('not a leash proposal');
    const next = p.body.leash;
    expect(next.allowedVenues).toEqual([POOL, STABLE, TOKEN, 'hedera:token:HBARX']);
    expect(next.maxTotalUsd).toBe(2000);
    expect(next.maxUsdByGrade).toEqual({ A: 1000, B: 600, C: 50, D: 0 });
    expect(next.maxMovingUsd).toBe(900);
    expect(next.paidSources).toEqual(['x']);
    expect(next.dataBudgetUsdPerDay).toBe(3);
    expect(p.body.costUsdPerDay).toBe(3);
    expect(next.version).toBe(2);
  });

  it('carries no daily price when it asks for no paid data', () => {
    const p = buildLeashRequest(leash(), wish({ addVenues: [TOKEN] }), { now: AT });
    expect(p.body.kind === 'leash' && 'costUsdPerDay' in p.body).toBe(false);
  });

  it('changes nothing else: floor, loss stop, network and exit-only are copied', () => {
    const current = leash({ exitOnly: true, securityFloor: 71, lossStopPct: null });
    const p = buildLeashRequest(current, wish({ maxTotalUsd: 900 }), { now: AT });
    if (p.body.kind !== 'leash') throw new Error('not a leash proposal');
    expect(p.body.leash).toEqual({ ...current, version: 2, maxTotalUsd: 900 });
  });

  it('keeps grade D at zero, whatever is wished', () => {
    const bad = { maxUsdByGrade: { D: 100 } } as unknown as Partial<LeashWish>;
    expect(() => buildLeashRequest(leash(), wish(bad), { now: AT })).toThrow(LeashRequestError);
  });

  it('does not change the leash it was built from', () => {
    const current = leash();
    const before = JSON.stringify(current);
    buildLeashRequest(current, wish({ addVenues: [TOKEN], maxUsdByGrade: { A: 900 }, paidData: { sources: ['x'], usdPerDay: 1 } }), { now: AT });
    expect(JSON.stringify(current)).toBe(before);
  });

  it('refuses a wish that asks for less', () => {
    expect(() => buildLeashRequest(leash(), wish({ maxTotalUsd: 400 }), { now: AT })).toThrow(/only lengthen/);
    expect(() => buildLeashRequest(leash(), wish({ maxUsdByGrade: { B: 100 } }), { now: AT })).toThrow(/only lengthen/);
    expect(() => buildLeashRequest(leash(), wish({ maxMovingUsd: 0 }), { now: AT })).toThrow(/only lengthen/);
  });

  it('refuses a wish that asks for nothing', () => {
    expect(() => buildLeashRequest(leash(), wish(), { now: AT })).toThrow(/asks for nothing/);
    expect(() => buildLeashRequest(leash(), wish({ addVenues: [POOL], maxTotalUsd: 500 }), { now: AT })).toThrow(/asks for nothing/);
  });

  it('refuses numbers that are not amounts', () => {
    expect(() => buildLeashRequest(leash(), wish({ maxTotalUsd: Number.NaN }), { now: AT })).toThrow(LeashRequestError);
    expect(() => buildLeashRequest(leash(), wish({ maxTotalUsd: Number.POSITIVE_INFINITY }), { now: AT })).toThrow(LeashRequestError);
    expect(() => buildLeashRequest(leash(), wish({ paidData: { sources: ['x'], usdPerDay: 0 } }), { now: AT })).toThrow(/price per day/);
    expect(() => buildLeashRequest(leash(), wish({ paidData: { sources: [], usdPerDay: 2 } }), { now: AT })).toThrow(/named source/);
  });

  it('refuses a request without a reason, a date or a checkable promise', () => {
    expect(() => buildLeashRequest(leash(), wish({ maxTotalUsd: 900, why: ' ' }), { now: AT })).toThrow(/reason/);
    expect(() => buildLeashRequest(leash(), wish({ maxTotalUsd: 900 }), { now: 'soon' })).toThrow(/not a date/);
    const vague = { kind: 'be-careful', withinHours: 10 } as unknown as LeashPromise;
    expect(() => buildLeashRequest(leash(), wish({ maxTotalUsd: 900, promise: vague }), { now: AT })).toThrow(LeashRequestError);
    expect(() => buildLeashRequest(leash(), wish({ maxTotalUsd: 900, promise: { kind: 'drawdown-under-pct', pct: 0, withinHours: 72 } }), { now: AT })).toThrow(LeashRequestError);
  });

  it('never has a challenge period shorter than four hours, and a longer one gets its own id', () => {
    const w = wish({ maxTotalUsd: 900 });
    expect(() => buildLeashRequest(leash(), w, { now: AT, challengeHours: 1 / 3600 })).toThrow(/cannot be shorter/);
    expect(() => buildLeashRequest(leash(), w, { now: AT, challengeHours: 3.99 })).toThrow(LeashRequestError);
    expect(() => buildLeashRequest(leash(), w, { now: AT, challengeHours: Number.NaN })).toThrow(LeashRequestError);
    expect(() => buildLeashRequest(leash(), w, { now: AT, challengeHours: Infinity })).toThrow(LeashRequestError);
    const standard = buildLeashRequest(leash(), w, { now: AT });
    const longer = buildLeashRequest(leash(), w, { now: AT, challengeHours: 8 });
    expect(longer.challengeEndsAt).toBe('2026-12-04T18:00:00.000Z');
    expect(longer.id).not.toBe(standard.id);
  });

  it('gives the same id for the same request and another id for another', () => {
    const a = buildLeashRequest(leash(), wish({ maxTotalUsd: 900 }), { now: AT });
    const b = buildLeashRequest(leash(), wish({ maxTotalUsd: 900 }), { now: AT });
    const c = buildLeashRequest(leash(), wish({ maxTotalUsd: 901 }), { now: AT });
    expect(a.id).toBe(b.id);
    expect(a.id).not.toBe(c.id);
  });

  it('moves no limit by itself: the leash check still reads the leash in force', () => {
    const current = leash();
    const ctx = context({ leash: current, profiles: [profile(TOKEN, 'A', 'moving')], venues: [venueState(TOKEN)] });
    buildLeashRequest(current, wish({ addVenues: [TOKEN] }), { now: AT });
    expect(checkAction({ kind: 'enter', venueId: TOKEN, give: [{ token: USDC, amount: usdc(10) }], min: [] }, ctx).ok).toBe(false);
  });

  it('describes the change in plain lines', () => {
    const p = buildLeashRequest(leash(), wish({ addVenues: [TOKEN], maxTotalUsd: 2000, paidData: { sources: ['x'], usdPerDay: 3 } }), { now: AT });
    if (p.body.kind !== 'leash') throw new Error('not a leash proposal');
    expect(describeLeashChange(leash(), p.body.leash)).toEqual([
      'adds 1 venue: ' + TOKEN,
      'total cap $500 -> $2000',
      'adds paid data: x',
      'data budget $0 -> $3 a day',
    ]);
  });
});

describe('the promise in a request', () => {
  const all: LeashPromise[] = [
    { kind: 'no-loss-stop', withinHours: 48 },
    { kind: 'drawdown-under-pct', pct: 4.5, withinHours: 72 },
    { kind: 'fees-at-least-usd', usd: 12.5, withinHours: 168 },
    { kind: 'data-spend-at-most-usd-per-day', usd: 3, withinHours: 24 },
    { kind: 'clean-hours', withinHours: 24 },
    { kind: 'clean-exit-reentry', count: 1, venueId: POOL, withinHours: 12 },
    { kind: 'no-late-calls', withinHours: 24 },
  ];
  const ask = (p: LeashPromise) => buildLeashRequest(leash(), wish({ maxTotalUsd: 900, promise: p }), { now: AT });

  it('is written by the one promise module, for every kind, and reads back the same', () => {
    expect(all.map((p) => p.kind)).toEqual([...PROMISE_KINDS]);
    for (const p of all) {
      const proposal = ask(p);
      expect(proposal.promise).toBe(renderPromise(p));
      expect(parsePromise(proposal.promise ?? '')).toEqual(p);
    }
  });

  it('keeps no promise code of its own', () => {
    expect(Object.keys(request).sort()).toEqual(['CHALLENGE_HOURS', 'LeashRequestError', 'buildLeashRequest', 'describeLeashChange']);
  });

  it('is refused when it is missing, of an unknown kind, or could not be read back', () => {
    const none = { why: 'More room.', maxTotalUsd: 900 } as unknown as LeashWish;
    expect(() => buildLeashRequest(leash(), none, { now: AT })).toThrow(/needs a promise/);
    expect(() => buildLeashRequest(leash(), none, { now: AT })).toThrow(LeashRequestError);
    const vague = { kind: 'be-careful', withinHours: 10 } as unknown as LeashPromise;
    expect(() => ask(vague)).toThrow(LeashRequestError);
    expect(() => ask('I will be careful.' as unknown as LeashPromise)).toThrow(LeashRequestError);
    expect(() => ask({ kind: 'drawdown-under-pct', pct: 0, withinHours: 72 })).toThrow(LeashRequestError);
    expect(() => ask({ kind: 'no-loss-stop', withinHours: 0.0000004 })).toThrow(LeashRequestError);
    expect(() => ask({ kind: 'clean-exit-reentry', count: 1, venueId: 'two words', withinHours: 6 })).toThrow(LeashRequestError);
  });

  it('gives a request the public log accepts and a court case can quote, for every kind', () => {
    for (const p of all) {
      const proposal = ask(p);
      expect(ProposalSchema.safeParse(proposal).success).toBe(true);
      expect(fieldProblems({ requestId: proposal.id, requestUrl: 'https://hashscan.io/testnet/topic/0.0.1/message/7', promise: proposal.promise ?? '' })).toEqual([]);
    }
  });

  it('starts out pending: nothing is kept before the request is in force', () => {
    const proposal = ask(all[0]!);
    const check = checkPromise(proposal.promise ?? '', { readThrough: AT, calls: [], receipts: [], blemishes: [], books: [] });
    expect(check).toMatchObject({ state: 'pending', needsArbitrator: false });
  });
});

describe('the request id', () => {
  it('is at most 64 printable ASCII characters with no spaces, even for the largest version number', () => {
    for (const version of [1, 41, Number.MAX_SAFE_INTEGER - 1]) {
      const { id } = buildLeashRequest(leash({ version }), wish({ maxTotalUsd: 900 }), { now: AT });
      expect(id.length).toBeLessThanOrEqual(64);
      expect(id).toMatch(/^[\x21-\x7e]+$/);
      expect(id).not.toMatch(/["\\{}\s]/);
      expect(id.startsWith(`leash-v${version + 1}-`)).toBe(true);
    }
  });

  it('is not made up for a leash whose version is not a whole number', () => {
    for (const version of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, -3, Number.MAX_SAFE_INTEGER, 1e30]) {
      expect(() => buildLeashRequest(leash({ version }), wish({ maxTotalUsd: 900 }), { now: AT })).toThrow(LeashRequestError);
    }
  });
});
