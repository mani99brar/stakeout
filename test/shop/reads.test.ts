import { describe, expect, it } from 'vitest';
import { DEFAULT_CHECK_RULES, externalProfiles, externalRead, preDepositCheck, protocolOf, venueRead } from '../../src/shop/reads.js';
import type { RiskFactor } from '../../src/types.js';
import { profile } from './helpers.js';

const AT = '2026-12-04T02:00:00.000Z';
const factor = (over: Partial<RiskFactor>): RiskFactor => ({
  key: 'contract-control',
  finding: 'One account can change the fee split.',
  concern: 'low',
  evidence: [{ what: 'Owner record', url: 'https://hashscan.io/mainnet/account/0.0.1061241' }],
  ...over,
});

describe('venue read', () => {
  it('carries the grade, the four scores, the evidence and the stake', () => {
    const p = profile({ hasStake: true, stakeNote: 'I hold a position here.' });
    expect(venueRead(p, AT)).toEqual({
      kind: 'venue-read',
      venueId: p.venue.id,
      venue: p.venue,
      gradedAt: p.at,
      servedAt: AT,
      grade: 'B',
      scores: p.scores,
      summary: p.summary,
      evidence: p.factors,
      hasStake: true,
      stakeNote: 'I hold a position here.',
    });
  });
});

describe('the stake sentence', () => {
  it('says plainly that the agent has no money there, whatever note an unstaked profile carries', () => {
    const p = profile({ hasStake: false, stakeNote: 'I hold a position here.' });
    expect(venueRead(p, AT)).toMatchObject({ hasStake: false, stakeNote: 'I have no money there; this is a read, not a stake.' });
    expect(preDepositCheck({ profile: p, amountUsd: 5, servedAt: AT })).toMatchObject({ hasStake: false, stakeNote: 'I have no money there; this is a read, not a stake.' });
    expect(externalRead('x', [p], AT).reads[0]).toMatchObject({ hasStake: false, stakeNote: 'I have no money there; this is a read, not a stake.' });
  });

  it('passes on the profile\'s own note where the agent does have a stake', () => {
    const p = profile({ hasStake: true, stakeNote: 'I hold a position here.' });
    expect(preDepositCheck({ profile: p, amountUsd: 5, servedAt: AT })).toMatchObject({ hasStake: true, stakeNote: 'I hold a position here.' });
  });
});

describe('pre-deposit check', () => {
  const ask = (over: Parameters<typeof profile>[0] = {}, amountUsd = 500, tvlUsd?: number) =>
    preDepositCheck({
      profile: profile(over),
      amountUsd,
      servedAt: AT,
      ...(tvlUsd === undefined ? {} : { state: { venueId: 'v', at: AT, priceUsd: {}, tvlUsd } }),
    });

  it('says yes when every rule passes, and names itself a rule', () => {
    const out = ask({}, 500, 1_000_000);
    expect(out.answer).toBe('yes');
    expect(out.checks.map((c) => [c.rule, c.pass])).toEqual([
      ['grade', true],
      ['security-floor', true],
      ['blocking-finding', true],
      ['paused-now', true],
      ['size', true],
    ]);
    expect(out.decidedBy).toEqual({ by: 'rule', rules: DEFAULT_CHECK_RULES });
    expect(out.reasons[0]).toBe('All 5 checks passed.');
  });

  it('says no to a D grade', () => {
    const out = ask({ grade: 'D' });
    expect(out.answer).toBe('no');
    expect(out.reasons[0]).toContain('graded D');
  });

  it('says no under the security floor whatever the other scores are', () => {
    const out = ask({ grade: 'A', scores: { security: 59, price: 99, profit: 99, sentiment: 99 } });
    expect(out.answer).toBe('no');
    expect(out.reasons[0]).toBe('Security scores 59 against a floor of 60.');
    expect(ask({ scores: { security: 60, price: 1, profit: 1, sentiment: 1 } }).answer).toBe('yes');
  });

  it('says no to a blocking finding and hands over its evidence', () => {
    const out = ask({ factors: [factor({ concern: 'blocking', finding: 'Withdrawals are frozen.', key: 'history' })] });
    expect(out.answer).toBe('no');
    expect(out.reasons.join(' ')).toContain('Withdrawals are frozen.');
    expect(out.evidence).toEqual([{ what: 'Owner record', url: 'https://hashscan.io/mainnet/account/0.0.1061241' }]);
  });

  it('says no while something is paused', () => {
    const out = ask({ factors: [factor({ key: 'pause-state', concern: 'high', finding: 'The token is paused.' })] });
    expect(out.answer).toBe('no');
    expect(out.checks.find((c) => c.rule === 'paused-now')).toMatchObject({ pass: false, detail: 'The token is paused.' });
    expect(out.evidence).toHaveLength(1);
  });

  it('says no to a deposit above the size limit and yes at the limit', () => {
    expect(ask({}, 200_000, 1_000_000).answer).toBe('yes');
    const out = ask({}, 200_001, 1_000_000);
    expect(out.answer).toBe('no');
    expect(out.reasons[0]).toContain('the limit is 20%');
  });

  it('says no when the venue\'s state shows nothing in it', () => {
    const out = ask({}, 5, 0);
    expect(out.answer).toBe('no');
    expect(out.checks.find((c) => c.rule === 'size')).toMatchObject({ pass: false });
    expect(out.reasons[0]).toContain('no value in it');
    expect(ask({}, 5, Number.NaN).answer).toBe('no');
  });

  it('says so when it had no venue size to compare against', () => {
    const out = ask();
    expect(out.answer).toBe('yes');
    expect(out.checks.some((c) => c.rule === 'size')).toBe(false);
    expect(out.reasons.join(' ')).toContain('size was not available');
  });

  it('passes on a high concern as a caution without turning the answer, once', () => {
    const high = factor({ concern: 'high', finding: 'A single key can mint.', key: 'token-admin-keys' });
    const out = ask({ factors: [high, { ...high, key: 'oracle' }] }, 500, 1_000_000);
    expect(out.answer).toBe('yes');
    expect(out.reasons).toContain('token-admin-keys: A single key can mint.');
    expect(out.evidence).toHaveLength(1);
  });

  it('uses the rules it is given', () => {
    const out = preDepositCheck({ profile: profile(), amountUsd: 5, servedAt: AT, rules: { securityFloor: 90, maxShareOfVenuePct: 1 } });
    expect(out.answer).toBe('no');
    expect(out.decidedBy.rules.securityFloor).toBe(90);
  });
});

describe('reads on other chains', () => {
  const all = [profile(), profile({ id: 'base:aave-v3:USDC', chain: 'base' }), profile({ id: 'arbitrum:Aave-V3:USDC', chain: 'arbitrum', hasStake: true }), profile({ id: 'base:morpho:USDC', chain: 'base' })];

  it('picks a protocol out of a venue id', () => {
    expect(protocolOf('base:aave-v3:USDC')).toBe('aave-v3');
    expect(protocolOf('odd')).toBeUndefined();
  });

  it('finds every venue of a protocol off Hedera, whatever the letter case', () => {
    expect(externalProfiles(all, 'AAVE-v3').map((p) => p.venue.id)).toEqual(['base:aave-v3:USDC', 'arbitrum:Aave-V3:USDC']);
    expect(externalProfiles(all, 'saucerswap-v2')).toEqual([]);
  });

  it('says whether the agent has money in any of them', () => {
    expect(externalRead('aave-v3', externalProfiles(all, 'aave-v3'), AT).note).toContain('has its own money');
    const none = externalRead('Morpho', externalProfiles(all, 'morpho'), AT);
    expect(none).toMatchObject({ kind: 'external-read', protocol: 'morpho', servedAt: AT });
    expect(none.reads).toHaveLength(1);
    expect(none.note).toContain('no money');
  });
});
