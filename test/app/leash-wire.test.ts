// Asking for more leash, and the guards around the wiring: what mainnet refuses, what a dry run
// never does, and which settings only a test network may change.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { allocate } from '../../src/allocator/allocate.js';
import { checkDrill, loadDrill } from '../../src/app/drill.js';
import { booksFileName, tuningFromEnv, wire } from '../../src/app/wire.js';
import { LIMITS, featuresFromEnv } from '../../src/config.js';
import { firstLeash } from '../../src/log/samples.js';
import type { RiskProfile } from '../../src/types.js';
import { refuseOptions } from '../../scripts/owner-lib.js';
import { makeHarness } from './harness.js';

describe('a leash request', () => {
  it('is made once, with a promise, and counts only after the challenge period or the owner\'s bypass', async () => {
    const h = makeHarness({ usdc: 40_000_000n, features: ['leash-requests'], leash: { maxTotalUsd: 20, maxUsdByGrade: { A: 20, B: 20, C: 10, D: 0 }, maxMovingUsd: 20 } });
    await h.signLeash();
    h.drill('B');
    h.model({});
    const first = await h.round();
    expect(first.capitalUsd).toBeCloseTo(40, 0);
    const requests = async () => (await h.messages()).flatMap((m) => (m.type === 'proposal' && m.proposal.kind === 'leash' ? [m.proposal] : []));
    const made = await requests();
    expect(made.length).toBe(1);
    expect(made[0]!.promise).toMatch(/no-loss-stop/);
    expect(made[0]!.body.kind === 'leash' && made[0]!.body.leash.maxTotalUsd).toBe(30);
    expect(first.leash?.version).toBe(1); // asking changes nothing by itself

    // At most one waits at a time.
    h.advance(2 * 3_600_000);
    h.model({});
    const second = await h.round();
    expect((await requests()).length).toBe(1);
    expect(second.leash?.version).toBe(1);

    // The owner ends the wait on the public log: the longer leash is in force, and the allocator uses it.
    await h.ownerLog.publish({ v: 1, type: 'bypass', target: 'challenge-period', proposalId: made[0]!.id, note: 'agreed', at: h.now().toISOString() });
    h.advance(1000);
    h.model({}, {});
    const third = await h.round();
    expect(third.leash?.version).toBe(2);
    expect(third.leash?.via).toBe('proposal');
    expect(third.allocation!.targets[0]!.targetUsd).toBe(30);
  });
});

describe('the wiring guards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stakeout-wire-'));
  const env = { STAKEOUT_DATA_DIR: dir, STAKEOUT_NETWORK: 'mainnet' };

  it('refuses to sign on mainnet without the confirming word, before any key is touched', async () => {
    await expect(wire({ dryRun: false, env, say: () => {} })).rejects.toThrow(/STAKEOUT_CONFIRM_MAINNET=yes/);
  });

  it('refuses mainnet when only the caller says yes and the environment does not carry the word', async () => {
    await expect(wire({ dryRun: false, confirmMainnet: true, env, say: () => {} })).rejects.toThrow(/STAKEOUT_CONFIRM_MAINNET=yes/);
    await expect(wire({ dryRun: false, confirmMainnet: true, env: { ...env, STAKEOUT_CONFIRM_MAINNET: 'no' }, say: () => {} })).rejects.toThrow(/STAKEOUT_CONFIRM_MAINNET=yes/);
  });

  it('keeps one books file per network', () => {
    expect(booksFileName('testnet')).toBe('books.testnet.jsonl');
    expect(booksFileName('mainnet')).toBe('books.mainnet.jsonl');
  });

  it("the owner's commands refuse anything that looks like an option, a dry run included", () => {
    expect(() => refuseOptions(['--dry-run', 'leash.json'])).toThrow(/no dry run/);
    expect(() => refuseOptions(['exit-only', '--dry-run', 'stop'])).toThrow(/--dry-run/);
    expect(() => refuseOptions(['leash.json'])).not.toThrow();
    expect(() => refuseOptions([])).not.toThrow();
  });

  it('refuses a drill file on mainnet, even in a dry run', async () => {
    const file = join(dir, 'drill.json');
    writeFileSync(file, JSON.stringify({ drill: true, note: 'x', profiles: [], signals: [] }));
    await expect(wire({ dryRun: true, env: { ...env, STAKEOUT_DRILL_FILE: file }, say: () => {} })).rejects.toThrow(/mainnet refuses/);
    expect(() => loadDrill('mainnet', file)).toThrow(/mainnet refuses/);
    expect(() => checkDrill('mainnet', { drill: true })).toThrow(/mainnet refuses/);
    expect(() => checkDrill('testnet', { note: 'not marked' })).toThrow(/"drill": true/);
  });

  it('a mainnet dry run loads no key, has no sender and every extra part is off unless named', async () => {
    const wired = await wire({ dryRun: true, env, say: () => {} });
    expect(wired.signer).toBeNull();
    expect(wired.parts.sender).toBeNull();
    expect(wired.parts.books).toBeNull();
    expect([...wired.parts.features]).toEqual([]);
    expect(wired.parts.draftLeash).toEqual(firstLeash('mainnet'));
    expect([...featuresFromEnv('mainnet', { STAKEOUT_FEATURES: 'market,shop' })].sort()).toEqual(['market', 'shop']);
    expect(featuresFromEnv('testnet', {}).size).toBe(4);
  });

  it('a draft leash is for dry runs only', async () => {
    await expect(wire({ dryRun: false, leashFile: 'x.json', env: { ...env, STAKEOUT_NETWORK: 'testnet' }, say: () => {} })).rejects.toThrow(/--dry-run only/);
  });

  it('keeps the policy waits on mainnet whatever the environment says', () => {
    const short = { STAKEOUT_HOURLY_MS: '1000', STAKEOUT_MARKET_WINDOW_SEC: '30', STAKEOUT_MARKET_CHALLENGE_SEC: '10', STAKEOUT_PUBLISH_DEADLINE_MS: '5' };
    const said: string[] = [];
    const main = tuningFromEnv('mainnet', short, (l) => said.push(l));
    expect(main.hourlyMs).toBe(LIMITS.hourlyMs);
    expect(main.marketWindowMs).toBe(LIMITS.marketWindowMs);
    expect(main.marketChallengeSec).toBe(4 * 3600);
    expect(main.publishDeadlineMs).toBe(LIMITS.publishDeadlineMs);
    expect(said.length).toBe(4);
    const test = tuningFromEnv('testnet', short);
    expect(test.hourlyMs).toBe(1000);
    expect(test.marketWindowMs).toBe(30_000);
  });
});

describe('the starting leash on mainnet', () => {
  // The two pools as they graded on the day: both B, the dollar pool one point above the line.
  const profileOf = (pool: string, grade: RiskProfile['grade'], exposure: 'moving' | 'steady'): RiskProfile => ({
    venue: { id: `hedera:saucerswap-v2:${pool}`, chain: 'hedera', network: 'mainnet', kind: 'saucerswap-v2-pool', name: pool, contract: pool, tokens: ['a', 'b'], exposure },
    at: '2026-12-04T00:00:00.000Z',
    grade,
    scores: { security: 70, price: 70, profit: 70, sentiment: 70 },
    summary: '',
    factors: [],
    hasStake: false,
    stakeNote: '',
  });
  const leash = firstLeash('mainnet');
  const [moving, dollar] = ['0.0.3964804', '0.0.10418141'];

  it('places $300 and $200 while both grade B, and holds $100 back as USDC when the dollar pool slips to C', () => {
    const bothB = allocate({ leash, profiles: [profileOf(moving!, 'B', 'moving'), profileOf(dollar!, 'B', 'steady')], positions: [], capitalUsd: 500 });
    expect(bothB.targets.map((t) => t.targetUsd).sort((a, b) => b - a)).toEqual([300, 200]);
    expect(bothB.cashUsd).toBe(0);

    const slipped = allocate({ leash, profiles: [profileOf(moving!, 'B', 'moving'), profileOf(dollar!, 'C', 'steady')], positions: [], capitalUsd: 500 });
    const byVenue = Object.fromEntries(slipped.targets.map((t) => [t.venueId.split(':')[2], t.targetUsd]));
    expect(byVenue).toEqual({ [moving!]: 300, [dollar!]: 100 });
    expect(slipped.cashUsd).toBe(100);
  });
});
