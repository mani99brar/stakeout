// profile() end to end against a stand-in for the mirror node, SaucerSwap's API, DefiLlama,
// the news feeds and the status page. The stand-in answers 404 for anything it does not know
// and 400 for a contract call that reverts, as the real services do.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { id as keccak } from 'ethers';
import { describe, expect, it } from 'vitest';
import { longZero } from '../../src/config.js';
import { collectFacts, hasSelector, talkTargetFor, watchTargetFor } from '../../src/profile/collect.js';
import { makeReaders, profile } from '../../src/profile/profile.js';
import type { VenueRef } from '../../src/types.js';
import { discoverVenues, findVenue } from '../../src/watch/discover.js';
import { contractKeyOf, fakeNet, KEYS, tokenRecord, when, type Route } from '../watch/fake.js';

const USDC = '0.0.456858';
const USDT0 = '0.0.10282787';
const POOL = '0.0.10418141';
const SAFE = '0.0.9938995';
const OFT = '0.0.10282786';
const SAFE_ADDR = '0x2ba553f06b26efe2a3eddc4f3e20c7db9b09797f';
const POOL_ADDR = longZero(POOL);
const sel = (sig: string): string => keccak(sig).slice(0, 10);
const word = (v: bigint | number): string => BigInt(v).toString(16).padStart(64, '0');
const reverted = (): Response => new Response(JSON.stringify({ _status: { messages: [{ message: 'CONTRACT_REVERT_EXECUTED', detail: '', data: '0x' }] } }), { status: 400 });

const saucerToken = (id: string, symbol: string, priceUsd: number) => ({ id, name: symbol, symbol, decimals: 6, priceUsd });
const dayBars = (tvl: (i: number) => number) => {
  const end = Date.parse('2026-12-03T00:00:00Z') / 1000;
  return Array.from({ length: 12 }, (_, i) => ({ poolId: 49, startTimestampSeconds: end - (12 - i) * 86_400, timestampSeconds: end - (11 - i) * 86_400, close: 1.0004, volumeUsd: '3300.5', tvlUsd: String(tvl(i)) }));
};

interface World {
  usdt0Frozen?: boolean;
  usdt0Paused?: boolean;
  tvl?: (i: number) => number;
  usdt0Price?: number;
  llamaDown?: boolean;
  maintenanceDown?: boolean;
  safeOwners?: number[]; // what getOwners() returns after the count of 5
  poolWithoutBytecode?: boolean;
  usdcRecordLacksWipeKey?: boolean; // the field is absent, where the mirror node writes null for "no key"
}

function routes(w: World = {}): Route[] {
  const call: Route = when(['/api/v1/contracts/call'], (_u, body) => {
    const { data, to } = JSON.parse(body ?? '{}') as { data: string; to: string };
    if (data === sel('getThreshold()')) return to === SAFE_ADDR ? { result: `0x${word(3)}` } : reverted();
    if (data === sel('getOwners()')) return to === SAFE_ADDR ? { result: `0x${word(32)}${word(5)}${(w.safeOwners ?? [0xa1, 0xa2, 0xa3, 0xa4, 0xa5]).map(word).join('')}` } : reverted();
    if (data === sel('slot0()') && to === POOL_ADDR) return { result: `0x${word(2n ** 96n + 2n ** 96n / 5000n)}${word(4)}${word(0)}${word(1)}${word(1)}${word(0x66)}${word(1)}` };
    if (data === sel('liquidity()') && to === POOL_ADDR) return { result: `0x${word(508_540_300_883_311n)}` };
    if (data === sel('owner()')) return { result: `0x${word(0x103179)}` };
    return reverted();
  });
  return [
    when(['api.saucerswap.finance/v2/pools/conversionRates/49'], dayBars(w.tvl ?? (() => 270_000))),
    when(['api.saucerswap.finance/v2/pools/'], [{ id: 49, contractId: POOL, tokenA: saucerToken(USDC, 'USDC', 1.002), tokenB: saucerToken(USDT0, 'USDT0', 1.001), amountA: '154262402462', amountB: '114187315768', fee: 500, sqrtRatioX96: String(2n ** 96n), tickCurrent: 4, liquidity: '508540300883311' }]),
    when(['api.saucerswap.finance/tokens/'], [saucerToken(USDC, 'USDC', 1.002), saucerToken(USDT0, 'USDT0', w.usdt0Price ?? 1.001)]),
    when([`/api/v1/tokens/${USDC}`], () => {
      const record = tokenRecord(USDC, 'USDC', { admin_key: KEYS.twoOfFour, freeze_key: KEYS.twoOfFour, supply_key: KEYS.twoOfFour });
      if (w.usdcRecordLacksWipeKey) delete record.wipe_key;
      return record;
    }),
    when([`/api/v1/tokens/${USDT0}`], tokenRecord(USDT0, 'USDT0', { admin_key: KEYS.safeContract, freeze_key: KEYS.safeContract, wipe_key: KEYS.safeContract, supply_key: { _type: 'ProtobufEncoded', key: '0a0518a2cef304' }, pause_status: w.usdt0Paused ? 'PAUSED' : 'NOT_APPLICABLE' })),
    when([`/api/v1/contracts/${SAFE}/state`], { state: [], links: { next: null } }),
    when([`/api/v1/contracts/${OFT}/state`], { state: [{ slot: '0x36', value: `0x${'0'.repeat(24)}bd3c51411852a1e3ab545fd0bcaf22a3e32d553e`, timestamp: '1771313539.576434000' }], links: { next: null } }),
    when([`/api/v1/contracts/${POOL}/state`], { state: [], links: { next: null } }),
    call,
    when([`/api/v1/contracts/${SAFE}`], { contract_id: SAFE, evm_address: SAFE_ADDR, deleted: false, admin_key: KEYS.safeContract, created_timestamp: '1758277729.953349507', runtime_bytecode: '0x6080' }),
    when([`/api/v1/contracts/${OFT}`], { contract_id: OFT, evm_address: '0xe3119e23fc2371d1e6b01775ba312035425a53d6', deleted: false, admin_key: null, created_timestamp: '1771313539.576434000', runtime_bytecode: '0x6080' }),
    when([`/api/v1/contracts/${POOL}`], { contract_id: POOL, evm_address: POOL_ADDR, deleted: false, admin_key: contractKeyOf(POOL), created_timestamp: '1774000000.000000000', ...(w.poolWithoutBytecode ? {} : { runtime_bytecode: `0x608063${sel('swap(address,bool,int256,uint160,bytes)').slice(2)}` }) }),
    when([`/api/v1/accounts/${POOL}/tokens`], {
      tokens: [
        { token_id: USDC, balance: 154_262_402_462, freeze_status: 'UNFROZEN', kyc_status: 'NOT_APPLICABLE' },
        { token_id: USDT0, balance: 114_187_315_768, freeze_status: w.usdt0Frozen ? 'FROZEN' : 'UNFROZEN', kyc_status: 'NOT_APPLICABLE' },
      ],
      links: { next: null },
    }),
    when(['/api/v1/accounts/0.0.1061241'], { account: '0.0.1061241', evm_address: '0x0000000000000000000000000000000000103179', deleted: false, key: KEYS.single }),
    when(['api.llama.fi/protocols'], () => (w.llamaDown ? new Response('down', { status: 404 }) : [{ id: '5966', name: 'SaucerSwap V2', slug: 'saucerswap-v2', address: 'hedera:0.0.731861', category: 'Dexs', chains: ['Hedera'], audits: '0', parentProtocol: 'parent#saucerswap', tvl: 11_158_542, change_1d: -2.5, change_7d: -7.7 }])),
    when(['api.llama.fi/hacks'], () => (w.llamaDown ? new Response('down', { status: 404 }) : [{ date: 1678406400, name: 'Hedera', classification: 'Access Control', technique: 'Improper Access Control', amount: 600_000, chain: ['Hedera'], defillamaId: null }])),
    when(['coins.llama.fi/prices/current/'], { coins: { 'hedera:0x000000000000000000000000000000000006f89a': { price: 0.9998, timestamp: 1796299000, confidence: 0.99 }, 'hedera:0x00000000000000000000000000000000009ce723': { price: w.usdt0Price ?? 0.9985, timestamp: 1796299000, confidence: 0.99 } } }),
    when(['status.hedera.com/api/v2/incidents.json'], { incidents: [] }),
    when(['status.hedera.com/api/v2/scheduled-maintenances/'], () => (w.maintenanceDown ? new Response('down', { status: 404 }) : { scheduled_maintenances: [] })),
    when(['/rss'], '<rss version="2.0"><channel></channel></rss>'),
  ];
}

async function run(w: World = {}) {
  const net = fakeNet(routes(w));
  const readers = makeReaders('mainnet', { http: net.http, now: () => net.clock.now });
  const venue = findVenue(await discoverVenues(readers.saucer), POOL)!;
  return { net, readers, venue, profile: await profile(venue, readers) };
}

describe('profile of a dollar-to-dollar pool', () => {
  it('reads keys, contracts, reserves and history into a graded profile', async () => {
    const { profile: p, venue } = await run();
    expect(venue.id).toBe(`hedera:saucerswap-v2:${POOL}`);
    expect(p.venue.exposure).toBe('steady');
    expect(p.grade).not.toBe('D');
    expect(p.at.slice(0, 16)).toBe('2026-12-03T12:00');
    const usdt0 = p.factors.find((f) => f.key === 'token-admin-keys' && f.finding.includes('USDT0'))!;
    expect(usdt0.finding).toContain(`wipe (can remove the token from any account): contract ${SAFE}, a multisig needing 3 of 5 owners`);
    expect(usdt0.finding).toContain(`supply (can mint and burn): contract ${OFT}, an upgradable proxy`);
    expect(usdt0.concern).toBe('high');
    const control = p.factors.find((f) => f.key === 'contract-control')!;
    expect(control.finding).toContain('Its Hedera admin key is the contract itself');
    expect(control.finding).toContain('account 0.0.1061241, held by one ED25519 key');
    expect(p.factors.find((f) => f.key === 'network')!.finding).toContain('$600k on 2023-03-10');
    expect(p.factors.find((f) => f.key === 'peg' && f.finding.includes('holds its dollar'))!.finding).toContain('USDT0 holds its dollar: $0.9985');
    expect(p.estimates.tvlUsd).toBe(Math.round(154_262.402462 * 1.002 + 114_187.315768 * 1.001));
    expect(p.hasStake).toBe(false);
    expect(p.stakeNote).toContain('positions were not checked'); // no positions were given, so it does not claim to have none
    expect(p.sourcesDown).toEqual([]);
    expect(p.factors.some((f) => f.finding.includes('could not be read and were scored with caution'))).toBe(false);
    expect(p.factors.find((f) => f.key === 'activity' && f.finding.includes('Fee income'))!.finding).toContain('liquidity providers keep 83%');
  });

  it('does not call a contract a multisig on a count alone, or unchangeable when its code was not read', async () => {
    // getOwners() claims five owners but repeats one address: that is one signer, not three of five.
    const one = (await run({ safeOwners: [0xa1, 0xa1, 0xa1, 0xa1, 0xa1] })).profile;
    expect(one.factors.find((f) => f.key === 'token-admin-keys' && f.finding.includes('USDT0'))!.finding).not.toContain('a multisig needing');
    // Two distinct owners cannot meet a threshold of three either.
    const two = (await run({ safeOwners: [0xa1, 0xa2, 0xa1, 0xa2, 0] })).profile;
    expect(two.factors.find((f) => f.key === 'token-admin-keys' && f.finding.includes('USDT0'))!.finding).not.toContain('a multisig needing');
    // A pool record without bytecode proves nothing about upgrades or pauses.
    const blind = (await run({ poolWithoutBytecode: true })).profile;
    const control = blind.factors.find((f) => f.key === 'contract-control' && f.finding.includes('pool contract'))!;
    expect(control.finding).toContain('could not be fully read (its bytecode was not in the record)');
    expect(control.finding).not.toContain('No pause function was found');
    expect(control.finding).not.toContain('shows no upgrade function');
    expect(blind.scores.security).toBeLessThan((await run()).profile.scores.security);
    // A key field missing from the record is an unknown holder, not "no wipe key".
    const partial = (await run({ usdcRecordLacksWipeKey: true })).profile;
    const usdc = partial.factors.find((f) => f.key === 'token-admin-keys' && f.finding.includes('USDC ('))!;
    expect(usdc.finding).toContain('wipe (can remove the token from any account): a key in a format this reader does not know');
    expect(usdc.finding).not.toMatch(/It has no [a-zA-Z, -]*wipe/);
  });

  it('grades D when the pool account is frozen, and shows the record', async () => {
    const { profile: p } = await run({ usdt0Frozen: true });
    expect(p.grade).toBe('D');
    const f = p.factors[0]!;
    expect(f).toMatchObject({ key: 'pause-state', concern: 'blocking' });
    expect(f.finding).toContain(`The pool's account is frozen for USDT0 (${USDT0})`);
    expect(f.evidence.map((e) => e.url)).toContain(`https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/${POOL}/tokens`);
  });

  it('grades D when a token is paused, when one loses its dollar, and when liquidity collapses', async () => {
    expect((await run({ usdt0Paused: true })).profile.grade).toBe('D');
    const depeg = (await run({ usdt0Price: 0.93 })).profile;
    expect(depeg.grade).toBe('D');
    expect(depeg.factors[0]!.finding).toContain('trades at $0.9300, 7.0% off');
    const drainedPool = (await run({ tvl: (i) => (i < 8 ? 270_000 : 90_000) })).profile;
    expect(drainedPool.grade).toBe('D');
    expect(drainedPool.factors[0]!.finding).toContain('liquidity in dollars fell 67%');
  });

  it('still grades when DefiLlama is down, and says what it could not read', async () => {
    const { profile: p } = await run({ llamaDown: true });
    expect(p.sourcesDown).toEqual(['defillama-hacks', 'defillama-protocols']);
    expect(p.factors.find((f) => f.key === 'history' && f.finding.includes('could not be read'))).toBeDefined();
  });

  it('says so when the status page gave its incidents and not its maintenance list', async () => {
    const { profile: p } = await run({ maintenanceDown: true });
    expect(p.sourcesDown).toEqual(['hedera-maintenance']);
    expect(p.summary + p.factors.map((f) => f.finding).join(' ')).toContain('hedera-maintenance');
  });

  it('adds the agent\'s own stake when it is told of one', async () => {
    const net = fakeNet(routes());
    const readers = makeReaders('mainnet', { http: net.http, now: () => net.clock.now });
    const venue = findVenue(await discoverVenues(readers.saucer), POOL)!;
    const p = await profile(venue, { ...readers, positions: [{ venueId: venue.id, at: '2026-12-03T11:00:00Z', open: true, holdings: [], unclaimed: [], valueUsd: 500 }] });
    expect(p.hasStake).toBe(true);
    // A later snapshot that shows the position closed wins over the earlier open one.
    const open = { venueId: venue.id, at: '2026-12-03T11:00:00Z', open: true, holdings: [], unclaimed: [], valueUsd: 500 };
    const closed = await profile(venue, { ...readers, positions: [open, { ...open, at: '2026-12-03T11:30:00Z', open: false, valueUsd: 0 }] });
    expect(closed.hasStake).toBe(false);
    expect(closed.stakeNote).toBe('I have no money there; this is a read, not a stake.');
  });

  it('stays gentle: SaucerSwap calls at least 2 s apart, mirror calls under 10 a second, repeats from cache', async () => {
    const { net, readers, venue } = await run();
    const saucer = net.calls.filter((c) => c.url.includes('saucerswap.finance'));
    expect(saucer.length).toBeLessThanOrEqual(3);
    for (let i = 1; i < saucer.length; i++) expect(saucer[i]!.at - saucer[i - 1]!.at).toBeGreaterThanOrEqual(2_000);
    const mirror = net.calls.filter((c) => c.url.includes('mirrornode'));
    for (let i = 1; i < mirror.length; i++) expect(mirror[i]!.at - mirror[i - 1]!.at).toBeGreaterThanOrEqual(110);
    const before = net.calls.length;
    await profile(venue, readers);
    expect(net.calls.slice(before).map((c) => c.url)).toEqual([]);
  });

  it('refuses a venue it cannot read instead of guessing', async () => {
    const { readers, venue } = await run();
    await expect(profile({ ...venue, id: 'base:aave-v3:usdc', chain: 'base' }, readers)).rejects.toThrow(/profileExternal/);
    await expect(profile({ ...venue, contract: '0.0.1' }, readers)).rejects.toThrow(/does not match/);
    await expect(profile({ ...venue, id: 'hedera:saucerswap-v2:0.0.999', contract: '0.0.999', tokens: ['0.0.997', '0.0.998'] }, readers)).rejects.toThrow();
  });

  it('refuses a venue whose tokens, kind, exposure or network do not match the pool', async () => {
    const { readers, venue } = await run();
    await expect(profile({ ...venue, tokens: [USDC, USDC] }, readers)).rejects.toThrow(/but pool .* trades/);
    await expect(profile({ ...venue, tokens: [USDC, '0.0.1456986'], exposure: 'moving' }, readers)).rejects.toThrow(/but pool .* trades/);
    await expect(profile({ ...venue, exposure: 'moving' }, readers)).rejects.toThrow(/its tokens say steady/);
    await expect(profile({ ...venue, kind: 'token-holding' }, readers)).rejects.toThrow(/does not match its id/);
    await expect(profile({ ...venue, network: 'testnet' }, readers)).rejects.toThrow(/these readers read mainnet/);
  });

  it('works out what the watchers should follow', async () => {
    const { readers, venue } = await run();
    const facts = await collectFacts(venue, readers);
    expect(watchTargetFor(facts)).toMatchObject({ poolAccount: POOL, tokens: [USDC, USDT0] });
    expect(watchTargetFor(facts).contracts.sort()).toEqual([POOL, SAFE, OFT, '0.0.3946833'].sort());
    expect(talkTargetFor(facts)).toEqual({ venueId: venue.id, words: ['saucerswap', 'usdt0'], protocolIds: ['5966'] });
  });
});

describe('a source that goes down', () => {
  // Any host named here answers 503, as a server that is down or over its limit does.
  function world(): { net: ReturnType<typeof fakeNet>; down: Set<string> } {
    const down = new Set<string>();
    const outage: Route = (url) => ([...down].some((host) => url.hostname.endsWith(host)) ? new Response('unavailable', { status: 503 }) : undefined);
    return { net: fakeNet([outage, ...routes()]), down };
  }
  const HOUR = 60 * 60_000;

  it('keeps the scores where they were while the last good answers stand in, and says which', async () => {
    const { net, down } = world();
    const readers = makeReaders('mainnet', { http: net.http, now: () => net.clock.now });
    const venue = findVenue(await discoverVenues(readers.saucer), POOL)!;
    const before = await profile(venue, readers);
    expect(before.current).toBe(true);
    expect(before.held).toBeUndefined();

    down.add('saucerswap.finance');
    down.add('llama.fi');
    net.clock.now += 2 * HOUR; // every reuse time of those two has passed (the protocol list's 6 hours aside)
    const during = await profile(venue, readers);
    expect(during.scores).toEqual(before.scores);
    expect(during.weighted).toBe(before.weighted);
    expect(during.grade).toBe(before.grade);
    expect(during.current).toBe(true);
    expect(during.sourcesDown).toEqual([]);
    expect(during.held!.map((h) => h.what)).toEqual([
      'DefiLlama\'s hacks list (read 2.0 hours ago)',
      'the exchange\'s pool list (read 2.0 hours ago)',
      'the exchange\'s token prices (read 2.0 hours ago)',
      'the pool\'s daily volume and liquidity (read 2.0 hours ago)',
      'the reference price of USDC (read 2.0 hours ago)',
      'the reference price of USDT0 (read 2.0 hours ago)',
    ]);
    expect(during.summary).toContain('Held from an earlier read because the source could not be read now');
    // A second read moments later (the next venue of a round, say) is told the same, although the
    // DefiLlama reader hands it the lists it parsed for the first read without asking again.
    net.clock.now += 1_000;
    const next = await profile(venue, readers);
    expect(next.held!.map((h) => h.what.replace(/ \(read .*\)$/, ''))).toEqual(during.held!.map((h) => h.what.replace(/ \(read .*\)$/, '')));

    // Back up: nothing is held any more.
    down.clear();
    net.clock.now += 10 * 60_000;
    const after = await profile(venue, readers);
    expect(after.held).toBeUndefined();
    expect(after.scores).toEqual(before.scores);
  });

  it('marks the profile as not current when nothing can stand in, instead of passing the cautious guess off as a score', async () => {
    // A cold cache with DefiLlama down: no hacks list, no protocol list, no reference prices.
    const cold = world();
    cold.down.add('llama.fi');
    const readers = makeReaders('mainnet', { http: cold.net.http, now: () => cold.net.clock.now });
    const venue = findVenue(await discoverVenues(readers.saucer), POOL)!;
    const p = await profile(venue, readers);
    expect(p.current).toBe(false);
    expect(p.notCurrent).toEqual(['source defillama-hacks', 'source defillama-protocols', 'the outside reference price of USDC', 'the outside reference price of USDT0']);
    const good = (await run()).profile;
    expect(p.scores.security).toBeLessThan(good.scores.security); // the caution is still applied
    expect(p.summary).toContain('Not current: 4 inputs could not be read');

    // A warm cache whose kept answers have run out: SaucerSwap's history is kept 6 hours.
    const warm = world();
    const r2 = makeReaders('mainnet', { http: warm.net.http, now: () => warm.net.clock.now });
    const first = await profile(venue, r2);
    warm.down.add('saucerswap.finance');
    warm.net.clock.now += 7 * HOUR;
    await expect(profile(venue, r2)).rejects.toThrow(); // not even the pool list: no profile is better than an invented one
    expect(first.current).toBe(true);
  });

  it('scores the same from a cold cache, a warm memory and a warm disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stakeout-profile-cache-'));
    const print = (p: Awaited<ReturnType<typeof profile>>): string => JSON.stringify({ scores: p.scores, weighted: p.weighted, grade: p.grade, estimates: p.estimates, basis: p.basis });
    const a = fakeNet(routes(), { cacheDir: dir });
    const readersA = makeReaders('mainnet', { http: a.http, now: () => a.clock.now });
    const venue = findVenue(await discoverVenues(readersA.saucer), POOL)!;
    const cold = await profile(venue, readersA);
    a.clock.now += 4 * 60_000;
    const warmMemory = await profile(venue, readersA);
    const b = fakeNet(routes(), { cacheDir: dir, startAt: a.clock.now });
    const warmDisk = await profile(venue, makeReaders('mainnet', { http: b.http, now: () => b.clock.now }));
    expect(print(warmMemory)).toBe(print(cold));
    expect(print(warmDisk)).toBe(print(cold));
    // The warm runs asked the servers only for what had passed its reuse time.
    expect(b.calls.length).toBeLessThan(a.calls.length);
  });
});

describe('fee counters of a pool', () => {
  const TO = Date.parse('2026-12-03T00:00:00Z') / 1000; // the last midnight before the stand-in's clock
  const FROM = TO - 30 * 86_400;
  const hex = (v: bigint): string => `0x${v.toString(16).padStart(64, '0')}`;
  interface Counter {
    then?: bigint; // the slot 30 days before; absent = not written yet
    until: bigint;
    now: bigint;
    answered?: bigint; // what the function answers now; defaults to the slot
  }
  /** Routes for the two counters, to be tried before the general ones. */
  function counters(c0: Counter, c1: Counter, opts: { stateDown?: boolean } = {}): Route[] {
    const out: Route[] = [];
    [c0, c1].forEach((c, i) => {
      const slot = `slot=0x${i + 1}`;
      const state = (v: bigint | undefined, ts: string) => (opts.stateDown ? new Response('down', { status: 503 }) : { state: v === undefined ? [] : [{ slot: hex(BigInt(i + 1)), value: hex(v), timestamp: ts }], links: { next: null } });
      out.push(when([`/api/v1/contracts/${POOL}/state`, slot, `timestamp=lte:${FROM}.`], () => state(c.then, `${FROM - 50}.000000000`)));
      out.push(when([`/api/v1/contracts/${POOL}/state`, slot, `timestamp=lte:${TO}.`], () => state(c.until, `${TO - 50}.000000000`)));
      out.push(when([`/api/v1/contracts/${POOL}/state`, slot], () => state(c.now, `${TO + 40_000}.000000000`)));
    });
    out.push(
      when(['/api/v1/contracts/call'], (_u, body) => {
        const { data, to } = JSON.parse(body ?? '{}') as { data: string; to: string };
        if (to !== POOL_ADDR) return undefined;
        if (data === sel('feeGrowthGlobal0X128()')) return { result: hex(c0.answered ?? c0.now) };
        if (data === sel('feeGrowthGlobal1X128()')) return { result: hex(c1.answered ?? c1.now) };
        return undefined;
      }),
    );
    return out;
  }
  async function graded(extra: Route[]) {
    const net = fakeNet([...extra, ...routes()]);
    const readers = makeReaders('mainnet', { http: net.http, now: () => net.clock.now });
    const venue = findVenue(await discoverVenues(readers.saucer), POOL)!;
    const facts = await collectFacts(venue, readers);
    return { net, readers, venue, facts, profile: await profile(venue, readers) };
  }
  const Q = 2n ** 128n;
  const good: [Counter, Counter] = [
    { then: 5n * Q, until: 6n * Q, now: 6n * Q + Q / 50n },
    { then: 7n * Q, until: 9n * Q, now: 9n * Q + Q / 40n },
  ];

  it('reads their growth over 30 whole UTC days, and the profile is scored from it', async () => {
    const { facts, profile: p, net } = await graded(counters(...good));
    expect(facts.pool!.feeGrowth).toEqual({
      from: '2026-11-03T00:00:00.000Z',
      to: '2026-12-03T00:00:00.000Z',
      days: 30,
      token0X128: Q,
      token1X128: 2n * Q,
      url: `https://mainnet-public.mirrornode.hedera.com/api/v1/contracts/${POOL}/state?slot=0x1&timestamp=lte:${TO}.000000000`,
    });
    expect(p.estimates.feeAprFrom).toBe('fee counters');
    expect(p.current).toBe(true);
    // Eight reads the first time, none on the next round: past values never change.
    expect(net.calls.filter((c) => c.url.includes('timestamp=lte:')).length).toBe(4);
  });

  it('is the same at any hour of the day, whatever happened since midnight', async () => {
    const morning = await graded(counters(...good));
    const later: [Counter, Counter] = [{ ...good[0], now: 6n * Q + Q / 2n }, { ...good[1], now: 9n * Q + Q }];
    const evening = await graded(counters(...later));
    expect(evening.facts.pool!.feeGrowth).toEqual(morning.facts.pool!.feeGrowth);
    expect(evening.profile.scores.profit).toBe(morning.profile.scores.profit);
  });

  it('does not drop the measure because one of the two reads of "now" is older than the other', async () => {
    const want = (await graded(counters(...good))).facts.pool!.feeGrowth;
    // The slot was read after the function's answer was stored: the slot is ahead.
    const slotAhead = await graded(counters({ ...good[0], answered: good[0].now - Q / 100n }, good[1]));
    expect(slotAhead.facts.pool!.feeGrowth).toEqual(want);
    // Both answers were stored before midnight and are reused after it: "now" is behind the midnight value.
    const before: Counter = { ...good[0], now: good[0].until - Q / 20n };
    const reused = await graded(counters(before, good[1]));
    expect(reused.facts.pool!.feeGrowth).toEqual(want);
    expect(reused.profile.estimates.feeAprFrom).toBe('fee counters');
  });

  it('falls back to the volume estimate when the slots are not the counters, or the pool is too young', async () => {
    // The function answers something else than the slot holds: the layout is not the one assumed.
    const wrong = await graded(counters({ ...good[0], answered: 3n * Q }, good[1]));
    expect(wrong.facts.pool!.feeGrowth).toBeUndefined();
    expect(wrong.profile.estimates.feeAprFrom).toBe('volume');
    expect(wrong.profile.current).toBe(true); // nothing failed to answer; there is simply no such measure
    // A counter that ran backwards is not a counter.
    expect((await graded(counters({ then: 6n * Q, until: 5n * Q, now: 6n * Q }, good[1]))).facts.pool!.feeGrowth).toBeUndefined();
    // Thirty days ago the pool had not paid a fee yet.
    const young = await graded(counters({ until: good[0].until, now: good[0].now }, good[1]));
    expect(young.facts.pool!.feeGrowth).toBeUndefined();
    expect(young.profile.estimates.feeAprFrom).toBe('volume');
  });

  it('marks the profile as not current when the counters cannot be read at all', async () => {
    const { facts, profile: p } = await graded(counters(...good, { stateDown: true }));
    expect(facts.pool!.feeGrowth).toBeUndefined();
    expect(facts.gaps.some((g) => g.startsWith(`fee counters of ${POOL}`))).toBe(true);
    expect(p.current).toBe(false);
    expect(p.estimates.feeAprFrom).toBe('volume');
  });
});

describe('profile on testnet', () => {
  it('does not borrow mainnet prices or issuers for testnet ids', async () => {
    const TUSDC = '0.0.5449';
    const TWHBAR = '0.0.15058';
    const TPOOL = '0.0.9283328';
    const bar = (i: number) => ({ startTimestampSeconds: Date.parse('2026-12-03T00:00:00Z') / 1000 - (12 - i) * 86_400, timestampSeconds: 0, close: 20, closeUsd: 0.05, volumeUsd: '120', tvlUsd: '40000', liquidityUsd: '40000' });
    const net = fakeNet([
      when(['test-api.saucerswap.finance/v2/pools/conversionRates/7'], Array.from({ length: 12 }, (_, i) => bar(i))),
      when(['test-api.saucerswap.finance/tokens/prices/'], Array.from({ length: 12 }, (_, i) => bar(i))),
      when(['test-api.saucerswap.finance/v2/pools/'], [{ id: 7, contractId: TPOOL, tokenA: { id: TUSDC, name: 'USD Coin', symbol: 'USDC', decimals: 6, priceUsd: 1 }, tokenB: { id: TWHBAR, name: 'WHBAR', symbol: 'HBAR', decimals: 8, priceUsd: 0.05 }, amountA: '20000000000', amountB: '40000000000000', fee: 3000, sqrtRatioX96: String(BigInt(Math.round(Math.sqrt(2000) * 2 ** 48)) * 2n ** 48n), tickCurrent: 76012, liquidity: '1930000000000' }]),
      when(['test-api.saucerswap.finance/tokens/'], [{ id: TUSDC, name: 'USD Coin', symbol: 'USDC', decimals: 6, priceUsd: 1 }, { id: TWHBAR, name: 'WHBAR', symbol: 'HBAR', decimals: 8, priceUsd: 0.05 }]),
      when([`testnet.mirrornode.hedera.com/api/v1/tokens/${TUSDC}`], tokenRecord(TUSDC, 'USDC', { admin_key: KEYS.single, supply_key: KEYS.single })),
      when([`testnet.mirrornode.hedera.com/api/v1/tokens/${TWHBAR}`], tokenRecord(TWHBAR, 'WHBAR', { decimals: '8' })),
      when(['/state'], { state: [], links: { next: null } }),
      when([`/api/v1/contracts/${TPOOL}`], { contract_id: TPOOL, evm_address: longZero(TPOOL), deleted: false, admin_key: contractKeyOf(TPOOL), created_timestamp: '1.0', runtime_bytecode: '0x60' }),
      when([`/api/v1/accounts/${TPOOL}/tokens`], { tokens: [{ token_id: TUSDC, balance: 20_000_000_000, freeze_status: 'NOT_APPLICABLE', kyc_status: 'NOT_APPLICABLE' }, { token_id: TWHBAR, balance: 40_000_000_000_000, freeze_status: 'NOT_APPLICABLE', kyc_status: 'NOT_APPLICABLE' }], links: { next: null } }),
      // DefiLlama lists a mainnet protocol at the address a testnet id would map to, and prices it.
      when(['api.llama.fi/protocols'], [{ id: '1', name: 'Mainnet Thing', slug: 'mainnet-thing', address: `hedera:${TUSDC}`, category: 'Dexs', chains: ['Hedera'], audits: '0', tvl: 0, change_1d: null, change_7d: null }]),
      when(['api.llama.fi/hacks'], [{ date: 1795000000, name: 'Mainnet Thing', classification: 'x', technique: 'y', amount: 5_000_000, chain: ['Hedera'], defillamaId: '1' }]),
      when(['coins.llama.fi'], { coins: { [`hedera:${longZero(TUSDC)}`]: { price: 0.31, timestamp: 1796299000, confidence: 0.99 } } }),
      when(['status.hedera.com/api/v2/incidents.json'], { incidents: [] }),
      when(['status.hedera.com/api/v2/scheduled-maintenances/'], { scheduled_maintenances: [] }),
      when(['/rss'], '<rss></rss>'),
    ]);
    const readers = makeReaders('testnet', { http: net.http, now: () => net.clock.now });
    const venue = findVenue(await discoverVenues(readers.saucer), TPOOL)!;
    expect(venue).toMatchObject({ id: `hedera:saucerswap-v2:${TPOOL}`, network: 'testnet', exposure: 'moving' });
    const p = await profile(venue, readers);
    expect(net.calls.some((c) => c.url.includes('coins.llama.fi'))).toBe(false);
    expect(p.factors.some((f) => f.finding.includes('Mainnet Thing'))).toBe(false);
    expect(p.forcedD).toBe(false);
    expect(p.factors.find((f) => f.key === 'depth')!.concern).toBe('high'); // $40k of test liquidity is thin, and said so
    expect(p.factors.find((f) => f.key === 'token-admin-keys' && f.finding.includes('USDC'))!.concern).toBe('high');
  });
});

describe("a held token's trading pool", () => {
  // Real testnet records: SAUCE, which trades on SaucerSwap's HBAR/SAUCE pool 0.0.2661057, the two
  // tokens' records, their entries in SaucerSwap's token list, and the pool account's rows.
  const tp = JSON.parse(readFileSync(new URL('../watch/fixtures/trading-pool.testnet.json', import.meta.url), 'utf8')) as {
    pool: string;
    tokens: [string, string];
    poolRows: Record<string, { tokens: Record<string, unknown>[] }>;
    tokenRecords: Record<string, Record<string, unknown>>;
    saucerTokens: Record<string, unknown>[];
  };
  const SAUCE = tp.tokens[1];
  const venue: VenueRef = { id: `hedera:token:${SAUCE}`, chain: 'hedera', network: 'testnet', kind: 'token-holding', name: 'SAUCE held, traded on SaucerSwap V2 against HBAR', contract: SAUCE, tokens: [SAUCE], exposure: 'moving', tradingPool: { contract: tp.pool, tokens: tp.tokens } };
  const readersFor = (frozen: boolean) => {
    const net = fakeNet([
      when(['test-api.saucerswap.finance/tokens/prices/'], []),
      when(['test-api.saucerswap.finance/tokens/'], tp.saucerTokens),
      ...tp.tokens.map((id) => when([`testnet.mirrornode.hedera.com/api/v1/tokens/${id}`], tp.tokenRecords[id]!)),
      // Like the mirror node: asked with ?token.id= it answers with that token's row only.
      when([`/api/v1/accounts/${tp.pool}/tokens`], (url) => {
        const id = url.searchParams.get('token.id')!;
        // The SAUCE row as read, with its freeze status set to FROZEN to show a pool account that was frozen.
        const rows = (tp.poolRows[id]?.tokens ?? []).map((r) => (frozen && id === SAUCE ? { ...r, freeze_status: 'FROZEN' } : r));
        return { tokens: rows, links: { next: null } };
      }),
      when(['/state'], { state: [], links: { next: null } }),
      when(['api.llama.fi/protocols'], []),
      when(['api.llama.fi/hacks'], []),
      when(['status.hedera.com/api/v2/incidents.json'], { incidents: [] }),
      when(['status.hedera.com/api/v2/scheduled-maintenances/'], { scheduled_maintenances: [] }),
      when(['/rss'], '<rss></rss>'),
    ]);
    return { net, readers: makeReaders('testnet', { http: net.http, now: () => net.clock.now }) };
  };

  it('reads the pool account for both of its tokens, and the watchers follow that pool', async () => {
    const { net, readers } = readersFor(false);
    const facts = await collectFacts(venue, readers);
    expect(facts.pool).toBeUndefined(); // a held token is not scored as a pool venue
    expect(facts.tradingPool?.rows).toEqual(tp.tokens.map((tokenId) => ({ tokenId, frozen: false, kycRevoked: false, associated: true })));
    for (const id of tp.tokens) expect(net.calls.some((c) => c.url.includes(`/accounts/${tp.pool}/tokens?token.id=${id}`))).toBe(true);
    expect(watchTargetFor(facts)).toMatchObject({ poolAccount: tp.pool, poolTokens: tp.tokens, tokens: [SAUCE] });
    const p = await profile(venue, readers);
    expect(p.factors.find((f) => f.key === 'pause-state')!.finding).toContain(`the pool ${tp.pool} it trades through is not frozen`);
  });

  it('grades D when the pool it trades through is frozen for the token', async () => {
    const p = await profile(venue, readersFor(true).readers);
    expect(p.grade).toBe('D');
    const f = p.factors.find((x) => x.key === 'pause-state')!;
    expect(f.concern).toBe('blocking');
    expect(f.finding).toContain(`The pool ${tp.pool} this token trades through is frozen for SAUCE (${SAUCE})`);
  });

  it('refuses a trading pool that does not hold the token', async () => {
    await expect(collectFacts({ ...venue, tradingPool: { contract: tp.pool, tokens: ['0.0.5449', '0.0.15058'] } }, readersFor(false).readers)).rejects.toThrow(/not a pool of its token/);
  });
});

describe('hasSelector', () => {
  it('finds a function selector pushed in bytecode', () => {
    const pause = keccak('pause()').slice(0, 10);
    expect(hasSelector(`0x6080604052 63${pause.slice(2)} 14`.replace(/ /g, ''), [pause])).toBe(true);
    expect(hasSelector('0x6080604052', [pause])).toBe(false);
    expect(hasSelector(undefined, [pause])).toBe(false);
  });
});
