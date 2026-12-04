import { describe, expect, it } from 'vitest';
import type { Thresholds, VenueRef } from '../../src/types.js';
import { change7d, dailyVolatilityPct, drained, feeAprPct, holderRisk, NO_STAKE_NOTE, offPct, poolPrice, poolTvlUsd, scoreVenue, STAKE_UNKNOWN_NOTE } from '../../src/profile/score.js';
import { checkThresholds, DEFAULT_THRESHOLDS, gradeFor, nearCutOff, weightedScore } from '../../src/profile/thresholds.js';
import type { LlamaHack, LlamaProtocol } from '../../src/watch/sources/defillama.js';
import { bars, contract, contractKey, healthyPool, keys, multisig, NOW, pool, POOL, poolVenue, quietTalk, singleKey, token, usdc, USDC, USDT0, whbar, WHBAR } from './facts.js';

const T = DEFAULT_THRESHOLDS;
const factor = (p: ReturnType<typeof scoreVenue>, key: string, includes?: string) => p.factors.find((f) => f.key === key && (!includes || f.finding.includes(includes)));

describe('thresholds', () => {
  it('ships weights of 0.5, 0.2, 0.2 and 0.1 that sum to 1', () => {
    expect(T.weights).toEqual({ security: 0.5, price: 0.2, profit: 0.2, sentiment: 0.1 });
    expect(Object.values(T.weights).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 9);
  });

  it('refuses settings that cannot give a grade', () => {
    expect(() => checkThresholds({ ...T, weights: { ...T.weights, security: 0.6 } })).toThrow(/sum to 1/);
    expect(() => checkThresholds({ ...T, gradeAtLeast: { A: 60, B: 65, C: 50 } })).toThrow(/fall from A to C/);
    expect(() => checkThresholds({ ...T, weights: { ...T.weights, price: Number.NaN } })).toThrow(/price/);
    expect(() => checkThresholds({ ...T, unsureBand: -1 })).toThrow(/unsureBand/);
  });

  it('weights the four scores and assigns letters at the cut-offs', () => {
    expect(weightedScore({ security: 80, price: 60, profit: 40, sentiment: 100 }, T)).toBe(70);
    expect(gradeFor(80, T)).toBe('A');
    expect(gradeFor(79.9, T)).toBe('B');
    expect(gradeFor(65, T)).toBe('B');
    expect(gradeFor(50, T)).toBe('C');
    expect(gradeFor(49.9, T)).toBe('D');
    expect(nearCutOff(78, T)).toBe(true);
    expect(nearCutOff(72, T)).toBe(false);
  });
});

describe('scoreVenue on a healthy pool', () => {
  const p = scoreVenue(healthyPool(), T);

  it('gives four scores from 0 to 100 and a grade that follows from them', () => {
    for (const s of Object.values(p.scores)) {
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(100);
    }
    expect(p.weighted).toBe(weightedScore(p.scores, T));
    expect(p.grade).toBe(gradeFor(p.weighted, T));
    expect(p.forcedD).toBe(false);
    expect(['A', 'B']).toContain(p.grade);
  });

  it('is the same every time for the same facts', () => {
    expect(JSON.stringify(scoreVenue(healthyPool(), T), (_k, v) => (typeof v === 'bigint' ? String(v) : v))).toBe(JSON.stringify(p, (_k, v) => (typeof v === 'bigint' ? String(v) : v)));
  });

  it('backs every factor with a link a reader can open', () => {
    expect(p.factors.length).toBeGreaterThanOrEqual(8);
    for (const f of p.factors) {
      expect(f.evidence.length, f.key).toBeGreaterThan(0);
      for (const e of f.evidence) expect(e.url).toMatch(/^https:\/\//);
    }
  });

  it('says who holds each token key', () => {
    expect(factor(p, 'token-admin-keys', 'USDC')!.finding).toContain('freeze (can lock the token in any account): 2-of-4 keys');
    expect(factor(p, 'token-admin-keys', 'USDC')!.finding).toContain('no wipe, pause, KYC, fee-schedule key');
    expect(factor(p, 'token-admin-keys', 'USDC')!.concern).toBe('medium');
    expect(factor(p, 'token-admin-keys', 'WHBAR')!.concern).toBe('low');
  });

  it('labels profit as an estimate and price risk as price risk', () => {
    expect(factor(p, 'activity', 'Fee income')!.finding).toContain('(estimate)');
    expect(factor(p, 'peg', 'Price: moving')!.finding).toContain('price risk, not security risk');
    expect(p.estimates.feeAprPct).toBeGreaterThan(0);
  });

  it('marks a read with no stake, and a stake when the agent is in', () => {
    expect(p.hasStake).toBe(false);
    expect(p.stakeNote).toBe(NO_STAKE_NOTE);
    expect(scoreVenue(healthyPool({ hasStake: true }), T).stakeNote).toContain('My own money is in this venue');
  });

  it('uses the weights it is given', () => {
    const allSecurity: Thresholds = { ...T, weights: { security: 1, price: 0, profit: 0, sentiment: 0 } };
    expect(scoreVenue(healthyPool(), allSecurity).weighted).toBe(p.scores.security);
  });
});

describe('a frozen or drained venue grades D, with the evidence shown', () => {
  it('pool account frozen for a token', () => {
    const frozen = pool();
    frozen.reserves[0]!.frozen = true;
    const p = scoreVenue(healthyPool({ pool: frozen }), T);
    expect(p.grade).toBe('D');
    expect(p.forcedD).toBe(true);
    expect(p.scores.security).toBeLessThanOrEqual(10);
    const f = factor(p, 'pause-state')!;
    expect(f.concern).toBe('blocking');
    expect(f.finding).toContain(`The pool's account is frozen for USDC (${USDC})`);
    expect(f.evidence.map((e) => e.url)).toContain(`https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/${POOL}/tokens`);
    expect(p.summary).toMatch(/^Grade D: do not put money in/);
    expect(p.factors[0]!.concern).toBe('blocking'); // the worst finding is listed first
  });

  it('stays D even if every weight is put on the other scores', () => {
    const frozen = pool();
    frozen.reserves[1]!.frozen = true;
    const lenient: Thresholds = { ...T, weights: { security: 0, price: 0.4, profit: 0.5, sentiment: 0.1 }, gradeAtLeast: { A: 30, B: 20, C: 10 } };
    const p = scoreVenue(healthyPool({ pool: frozen }), lenient);
    expect(p.weighted).toBeGreaterThan(30);
    expect(p.grade).toBe('D');
  });

  it('paused token, deleted token, revoked KYC', () => {
    expect(scoreVenue(healthyPool({ tokens: [usdc({ paused: true }), whbar()] }), T).grade).toBe('D');
    expect(scoreVenue(healthyPool({ tokens: [usdc(), whbar({ deleted: true })] }), T).grade).toBe('D');
    const revoked = pool();
    revoked.reserves[0]!.kycRevoked = true;
    expect(scoreVenue(healthyPool({ pool: revoked }), T).grade).toBe('D');
  });

  it('pool that has been emptied', () => {
    const empty = pool({ reserves: [{ tokenId: USDC, amount: 2_000_000_000n, frozen: false, kycRevoked: false, associated: true }, { tokenId: WHBAR, amount: 4_000_000_000_000n, frozen: false, kycRevoked: false, associated: true }] });
    const p = scoreVenue(healthyPool({ pool: empty }), T);
    expect(p.grade).toBe('D');
    expect(factor(p, 'depth')!.concern).toBe('blocking');
    expect(factor(p, 'depth')!.finding).toContain('all but empty');
  });

  it('liquidity that halved in a week', () => {
    const draining = pool({ daily: bars(32, (i) => ({ close: 20, volumeUsd: 800_000, liquidityUsd: i < 27 ? 2_900_000 : 1_200_000 })) });
    const p = scoreVenue(healthyPool({ pool: draining }), T);
    expect(p.grade).toBe('D');
    expect(factor(p, 'depth')!.finding).toContain('liquidity in dollars fell 59%');
    expect(factor(p, 'depth')!.finding).toContain('cannot tell money leaving from prices falling'); // it does not claim more than the figure shows
    expect(p.scores.sentiment).toBeLessThan(70); // money leaving also moves sentiment
  });

  it('dollar token more than 2% off its dollar', () => {
    const off = usdc({ refPrice: { priceUsd: 0.955, url: 'https://coins.llama.fi/prices/current/x', at: NOW } });
    const p = scoreVenue(healthyPool({ tokens: [off, whbar()] }), T);
    expect(p.grade).toBe('D');
    expect(factor(p, 'peg', 'meant to be a dollar')!.concern).toBe('blocking');
    // 1.5% off is a warning, not a block.
    const near = usdc({ refPrice: { priceUsd: 0.985, url: 'https://coins.llama.fi/prices/current/x', at: NOW } });
    expect(scoreVenue(healthyPool({ tokens: [near, whbar()] }), T).forcedD).toBe(false);
    // Exactly 2% off is not "more than 2%", whatever floating point makes of 0.98 - 1.
    expect(offPct(0.98)).toBe(2);
    const onTheLine = usdc({ refPrice: { priceUsd: 0.98, url: 'https://coins.llama.fi/prices/current/x', at: NOW } });
    expect(scoreVenue(healthyPool({ tokens: [onTheLine, whbar()] }), T).forcedD).toBe(false);
  });

  it('never scores a dollar pool\'s price as perfect when a price is missing or unconfirmed', () => {
    const steadyVenue: VenueRef = { ...poolVenue, tokens: [USDC, USDT0], exposure: 'steady', name: 'SaucerSwap V2 USDC/USDT0 0.05%' };
    const steadyPool = pool({ sqrtPriceX96: 2n ** 96n, reserves: [pool().reserves[0]!, { tokenId: USDT0, amount: 850_000_000_000n, frozen: false, kycRevoked: false, associated: true }] });
    const score = (usdt0: ReturnType<typeof token>) => scoreVenue(healthyPool({ venue: steadyVenue, tokens: [usdc(), usdt0], pool: steadyPool }), T);
    const good = score(token(USDT0, 'USDT0', { dollar: true, priceUsd: 1.001, refPrice: { priceUsd: 0.9995, url: 'https://coins.llama.fi/prices/current/y', at: NOW } }));
    expect(good.scores.price).toBeGreaterThanOrEqual(99);
    // No price at all for one side: the gap is unknown, not zero.
    const unpriced = score(token(USDT0, 'USDT0', { dollar: true }));
    expect(unpriced.scores.price).toBeLessThanOrEqual(50);
    expect(factor(unpriced, 'peg', 'Price: steady')!.finding).toContain('No price could be read for USDT0');
    expect(factor(unpriced, 'peg', 'Price: steady')!.concern).toBe('medium');
    // The exchange alone says $0.69: it does not block, but the price score must not say 100.
    const odd = score(token(USDT0, 'USDT0', { dollar: true, priceUsd: 0.69 }));
    expect(odd.forcedD).toBe(false);
    expect(odd.scores.price).toBeLessThanOrEqual(20);
    expect(factor(odd, 'peg', 'Price: steady')!.finding).toContain('widest gap now is 31.00%');
    expect(factor(odd, 'peg', 'Price: steady')!.concern).toBe('high');
  });

  it('does not grade D on the exchange\'s own dollar figure alone', () => {
    // No outside reference price: the exchange's figure has shown wild values before.
    const odd = token(USDT0, 'USDT0', { dollar: true, priceUsd: 0.69 });
    const venue: VenueRef = { ...poolVenue, tokens: [USDT0, WHBAR] };
    const reserves = [{ tokenId: USDT0, amount: 850_000_000_000n, frozen: false, kycRevoked: false, associated: true }, pool().reserves[1]!];
    const p = scoreVenue(healthyPool({ venue, tokens: [odd, whbar()], pool: pool({ reserves }) }), T);
    expect(p.forcedD).toBe(false);
    const f = factor(p, 'peg', 'unconfirmed')!;
    expect(f.concern).toBe('high');
    expect(f.finding).toContain('No outside reference price confirms it');
  });

  it('token whose issuer was exploited and never recovered', () => {
    const lend: LlamaProtocol = { id: '5287', name: 'Bonzo Lend', slug: 'bonzo-lend', address: 'hedera:0x00000000000000000000000000000000007e545e', category: 'Lending', chains: ['Hedera'], audits: '2', parentProtocol: 'parent#bonzo-finance', tvl: 0, change_1d: null, change_7d: null };
    const vaults: LlamaProtocol = { ...lend, id: '6000', name: 'Bonzo Vaults', slug: 'bonzo-vaults', tvl: 195_000 };
    const hack: LlamaHack = { date: Date.parse('2026-07-11T00:00:00Z') / 1000, name: 'Bonzo Lend', classification: 'Oracle Manipulation', technique: 'Spot Price Manipulation', amount: 9_050_000, chain: ['Hedera'], defillamaId: '5287', parentProtocolId: 'parent#bonzo-finance' };
    const bonzo = token('0.0.8279134', 'BONZO', { decimals: 8, priceUsd: 0.0023, protocols: [lend, vaults], daily: bars(32, (i) => ({ close: 0.0023 * (1 + 0.08 * (i % 2 ? 1 : -1)), volumeUsd: 900, liquidityUsd: 118_000 })), dailyUrl: 'https://api.saucerswap.finance/tokens/prices/0.0.8279134' });
    const venue: VenueRef = { id: 'hedera:token:0.0.8279134', chain: 'hedera', network: 'mainnet', kind: 'token-holding', name: 'BONZO token', tokens: ['0.0.8279134'], exposure: 'moving' };
    const p = scoreVenue({ venue, at: NOW, tokens: [bonzo], protocols: [], talk: quietTalk({ hacks: [hack] }), hasStake: false, gaps: [] }, T);
    expect(p.grade).toBe('D');
    const h = factor(p, 'history', 'exploited')!;
    expect(h.concern).toBe('blocking');
    expect(h.finding).toContain('Bonzo Lend was exploited for $9.05M on 2026-07-11 and DefiLlama shows $0 locked there today');
    expect(h.finding).not.toContain('Bonzo Vaults was exploited'); // a sibling is not blamed for the hack
    expect(h.evidence.map((e) => e.url)).toEqual(expect.arrayContaining(['https://defillama.com/hacks', 'https://defillama.com/protocol/bonzo-lend']));
    expect(factor(p, 'token-admin-keys')!.finding).toContain('has no keys at all');
    // The same hack two years on, with money back in, no longer blocks.
    expect(drained({ ...lend, tvl: 5_000_000 }, [hack], Date.parse(NOW))).toBeUndefined();
    expect(drained(lend, [hack], Date.parse('2028-01-01T00:00:00Z'))).toBeUndefined();
    expect(drained(vaults, [hack], Date.parse(NOW))).toBeUndefined();
    // A record dated after the read does not count, and a missing locked-value figure is unknown, not empty.
    expect(drained(lend, [hack], Date.parse('2026-07-01T00:00:00Z'))).toBeUndefined();
    expect(drained({ ...lend, tvl: null }, [hack], Date.parse(NOW))).toBeUndefined();
    const unknown = scoreVenue({ venue, at: NOW, tokens: [{ ...bonzo, protocols: [{ ...lend, tvl: null }] }], protocols: [], talk: quietTalk({ hacks: [hack] }), hasStake: false, gaps: [] }, T);
    expect(factor(unknown, 'history', 'whether it recovered from its exploit is unknown')!.concern).toBe('high');
  });
});

describe('a history that was not read', () => {
  it('is never reported as a clean record', () => {
    for (const down of ['defillama-hacks', 'defillama-protocols']) {
      const p = scoreVenue(healthyPool({ talk: quietTalk({ sourcesDown: [down] }) }), T);
      const history = factor(p, 'history', 'past exploits are unknown')!;
      expect(history.concern).toBe('low');
      expect(p.factors.some((f) => f.finding.includes('No exploit is recorded'))).toBe(false);
    }
  });
});

describe('security ordering', () => {
  it('a wipe key held by a multisig scores below a token with no wipe key', () => {
    const safe = contract('0.0.9938995', { adminKey: contractKey('0.0.9938995'), safe: { threshold: 3, owners: 5 } });
    const proxy = contract('0.0.10282786', { proxy: { implementation: '0xbd3c', changedAt: '2026-02-17T00:00:00.000Z', url: 'https://mainnet-public.mirrornode.hedera.com/api/v1/contracts/0.0.10282786/state' } });
    const usdt0 = token(USDT0, 'USDT0', {
      dollar: true,
      priceUsd: 1.001,
      keys: keys({ admin: { key: contractKey(safe.id), contract: safe }, wipe: { key: contractKey(safe.id), contract: safe }, freeze: { key: contractKey(safe.id), contract: safe }, supply: { key: contractKey(proxy.id), contract: proxy } }),
    });
    const stable = scoreVenue(healthyPool({ venue: { ...poolVenue, exposure: 'steady', tokens: [USDC, USDT0] }, tokens: [usdc(), usdt0], pool: pool({ sqrtPriceX96: 2n ** 96n, reserves: [{ tokenId: USDC, amount: 150_000_000_000n, frozen: false, kycRevoked: false, associated: true }, { tokenId: USDT0, amount: 120_000_000_000n, frozen: false, kycRevoked: false, associated: true }] }) }), T);
    const main = scoreVenue(healthyPool(), T);
    expect(stable.scores.security).toBeLessThan(main.scores.security);
    const f = factor(stable, 'token-admin-keys', 'USDT0')!;
    expect(f.concern).toBe('high');
    expect(f.finding).toContain('a multisig needing 3 of 5 owners');
    expect(f.finding).toContain('an upgradable proxy');
    expect(f.evidence.map((e) => e.url)).toContain('https://hashscan.io/mainnet/contract/0.0.9938995');
    expect(stable.scores.price).toBeGreaterThan(main.scores.price); // dollars are steadier than HBAR
    expect(factor(stable, 'peg', 'Price: steady')).toBeDefined();
  });

  it('ranks who holds a key', () => {
    const r = (k: Parameters<typeof holderRisk>[0]) => holderRisk(k).risk;
    expect(r({ key: { kind: 'none' } })).toBe(0);
    expect(r({ key: singleKey })).toBe(1);
    expect(r({ key: multisig(1, 3) })).toBe(1);
    expect(r({ key: multisig(2, 3) })).toBeLessThan(1);
    expect(r({ key: contractKey('0.0.5'), contract: contract('0.0.5') })).toBeLessThan(r({ key: multisig(2, 3) }));
    expect(r({ key: contractKey('0.0.5') })).toBeGreaterThan(r({ key: contractKey('0.0.5'), contract: contract('0.0.5') })); // unread is not safe
    expect(r({ key: contractKey('0.0.5'), contract: contract('0.0.5', { safe: { threshold: 1, owners: 3 } }) })).toBe(1);
  });

  it('a single admin key rates high', () => {
    const sauce = token('0.0.731861', 'SAUCE', { keys: keys({ admin: { key: singleKey } }), priceUsd: 0.0075 });
    const p = scoreVenue({ venue: { id: 'hedera:token:0.0.731861', chain: 'hedera', network: 'mainnet', kind: 'token-holding', name: 'SAUCE token', tokens: ['0.0.731861'], exposure: 'moving' }, at: NOW, tokens: [sauce], protocols: [], talk: quietTalk(), hasStake: false, gaps: [] }, T);
    expect(factor(p, 'token-admin-keys')!.concern).toBe('high');
    expect(p.summary).toContain("Main concern: SAUCE's admin key is held by one ED25519 key");
  });

  it('an upgradable or pausable pool contract costs security points', () => {
    const base = scoreVenue(healthyPool(), T).scores.security;
    const risky = scoreVenue(healthyPool({ pool: pool({ contract: contract(POOL, { canPause: true, canUpgrade: true }) }) }), T);
    expect(risky.scores.security).toBe(base - 25);
    expect(factor(risky, 'contract-control')!.concern).toBe('high');
  });

  it('scores records it could not read with caution and says so', () => {
    const p = scoreVenue(healthyPool({ gaps: ['factory owner (HTTP 503)'] }), T);
    expect(p.scores.security).toBeLessThan(scoreVenue(healthyPool(), T).scores.security);
    expect(p.factors.some((f) => f.finding.includes('could not be read and were scored with caution'))).toBe(true);
  });
});

describe('sentiment', () => {
  it('falls with negative items, outflows and open incidents, and never touches security', () => {
    const calm = scoreVenue(healthyPool(), T);
    const news = [1, 2].map((n) => ({ id: String(n), source: 'rekt-news', at: NOW, title: `SaucerSwap exploit ${n}`, url: `https://rekt.news/${n}`, text: '' }));
    const noisy = scoreVenue(healthyPool({ talk: quietTalk({ news }) }), T);
    expect(noisy.scores.sentiment).toBe(calm.scores.sentiment - 16);
    expect(noisy.scores.security).toBe(calm.scores.security);
    expect(factor(noisy, 'history', 'Talk:')!.evidence.map((e) => e.url)).toEqual(['https://rekt.news/1', 'https://rekt.news/2']);

    // A tenth of the liquidity left and stayed out for the whole of the last week; HBAR's price did not move.
    const flat = whbar({ daily: bars(32, () => ({ close: 0.05, volumeUsd: 700_000, liquidityUsd: 9_000_000 })) });
    const leaving = scoreVenue(healthyPool({ tokens: [usdc(), flat], pool: pool({ daily: bars(32, (i) => ({ close: 20, volumeUsd: 800_000, liquidityUsd: i < 25 ? 2_900_000 : 2_610_000 })) }) }), T);
    expect(leaving.scores.sentiment).toBe(scoreVenue(healthyPool({ tokens: [usdc(), flat] }), T).scores.sentiment - 20); // -10% week on week, two points per percent
    expect(leaving.estimates.flow7dPct).toBe(-10);
  });

  it('counts a live major incident but not maintenance that has not started', () => {
    const incident = (status: string, impact: string) => ({ id: 'i1', name: 'Consensus stalled', status, impact, created_at: NOW, updated_at: NOW, resolved_at: null, incident_updates: [] });
    const calm = scoreVenue(healthyPool(), T);
    const planned = scoreVenue(healthyPool({ talk: quietTalk({ incidents: [incident('scheduled', 'maintenance')] }) }), T);
    expect(planned.scores).toEqual(calm.scores);
    expect(factor(planned, 'network')!.finding).toContain('1 planned maintenance notice is posted');
    const live = scoreVenue(healthyPool({ talk: quietTalk({ incidents: [incident('investigating', 'major')] }) }), T);
    expect(live.scores.security).toBe(calm.scores.security - 25);
    expect(live.scores.sentiment).toBe(calm.scores.sentiment - 30);
  });

  it('says which sources were down', () => {
    const p = scoreVenue(healthyPool({ talk: quietTalk({ sourcesDown: ['rekt-news'] }) }), T);
    expect(p.sourcesDown).toEqual(['rekt-news']);
    expect(factor(p, 'history', 'Talk:')!.finding).toContain('Not reachable this time: rekt-news');
  });
});

describe('the arithmetic behind the estimates', () => {
  it('prices the pool and its reserves', () => {
    const f = healthyPool();
    expect(poolPrice(f.pool!, f.tokens)).toBeCloseTo(20, 6); // 20 HBAR per USDC
    expect(poolTvlUsd(f.pool!, f.tokens)).toBeCloseTo(850_000 * 1.002 + 41_000_000 * 0.05, 0);
    expect(poolTvlUsd(f.pool!, [usdc({ priceUsd: 0 }), whbar()])).toBeUndefined();
  });

  it('estimates fee income from volume, fee tier, the providers\' share and liquidity in range', () => {
    const f = healthyPool();
    const p = f.pool!;
    // By hand: a $1,000 position across +-10% around a price of sqrt(2000) in raw units.
    const sqrtP = Math.sqrt(2000);
    const k = Math.sqrt(1.1);
    const usdPerL = (1 / sqrtP - 1 / (sqrtP * k)) * (1.002 / 1e6) + (sqrtP - sqrtP / k) * (0.05 / 1e8);
    const refL = 1000 / usdPerL;
    const share = refL / (Number(p.liquidity) + refL);
    const expected = ((800_000 * 0.0015 * 0.75 * share * 365) / 1000) * 100;
    expect(feeAprPct(p, f.tokens, 10)).toBeCloseTo(expected, 6);
    // Twice the volume, twice the income; no volume, none; a wider band earns less.
    expect(feeAprPct(pool({ daily: bars(32, () => ({ close: 20, volumeUsd: 1_600_000, liquidityUsd: 2_900_000 })) }), f.tokens, 10)).toBeCloseTo(expected * 2, 6);
    expect(feeAprPct(pool({ daily: bars(32, () => ({ close: 20, volumeUsd: 0, liquidityUsd: 2_900_000 })) }), f.tokens, 10)).toBe(0);
    expect(feeAprPct(p, f.tokens, 20)!).toBeLessThan(expected);
    expect(feeAprPct(pool({ daily: [] }), f.tokens, 10)).toBeUndefined();
  });

  it('measures daily volatility and ignores broken bars', () => {
    expect(dailyVolatilityPct(bars(31, (i) => ({ close: 1 + (i % 2) * 0.03 })))!).toBeCloseTo(3.0, 0);
    expect(dailyVolatilityPct(bars(31, () => ({ close: 1 })))).toBe(0);
    expect(dailyVolatilityPct(bars(5, () => ({ close: 1 })))).toBeUndefined();
    const spiked = bars(31, (i) => ({ close: i === 15 ? 75 : i === 20 ? 0 : 1 }));
    expect(dailyVolatilityPct(spiked)).toBe(0); // a 75x day and a zero are data faults
  });

  it('measures a 7-day change from finished days', () => {
    expect(change7d(bars(10, (i) => ({ liquidityUsd: i < 5 ? 100 : 80 })), (b) => b.liquidityUsd)).toBeCloseTo(-20, 9);
    expect(change7d(bars(5, () => ({ liquidityUsd: 100 })), (b) => b.liquidityUsd)).toBeUndefined();
  });

  it('compares a staked token with its redemption rate', () => {
    const hbarx = token('0.0.834116', 'HBARX', { decimals: 8, priceUsd: 0.072, redemption: { rate: 1.44843, contract: '0.0.1412503', url: 'https://hashscan.io/mainnet/contract/0.0.1412503' }, daily: whbar().daily });
    // Both tokens have 8 decimals; a raw price of 1.44553 HBAR per HBARX.
    const sqrtPriceX96 = BigInt(Math.round(Math.sqrt(1.44553) * 2 ** 48)) * 2n ** 48n;
    const venue: VenueRef = { ...poolVenue, tokens: ['0.0.834116', WHBAR], name: 'SaucerSwap V2 HBARX/HBAR 0.15%' };
    const f = healthyPool({ venue, tokens: [hbarx, whbar()], pool: pool({ sqrtPriceX96, reserves: [{ tokenId: '0.0.834116', amount: 630_000_000_000_000n, frozen: false, kycRevoked: false, associated: true }, { tokenId: WHBAR, amount: 8_300_000_000_000_000n, frozen: false, kycRevoked: false, associated: true }] }) });
    const p = scoreVenue(f, T);
    expect(factor(p, 'peg', 'redemption rate')!.finding).toContain('1.44553 HBAR against a redemption rate of 1.44843 (-0.20%)');
    expect(factor(p, 'peg', 'redemption rate')!.concern).toBe('none');
    // Against any token other than wrapped HBAR the pool price is not a price in HBAR, so no comparison is made.
    const sauce = token('0.0.731861', 'SAUCE', { priceUsd: 0.02, daily: whbar().daily });
    const other = scoreVenue(healthyPool({ venue: { ...venue, tokens: ['0.0.731861', '0.0.834116'] }, tokens: [sauce, hbarx], pool: pool({ sqrtPriceX96, reserves: [{ tokenId: '0.0.731861', amount: 630_000_000_000_000n, frozen: false, kycRevoked: false, associated: true }, { tokenId: '0.0.834116', amount: 8_300_000_000_000_000n, frozen: false, kycRevoked: false, associated: true }] }) }), T);
    expect(factor(other, 'peg', 'redeems at')!.finding).not.toContain('trades in the pool at');
  });

  it('keeps every score inside 0 to 100 and the price weights summing to one', () => {
    // A negative volume figure from the API must not drag the profit score under its floor.
    const negative = scoreVenue(healthyPool({ pool: pool({ daily: bars(32, () => ({ close: 20, volumeUsd: -900_000_000, liquidityUsd: 2_900_000 })) }) }), T);
    expect(negative.scores.profit).toBe(20);
    // One side without a price: both sides count equally instead of one counting for more than the whole.
    const p = scoreVenue(healthyPool({ tokens: [usdc({ priceUsd: undefined as unknown as number, refPrice: undefined as unknown as never }), whbar()] }), T);
    expect(factor(p, 'peg', 'Price: moving')!.finding).toContain('USDC is a dollar token (50% of the venue)');
    expect(factor(p, 'peg', 'Price: moving')!.finding).toMatch(/WHBAR moved [\d.]+% a day over the last \d+ days \(50% of the venue\)/);
  });

  it('says so when the agent\'s positions were not checked', () => {
    expect(scoreVenue(healthyPool({ stakeUnknown: true }), T).stakeNote).toBe(STAKE_UNKNOWN_NOTE);
    expect(scoreVenue(healthyPool({ stakeUnknown: true }), T).hasStake).toBe(false);
  });
});
