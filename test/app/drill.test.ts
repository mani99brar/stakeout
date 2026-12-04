// A drill states a venue's grade and scores; what the real read found about its earnings stays.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkDrill, DRILL_MARK, drillProfile, unwaivedBlocking } from '../../src/app/drill.js';
import type { RiskFactor, RiskProfile } from '../../src/types.js';
import { KEYS, tokenRecord, when } from '../watch/fake.js';
import { ENTER, makeHarness } from './harness.js';
import { POOL, profile } from '../leash/fixtures.js';

describe('a drilled profile', () => {
  it("takes the drill's grade, scores and summary and keeps the read's estimates, so fee income is not shown as nothing", () => {
    const real = { ...profile(POOL, 'D', 'moving'), estimates: { feeAprPct: 4.4, tvlUsd: 1009 } };
    const scores = { security: 80, price: 70, profit: 60, sentiment: 80 };
    const drilled = drillProfile(real, { venueId: POOL, grade: 'B', scores, summary: 'DRILL (a rehearsal, not a real finding): graded B' }) as typeof real;
    expect(drilled.grade).toBe('B');
    expect(drilled.scores).toEqual(scores);
    expect(drilled.estimates).toEqual({ feeAprPct: 4.4, tvlUsd: 1009 });
    expect(drilled.venue).toBe(real.venue);
  });

  it('adds no estimates where the read had none', () => {
    const drilled = drillProfile(profile(POOL, 'B', 'moving'), { venueId: POOL, grade: 'B', scores: { security: 80, price: 70, profit: 60, sentiment: 80 }, summary: 's' });
    expect('estimates' in drilled).toBe(false);
  });
});

describe('a drill and the real findings it waives', () => {
  const B = { venueId: POOL, grade: 'B' as const, scores: { security: 80, price: 70, profit: 60, sentiment: 80 }, summary: 'DRILL (a rehearsal, not a real finding): graded B' };
  const ev = [{ what: 'the pool on the explorer', url: 'https://hashscan.io/testnet/contract/0.0.9283328' }];
  const depth: RiskFactor = { key: 'depth', finding: 'The pool holds about $1k, under the $10,000 floor.', concern: 'blocking', evidence: ev };
  const frozen: RiskFactor = { key: 'pause-state', finding: "The pool's account is frozen for USDC.", concern: 'blocking', evidence: ev };
  const keys: RiskFactor = { key: 'token-admin-keys', finding: 'One key can freeze and wipe USDC.', concern: 'medium', evidence: ev };
  const real = (...factors: RiskFactor[]): RiskProfile => ({ ...profile(POOL, 'D', 'moving', { security: 10 }), factors });

  it("keeps the real grade, scores and findings when a real blocking finding is not waived, and shows the drill's findings beside them", () => {
    const r = real(depth, frozen, keys);
    const stated: RiskFactor = { key: 'contract-control', finding: 'for this rehearsal the pool is said to be upgraded.', concern: 'high', evidence: ev };
    const p = drillProfile(r, { ...B, waive: ['depth'], factors: [stated] });
    expect(p.grade).toBe('D');
    expect(p.scores).toEqual(r.scores);
    expect(p.summary).toBe(r.summary);
    // Every real finding is shown, the waived one too, since the drill's grade is not used.
    expect(p.factors.map((f) => f.key)).toEqual(['contract-control', 'depth', 'pause-state', 'token-admin-keys']);
    expect(p.factors[0]!.finding).toBe(`${DRILL_MARK} for this rehearsal the pool is said to be upgraded.`);
    expect(unwaivedBlocking(r, { ...B, waive: ['depth'] }).map((f) => f.key)).toEqual(['pause-state']);
    // With no waiver and no drill findings, the pool-size floor alone keeps the real profile.
    expect(drillProfile(real(depth), B)).toEqual(real(depth));
  });

  it("keeps the stated grade when every real blocking finding is waived, and shows the drill's findings beside the real ones not waived", () => {
    const stated: RiskFactor = { key: 'contract-control', finding: 'for this rehearsal nothing is frozen or paused.', concern: 'low', evidence: ev };
    const p = drillProfile(real(depth, keys), { ...B, waive: ['depth'], factors: [stated] });
    expect(p.grade).toBe('B');
    expect(p.scores).toEqual(B.scores);
    expect(p.factors.map((f) => f.key)).toEqual(['contract-control', 'token-admin-keys']);
    expect(p.factors[0]!.finding).toBe(`${DRILL_MARK} for this rehearsal nothing is frozen or paused.`);
    expect(p.factors[1]).toBe(keys); // the real finding, unchanged
  });

  it('reads the waiver from a drill file, refuses an unknown key, and mainnet still refuses every drill', () => {
    const file = { drill: true, profiles: [{ ...B, waive: ['depth', 'depth'] }] };
    expect(checkDrill('testnet', file).profiles[0]!.waive).toEqual(['depth']);
    expect(() => checkDrill('testnet', { drill: true, profiles: [{ ...B, waive: ['size'] }] })).toThrow(/waive must list finding keys/);
    expect(() => checkDrill('testnet', { drill: true, profiles: [{ ...B, waive: 'depth' }] })).toThrow(/waive must list finding keys/);
    expect(() => checkDrill('mainnet', file)).toThrow(/mainnet refuses/);
  });

  it('refuses a drill finding that is not a whole finding, rather than failing to grade the venue later', () => {
    const finding = { key: 'contract-control', finding: 'the pool is said to be upgraded.', concern: 'high', evidence: ev };
    expect(checkDrill('testnet', { drill: true, profiles: [{ ...B, factors: [finding] }] }).profiles[0]!.factors).toEqual([finding]);
    for (const bad of [{}, { ...finding, key: 'size' }, { ...finding, concern: 'grave' }, { ...finding, finding: 7 }, { ...finding, evidence: 'none' }]) {
      expect(() => checkDrill('testnet', { drill: true, profiles: [{ ...B, factors: [bad] }] })).toThrow(/factors must be findings/);
    }
    expect(() => checkDrill('testnet', { drill: true, profiles: [{ ...B, factors: 'none' }] })).toThrow(/factors must be findings/);
  });
});

describe('a drilled venue in the running agent', () => {
  // A real token record that is paused now on testnet; its pause fields are set on the harness pool's USDC.
  const paused = (JSON.parse(readFileSync(new URL('./fixtures/paused-token.testnet.json', import.meta.url), 'utf8')) as { token: Record<string, unknown> }).token;

  it('leaves at once when a token of a venue drilled as B is really paused', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);

    h.extraRoutes.push(when([`/api/v1/tokens/${h.usdc}`], tokenRecord(h.usdc, 'USDC', { admin_key: KEYS.twoOfFour, freeze_key: KEYS.twoOfFour, supply_key: KEYS.twoOfFour, pause_key: paused.pause_key, pause_status: paused.pause_status })));
    const r = await h.round();
    const p = r.profiles.find((x) => x.venue.id === h.venueId)!;
    expect(p.grade).toBe('D');
    expect(p.factors.find((f) => f.key === 'pause-state')!.concern).toBe('blocking');
    expect(r.notes.join('\n')).toContain(`the drill's grade for ${h.venueId} is not used this round: a real blocking finding stands (pause-state)`);
    const last = (await h.calls()).at(-1)!;
    expect([last.word, last.decidedBy]).toEqual(['LEAVE', { by: 'rule', rule: 'leash' }]);
    expect(h.position().open).toBe(false);
  });
});
