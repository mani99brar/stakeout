// Scores must not move on noise: one day entering a window, a token's price moving, an input that
// could not be read. Each test changes one such thing and checks how far a score may go.
import { describe, expect, it } from 'vitest';
import type { Thresholds, VenueRef } from '../../src/types.js';
import { feeAprPct, flow7dPct, measuredFeeAprPct, scoreVenue, VOLUME_DAYS } from '../../src/profile/score.js';
import { DEFAULT_THRESHOLDS } from '../../src/profile/thresholds.js';
import { bars, healthyPool, NOW, pool, POOL, quietTalk, token, usdc, USDC, USDT0, whbar } from './facts.js';

const T = DEFAULT_THRESHOLDS;
const flatHbar = () => whbar({ daily: bars(32, () => ({ close: 0.05, volumeUsd: 700_000, liquidityUsd: 9_000_000 })) });

describe('one day entering a window', () => {
  it('moves the profit score by a point or two, where a 7-day window moved it by eight', () => {
    // The live case: about $800k a day, then one day of $2.86M.
    const quiet = scoreVenue(healthyPool(), T);
    const busyDay = scoreVenue(healthyPool({ pool: pool({ daily: bars(32, (i) => ({ close: 20, volumeUsd: i === 31 ? 2_860_000 : 800_000, liquidityUsd: 2_900_000 })) }) }), T);
    expect(VOLUME_DAYS).toBe(30);
    expect(busyDay.scores.profit - quiet.scores.profit).toBeGreaterThanOrEqual(0);
    expect(busyDay.scores.profit - quiet.scores.profit).toBeLessThanOrEqual(2);
    expect(busyDay.estimates.feeDays).toBe(30);
    expect(busyDay.estimates.feeAprFrom).toBe('volume');
    expect(busyDay.factors.find((f) => f.finding.startsWith('Fee income'))!.finding).toContain('in the last 30 finished days');
    // The same day read through a 7-day mean, for comparison: about a third more income.
    const f = healthyPool();
    const sevenDayMean = (800_000 * 6 + 2_860_000) / 7;
    const thirtyDayMean = (800_000 * 29 + 2_860_000) / 30;
    expect(sevenDayMean / 800_000).toBeGreaterThan(1.3);
    expect(thirtyDayMean / 800_000).toBeLessThan(1.09);
    expect(feeAprPct(pool({ daily: bars(32, (i) => ({ close: 20, volumeUsd: i === 31 ? 2_860_000 : 800_000, liquidityUsd: 2_900_000 })) }), f.tokens, 10)! / feeAprPct(f.pool!, f.tokens, 10)!).toBeCloseTo(thirtyDayMean / 800_000, 6);
  });

  it('needs a week of volume before it estimates income at all', () => {
    const f = healthyPool();
    expect(feeAprPct(pool({ daily: bars(6, () => ({ close: 20, volumeUsd: 800_000, liquidityUsd: 2_900_000 })) }), f.tokens, 10)).toBeUndefined();
    expect(feeAprPct(pool({ daily: bars(7, () => ({ close: 20, volumeUsd: 800_000, liquidityUsd: 2_900_000 })) }), f.tokens, 10)).toBeGreaterThan(0);
  });

  it('moves sentiment by a seventh of a one-day fall in liquidity, and by all of it once the fall has lasted a week', () => {
    // The live case: a sixth of a dollar pool's liquidity left in one day.
    const level = (i: number, from: number): number => (i < from ? 322_000 : 268_500);
    const oneDay = bars(32, (i) => ({ close: 1, volumeUsd: 3_000, liquidityUsd: level(i, 31) }));
    const aWeek = bars(32, (i) => ({ close: 1, volumeUsd: 3_000, liquidityUsd: level(i, 25) }));
    expect(flow7dPct(oneDay)!).toBeCloseTo(-16.6 / 7, 1);
    expect(flow7dPct(aWeek)!).toBeCloseTo(-16.6, 1);
    expect(flow7dPct(bars(13, () => ({ liquidityUsd: 100 })))).toBeUndefined();
    const calm = scoreVenue(healthyPool({ tokens: [usdc(), flatHbar()] }), T);
    const dayAfter = scoreVenue(healthyPool({ tokens: [usdc(), flatHbar()], pool: pool({ daily: bars(32, (i) => ({ close: 20, volumeUsd: 800_000, liquidityUsd: i < 31 ? 2_900_000 : 2_418_000 })) }) }), T);
    expect(calm.scores.sentiment - dayAfter.scores.sentiment).toBeLessThanOrEqual(5); // the day-to-day figure took 33 points here
    expect(calm.scores.sentiment - dayAfter.scores.sentiment).toBeGreaterThan(0);
  });

  it('still sees a drain the day it happens', () => {
    const drained = scoreVenue(healthyPool({ tokens: [usdc(), flatHbar()], pool: pool({ daily: bars(32, (i) => ({ close: 20, volumeUsd: 800_000, liquidityUsd: i < 31 ? 2_900_000 : 1_100_000 })) }) }), T);
    expect(drained.forcedD).toBe(true);
    expect(drained.grade).toBe('D');
  });
});

describe('fee income measured from the pool\'s own fee counters', () => {
  const Q128 = 2n ** 128n;
  // $800k a day at 0.15% with three quarters to providers is $900 a day; spread over the pool's
  // liquidity in range (376e12) that is this much USDC, in its smallest unit, per unit of liquidity.
  const perDay = (900 * 1e6) / 376e12;
  const growth = (days: number, extra = 0) => ({ from: '2026-11-03T00:00:00.000Z', to: '2026-12-03T00:00:00.000Z', days: 30, token0X128: BigInt(Math.round((perDay * days + extra) * 1e12)) * (Q128 / 10n ** 12n), token1X128: 0n, url: 'https://mainnet-public.mirrornode.hedera.com/api/v1/contracts/0.0.3964804/state?slot=0x1&timestamp=lte:1796256000.000000000' });

  it('is worked out by hand: counter growth times the liquidity $1,000 buys', () => {
    // Both tokens worth $1 with 6 decimals at a price of 1, a band of 1%: one unit of liquidity
    // costs 2 * (1 - 1/sqrt(1.01)) millionths of a dollar. Fees of (1 - 1/sqrt(1.01)) / 1000 of a
    // smallest unit of each token per unit of liquidity therefore pay $1 on $1,000 in 30 days.
    const one = (id: string, symbol: string) => token(id, symbol, { dollar: true, priceUsd: 1 });
    const x = (1 - 1 / Math.sqrt(1.01)) / 1000;
    const g = BigInt(Math.round(x * 1e15)) * (Q128 / 10n ** 15n);
    const reserves = [USDC, USDT0].map((tokenId) => ({ tokenId, amount: 135_000_000_000n, frozen: false, kycRevoked: false, associated: true }));
    const p = pool({ sqrtPriceX96: 2n ** 96n, reserves, feeGrowth: { from: '2026-11-03T00:00:00.000Z', to: '2026-12-03T00:00:00.000Z', days: 30, token0X128: g, token1X128: g, url: 'https://example.org/slot' } });
    const got = measuredFeeAprPct(p, [one(USDC, 'USDC'), one(USDT0, 'USDT0')], 1)!;
    expect(got.incomeUsd).toBeCloseTo(1, 6);
    expect(got.aprPct).toBeCloseTo((1 / 1000) * (365 / 30) * 100, 6);
    expect(measuredFeeAprPct(pool(), [usdc(), whbar()], 10)).toBeUndefined(); // no counters read: the volume estimate is used
  });

  it('is preferred over the volume estimate, and agrees with it when liquidity in range held still', () => {
    const measured = scoreVenue(healthyPool({ pool: pool({ feeGrowth: growth(30) }) }), T);
    const estimated = scoreVenue(healthyPool(), T);
    expect(measured.estimates.feeAprFrom).toBe('fee counters');
    expect(estimated.estimates.feeAprFrom).toBe('volume');
    expect(measured.estimates.feeAprPct!).toBeCloseTo(estimated.estimates.feeAprPct!, 0);
    const line = measured.factors.find((f) => f.finding.startsWith('Fee income'))!;
    expect(line.finding).toContain('(estimate)');
    expect(line.finding).toContain('read from the pool\'s own fee counters over the 30 whole days that ended at 00:00 UTC on 2026-12-03');
    expect(line.evidence[0]!.url).toContain('/state?slot=0x1&timestamp=lte:');
  });

  it('does not move when the liquidity in range right now moves, as the volume estimate does', () => {
    // The live case: liquidity in range went from 344e12 to 381e12 in thirteen minutes.
    const at = (liquidity: bigint, counters: boolean) => scoreVenue(healthyPool({ pool: pool({ liquidity, ...(counters ? { feeGrowth: growth(30) } : {}) }) }), T);
    expect(at(344_000_000_000_000n, true).scores.profit).toBe(at(381_000_000_000_000n, true).scores.profit);
    expect(at(344_000_000_000_000n, true).estimates.feeAprPct).toBe(at(381_000_000_000_000n, true).estimates.feeAprPct);
    expect(at(344_000_000_000_000n, false).scores.profit).toBeGreaterThan(at(381_000_000_000_000n, false).scores.profit);
  });

  it('moves by two or three points when a whole day in the thirty was three and a half times as busy', () => {
    const quiet = scoreVenue(healthyPool({ pool: pool({ feeGrowth: growth(30) }) }), T);
    const busy = scoreVenue(healthyPool({ pool: pool({ feeGrowth: growth(29, perDay * 3.575) }) }), T);
    // Income goes up by a twelfth (2.575 extra days in 30), which is 2.2 points before rounding.
    expect(busy.estimates.feeAprPct! / quiet.estimates.feeAprPct!).toBeCloseTo(1 + 2.575 / 30, 2);
    expect(busy.scores.profit - quiet.scores.profit).toBeGreaterThanOrEqual(2);
    expect(busy.scores.profit - quiet.scores.profit).toBeLessThanOrEqual(3);
  });
});

describe('a price move is not money leaving', () => {
  // HBAR falls 20% over the last week; liquidity in the pool is unchanged, so its dollar value
  // falls with the square root of the price: about 10.6%.
  const price = (i: number): number => (i < 25 ? 0.05 : 0.04);
  const fallen = whbar({ daily: bars(32, (i) => ({ close: price(i), volumeUsd: 700_000, liquidityUsd: 9_000_000 })) });
  const daily = bars(32, (i) => ({ close: 1 / price(i), volumeUsd: 800_000, liquidityUsd: 2_900_000 * Math.sqrt(price(i) / 0.05) }));

  it('takes the price move out of the flow figure', () => {
    const p = scoreVenue(healthyPool({ tokens: [usdc(), fallen], pool: pool({ daily }) }), T);
    expect(p.estimates.flow7dPct).toBeCloseTo(0, 1);
    expect(p.estimates.change7dPct).toBeCloseTo(-10.6, 1); // the plain dollar figure still shows the fall
    const flows = p.factors.find((f) => f.finding.startsWith('Flows:'))!;
    expect(flows.finding).toContain('after taking out what the price of WHBAR alone did');
    expect(flows.concern).toBe('none');
    expect(p.basis.some((b) => b.score === 'sentiment' && b.why.includes('Flows'))).toBe(false);
  });

  it('does not depend on the token\'s own daily bars, which the exchange writes later than the pool\'s', () => {
    // The first hours after midnight UTC: the pool has yesterday's bar, the token's own list does not yet.
    const lagging = whbar({ daily: fallen.daily.slice(0, -1) });
    const p = scoreVenue(healthyPool({ tokens: [usdc(), lagging], pool: pool({ daily }) }), T);
    expect(p.estimates.flow7dPct).toBeCloseTo(0, 1);
    expect(p.factors.find((f) => f.finding.startsWith('Flows:'))!.finding).toContain('after taking out what the price of WHBAR alone did');
  });

  it('says so when it cannot, and then reads the dollar figure as it is', () => {
    // Two moving tokens: the pool's own price is one against the other, so dollar prices must come from the tokens' bars.
    const sauce = token('0.0.731861', 'SAUCE', { priceUsd: 0.02, daily: [] });
    const venue: VenueRef = { id: `hedera:saucerswap-v2:${POOL}`, chain: 'hedera', network: 'mainnet', kind: 'saucerswap-v2-pool', name: 'SAUCE/HBAR', contract: POOL, tokens: ['0.0.731861', '0.0.1456986'], exposure: 'moving' };
    const reserves = ['0.0.731861', '0.0.1456986'].map((tokenId) => ({ tokenId, amount: 4_100_000_000_000_000n, frozen: false, kycRevoked: false, associated: true }));
    const p = scoreVenue(healthyPool({ venue, tokens: [sauce, fallen], pool: pool({ daily, reserves }) }), T);
    expect(p.estimates.flow7dPct).toBeCloseTo(-10.6, 1);
    expect(p.factors.find((f) => f.finding.startsWith('Flows:'))!.finding).toContain('price moves could not be taken out');
  });
});

describe('unsure', () => {
  const nearB = (weighted: number): Thresholds => ({ ...T, gradeAtLeast: { A: 99, B: weighted - 1, C: 10 } });

  it('is not set by a score that sits next to a line', () => {
    const base = scoreVenue(healthyPool(), T);
    const p = scoreVenue(healthyPool(), nearB(base.weighted));
    expect(p.nearLine).toBe(true);
    expect(p.unsure).toBe(false);
    expect(p.needsJudging).toBeUndefined();
    expect(p.summary).toContain('that alone is no reason to be unsure');
    expect(p.summary).not.toContain('could go either way');
  });

  it('is set by a finding that waits to be judged, with an id that stays the same from read to read', () => {
    const steadyVenue: VenueRef = { id: `hedera:saucerswap-v2:${POOL}`, chain: 'hedera', network: 'mainnet', kind: 'saucerswap-v2-pool', name: 'USDC/USDT0', contract: POOL, tokens: [USDC, USDT0], exposure: 'steady' };
    const usdt0 = token(USDT0, 'USDT0', { dollar: true, priceUsd: 0.96 }); // 4% off by the exchange's price, no outside price
    const sqrtOne = 2n ** 96n;
    const reserves = [USDC, USDT0].map((tokenId) => ({ tokenId, amount: 150_000_000_000n, frozen: false, kycRevoked: false, associated: true }));
    const peg = scoreVenue(healthyPool({ venue: steadyVenue, tokens: [usdc(), usdt0], pool: pool({ sqrtPriceX96: sqrtOne, reserves }) }), T);
    expect(peg.forcedD).toBe(false);
    expect(peg.unsure).toBe(true);
    expect(peg.needsJudging).toEqual([{ id: `peg-unconfirmed:${USDT0}`, what: expect.stringContaining('USDT0 shows 4.0% off its dollar') }]);
    expect(peg.summary).toContain('Waiting to be judged: USDT0 shows 4.0% off');

    const fall = scoreVenue(healthyPool({ tokens: [usdc(), flatHbar()], pool: pool({ daily: bars(32, (i) => ({ close: 20, volumeUsd: 800_000, liquidityUsd: i < 31 ? 2_900_000 : 2_000_000 })) }) }), T);
    expect(fall.forcedD).toBe(false);
    expect(fall.needsJudging?.map((j) => j.id)).toEqual(['liquidity-fall']);

    const incident = { id: 'inc9', name: 'Consensus stalled', status: 'investigating', impact: 'major', created_at: NOW, updated_at: NOW, resolved_at: null, incident_updates: [] };
    const stalled = scoreVenue(healthyPool({ talk: quietTalk({ incidents: [incident] }) }), T);
    expect(stalled.needsJudging?.map((j) => j.id)).toEqual(['incident:inc9']);
    expect(stalled.unsure).toBe(true);
  });

  it('is never set on a venue a finding already blocks', () => {
    const frozen = healthyPool();
    frozen.pool!.reserves[0]!.frozen = true;
    const incident = { id: 'inc9', name: 'Consensus stalled', status: 'investigating', impact: 'major', created_at: NOW, updated_at: NOW, resolved_at: null, incident_updates: [] };
    const p = scoreVenue({ ...frozen, talk: quietTalk({ incidents: [incident] }) }, T);
    expect(p.forcedD).toBe(true);
    expect(p.unsure).toBe(false);
    expect(p.needsJudging).toBeUndefined();
  });
});

describe('an input that could not be read', () => {
  it('marks the profile as not current and names what is missing', () => {
    const clean = scoreVenue(healthyPool(), T);
    expect(clean.current).toBe(true);
    expect(clean.notCurrent).toBeUndefined();
    const gap = scoreVenue(healthyPool({ gaps: ['volume history of 0.0.3964804 (HTTP 503)'] }), T);
    expect(gap.current).toBe(false);
    expect(gap.notCurrent).toEqual(['volume history of 0.0.3964804 (HTTP 503)']);
    expect(gap.summary).toContain('Not current: 1 input could not be read');
    const down = scoreVenue(healthyPool({ talk: quietTalk({ sourcesDown: ['defillama-hacks', 'rekt-news'] }) }), T);
    expect(down.current).toBe(false);
    expect(down.notCurrent).toEqual(['source defillama-hacks', 'source rekt-news']);
    const noRef = scoreVenue(healthyPool({ tokens: [usdc({ refPrice: undefined as unknown as never, refPriceUnread: true }), whbar()] }), T);
    expect(noRef.current).toBe(false);
    expect(noRef.notCurrent).toEqual(['the outside reference price of USDC']);
  });

  it('names which of the four scores rest on what is missing', () => {
    expect(scoreVenue(healthyPool(), T).staleScores).toBeUndefined();
    // A news feed feeds sentiment only.
    expect(scoreVenue(healthyPool({ talk: quietTalk({ sourcesDown: ['rekt-news'] }) }), T).staleScores).toEqual(['sentiment']);
    // The hacks list feeds the history finding (security) and sentiment.
    expect(scoreVenue(healthyPool({ talk: quietTalk({ sourcesDown: ['defillama-hacks'] }) }), T).staleScores).toEqual(['security', 'sentiment']);
    expect(scoreVenue(healthyPool({ gaps: ['fee counters of 0.0.3964804 (HTTP 503)'] }), T).staleScores).toEqual(['profit']);
    expect(scoreVenue(healthyPool({ gaps: ['volume history of 0.0.3964804 (HTTP 503)'] }), T).staleScores).toEqual(['security', 'profit', 'sentiment']);
    expect(scoreVenue(healthyPool({ gaps: ['contract 0.0.3964804 (HTTP 503)'] }), T).staleScores).toEqual(['security']);
    expect(scoreVenue(healthyPool({ tokens: [usdc({ refPrice: undefined as unknown as never, refPriceUnread: true }), whbar()] }), T).staleScores).toEqual(['security', 'price']);
    // A gap of a kind not known here is taken to touch all four.
    expect(scoreVenue(healthyPool({ gaps: ['something new (HTTP 503)'] }), T).staleScores).toEqual(['security', 'price', 'profit', 'sentiment']);
  });

  it('stays current on an input held from an earlier read, and says which', () => {
    const held = [{ what: 'the pool\'s daily volume and liquidity (read 42 minutes ago)', readAt: '2026-12-03T11:18:00.000Z', why: 'HTTP 503' }];
    const p = scoreVenue(healthyPool({ held }), T);
    expect(p.current).toBe(true);
    expect(p.held).toEqual(held);
    expect(p.scores).toEqual(scoreVenue(healthyPool(), T).scores);
    expect(p.summary).toContain('Held from an earlier read because the source could not be read now: the pool\'s daily volume and liquidity (read 42 minutes ago).');
  });
});

describe('fee income of a dollar-to-dollar pool', () => {
  const venue: VenueRef = { id: `hedera:saucerswap-v2:${POOL}`, chain: 'hedera', network: 'mainnet', kind: 'saucerswap-v2-pool', name: 'USDC/USDT0 0.05%', contract: POOL, tokens: [USDC, USDT0], exposure: 'steady' };
  const usdt0 = token(USDT0, 'USDT0', { dollar: true, priceUsd: 1.001, refPrice: { priceUsd: 0.9985, url: 'https://coins.llama.fi/prices/current/hedera:0x00000000000000000000000000000000009ce723', at: NOW } });
  const reserves = [USDC, USDT0].map((tokenId) => ({ tokenId, amount: 135_000_000_000n, frozen: false, kycRevoked: false, associated: true }));
  // About $6,000 of volume a day in a $270k pool, as on the live pool in November 2026.
  const steadyPool = pool({ feePips: 500, lpFeeShare: 5 / 6, sqrtPriceX96: 2n ** 96n, liquidity: 508_540_300_883_311n, reserves, daily: bars(32, () => ({ close: 1, volumeUsd: 6_000, liquidityUsd: 270_000 })) });
  const facts = healthyPool({ venue, tokens: [usdc(), usdt0], pool: steadyPool });

  it('is estimated for the band the agent itself opens, one percent either side', () => {
    const p = scoreVenue(facts, T);
    const line = p.factors.find((f) => f.finding.startsWith('Fee income'))!.finding;
    expect(line).toContain('within ±1% of today\'s price');
    // A band ten times narrower would claim about ten times the income for the same money.
    const own = feeAprPct(steadyPool, facts.tokens, 1)!;
    const narrow = feeAprPct(steadyPool, facts.tokens, 0.1)!;
    expect(narrow / own).toBeGreaterThan(8);
    expect(narrow / own).toBeLessThan(11);
  });

  it('comes out near nothing because the pool earns near nothing, and the score says so', () => {
    const p = scoreVenue(facts, T);
    // The whole pool: $6,000 a day at 0.05%, five sixths to providers, is $2.50 a day on $270k, about 0.34% a year.
    const poolWide = ((6_000 * 0.0005 * (5 / 6) * 365) / 270_000) * 100;
    expect(poolWide).toBeCloseTo(0.34, 2);
    expect(p.estimates.feeAprPct!).toBeLessThan(poolWide);
    expect(p.scores.profit).toBeGreaterThanOrEqual(20);
    expect(p.scores.profit).toBeLessThanOrEqual(21);
  });
});
