// The tier ladder and the record that earns the next tier.
import { describe, expect, it } from 'vitest';
import { longerOn } from '../../src/log/governance.js';
import { firstLeash } from '../../src/log/samples.js';
import { dropOneTier, judgeRecord, requestWhy, tier, tierAbove, tierBelow, tierOf, tierSettings, tierWish, type RecordInput } from '../../src/leash/tiers.js';
import type { Leash } from '../../src/types.js';

const main = tierSettings('mainnet');
const test = tierSettings('testnet');
const leashOf = (over: Partial<Leash>): Leash => ({ ...firstLeash('mainnet'), ...over });

describe('the ladder', () => {
  it('is $500, $1,000, $2,500, $5,000 on mainnet, then doubles with no ceiling', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => tier(n, main).maxTotalUsd)).toEqual([500, 1000, 2500, 5000, 10000, 20000, 40000]);
    expect(Number.isFinite(tier(60, main).maxTotalUsd)).toBe(true);
  });

  it('gives grade C nothing on tier 1 and money from tier 2 on', () => {
    expect(tier(1, main).maxUsdByGrade).toEqual({ A: 500, B: 300, C: 0 });
    expect(tier(2, main).maxUsdByGrade).toEqual({ A: 1000, B: 600, C: 200 });
    expect(tier(2, main).maxMovingUsd).toBe(600);
  });

  it('is the same ladder scaled down on a test network', () => {
    expect([1, 2, 3, 4, 5].map((n) => tier(n, test).maxTotalUsd)).toEqual([5, 10, 25, 50, 100]);
    expect(tier(2, test).maxUsdByGrade).toEqual({ A: 10, B: 6, C: 2 });
  });

  it('finds the tier a leash stands on, the next one up and the next one down', () => {
    expect(tierOf(leashOf({ maxTotalUsd: 499 }), main)).toBe(0);
    expect(tierOf(leashOf({ maxTotalUsd: 500 }), main)).toBe(1);
    expect(tierOf(leashOf({ maxTotalUsd: 700 }), main)).toBe(1);
    expect(tierAbove(leashOf({ maxTotalUsd: 3 }), test)!.n).toBe(1);
    expect(tierAbove(leashOf({ maxTotalUsd: 500 }), main)!.n).toBe(2);
    expect(tierAbove(leashOf({ maxTotalUsd: 700 }), main)!.n).toBe(2);
    expect(tierBelow(leashOf({ maxTotalUsd: 500 }), main)).toBeNull();
    expect(tierBelow(leashOf({ maxTotalUsd: 700 }), main)!.n).toBe(1);
    expect(tierBelow(leashOf({ maxTotalUsd: 5000 }), main)!.n).toBe(3);
  });

  it('refuses a leash whose total is not a dollar amount', () => {
    expect(() => tierOf(leashOf({ maxTotalUsd: Infinity }), main)).toThrow(/not a dollar amount/);
    expect(() => tierAbove(leashOf({ maxTotalUsd: NaN }), main)).toThrow(/not a dollar amount/);
  });
});

describe('the settings', () => {
  it('lets the window be lengthened on mainnet, never shortened, and keeps the scale at 1', () => {
    expect(tierSettings('mainnet', { STAKEOUT_TIER_WINDOW_HOURS: '12' }).windowHours).toBe(12);
    expect(tierSettings('mainnet', { STAKEOUT_TIER_WINDOW_HOURS: '1', STAKEOUT_TIER_SCALE: '0.5' })).toEqual({ scale: 1, windowHours: 6 });
  });

  it('lets a test network set both, and ignores what is not a number above zero', () => {
    expect(tierSettings('testnet', { STAKEOUT_TIER_WINDOW_HOURS: '0.5', STAKEOUT_TIER_SCALE: '0.005' })).toEqual({ scale: 0.005, windowHours: 0.5 });
    expect(tierSettings('testnet', { STAKEOUT_TIER_WINDOW_HOURS: '-1', STAKEOUT_TIER_SCALE: 'x' })).toEqual({ scale: 0.01, windowHours: 6 });
    expect(tierSettings('testnet', { STAKEOUT_TIER_SCALE: '3' }).scale).toBe(0.01);
  });
});

describe('a request for the next tier', () => {
  it('asks for exactly the next tier and never lowers a cap the owner gave', () => {
    const leash = firstLeash('mainnet'); // $500, grade C $100
    expect(tierWish(leash, tierAbove(leash, main)!)).toEqual({ maxTotalUsd: 1000, maxUsdByGrade: { A: 1000, B: 600, C: 200 }, maxMovingUsd: 600 });
    const small = leashOf({ maxTotalUsd: 300, maxUsdByGrade: { A: 300, B: 300, C: 100, D: 0 }, maxMovingUsd: 100 });
    expect(tierWish(small, tierAbove(small, main)!)).toEqual({ maxTotalUsd: 500, maxUsdByGrade: { A: 500, B: 300, C: 100 }, maxMovingUsd: 300 });
  });
});

describe('dropping one tier', () => {
  it('lowers every money cap to the tier below and raises nothing', () => {
    const t3 = leashOf({ version: 7, maxTotalUsd: 2500, maxUsdByGrade: { A: 2500, B: 1500, C: 500, D: 0 }, maxMovingUsd: 1500 });
    const t2 = dropOneTier(t3, main)!;
    expect(t2).toMatchObject({ version: 8, maxTotalUsd: 1000, maxUsdByGrade: { A: 1000, B: 600, C: 200, D: 0 }, maxMovingUsd: 600, exitOnly: false });
    expect(longerOn(t2, t3)).toEqual([]);
    expect(t2.allowedVenues).toEqual(t3.allowedVenues);
    const t1 = dropOneTier(t2, main)!;
    expect(t1.maxUsdByGrade.C).toBe(0); // tier 1 gives grade C nothing
    expect(t1.maxTotalUsd).toBe(500);
  });

  it('keeps a cap that was already lower than the tier below gives', () => {
    const odd = leashOf({ maxTotalUsd: 1000, maxUsdByGrade: { A: 1000, B: 100, C: 0, D: 0 }, maxMovingUsd: 50 });
    expect(dropOneTier(odd, main)).toMatchObject({ maxTotalUsd: 500, maxUsdByGrade: { A: 500, B: 100, C: 0, D: 0 }, maxMovingUsd: 50 });
  });

  it('has nothing to drop to on the lowest tier or under it', () => {
    expect(dropOneTier(firstLeash('mainnet'), main)).toBeNull();
    expect(dropOneTier(leashOf({ maxTotalUsd: 3 }), test)).toBeNull();
  });
});

describe('the record', () => {
  const T0 = '2026-12-05T00:00:00.000Z';
  const at = (hours: number): string => new Date(Date.parse(T0) + hours * 3_600_000).toISOString();
  const good = (over: Partial<RecordInput> = {}): RecordInput => ({
    now: at(7),
    windowMs: 6 * 3_600_000,
    armedSince: T0,
    leashSince: T0,
    samples: [
      { at: at(0.1), since: T0, nowUsd: 500, holdUsd: 500, unclaimedUsd: 0 },
      { at: at(1), since: T0, nowUsd: 499, holdUsd: 499.5, unclaimedUsd: 0.1 },
      { at: at(2), since: T0, nowUsd: 480, holdUsd: 485, unclaimedUsd: 0.2 },
    ],
    live: { nowUsd: 510, holdUsd: 509.2, unclaimedUsd: 0.3 },
    lines: [
      { at: at(0.5), side: 'revenue', source: 'pool-fees', usd: 9 }, // before the window: not counted
      { at: at(3), side: 'revenue', source: 'pool-fees', usd: 0.4 },
      { at: at(3), side: 'cost', source: 'network-fee', usd: 0.05 },
      { at: at(4), side: 'cost', source: 'venue-fee', usd: 0.1 },
      { at: at(4), side: 'disclosed', source: 'inference-on-owner-plan', usd: 2.5 },
      { at: at(5), side: 'revenue', source: 'check-sale', usd: 7 }, // a sale is not a pool fee
    ],
    scoredExits: [{ seq: 4, at: at(3), savedUsd: -0.2 }, { seq: 5, at: at(4), savedUsd: 1 }],
    unscoredExits: [],
    cuts: [{ at: at(0.5), what: 'cut' }],
    ...over,
  });

  it('passes when the book beat holding, is net positive and has no cut in the window', () => {
    const verdict = judgeRecord(good());
    expect(verdict.ok).toBe(true);
    // The window starts at the last books at or before now less six hours: the sample at hour 1.
    expect(verdict.figures).toEqual({ from: at(1), hours: 6, beatHoldUsd: 1.3, poolFeesUsd: 0.6, costsUsd: 0.15, exitLossesUsd: 0.2, netUsd: 0.25, cuts: 0, modelCostUsd: 2.5 });
  });

  it('does not count the model cost: a cost far above the fees changes nothing', () => {
    const lines = [...good().lines, { at: at(6), side: 'disclosed', source: 'inference-on-owner-plan', usd: 500 }];
    const verdict = judgeRecord(good({ lines }));
    expect(verdict.ok).toBe(true);
    expect(verdict.figures!.modelCostUsd).toBe(502.5);
    expect(verdict.figures!.netUsd).toBe(0.25);
  });

  it('fails each test on its own', () => {
    const behind = judgeRecord(good({ live: { nowUsd: 508, holdUsd: 509.2, unclaimedUsd: 0.3 } }));
    expect(behind).toMatchObject({ ok: false, why: [expect.stringMatching(/did not beat holding/)] });
    const costly = judgeRecord(good({ lines: [...good().lines, { at: at(6), side: 'cost', source: 'network-fee', usd: 0.25 }] }));
    expect(costly).toMatchObject({ ok: false, why: [expect.stringMatching(/not net positive \(\$0\.00\)/)] });
    const lossy = judgeRecord(good({ scoredExits: [{ seq: 4, at: at(3), savedUsd: -3 }] }));
    expect(lossy).toMatchObject({ ok: false, why: [expect.stringMatching(/not net positive/)] });
    const cut = judgeRecord(good({ cuts: [{ at: at(5), what: 'cut' }] }));
    expect(cut).toMatchObject({ ok: false, why: [expect.stringMatching(/not clean/)] });
  });

  it('does not count money the owner put in as beating holding', () => {
    const funded = good({ live: { nowUsd: 610, holdUsd: 509.2, unclaimedUsd: 0.3 }, lines: [...good().lines, { at: at(5), side: 'not-revenue', source: 'owner-funding', usd: 102 }] });
    // The book stands $101.30 further ahead of the hold line, and $102 of that is the owner's money.
    expect(judgeRecord(funded)).toMatchObject({ ok: false, figures: { beatHoldUsd: -0.7 }, why: [expect.stringMatching(/did not beat holding/)] });
  });

  it('waits while the books do not cover the window, the leash is younger than it, or the measure was set again', () => {
    expect(judgeRecord(good({ now: at(6) }))).toMatchObject({ ok: false, why: [expect.stringMatching(/do not go back the whole window/)] });
    expect(judgeRecord(good({ leashSince: at(1.5) }))).toMatchObject({ ok: false, why: [expect.stringMatching(/younger than the window/)] });
    expect(judgeRecord(good({ armedSince: at(3) }))).toMatchObject({ ok: false, why: [expect.stringMatching(/set again inside the window/)] });
  });

  it('waits for an exit of the window that is not scored yet, and fails on a figure it cannot read', () => {
    expect(judgeRecord(good({ unscoredExits: [{ seq: 9, at: at(6.5) }] }))).toMatchObject({ ok: false, why: [expect.stringMatching(/exit #9 of the window is not scored yet/)] });
    expect(judgeRecord(good({ live: { nowUsd: NaN, holdUsd: 1, unclaimedUsd: 0 } })).ok).toBe(false);
    expect(judgeRecord(good({ scoredExits: [{ seq: 4, at: at(3), savedUsd: NaN }] })).ok).toBe(false);
  });

  it('states the three figures and the model cost beside them in the reason, within the length a request allows', () => {
    const verdict = judgeRecord(good());
    const leash = firstLeash('mainnet');
    const why = requestWhy({ from: 1, to: tierAbove(leash, main)!, leashTotalUsd: 500, figures: verdict.figures!, holdsUsd: 510.3 });
    expect(why).toContain('Tier 1 ($500 in all) asks for tier 2 ($1000 in all)');
    expect(why).toContain('beat holding by $1.30');
    expect(why).toContain('net $0.25: pool fees $0.60, less costs $0.15, less exit losses $0.20');
    expect(why).toContain('clean: no cut to the leash');
    expect(why).toContain("Model cost beside these, not counted (an estimate, on the owner's plan): $2.50");
    expect(why.length).toBeLessThanOrEqual(500);
    expect(requestWhy({ from: 0, to: tier(1, test), leashTotalUsd: 3, figures: verdict.figures!, holdsUsd: 3.37 })).toContain('A leash of $3 in all, under tier 1, asks for tier 1 ($5 in all)');
  });
});
