import { describe, expect, it } from 'vitest';
import { allocate, type AllocationInput } from '../../src/allocator/allocate.js';
import { checkAction } from '../../src/leash/guard.js';
import type { Grade, GuardContext, PositionState, RiskProfile } from '../../src/types.js';
import { leash, POOL, position, profile, STABLE, TOKEN, usdc, USDC, venueState } from '../leash/fixtures.js';

const input = (over: Partial<AllocationInput> = {}): AllocationInput => ({
  leash: leash(),
  profiles: [profile(POOL, 'B', 'moving'), profile(STABLE, 'A', 'steady')],
  positions: [],
  capitalUsd: 500,
  ...over,
});
const target = (a: ReturnType<typeof allocate>, id: string) => a.targets.find((t) => t.venueId === id)!;

describe('the allocator', () => {
  it('fills better grades first, each up to the cap for its grade', () => {
    const a = allocate(input());
    expect(a.targets.map((t) => [t.venueId, t.targetUsd])).toEqual([
      [STABLE, 300], // grade A, cap 300
      [POOL, 200], // grade B, cap 200
    ]);
    expect(a).toMatchObject({ steadyUsd: 300, movingUsd: 200, placedUsd: 500, cashUsd: 0 });
  });

  it('never places more than the total cap, and the rest waits as cash', () => {
    const a = allocate(input({ leash: leash({ maxTotalUsd: 350 }), capitalUsd: 2000 }));
    expect(target(a, STABLE).targetUsd).toBe(300);
    expect(target(a, POOL).targetUsd).toBe(50);
    expect(a.placedUsd).toBe(350);
    expect(a.cashUsd).toBe(1650);
  });

  it('never places more than the money there is', () => {
    const a = allocate(input({ capitalUsd: 120.5 }));
    expect(target(a, STABLE).targetUsd).toBe(120.5);
    expect(target(a, POOL).targetUsd).toBe(0);
    expect(a.cashUsd).toBe(0);
  });

  it('splits steady from moving and holds moving placements to their cap', () => {
    const three = input({
      leash: leash({ allowedVenues: [POOL, STABLE, TOKEN], maxTotalUsd: 1000, maxMovingUsd: 250 }),
      profiles: [profile(POOL, 'B', 'moving'), profile(STABLE, 'A', 'steady'), profile(TOKEN, 'B', 'moving', { profit: 90 })],
      capitalUsd: 1000,
    });
    const a = allocate(three);
    expect(target(a, TOKEN).targetUsd).toBe(200); // the better grade B venue fills first
    expect(target(a, POOL).targetUsd).toBe(50); // what is left of the 250 that may move
    expect(target(a, POOL).why).toMatch(/moving placements/);
    expect(a).toMatchObject({ steadyUsd: 300, movingUsd: 250, cashUsd: 450 });
  });

  it('gives nothing to a venue under the security floor, graded D, without a profile or off the leash', () => {
    const a = allocate(
      input({
        leash: leash({ allowedVenues: [POOL, STABLE, TOKEN, 'hedera:no-profile'] }),
        profiles: [profile(POOL, 'A', 'moving', { security: 59 }), profile(STABLE, 'D', 'steady'), profile(TOKEN, 'A', 'moving', { network: 'mainnet' })],
        positions: [position('hedera:off-leash', 40)],
      }),
    );
    expect(a.targets.every((t) => t.targetUsd === 0)).toBe(true);
    expect(target(a, POOL).why).toMatch(/security score/);
    expect(target(a, STABLE).why).toMatch(/graded D/);
    expect(target(a, TOKEN).why).toMatch(/another network/);
    expect(target(a, 'hedera:no-profile').why).toMatch(/no risk profile/);
    expect(target(a, 'hedera:off-leash')).toMatchObject({ currentUsd: 40, targetUsd: 0, changeUsd: -40, grade: null, exposure: 'unknown' });
    expect(a.cashUsd).toBe(500);
  });

  it('brings a venue whose grade slipped down to the cap of the lower grade', () => {
    const a = allocate(input({ profiles: [profile(POOL, 'C', 'moving'), profile(STABLE, 'A', 'steady')], positions: [position(POOL, 200)] }));
    expect(target(a, POOL)).toMatchObject({ currentUsd: 200, targetUsd: 50, changeUsd: -150 });
  });

  it('adds nothing anywhere when the leash is exit-only', () => {
    const a = allocate(input({ leash: leash({ exitOnly: true }), positions: [position(POOL, 120)] }));
    expect(target(a, STABLE).targetUsd).toBe(0);
    expect(target(a, POOL)).toMatchObject({ currentUsd: 120, targetUsd: 120, changeUsd: 0 });
    for (const t of a.targets) expect(t.targetUsd).toBeLessThanOrEqual(t.currentUsd);
  });

  it('uses the newest profile of a venue', () => {
    const profiles = [profile(STABLE, 'A', 'steady', { at: '2026-12-04T09:00:00.000Z' }), profile(STABLE, 'D', 'steady', { at: '2026-12-04T11:00:00.000Z' })];
    expect(target(allocate(input({ profiles })), STABLE).targetUsd).toBe(0);
  });

  it('breaks ties by profit score, then security score, then venue id', () => {
    const ids = ['hedera:c', 'hedera:a', 'hedera:b', 'hedera:d'];
    const profiles = [
      profile('hedera:c', 'B', 'steady'),
      profile('hedera:a', 'B', 'steady'),
      profile('hedera:b', 'B', 'steady', { security: 90 }),
      profile('hedera:d', 'B', 'steady', { profit: 70 }),
    ];
    const a = allocate(input({ leash: leash({ allowedVenues: ids }), profiles }));
    expect(a.targets.map((t) => t.venueId)).toEqual(['hedera:d', 'hedera:b', 'hedera:a', 'hedera:c']);
  });

  it('gives the same answer whatever order its inputs come in', () => {
    const base = input({
      leash: leash({ allowedVenues: [POOL, STABLE, TOKEN] }),
      profiles: [profile(POOL, 'B', 'moving'), profile(STABLE, 'A', 'steady'), profile(TOKEN, 'B', 'moving')],
      positions: [position(POOL, 80), position(TOKEN, 10)],
    });
    const shuffled = {
      ...base,
      leash: { ...base.leash, allowedVenues: [...base.leash.allowedVenues].reverse() },
      profiles: [...base.profiles].reverse(),
      positions: [...base.positions].reverse(),
    };
    expect(allocate(shuffled)).toEqual(allocate(base));
    expect(allocate(base)).toEqual(allocate(base));
  });

  it('treats caps and money that are not numbers as zero', () => {
    expect(allocate(input({ capitalUsd: Number.NaN })).placedUsd).toBe(0);
    expect(allocate(input({ leash: leash({ maxTotalUsd: Number.NaN }) })).placedUsd).toBe(0);
    expect(target(allocate(input({ leash: leash({ securityFloor: Number.NaN }) })), STABLE).targetUsd).toBe(0);
  });
});

// A small fixed-seed generator, so the cases below are many but the same on every run.
function generator(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('every target the allocator gives passes the leash check', () => {
  const grades: Grade[] = ['A', 'B', 'C', 'D'];
  for (let seed = 1; seed <= 60; seed++) {
    it('case ' + seed, () => {
      const rnd = generator(seed);
      const pick = <T>(list: T[]): T => list[Math.floor(rnd() * list.length)]!;
      const money = (max: number): number => Math.round(rnd() * max * 100) / 100;
      const ids = Array.from({ length: 2 + Math.floor(rnd() * 5) }, (_, i) => 'hedera:v' + i);
      const profiles: RiskProfile[] = ids
        .filter(() => rnd() > 0.1)
        .map((id) => profile(id, pick(grades), rnd() > 0.5 ? 'moving' : 'steady', { security: Math.floor(rnd() * 100), profit: Math.floor(rnd() * 100) }));
      const theLeash = leash({
        allowedVenues: ids.filter(() => rnd() > 0.15),
        maxTotalUsd: money(2000),
        maxUsdByGrade: { A: money(900), B: money(500), C: money(120), D: 0 },
        maxMovingUsd: money(800),
        securityFloor: Math.floor(rnd() * 70),
        exitOnly: rnd() > 0.85,
      });
      let positions: PositionState[] = ids.filter(() => rnd() > 0.5).map((id) => position(id, money(600) + 0.001));
      const capitalUsd = positions.reduce((sum, p) => sum + p.valueUsd, 0) + money(1500);
      const plan = allocate({ leash: theLeash, profiles, positions, capitalUsd });

      const venues = ids.map((id) => venueState(id));
      const ctx = (): GuardContext => ({ leash: theLeash, profiles, positions, venues });
      const setValue = (id: string, valueUsd: number) => {
        positions = [...positions.filter((p) => p.venueId !== id), position(id, valueUsd)];
      };

      // Money comes out first, as it would in life; every exit is allowed.
      for (const t of plan.targets.filter((x) => x.changeUsd < 0)) {
        expect(checkAction({ kind: 'exit', venueId: t.venueId, fractionBps: 10_000, min: [] }, ctx()).ok).toBe(true);
        setValue(t.venueId, t.targetUsd);
      }
      // Then every addition, in the allocator's own order, must pass the leash check as an enter.
      for (const t of plan.targets.filter((x) => x.changeUsd > 0)) {
        const verdict = checkAction({ kind: 'enter', venueId: t.venueId, give: [{ token: USDC, amount: usdc(t.changeUsd) }], min: [] }, ctx());
        expect(verdict, t.venueId + ': ' + (verdict.why ?? '')).toEqual({ ok: true });
        setValue(t.venueId, t.currentUsd + t.changeUsd);
      }
      expect(plan.placedUsd).toBeLessThanOrEqual(theLeash.maxTotalUsd + 1e-9);
      expect(plan.movingUsd).toBeLessThanOrEqual(theLeash.maxMovingUsd + 1e-9);
      expect(plan.placedUsd + plan.cashUsd).toBeLessThanOrEqual(capitalUsd + 1e-9);
      if (theLeash.exitOnly) for (const t of plan.targets) expect(t.changeUsd).toBeLessThanOrEqual(0);
    });
  }
});
