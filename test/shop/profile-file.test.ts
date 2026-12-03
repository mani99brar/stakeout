import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileProfiles, isRiskProfile, sampleProfiles } from '../../src/shop/profile-file.js';
import { profile } from './helpers.js';

let dir = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'shop-profiles-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('profiles from a file', () => {
  it('tells a complete profile from a partial one', () => {
    expect(isRiskProfile(profile())).toBe(true);
    const whole = profile();
    for (const broken of [
      null,
      'text',
      { ...whole, grade: 'E' },
      { ...whole, scores: { ...whole.scores, security: 101 } },
      { ...whole, scores: { security: 1, price: 1, profit: 1 } },
      { ...whole, venue: { ...whole.venue, id: '' } },
      { ...whole, hasStake: 'no' },
      { ...whole, factors: undefined },
      { ...whole, factors: [null] },
      { ...whole, factors: [{ ...whole.factors[0], concern: undefined }] },
      { ...whole, factors: [{ ...whole.factors[0], concern: 'severe' }] },
      { ...whole, factors: [{ ...whole.factors[0], evidence: 'https://hashscan.io' }] },
      { ...whole, factors: [{ ...whole.factors[0], evidence: [{ what: 'A record with no link' }] }] },
      { ...whole, venue: { ...whole.venue, network: 'previewnet' } },
      { ...whole, venue: { ...whole.venue, tokens: [5449] } },
    ]) {
      expect(isRiskProfile(broken), JSON.stringify(broken)).toBe(false);
    }
  });

  it('serves the complete profiles, leaves the rest out and says so', async () => {
    const path = join(dir, 'profiles.json');
    await writeFile(path, JSON.stringify([profile(), { venue: { id: 'half' } }, profile({ id: 'base:aave-v3:USDC', chain: 'base' })]));
    const skipped: string[] = [];
    const source = fileProfiles(path, (why) => void skipped.push(why));
    expect((await source.list()).map((p) => p.venue.id)).toEqual(['hedera:saucerswap-v2:USDC-HBAR-1500', 'base:aave-v3:USDC']);
    expect((await source.get('base:aave-v3:USDC'))?.venue.chain).toBe('base');
    expect(await source.get('half')).toBeUndefined();
    expect(skipped[0]).toContain('1 entries');
  });

  it('leaves Hedera testnet venues out of a mainnet shop, and only there', async () => {
    const path = join(dir, 'networks.json');
    const real = profile({ id: 'hedera:saucerswap-v2:USDC-HBAR-1500' });
    real.venue.network = 'mainnet';
    const other = profile({ id: 'base:aave-v3:USDC', chain: 'base' });
    await writeFile(path, JSON.stringify([profile({ id: 'hedera:saucerswap-v2:USDC-HBAR-3000' }), real, other]));
    const skipped: string[] = [];
    const mainnet = fileProfiles(path, (why) => void skipped.push(why), 'mainnet');
    expect((await mainnet.list()).map((p) => p.venue.id)).toEqual(['hedera:saucerswap-v2:USDC-HBAR-1500', 'base:aave-v3:USDC']);
    expect(await mainnet.get('hedera:saucerswap-v2:USDC-HBAR-3000')).toBeUndefined();
    expect(skipped.join(' ')).toContain('testnet venues');
    expect(await fileProfiles(path, () => {}, 'testnet').list()).toHaveLength(3);
  });

  it('picks up a rewritten file without a restart', async () => {
    const path = join(dir, 'live.json');
    await writeFile(path, JSON.stringify([profile({ grade: 'B' })]));
    const source = fileProfiles(path);
    expect((await source.list())[0]!.grade).toBe('B');
    await writeFile(path, JSON.stringify([profile({ grade: 'D' })]));
    expect((await source.list())[0]!.grade).toBe('D');
  });

  it('fails loudly on a file that is not a list', async () => {
    const path = join(dir, 'bad.json');
    await writeFile(path, '{"not":"a list"}');
    await expect(fileProfiles(path).list()).rejects.toThrow(/array/);
    await expect(fileProfiles(join(dir, 'missing.json')).list()).rejects.toThrow();
  });
});

describe('the testnet sample', () => {
  it('is a complete profile that calls itself a sample everywhere a reader looks', async () => {
    const source = sampleProfiles('2026-12-04T00:00:00.000Z');
    const [sample] = await source.list();
    expect(isRiskProfile(sample)).toBe(true);
    expect(sample!.venue.network).toBe('testnet');
    expect(sample!.summary).toContain('SAMPLE');
    expect(sample!.factors.every((f) => f.finding.startsWith('SAMPLE'))).toBe(true);
    expect(sample!.hasStake).toBe(false);
    expect(await source.get(sample!.venue.id)).toBe(sample);
    expect(await source.get('other')).toBeUndefined();
  });
});
