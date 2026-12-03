import { describe, expect, it } from 'vitest';
import {
  afterBrokenPromise,
  afterCostlyFalseAlarm,
  afterGuiltyRuling,
  afterLossStop,
  costlyFalseAlarm,
  isCostlyFalseAlarm,
  shorterOf,
} from '../../src/rules/snapback.js';
import type { Leash } from '../../src/types.js';
import { leash, POOL, RECORD, STABLE } from './fixtures.js';

/** True when `b` allows nothing that `a` does not. */
function noLongerThan(b: Leash, a: Leash): boolean {
  return (
    b.allowedVenues.every((v) => a.allowedVenues.includes(v)) &&
    b.paidSources.every((s) => a.paidSources.includes(s)) &&
    b.maxTotalUsd <= a.maxTotalUsd &&
    b.maxMovingUsd <= a.maxMovingUsd &&
    b.dataBudgetUsdPerDay <= a.dataBudgetUsdPerDay &&
    (['A', 'B', 'C', 'D'] as const).every((g) => b.maxUsdByGrade[g] <= a.maxUsdByGrade[g]) &&
    b.securityFloor >= a.securityFloor &&
    (a.lossStopPct === null || (b.lossStopPct !== null && b.lossStopPct <= a.lossStopPct)) &&
    (b.exitOnly || !a.exitOnly)
  );
}

describe('the loss stop fired, or a guilty ruling', () => {
  it('puts the leash in exit-only and changes nothing else', () => {
    for (const cut of [afterLossStop, afterGuiltyRuling]) {
      const before = leash();
      const after = cut(before);
      expect(after).toEqual({ ...before, exitOnly: true, version: 4 });
      expect(noLongerThan(after, before)).toBe(true);
    }
  });

  it('leaves the leash it was given untouched', () => {
    const before = leash();
    afterLossStop(before);
    expect(before).toEqual(leash());
  });

  it('keeps exit-only on when it was already on', () => {
    expect(afterLossStop(leash({ exitOnly: true })).exitOnly).toBe(true);
  });
});

describe('a costly false alarm', () => {
  const exit = { word: 'LEAVE' as const, evidence: [] };

  it('is an exit with no public record that cost more than the set amount', () => {
    expect(isCostlyFalseAlarm({ call: exit, savedUsd: -5.01, maxCostUsd: 5 })).toBe(true);
    expect(isCostlyFalseAlarm({ call: { word: 'PARTIAL', evidence: [] }, savedUsd: -9, maxCostUsd: 5 })).toBe(true);
  });

  it('is strict about "more than": costing exactly the amount is not one', () => {
    expect(isCostlyFalseAlarm({ call: exit, savedUsd: -5, maxCostUsd: 5 })).toBe(false);
    expect(isCostlyFalseAlarm({ call: exit, savedUsd: -5.000001, maxCostUsd: 5 })).toBe(true);
    expect(isCostlyFalseAlarm({ call: exit, savedUsd: -4.99, maxCostUsd: 5 })).toBe(false);
  });

  it('compares in whole millionths of a dollar, so float noise at exactly the amount does not cut the leash', () => {
    // Both books end at $100 and the move cost one cent: the score is 100 - 0.01 - 100, a hair past -0.01.
    const saved = 100 - 0.01 - 100;
    expect(-saved).toBeGreaterThan(0.01);
    expect(isCostlyFalseAlarm({ call: exit, savedUsd: saved, maxCostUsd: 0.01 })).toBe(false);
    expect(isCostlyFalseAlarm({ call: exit, savedUsd: saved - 0.000001, maxCostUsd: 0.01 })).toBe(true);
  });

  it('is not one when the exit saved money', () => {
    expect(isCostlyFalseAlarm({ call: exit, savedUsd: 40, maxCostUsd: 5 })).toBe(false);
    expect(isCostlyFalseAlarm({ call: exit, savedUsd: 0, maxCostUsd: 0 })).toBe(false);
  });

  it('is not one when a public record stands behind the exit, however much it cost', () => {
    expect(isCostlyFalseAlarm({ call: { word: 'LEAVE', evidence: [RECORD] }, savedUsd: -500, maxCostUsd: 5 })).toBe(false);
  });

  it('does not count evidence with no link as a public record', () => {
    const noLink = { word: 'LEAVE' as const, evidence: [{ what: 'a feeling', url: ' ' }] };
    expect(isCostlyFalseAlarm({ call: noLink, savedUsd: -50, maxCostUsd: 5 })).toBe(true);
    for (const url of ['x', 'see the forum', 'ftp://example.org/file', 'javascript:alert(1)']) {
      const notALink = { word: 'LEAVE' as const, evidence: [{ what: 'a feeling', url }] };
      expect(isCostlyFalseAlarm({ call: notALink, savedUsd: -50, maxCostUsd: 5 })).toBe(true);
    }
  });

  it('is never a STAY, a RE-ENTER or a labelled drill', () => {
    expect(isCostlyFalseAlarm({ call: { word: 'STAY', evidence: [] }, savedUsd: -50, maxCostUsd: 5 })).toBe(false);
    expect(isCostlyFalseAlarm({ call: { word: 'RE-ENTER', evidence: [] }, savedUsd: -50, maxCostUsd: 5 })).toBe(false);
    expect(isCostlyFalseAlarm({ call: { ...exit, drill: true }, savedUsd: -50, maxCostUsd: 5 })).toBe(false);
  });

  it('refuses figures that are not numbers', () => {
    expect(() => isCostlyFalseAlarm({ call: exit, savedUsd: Number.NaN, maxCostUsd: 5 })).toThrow();
    expect(() => isCostlyFalseAlarm({ call: exit, savedUsd: -9, maxCostUsd: Number.NaN })).toThrow();
    expect(() => isCostlyFalseAlarm({ call: exit, savedUsd: -9, maxCostUsd: -1 })).toThrow();
  });

  it('halves every cap and nothing else', () => {
    const before = leash();
    const after = afterCostlyFalseAlarm(before);
    expect(after).toEqual({
      ...before,
      version: 4,
      maxTotalUsd: 250,
      maxUsdByGrade: { A: 200, B: 100, C: 25, D: 0 },
      maxMovingUsd: 150,
      dataBudgetUsdPerDay: 1,
    });
    expect(noLongerThan(after, before)).toBe(true);
    expect(before.maxUsdByGrade).toEqual({ A: 400, B: 200, C: 50, D: 0 });
  });

  it('never raises a cap, even one that was not a sane number to begin with', () => {
    for (const bad of [-10, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const before = leash({ maxTotalUsd: bad, maxMovingUsd: bad, dataBudgetUsdPerDay: bad, maxUsdByGrade: { A: bad, B: 200, C: 50, D: 0 } });
      const after = afterCostlyFalseAlarm(before);
      for (const cap of [after.maxTotalUsd, after.maxMovingUsd, after.dataBudgetUsdPerDay, after.maxUsdByGrade.A]) {
        expect(cap > bad).toBe(false);
      }
      expect(after.maxUsdByGrade.B).toBe(100);
    }
    expect(afterCostlyFalseAlarm(leash({ maxTotalUsd: -10 })).maxTotalUsd).toBe(-10);
  });

  it('halves again on a second one', () => {
    expect(afterCostlyFalseAlarm(afterCostlyFalseAlarm(leash()))).toMatchObject({ version: 5, maxTotalUsd: 125, maxMovingUsd: 75 });
  });

  it('checks and cuts in one step, returning the same leash when it is not one', () => {
    const before = leash();
    expect(costlyFalseAlarm(before, { call: exit, savedUsd: -5, maxCostUsd: 5 })).toBe(before);
    expect(costlyFalseAlarm(before, { call: exit, savedUsd: -6, maxCostUsd: 5 }).maxTotalUsd).toBe(250);
  });
});

describe('a broken promise', () => {
  const beforeGrant = leash({ version: 3 });
  const granted = leash({
    version: 4,
    allowedVenues: [POOL, STABLE, 'hedera:token:SAUCE'],
    maxTotalUsd: 2000,
    maxUsdByGrade: { A: 1500, B: 800, C: 200, D: 0 },
    maxMovingUsd: 1200,
    dataBudgetUsdPerDay: 10,
    paidSources: ['x', 'news'],
    securityFloor: 50,
    lossStopPct: 10,
  });

  it('goes back to exactly the caps from before the grant when nothing else was cut since', () => {
    const after = afterBrokenPromise(granted, beforeGrant);
    expect(after).toEqual({ ...beforeGrant, version: 5 });
    expect(noLongerThan(after, granted)).toBe(true);
  });

  it('never hands a cap back: a cut made since the grant stands', () => {
    const halvedThrice = afterCostlyFalseAlarm(afterCostlyFalseAlarm(afterCostlyFalseAlarm(granted))); // three cuts: v7, total 250
    const after = afterBrokenPromise(halvedThrice, beforeGrant);
    expect(after.version).toBe(8);
    expect(after.maxTotalUsd).toBe(250); // under the 500 from before the grant
    expect(after.maxUsdByGrade).toEqual({ A: 187.5, B: 100, C: 25, D: 0 });
    expect(after.maxMovingUsd).toBe(150);
    expect(after.allowedVenues).toEqual([POOL, STABLE]);
    expect(noLongerThan(after, halvedThrice)).toBe(true);
    expect(noLongerThan(after, beforeGrant)).toBe(true);
  });

  it('keeps exit-only on once it is set', () => {
    expect(afterBrokenPromise(afterLossStop(granted), beforeGrant).exitOnly).toBe(true);
    expect(afterBrokenPromise(granted, { ...beforeGrant, exitOnly: true }).exitOnly).toBe(true);
  });

  it('never reuses a version number', () => {
    expect(afterBrokenPromise(granted, beforeGrant).version).toBeGreaterThan(granted.version);
    expect(() => afterBrokenPromise(beforeGrant, granted)).toThrow();
    expect(() => afterBrokenPromise(granted, granted)).toThrow();
  });
});

describe('shorterOf', () => {
  it('takes the tighter side of every field', () => {
    const a = leash({ maxTotalUsd: 900, securityFloor: 40, lossStopPct: null, allowedVenues: [POOL, 'x'], paidSources: [] });
    const b = leash({ maxTotalUsd: 700, securityFloor: 70, lossStopPct: 8, allowedVenues: ['x', STABLE], exitOnly: true });
    const s = shorterOf(a, b);
    expect(s).toMatchObject({ maxTotalUsd: 700, securityFloor: 70, lossStopPct: 8, allowedVenues: ['x'], paidSources: [], exitOnly: true });
    expect(noLongerThan(s, a)).toBe(true);
    expect(noLongerThan(s, b)).toBe(true);
  });

  it('keeps the stop off only when both have it off, and the smaller percentage otherwise', () => {
    expect(shorterOf(leash({ lossStopPct: null }), leash({ lossStopPct: null })).lossStopPct).toBeNull();
    expect(shorterOf(leash({ lossStopPct: 6 }), leash({ lossStopPct: null })).lossStopPct).toBe(6);
    expect(shorterOf(leash({ lossStopPct: 6 }), leash({ lossStopPct: 4 })).lossStopPct).toBe(4);
  });

  it('refuses leashes for different networks', () => {
    expect(() => shorterOf(leash(), leash({ network: 'mainnet' }))).toThrow();
  });
});
