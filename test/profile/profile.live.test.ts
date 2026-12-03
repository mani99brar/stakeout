// Reads Hedera mainnet and the free public APIs (read-only). Runs only with STAKEOUT_LIVE=1.
import { describe, expect, it } from 'vitest';
import { makeReaders, profile, profileExternal, type GradedProfile } from '../../src/profile/index.js';
import { discoverVenues, findVenue } from '../../src/watch/discover.js';

const readers = makeReaders('mainnet', { cacheDir: 'data/cache/http' });
const WAIT = 600_000;

async function read(entity: string): Promise<GradedProfile> {
  const venue = findVenue(await discoverVenues(readers.saucer), entity);
  if (!venue) throw new Error(`${entity} is not listed`);
  return profile(venue, readers);
}

describe('live profiles on Hedera mainnet', () => {
  it('lists SaucerSwap V2 pools and tokens as venues', async () => {
    const found = await discoverVenues(readers.saucer);
    expect(found.pools.length).toBeGreaterThan(20);
    expect(found.pools.map((p) => p.venue.id)).toContain('hedera:saucerswap-v2:0.0.3964804');
    expect(found.tokens.map((t) => t.venue.id)).toContain('hedera:token:0.0.731861');
  }, WAIT);

  it('grades the three pools and two tokens, with evidence on every factor', async () => {
    const usdcHbar = await read('0.0.3964804');
    const usdcUsdt0 = await read('0.0.10418141');
    const hbarxHbar = await read('0.0.3961531');
    const sauce = await read('0.0.731861');
    const bonzo = await read('0.0.8279134');
    for (const p of [usdcHbar, usdcUsdt0, hbarxHbar, sauce, bonzo]) {
      expect(p.hasStake).toBe(false);
      for (const f of p.factors) expect(f.evidence.length, `${p.venue.name} ${f.key}`).toBeGreaterThan(0);
    }
    expect(usdcHbar.grade).not.toBe('D');
    expect(usdcUsdt0.venue.exposure).toBe('steady');
    // USDT0 carries a wipe key; USDC and WHBAR do not.
    expect(usdcUsdt0.scores.security).toBeLessThanOrEqual(usdcHbar.scores.security);
    expect(usdcUsdt0.factors.some((f) => f.key === 'token-admin-keys' && /wipe .*multisig needing \d of \d owners/.test(f.finding))).toBe(true);
    expect(hbarxHbar.factors.some((f) => f.key === 'peg' && f.finding.includes('redemption rate'))).toBe(true);
    expect(sauce.factors.some((f) => f.key === 'token-admin-keys' && f.finding.includes('one ED25519 key'))).toBe(true);
    // BONZO's issuer was exploited in July 2026 and DefiLlama shows nothing locked in it since.
    expect(bonzo.grade).toBe('D');
    const why = bonzo.factors.find((f) => f.concern === 'blocking')!;
    expect(why.finding).toContain('Bonzo Lend was exploited');
    expect(why.evidence.map((e) => e.url)).toContain('https://defillama.com/hacks');
  }, WAIT);

  it('grades D a pool whose dollar token lost its dollar', async () => {
    const dead = await read('0.0.3948521'); // USDC / USDC[hts], a bridged dollar whose bridge shut in May 2026
    expect(dead.grade).toBe('D');
    expect(dead.factors.filter((f) => f.concern === 'blocking').length).toBeGreaterThan(0);
  }, WAIT);

  it('reads a protocol on another chain as a read with no stake', async () => {
    const p = await profileExternal('aave-v3', readers.llama);
    expect(p.venue.chain).toBe('ethereum');
    expect(p.hasStake).toBe(false);
    expect(p.summary).toContain('this is a read, not a stake');
  }, WAIT);
});
