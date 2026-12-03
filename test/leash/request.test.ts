import { describe, expect, it } from 'vitest';
import { checkAction } from '../../src/leash/guard.js';
import {
  buildLeashRequest,
  checkPromise,
  describeLeashChange,
  type LeashPromise,
  LeashRequestError,
  type LeashWish,
  parsePromise,
  type PromiseFacts,
  renderPromise,
} from '../../src/leash/request.js';
import { AT, context, leash, POOL, profile, STABLE, TOKEN, usdc, USDC, venueState } from './fixtures.js';

const promise: LeashPromise = { kind: 'drawdown-under-pct', pct: 4, withinHours: 72 };
const wish = (over: Partial<LeashWish> = {}): LeashWish => ({ why: 'The first $500 earned fees for three days with no alarm.', promise, ...over });
const facts = (over: Partial<PromiseFacts> = {}): PromiseFacts => ({
  hoursSinceInForce: 10,
  lossStopFired: false,
  worstDrawdownPct: 1,
  feesEarnedUsd: 2,
  mostDataSpentInOneDayUsd: 0,
  ...over,
});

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

describe('the promise', () => {
  const all: LeashPromise[] = [
    { kind: 'no-loss-stop', withinHours: 48 },
    { kind: 'drawdown-under-pct', pct: 4.5, withinHours: 72 },
    { kind: 'fees-at-least-usd', usd: 12.5, withinHours: 168 },
    { kind: 'data-spend-at-most-usd-per-day', usd: 3, withinHours: 24 },
  ];

  it('is written into the proposal as text that code reads back', () => {
    for (const p of all) {
      const proposal = buildLeashRequest(leash(), wish({ maxTotalUsd: 900, promise: p }), { now: AT });
      expect(parsePromise(proposal.promise ?? '')).toEqual(p);
    }
  });

  it('says the same thing in plain words', () => {
    expect(renderPromise(promise)).toBe(
      'promise/v1 kind=drawdown-under-pct within-hours=72 pct=4 | For 72 hours after this request comes into force, my book will not fall 4% or more below its value at that moment.',
    );
  });

  it('is not read back from text that is not a promise', () => {
    expect(parsePromise('I will be careful.')).toBeNull();
    expect(parsePromise('promise/v1 kind=drawdown-under-pct within-hours=72')).toBeNull(); // no percent
    expect(parsePromise('promise/v1 kind=no-loss-stop within-hours=-5')).toBeNull();
    expect(parsePromise('promise/v1 kind=trust-me within-hours=5')).toBeNull();
    expect(parsePromise('promise/v1 kind=no-loss-stop within-hours=5 within-hours=500')).toBeNull();
  });

  it('is refused when a number in it would be written as zero, so every promise posted can be read back', () => {
    expect(() => renderPromise({ kind: 'no-loss-stop', withinHours: 0.0000004 })).toThrow(LeashRequestError);
    expect(() => renderPromise({ kind: 'fees-at-least-usd', usd: 0.0000001, withinHours: 24 })).toThrow(LeashRequestError);
    const fine: LeashPromise = { kind: 'no-loss-stop', withinHours: 0.5 };
    expect(parsePromise(renderPromise(fine))).toEqual(fine);
  });

  it('is not read back when its plain words say something else than its coded part', () => {
    const honest = renderPromise({ kind: 'drawdown-under-pct', pct: 4, withinHours: 72 });
    expect(parsePromise(honest)).not.toBeNull();
    expect(parsePromise(honest.replace('will not fall 4%', 'will not fall 40%'))).toBeNull();
    expect(parsePromise(honest.split(' | ')[0] + ' | I promise nothing at all.')).toBeNull();
  });

  it('no loss stop: broken the moment it fires, kept when the window ends without it', () => {
    const p = all[0]!;
    expect(checkPromise(p, facts({ hoursSinceInForce: 10 }))).toBe('open');
    expect(checkPromise(p, facts({ hoursSinceInForce: 10, lossStopFired: true }))).toBe('broken');
    expect(checkPromise(p, facts({ hoursSinceInForce: 48 }))).toBe('kept');
  });

  it('drawdown: broken at the promised percent, kept when the window ends under it', () => {
    const p = all[1]!;
    expect(checkPromise(p, facts({ worstDrawdownPct: 4.49 }))).toBe('open');
    expect(checkPromise(p, facts({ worstDrawdownPct: 4.5 }))).toBe('broken');
    expect(checkPromise(p, facts({ hoursSinceInForce: 72, worstDrawdownPct: 4.49 }))).toBe('kept');
    expect(checkPromise(p, facts({ hoursSinceInForce: 500, worstDrawdownPct: 9 }))).toBe('broken');
  });

  it('fees: kept once reached, broken when the window ends short', () => {
    const p = all[2]!;
    expect(checkPromise(p, facts({ feesEarnedUsd: 12.49 }))).toBe('open');
    expect(checkPromise(p, facts({ feesEarnedUsd: 12.5 }))).toBe('kept');
    expect(checkPromise(p, facts({ hoursSinceInForce: 168, feesEarnedUsd: 12.49 }))).toBe('broken');
  });

  it('data spend: broken by one day over the price, kept when the window ends within it', () => {
    const p = all[3]!;
    expect(checkPromise(p, facts({ mostDataSpentInOneDayUsd: 3 }))).toBe('open');
    expect(checkPromise(p, facts({ mostDataSpentInOneDayUsd: 3.01 }))).toBe('broken');
    expect(checkPromise(p, facts({ hoursSinceInForce: 24, mostDataSpentInOneDayUsd: 3 }))).toBe('kept');
  });

  it('gives no verdict on a record it cannot read', () => {
    expect(() => checkPromise(all[1]!, facts({ worstDrawdownPct: Number.NaN }))).toThrow(RangeError);
    expect(() => checkPromise(all[0]!, facts({ hoursSinceInForce: Number.NaN }))).toThrow(RangeError);
  });
});
