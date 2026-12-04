import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Signal, VenueRef, VenueState } from '../../src/types.js';
import { contractWatcher, EIP1967_IMPLEMENTATION_SLOT } from '../../src/watch/contracts.js';
import { CONTROL_EVENTS, POOL_EVENTS } from '../../src/watch/events.js';
import { Mirror } from '../../src/watch/mirror.js';
import { paidOut, reservesWatcher } from '../../src/watch/reserves.js';
import { statusWatcher } from '../../src/watch/status.js';
import { liquidityWatcher, valueAt, type PoolLook } from '../../src/watch/liquidity.js';
import { priceWatcher, type PriceSeen } from '../../src/watch/price.js';
import { supplyWatcher } from '../../src/watch/supply.js';
import { justBefore, keyChanges, tokenAdminWatcher } from '../../src/watch/token-admin.js';
import { nextWindow, runWatchers, SeenSignals, targetFor } from '../../src/watch/watcher.js';
import type { MirrorToken } from '../../src/watch/mirror.js';
import { id as keccak } from 'ethers';
import { fakeNet, KEYS, tokenRecord, txRecord, when, type Route } from './fake.js';

const USDC = '0.0.456858';
const USDT0 = '0.0.10282787';
const POOL = '0.0.10418141';
const SAFE = '0.0.9938995';
const venue: VenueRef = { id: `hedera:saucerswap-v2:${POOL}`, chain: 'hedera', network: 'mainnet', kind: 'saucerswap-v2-pool', name: 'SaucerSwap V2 USDC/USDT0 0.05%', contract: POOL, tokens: [USDC, USDT0], exposure: 'steady' };
const tokenVenue: VenueRef = { id: `hedera:token:${USDT0}`, chain: 'hedera', network: 'mainnet', kind: 'token-holding', name: 'USDT0 token', tokens: [USDT0], exposure: 'steady' };
const target = targetFor(venue, [SAFE]);
// 2026-12-03T12:00:00Z is 1796299200.
const window = { since: '2026-12-03T11:55:00.000Z', until: '2026-12-03T12:00:00.000Z' };
const T = (offset: number, nanos = '000000001') => `${1796299200 - 300 + offset}.${nanos}`;

const txs = (type: string, rows: unknown[]): Route => when(['/api/v1/transactions', `transactiontype=${type}&`], { transactions: rows, links: { next: null } });
const noTxs: Route = when(['/api/v1/transactions', 'transactiontype='], { transactions: [], links: { next: null } });
const rel = (tokenId: string, freeze = 'UNFROZEN', kyc = 'NOT_APPLICABLE') => ({ token_id: tokenId, balance: 1_000_000, freeze_status: freeze, kyc_status: kyc });
/** Like the mirror node: asked with ?token.id= it answers with that token's row only, or with an empty list. */
const holdings = (account: string, rows: ReturnType<typeof rel>[]): Route =>
  when([`/accounts/${account}/tokens`], (url) => {
    const asked = url.searchParams.get('token.id');
    return { tokens: asked ? rows.filter((r) => r.token_id === asked) : rows, links: { next: null } };
  });
const mirrorOf = (routes: Route[]) => {
  const net = fakeNet(routes);
  return { net, mirror: new Mirror(net.http, 'mainnet') };
};
const only = (signals: Signal[]): Signal => {
  expect(signals).toHaveLength(1);
  return signals[0]!;
};

describe('mirror node pages', () => {
  it('refuses an answer without its list, and a next page that points to another host', async () => {
    const broken = mirrorOf([when(['/api/v1/transactions'], { _status: { messages: [{ message: 'busy' }] } })]);
    await expect(broken.mirror.transactionsByType('TOKENFREEZE', '1.0', '2.0')).rejects.toThrow(/has no "transactions" list/);
    const elsewhere = mirrorOf([when(['/api/v1/transactions'], { transactions: [], links: { next: 'https://mirror.example.org/api/v1/transactions?page=2' } })]);
    await expect(elsewhere.mirror.transactionsByType('TOKENFREEZE', '1.0', '2.0')).rejects.toThrow(/another host/);
    expect(elsewhere.net.calls.some((c) => c.url.includes('example.org'))).toBe(false);
  });
});

describe('token-admin watcher', () => {
  // A freeze, unfreeze or KYC record names the account in entity_id and no token at all (see the
  // real records in fixtures/token-admin.testnet.json), so these fakes do the same.
  it('raises an alarm when a freeze leaves the pool account frozen, with the record as evidence', async () => {
    const { mirror } = mirrorOf([txs('TOKENFREEZE', [txRecord('TOKENFREEZE', T(10), POOL)]), noTxs, holdings(POOL, [rel(USDC), rel(USDT0, 'FROZEN')])]);
    const s = only(await tokenAdminWatcher(mirror, [target]).poll(window));
    expect(s.severity).toBe('alarm');
    expect(s.id).toBe(`token-admin:${T(10)}:${venue.id}`);
    expect(s.venueId).toBe(venue.id);
    expect(s.summary).toContain(`frozen for ${USDT0}`);
    expect(s.summary).toContain('nothing can be withdrawn');
    expect(s.evidence[0]!.url).toBe(`https://hashscan.io/mainnet/transaction/${T(10)}`);
  });

  it('calls a freeze of the pool account routine when the pool is not frozen for its tokens now', async () => {
    const { mirror, net } = mirrorOf([txs('TOKENFREEZE', [txRecord('TOKENFREEZE', T(10), POOL)]), noTxs, holdings(POOL, [rel(USDC), rel(USDT0)])]);
    const s = only(await tokenAdminWatcher(mirror, [target]).poll(window));
    expect(s.severity).toBe('routine');
    expect(s.summary).toContain('is not frozen now for any token of');
    // Each row is asked for by token id, so a long list of other tokens cannot hide it.
    expect(net.calls.some((c) => c.url.includes(`/accounts/${POOL}/tokens?token.id=${USDT0}`))).toBe(true);
    expect(net.calls.some((c) => c.url.includes(`/accounts/${POOL}/tokens?token.id=${USDC}`))).toBe(true);
  });

  it('says unusual when the pool\'s relationship with one of its tokens cannot be found', async () => {
    const { mirror } = mirrorOf([txs('TOKENFREEZE', [txRecord('TOKENFREEZE', T(10), POOL)]), noTxs, holdings(POOL, [rel(USDC)])]);
    const s = only(await tokenAdminWatcher(mirror, [target]).poll(window));
    expect(s.severity).toBe('unusual');
    expect(s.summary).toContain('whether it is locked for that token is unknown');
  });

  it('raises an alarm when a freeze or a KYC revocation locks the agent\'s own account', async () => {
    const ME = '0.0.700001';
    for (const [type, row] of [['TOKENFREEZE', rel(USDT0, 'FROZEN')], ['TOKENREVOKEKYC', rel(USDT0, 'UNFROZEN', 'REVOKED')]] as const) {
      const { mirror } = mirrorOf([txs(type, [txRecord(type, T(10), ME)]), noTxs, holdings(ME, [row])]);
      const s = only(await tokenAdminWatcher(mirror, [targetFor(tokenVenue)], { ownAccounts: [ME] }).poll(window));
      expect(s.severity).toBe('alarm');
      expect(s.summary).toContain(`the agent's own account ${ME} is now locked`);
    }
    // Frozen for some other token: the agent's own account can still move this one.
    const { mirror } = mirrorOf([txs('TOKENFREEZE', [txRecord('TOKENFREEZE', T(10), ME)]), noTxs, holdings(ME, [rel(USDT0)])]);
    expect(only(await tokenAdminWatcher(mirror, [targetFor(tokenVenue)], { ownAccounts: [ME] }).poll(window)).severity).toBe('routine');
  });

  it('says nothing about a freeze of an account it does not watch', async () => {
    const { mirror, net } = mirrorOf([txs('TOKENFREEZE', [txRecord('TOKENFREEZE', T(10), '0.0.777')]), noTxs]);
    expect(await tokenAdminWatcher(mirror, [target, targetFor(tokenVenue)], { ownAccounts: ['0.0.700001'] }).poll(window)).toEqual([]);
    expect(net.calls.some((c) => c.url.includes('/accounts/'))).toBe(false);
  });

  it('tells a wipe of the pool from a wipe of someone else', async () => {
    const wipe = (account: string, ts: string) => txRecord('TOKENWIPE', ts, USDT0, { token_transfers: [{ token_id: USDT0, account, amount: -5_000_000 }] });
    const { mirror } = mirrorOf([txs('TOKENWIPE', [wipe('0.0.777', T(5)), wipe(POOL, T(6))]), noTxs]);
    const out = await tokenAdminWatcher(mirror, [target]).poll(window);
    expect(out.map((s) => s.severity)).toEqual(['routine', 'alarm']);
    expect(out[1]!.summary).toContain(`wiped from the pool account ${POOL}`);
    // A wipe record that shows no account debited is unknown, not "someone else".
    const blank = mirrorOf([txs('TOKENWIPE', [txRecord('TOKENWIPE', T(7), USDT0)]), noTxs]);
    const s = only(await tokenAdminWatcher(blank.mirror, [target]).poll(window));
    expect(s.severity).toBe('unusual');
    expect(s.summary).toContain('who it hit is unknown');
  });

  it('raises an alarm when a wipe hits the agent itself', async () => {
    const { mirror } = mirrorOf([txs('TOKENWIPE', [txRecord('TOKENWIPE', T(5), USDT0, { token_transfers: [{ token_id: USDT0, account: '0.0.11717768', amount: -1 }] })]), noTxs]);
    expect(only(await tokenAdminWatcher(mirror, [targetFor(tokenVenue)], { ownAccounts: ['0.0.11717768'] }).poll(window)).severity).toBe('alarm');
  });

  it('alarms on a pause and on a deletion, and ignores failed transactions and other tokens', async () => {
    const { mirror } = mirrorOf([
      txs('TOKENPAUSE', [txRecord('TOKENPAUSE', T(1), USDT0), txRecord('TOKENPAUSE', T(2), USDT0, { result: 'INVALID_SIGNATURE' }), txRecord('TOKENPAUSE', T(3), '0.0.5')]),
      txs('TOKENDELETION', [txRecord('TOKENDELETION', T(4), USDC)]),
      noTxs,
    ]);
    const out = await tokenAdminWatcher(mirror, [target]).poll(window);
    expect(out.map((s) => [s.severity, s.at])).toEqual([
      ['alarm', '2026-12-03T11:55:04.000Z'],
      ['alarm', '2026-12-03T11:55:01.000Z'],
    ]);
  });

  it('compares keys before and after an update', async () => {
    const before = tokenRecord(USDT0, 'USDT0', { admin_key: KEYS.threeOfFive, freeze_key: KEYS.threeOfFive });
    const rotated = tokenRecord(USDT0, 'USDT0', { admin_key: KEYS.threeOfFive, freeze_key: KEYS.twoOfFour });
    const routes = (after: Record<string, unknown>): Route[] => [
      txs('TOKENUPDATE', [txRecord('TOKENUPDATE', T(20), USDT0)]),
      noTxs,
      when([`/tokens/${USDT0}`, `timestamp=lte:${justBefore(T(20))}`], before),
      when([`/tokens/${USDT0}`, `timestamp=lte:${T(20)}`], after),
    ];
    const weaker = only(await tokenAdminWatcher(mirrorOf(routes(rotated)).mirror, [target]).poll(window));
    expect(weaker.severity).toBe('alarm');
    expect(weaker.summary).toContain('freeze: 3-of-5 keys -> 2-of-4 keys');
    const same = only(await tokenAdminWatcher(mirrorOf(routes(before)).mirror, [target]).poll(window));
    expect(same.severity).toBe('routine');
  });

  it('judges key changes by how many signers are needed', () => {
    const a = tokenRecord(USDC, 'USDC', { admin_key: KEYS.twoOfFour }) as unknown as MirrorToken;
    const stronger = tokenRecord(USDC, 'USDC', { admin_key: KEYS.threeOfFive }) as unknown as MirrorToken;
    const single = tokenRecord(USDC, 'USDC', { admin_key: KEYS.single }) as unknown as MirrorToken;
    expect(keyChanges(a, a)).toEqual([]);
    expect(keyChanges(a, stronger)).toEqual([{ key: 'admin', before: '2-of-4 keys', after: '3-of-5 keys', weaker: false }]);
    expect(keyChanges(a, single)[0]!.weaker).toBe(true);
    expect(justBefore('1796299200.000000000')).toBe('1796299199.999999999');
  });

  it('gives the same ids for the same records, so nothing is counted twice', async () => {
    const routes = [txs('TOKENPAUSE', [txRecord('TOKENPAUSE', T(1), USDT0)]), noTxs];
    const seen = new SeenSignals();
    const first = await runWatchers([tokenAdminWatcher(mirrorOf(routes).mirror, [target])], window, seen);
    const again = await runWatchers([tokenAdminWatcher(mirrorOf(routes).mirror, [target])], { since: '2026-12-03T11:50:00.000Z', until: window.until }, seen);
    expect(first.signals).toHaveLength(1);
    expect(again.signals).toHaveLength(0);
    expect(seen.size).toBe(1);
  });

  it('says so when there were more records than it read', async () => {
    const { mirror } = mirrorOf([
      when(['/api/v1/transactions', 'transactiontype=TOKENWIPE&'], { transactions: [txRecord('TOKENWIPE', T(1), '0.0.5')], links: { next: '/api/v1/transactions?transactiontype=TOKENWIPE&limit=100&order=asc&timestamp=gt:1' } }),
      noTxs,
    ]);
    const s = only(await tokenAdminWatcher(mirror, [target]).poll(window));
    expect(s.id).toBe(`token-admin:unread:TOKENWIPE:${T(1)}`);
    expect(s.severity).toBe('unusual');
  });
});

describe('token-admin watcher on real testnet records of freezes and KYC changes', () => {
  // Records and account rows read from the testnet mirror node. In each record entity_id is the
  // account the key was used on, and no token is named anywhere in it.
  const real = JSON.parse(readFileSync(new URL('./fixtures/token-admin.testnet.json', import.meta.url), 'utf8')) as {
    transactions: Record<'freeze' | 'revokeKyc' | 'unfreeze' | 'grantKyc' | 'freezeLaterUnfrozen', Record<string, unknown> & { consensus_timestamp: string; entity_id: string; name: string }>;
    relationships: Record<'frozen' | 'revoked' | 'unfrozen', { account: string; answer: { tokens: { token_id: string }[] } }>;
  };
  const tx = real.transactions;
  const testnet = (routes: Route[]) => {
    const net = fakeNet(routes);
    return { net, mirror: new Mirror(net.http, 'testnet') };
  };
  /** Like the mirror node: an account's row for one token, or an empty list when it has no relationship with it. */
  const rows = (r: { account: string; answer: { tokens: { token_id: string }[] } }): Route =>
    when([`/accounts/${r.account}/tokens`], (url) => {
      const asked = url.searchParams.get('token.id');
      return { tokens: r.answer.tokens.filter((t) => t.token_id === asked), links: { next: null } };
    });
  const WHBAR = '0.0.15058';
  const poolVenue = (account: string, token: string): VenueRef => ({ id: `hedera:saucerswap-v2:${account}`, chain: 'hedera', network: 'testnet', kind: 'saucerswap-v2-pool', name: 'SaucerSwap V2 X/HBAR 0.30%', contract: account, tokens: [token, WHBAR], exposure: 'moving' });

  it('names the account, not the token, in a real freeze record', () => {
    for (const t of Object.values(tx)) {
      expect(t.entity_id).toMatch(/^0\.0\.\d+$/);
      expect(JSON.stringify(t)).not.toContain('"token_id"');
    }
    expect(tx.freeze.entity_id).toBe(real.relationships.frozen.account);
  });

  it('raises an alarm when a real freeze leaves a watched pool account frozen for its token', async () => {
    const account = real.relationships.frozen.account;
    const token = real.relationships.frozen.answer.tokens[0]!.token_id;
    const venue = poolVenue(account, token);
    const { mirror } = testnet([txs('TOKENFREEZE', [tx.freeze]), noTxs, rows(real.relationships.frozen)]);
    const s = only(await tokenAdminWatcher(mirror, [targetFor(venue)]).poll(window));
    expect(s.severity).toBe('alarm');
    expect(s.venueId).toBe(venue.id);
    expect(s.id).toBe(`token-admin:${tx.freeze.consensus_timestamp}:${venue.id}`);
    expect(s.summary).toContain(`pool account ${account}`);
    expect(s.summary).toContain(`frozen for ${token}`);
  });

  it('raises an alarm when a real KYC revocation locks the agent\'s own account for a held token', async () => {
    const me = real.relationships.revoked.account;
    const token = real.relationships.revoked.answer.tokens[0]!.token_id;
    const held: VenueRef = { id: `hedera:token:${token}`, chain: 'hedera', network: 'testnet', kind: 'token-holding', name: 'X token', tokens: [token], exposure: 'moving' };
    const { mirror } = testnet([txs('TOKENREVOKEKYC', [tx.revokeKyc]), noTxs, rows(real.relationships.revoked)]);
    const s = only(await tokenAdminWatcher(mirror, [targetFor(held)], { ownAccounts: [me] }).poll(window));
    expect(s.severity).toBe('alarm');
    expect(s.summary).toContain(`the agent's own account ${me} is now locked`);
  });

  it('calls a real freeze routine when the watched account is not frozen for its tokens now, and ignores accounts it does not watch', async () => {
    const account = real.relationships.unfrozen.account;
    const token = real.relationships.unfrozen.answer.tokens[0]!.token_id;
    const { mirror } = testnet([txs('TOKENFREEZE', [tx.freezeLaterUnfrozen]), txs('TOKENGRANTKYC', [tx.grantKyc]), txs('TOKENUNFREEZE', [tx.unfreeze]), noTxs, rows(real.relationships.unfrozen)]);
    const held: VenueRef = { id: `hedera:token:${token}`, chain: 'hedera', network: 'testnet', kind: 'token-holding', name: 'X token', tokens: [token], exposure: 'moving' };
    const out = await tokenAdminWatcher(mirror, [targetFor(held)], { ownAccounts: [account] }).poll(window);
    // The freeze and the KYC grant were on the watched account; the unfreeze was on another one.
    expect(out.map((s) => [s.at, s.severity])).toEqual([
      ['2026-12-03T19:50:22.467Z', 'routine'],
      ['2026-12-03T19:52:58.047Z', 'routine'],
    ]);
  });
});

describe("a held token's trading pool", () => {
  // Real testnet records: SaucerSwap's HBAR/SAUCE pool, one swap through it with its own events,
  // and a wipe that shows the account it took from.
  const tp = JSON.parse(readFileSync(new URL('./fixtures/trading-pool.testnet.json', import.meta.url), 'utf8')) as {
    pool: string;
    tokens: [string, string];
    swap: { transactions: { transactions: Record<string, unknown>[] }; logs: { logs: unknown[] } };
    wipe: Record<string, unknown> & { entity_id: string; token_transfers: { account: string }[] };
  };
  const SAUCE = tp.tokens[1];
  const held = (token: string, poolAccount: string, pair: string[]): VenueRef => ({
    id: `hedera:token:${token}`,
    chain: 'hedera',
    network: 'testnet',
    kind: 'token-holding',
    name: `X held, traded on SaucerSwap V2 against HBAR`,
    contract: token,
    tokens: [token],
    exposure: 'moving',
    tradingPool: { contract: poolAccount, tokens: pair },
  });
  const sauceVenue = held(SAUCE, tp.pool, tp.tokens);
  const testnet = (routes: Route[]) => {
    const net = fakeNet(routes);
    return { net, mirror: new Mirror(net.http, 'testnet') };
  };

  it('is the watch target\'s pool account, with the pool\'s own pair and contract', () => {
    expect(targetFor(sauceVenue)).toEqual({ venue: sauceVenue, poolAccount: tp.pool, poolTokens: tp.tokens, tokens: [SAUCE], contracts: [tp.pool] });
    // A held token with no trading pool named is watched as before.
    const { tradingPool: _, ...plain } = sauceVenue;
    expect(targetFor(plain)).toEqual({ venue: plain, tokens: [SAUCE], contracts: [] });
  });

  it('raises an alarm when the held token is wiped from the pool it trades through', async () => {
    const token = tp.wipe.entity_id;
    const from = tp.wipe.token_transfers[0]!.account;
    const venue = held(token, from, [token, '0.0.15058']);
    const { mirror } = testnet([txs('TOKENWIPE', [tp.wipe]), noTxs]);
    const s = only(await tokenAdminWatcher(mirror, [targetFor(venue)]).poll(window));
    expect(s.severity).toBe('alarm');
    expect(s.venueId).toBe(venue.id);
    expect(s.summary).toContain(`the pool account ${from} that ${venue.name} trades through`);
  });

  it("raises an alarm when the pool's other token is wiped from the pool it trades through, and stays quiet for a wipe elsewhere", async () => {
    // The real wipe took its token from one account. Here that account is the pool the held token trades
    // through, and the wiped token is the pool's money side, not the token held.
    const wiped = tp.wipe.entity_id;
    const from = tp.wipe.token_transfers[0]!.account;
    const venue = held(SAUCE, from, [SAUCE, wiped]);
    const { mirror } = testnet([txs('TOKENWIPE', [tp.wipe]), noTxs]);
    const s = only(await tokenAdminWatcher(mirror, [targetFor(venue)]).poll(window));
    expect(s.severity).toBe('alarm');
    expect(s.venueId).toBe(venue.id);
    expect(s.summary).toContain(`Token ${wiped} was wiped from the pool account ${from} that ${venue.name} trades through`);
    // The same wipe, of an account that is neither this pool nor the agent's own, is routine for the holding.
    const elsewhere = held(SAUCE, tp.pool, [SAUCE, wiped]);
    const other = testnet([txs('TOKENWIPE', [tp.wipe]), noTxs]);
    expect(only(await tokenAdminWatcher(other.mirror, [targetFor(elsewhere)], { ownAccounts: [from] }).poll(window)).severity).toBe('routine');
  });

  it('raises an alarm when the pool it trades through is frozen for the held token', async () => {
    const real = JSON.parse(readFileSync(new URL('./fixtures/token-admin.testnet.json', import.meta.url), 'utf8')) as { transactions: { freeze: Record<string, unknown> }; relationships: { frozen: { account: string; answer: { tokens: { token_id: string }[] } } } };
    const { account, answer } = real.relationships.frozen;
    const token = answer.tokens[0]!.token_id;
    const venue = held(token, account, [token, '0.0.15058']);
    const { mirror } = testnet([
      txs('TOKENFREEZE', [real.transactions.freeze]),
      noTxs,
      when([`/accounts/${account}/tokens`], (url) => ({ tokens: answer.tokens.filter((t) => t.token_id === url.searchParams.get('token.id')), links: { next: null } })),
    ]);
    const s = only(await tokenAdminWatcher(mirror, [targetFor(venue)]).poll(window));
    expect(s.severity).toBe('alarm');
    expect(s.summary).toContain(`the pool account ${account} that ${venue.name} trades through`);
    expect(s.summary).toContain(`frozen for ${token}`);
  });

  it('reads the pool\'s reserves: quiet on a real swap, an alarm when the same tokens leave with no event', async () => {
    const routes = (logs: unknown[]): Route[] => [
      when(['/api/v1/transactions', `account.id=${tp.pool}`], tp.swap.transactions),
      when([`/contracts/${tp.pool}/results/logs`], { logs, links: { next: null } }),
    ];
    const quiet = testnet(routes(tp.swap.logs.logs));
    expect(await reservesWatcher(quiet.mirror, [targetFor(sauceVenue)]).poll(window)).toEqual([]);
    expect(quiet.net.calls.some((c) => c.url.includes(`account.id=${tp.pool}`))).toBe(true);
    const drained = testnet(routes([]));
    const s = only(await reservesWatcher(drained.mirror, [targetFor(sauceVenue)]).poll(window));
    expect(s.severity).toBe('alarm');
    expect(s.venueId).toBe(sauceVenue.id);
    expect(s.summary).toContain(`of token ${SAUCE}`);
  });

  it('reads a pool once when a pool venue and a held token share it, and tells each venue', async () => {
    const poolVenue: VenueRef = { id: `hedera:saucerswap-v2:${tp.pool}`, chain: 'hedera', network: 'testnet', kind: 'saucerswap-v2-pool', name: 'SaucerSwap V2 HBAR/SAUCE 0.30%', contract: tp.pool, tokens: tp.tokens, exposure: 'moving' };
    const { mirror, net } = testnet([when(['/api/v1/transactions', `account.id=${tp.pool}`], tp.swap.transactions), when([`/contracts/${tp.pool}/results/logs`], { logs: [], links: { next: null } })]);
    const out = await reservesWatcher(mirror, [targetFor(poolVenue), targetFor(sauceVenue)]).poll(window);
    expect(out.map((s) => s.venueId)).toEqual([poolVenue.id, sauceVenue.id]);
    expect(new Set(out.map((s) => s.id)).size).toBe(2);
    expect(net.calls.filter((c) => c.url.includes(`account.id=${tp.pool}`))).toHaveLength(1);
  });
});

describe('liquidity watcher', () => {
  // The real HBAR/SAUCE pool on testnet: its account's rows for its two tokens and its answers to
  // slot0() and liquidity(). Later looks scale those real reserves.
  const tp = JSON.parse(readFileSync(new URL('./fixtures/trading-pool.testnet.json', import.meta.url), 'utf8')) as {
    pool: string;
    tokens: [string, string];
    poolRows: Record<string, { tokens: (Record<string, unknown> & { balance: number })[] }>;
    poolCalls: Record<'slot0()' | 'liquidity()', { result: string }>;
  };
  const [T0, T1] = tp.tokens; // WHBAR 0.0.15058 is token0, SAUCE 0.0.1183558 token1
  const venue: VenueRef = { id: `hedera:saucerswap-v2:${tp.pool}`, chain: 'hedera', network: 'testnet', kind: 'saucerswap-v2-pool', name: 'SaucerSwap V2 HBAR/SAUCE 0.30%', contract: tp.pool, tokens: [T0, T1], exposure: 'moving' };
  const base0 = BigInt(tp.poolRows[T0]!.tokens[0]!.balance);
  const base1 = BigInt(tp.poolRows[T1]!.tokens[0]!.balance);
  const realSlot0 = tp.poolCalls['slot0()'].result;
  const sqrt0 = BigInt(`0x${realSlot0.slice(2, 66)}`);
  const L = BigInt(tp.poolCalls['liquidity()'].result);
  /** The pool as the mirror node shows it: these reserves, and the real slot0() with its price word set to `sqrt`. */
  const looks = (scale: { r0: bigint; r1: bigint; sqrt?: bigint }) => {
    const slot0 = scale.sqrt === undefined ? realSlot0 : `0x${scale.sqrt.toString(16).padStart(64, '0')}${realSlot0.slice(66)}`;
    const net = fakeNet([
      when([`/accounts/${tp.pool}/tokens`], (url) => {
        const id = url.searchParams.get('token.id')!;
        return { tokens: (tp.poolRows[id]?.tokens ?? []).map((r) => ({ ...r, balance: id === T0 ? scale.r0 : scale.r1 })), links: { next: null } };
      }),
      when(['/api/v1/contracts/call'], (_u, body) => {
        const data = (JSON.parse(body ?? '{}') as { data: string }).data;
        if (data === keccak('slot0()').slice(0, 10)) return { result: slot0 };
        if (data === keccak('liquidity()').slice(0, 10)) return tp.poolCalls['liquidity()'];
        return undefined;
      }),
    ]);
    return new Mirror(net.http, 'testnet');
  };
  const memory = () => {
    const disk = new Map<string, PoolLook>();
    return { disk, get: (p: string) => disk.get(p), set: (p: string, l: PoolLook) => void disk.set(p, l) };
  };
  const at = (min: number) => ({ since: `2026-12-03T12:${String(min).padStart(2, '0')}:00.000Z`, until: `2026-12-03T12:${String(min + 5).padStart(2, '0')}:00.000Z` });
  const pct = (v: bigint, p: bigint) => (v * p) / 100n;

  it('sets a baseline at the first look, then flags reserves that fell 20% and alarms at 50%', async () => {
    const mem = memory();
    const t = [targetFor(venue)];
    expect(await liquidityWatcher(looks({ r0: base0, r1: base1 }), t, { memory: mem }).poll(at(0))).toEqual([]);
    expect(mem.disk.get(tp.pool)).toMatchObject({ at: at(0).until, reserve0: base0, reserve1: base1 });
    const fell = only(await liquidityWatcher(looks({ r0: pct(base0, 70n), r1: pct(base1, 70n) }), t, { memory: mem }).poll(at(5)));
    expect(fell.severity).toBe('unusual');
    expect(fell.venueId).toBe(venue.id);
    expect(fell.summary).toContain('fell 30%');
    expect(fell.summary).toContain(`${base0} -> ${pct(base0, 70n)}`);
    expect(fell.summary).toContain(`since the look at ${at(0).until}`);
    const drained = only(await liquidityWatcher(looks({ r0: pct(base0, 30n), r1: pct(base1, 30n) }), t, { memory: mem }).poll(at(10)));
    expect(drained.severity).toBe('alarm');
    expect(drained.summary).toContain('fell 57.14%'); // 70% -> 30% of the first look
  });

  it('stays quiet on a swap that moves the price far: one reserve falls, the other rises along the curve', async () => {
    // The real liquidity in range traded along its curve, as a swap does: the price goes 9x up (SAUCE,
    // token1, comes in and WHBAR leaves) and, in a second pool, 4x down. Valued at the later price alone,
    // the first would read as a fall of more than 20%.
    const Q96 = 1n << 96n;
    for (const sqrt1 of [sqrt0 * 3n, sqrt0 / 2n]) {
      const mem = memory();
      const t = [targetFor(venue)];
      await liquidityWatcher(looks({ r0: base0, r1: base1 }), t, { memory: mem }).poll(at(0));
      const r0 = base0 + (L * Q96) / sqrt1 - (L * Q96) / sqrt0; // token0 = L / sqrtP
      const r1 = base1 + (L * sqrt1) / Q96 - (L * sqrt0) / Q96; // token1 = L * sqrtP
      expect(r0 > 0n && r1 > 0n).toBe(true);
      expect(await liquidityWatcher(looks({ r0, r1, sqrt: sqrt1 }), t, { memory: mem }).poll(at(5))).toEqual([]);
      if (sqrt1 > sqrt0) {
        const atLaterPrice = (r: { reserve0: bigint; reserve1: bigint }) => valueAt(r, sqrt1, sqrt1);
        const fall = Number(((atLaterPrice({ reserve0: base0, reserve1: base1 }) - atLaterPrice({ reserve0: r0, reserve1: r1 })) * 100n) / atLaterPrice({ reserve0: base0, reserve1: base1 }));
        expect(fall).toBeGreaterThanOrEqual(20);
      }
    }
  });

  it("leaves out a pool the agent's own receipt moved since the last look, and moves its baseline", async () => {
    const mem = memory();
    const t = [targetFor(venue)];
    await liquidityWatcher(looks({ r0: base0, r1: base1 }), t, { memory: mem }).poll(at(0));
    const ownMoves = [{ venueId: venue.id, at: '2026-12-03T12:06:00.000Z' }];
    expect(await liquidityWatcher(looks({ r0: pct(base0, 40n), r1: pct(base1, 40n) }), t, { memory: mem, ownMoves }).poll(at(5))).toEqual([]);
    expect(mem.disk.get(tp.pool)!.reserve0).toBe(pct(base0, 40n));
    // A receipt from before the last look says nothing about the change since.
    expect(only(await liquidityWatcher(looks({ r0: pct(base0, 10n), r1: pct(base1, 10n) }), t, { memory: mem, ownMoves }).poll(at(10))).severity).toBe('alarm');
  });

  it('matches a move of its own by the pool account it went through, as a buy of a held token through this pool', async () => {
    const mem = memory();
    const t = [targetFor(venue)];
    await liquidityWatcher(looks({ r0: base0, r1: base1 }), t, { memory: mem }).poll(at(0));
    const ownMoves = [{ venueId: `hedera:token:${T1}`, at: '2026-12-03T12:06:00.000Z', pool: tp.pool }];
    expect(await liquidityWatcher(looks({ r0: pct(base0, 40n), r1: pct(base1, 40n) }), t, { memory: mem, ownMoves }).poll(at(5))).toEqual([]);
  });

  it('counts a move of its own that landed just before the last look, which that look may not have shown', async () => {
    const mem = memory();
    const t = [targetFor(venue)];
    await liquidityWatcher(looks({ r0: base0, r1: base1 }), t, { memory: mem }).poll(at(0)); // the look at 12:05
    const ownMoves = [{ venueId: venue.id, at: '2026-12-03T12:04:30.000Z' }];
    expect(await liquidityWatcher(looks({ r0: pct(base0, 40n), r1: pct(base1, 40n) }), t, { memory: mem, ownMoves }).poll(at(5))).toEqual([]);
  });

  it('names a pool it could not read and keeps that pool\'s baseline', async () => {
    const mem = memory();
    const t = [targetFor(venue)];
    await liquidityWatcher(looks({ r0: base0, r1: base1 }), t, { memory: mem }).poll(at(0));
    // The mirror node answers 404 for an account it does not know: here, no rows at all.
    const broken = new Mirror(fakeNet([]).http, 'testnet');
    const unread: string[] = [];
    expect(await liquidityWatcher(broken, t, { memory: mem }).poll(at(5), (w) => void unread.push(w))).toEqual([]);
    expect(unread).toHaveLength(1);
    expect(unread[0]).toContain(tp.pool);
    expect(mem.disk.get(tp.pool)!.at).toBe(at(0).until);
  });

  it('tells a held token that trades through the pool, from one read', async () => {
    const held: VenueRef = { id: `hedera:token:${T1}`, chain: 'hedera', network: 'testnet', kind: 'token-holding', name: 'SAUCE held, traded on SaucerSwap V2 against HBAR', contract: T1, tokens: [T1], exposure: 'moving', tradingPool: { contract: tp.pool, tokens: tp.tokens } };
    const mem = memory();
    const t = [targetFor(venue), targetFor(held)];
    await liquidityWatcher(looks({ r0: base0, r1: base1 }), t, { memory: mem }).poll(at(0));
    const out = await liquidityWatcher(looks({ r0: pct(base0, 40n), r1: pct(base1, 40n) }), t, { memory: mem }).poll(at(5));
    expect(out.map((s) => [s.venueId, s.severity])).toEqual([[venue.id, 'alarm'], [held.id, 'alarm']]);
    expect(out[1]!.summary).toContain(`the pool account ${tp.pool} that ${held.name} trades through`);
  });
});

describe('price watcher', () => {
  // Real testnet figures: the HBAR/SAUCE pool's slot0() and SaucerSwap's dollar prices of its two tokens.
  // Later looks move those real figures.
  const tp = JSON.parse(readFileSync(new URL('./fixtures/trading-pool.testnet.json', import.meta.url), 'utf8')) as {
    pool: string;
    tokens: [string, string];
    poolCalls: Record<'slot0()' | 'liquidity()', { result: string }>;
    saucerTokens: { id: string; priceUsd: number }[];
  };
  const [WHBAR, SAUCE] = tp.tokens;
  const sqrt0 = BigInt(`0x${tp.poolCalls['slot0()'].result.slice(2, 66)}`);
  const usd = Object.fromEntries(tp.saucerTokens.map((t) => [t.id, t.priceUsd])) as Record<string, number>;
  const pool: VenueRef = { id: `hedera:saucerswap-v2:${tp.pool}`, chain: 'hedera', network: 'testnet', kind: 'saucerswap-v2-pool', name: 'SaucerSwap V2 HBAR/SAUCE 0.30%', contract: tp.pool, tokens: [WHBAR, SAUCE], exposure: 'moving' };
  const held: VenueRef = { id: `hedera:token:${SAUCE}`, chain: 'hedera', network: 'testnet', kind: 'token-holding', name: 'SAUCE held, traded on SaucerSwap V2 against HBAR', contract: SAUCE, tokens: [SAUCE], exposure: 'moving', tradingPool: { contract: tp.pool, tokens: tp.tokens } };
  const poolState = (sqrt: bigint, sauceUsd = usd[SAUCE]!): VenueState => ({ venueId: pool.id, at: 'x', priceUsd: { [WHBAR]: usd[WHBAR]!, HBAR: usd[WHBAR]!, [SAUCE]: sauceUsd }, tvlUsd: 0, pool: { tick: 0, sqrtPriceX96: sqrt, liquidity: 1n, tickSpacing: 60, feePips: 3000 } });
  const tokenState = (sauceUsd: number): VenueState => ({ venueId: held.id, at: 'x', priceUsd: { [WHBAR]: usd[WHBAR]!, HBAR: usd[WHBAR]!, [SAUCE]: sauceUsd }, tvlUsd: 0 });
  const mirror = new Mirror(fakeNet([]).http, 'testnet'); // the price watcher reads nothing itself
  const at = (min: number) => ({ since: `2026-12-03T12:${String(min).padStart(2, '0')}:00.000Z`, until: `2026-12-03T12:${String(min + 5).padStart(2, '0')}:00.000Z` });
  const memory = () => {
    const disk = new Map<string, PriceSeen>();
    return { disk, get: (v: string) => disk.get(v), set: (v: string, p: PriceSeen) => void disk.set(v, p) };
  };

  it("sets a baseline at the first look, then flags a pool's own price moving 5% and alarms at 15%, up or down", async () => {
    const mem = memory();
    const poll = (sqrt: bigint, min: number) => priceWatcher(mirror, [{ venue: pool, state: poolState(sqrt) }], { memory: mem }).poll(at(min));
    expect(await poll(sqrt0, 0)).toEqual([]);
    expect(mem.disk.get(pool.id)).toMatchObject({ at: at(0).until, sqrtPriceX96: sqrt0 });
    expect(await poll((sqrt0 * 102n) / 100n, 5)).toEqual([]); // the price x1.0404: under 5%
    const s1 = (sqrt0 * 102n) / 100n;
    const up = only(await poll((s1 * 103n) / 100n, 10)); // x1.0609
    expect(up.severity).toBe('unusual');
    expect(up.venueId).toBe(pool.id);
    expect(up.summary).toMatch(/rose 6\.0[89]%/);
    expect(up.summary).toContain(`${SAUCE} per ${WHBAR}`);
    expect(up.summary).toContain(`since the look at ${at(5).until}`);
    const s2 = (s1 * 103n) / 100n;
    const down = only(await poll((s2 * 90n) / 100n, 15)); // x0.81
    expect(down.severity).toBe('alarm');
    expect(down.summary).toMatch(/fell 1[89](\.\d+)?%/);
    expect(down.id).toBe(`price-move:${pool.id}:${at(10).until}:${at(15).until}`);
  });

  it("follows a held token's dollar price, and says HBAR's own move is part of it", async () => {
    const mem = memory();
    const poll = (price: number, min: number) => priceWatcher(mirror, [{ venue: held, state: tokenState(price) }], { memory: mem }).poll(at(min));
    const p0 = usd[SAUCE]!;
    expect(await poll(p0, 0)).toEqual([]);
    const s = only(await poll(p0 * 0.8, 5));
    expect(s.severity).toBe('alarm');
    expect(s.summary).toContain('fell 20%');
    expect(s.summary).toContain(`token ${SAUCE}`);
    expect(s.summary).toContain("HBAR's own move");
    expect(s.evidence[0]!.url).toBe(`https://hashscan.io/testnet/token/${SAUCE}`);
  });

  it("does not signal a move the agent's own swap may have made, and moves the baseline on", async () => {
    const mem = memory();
    const ownMoves = [{ venueId: pool.id, at: '2026-12-03T12:07:00.000Z', pool: tp.pool }];
    await priceWatcher(mirror, [{ venue: pool, state: poolState(sqrt0) }], { memory: mem, ownMoves }).poll(at(0));
    const moved = (sqrt0 * 110n) / 100n; // the price x1.21, by the agent's own entry
    expect(await priceWatcher(mirror, [{ venue: pool, state: poolState(moved) }], { memory: mem, ownMoves }).poll(at(5))).toEqual([]);
    expect(mem.disk.get(pool.id)!.sqrtPriceX96).toBe(moved);
    // The next move, with no move of the agent's own since the last look, is reported.
    expect(only(await priceWatcher(mirror, [{ venue: pool, state: poolState(sqrt0) }], { memory: mem, ownMoves }).poll(at(10))).severity).toBe('alarm');
  });

  it("matches the agent's own move by the pool it went through: a buy of the held token moves its pool's price", async () => {
    const mem = memory();
    // The agent bought SAUCE as a held token, through the pool; the pool venue's own price moved with it.
    const ownMoves = [{ venueId: held.id, at: '2026-12-03T12:07:00.000Z', pool: tp.pool }];
    const looks = (sqrt: bigint, sauceUsd: number) => [{ venue: pool, state: poolState(sqrt, sauceUsd) }, { venue: held, state: tokenState(sauceUsd) }];
    await priceWatcher(mirror, looks(sqrt0, usd[SAUCE]!), { memory: mem, ownMoves }).poll(at(0));
    expect(await priceWatcher(mirror, looks((sqrt0 * 95n) / 100n, usd[SAUCE]! * 1.11), { memory: mem, ownMoves }).poll(at(5))).toEqual([]);
    // A swap of the agent's own in the network's USDC/HBAR pool moves HBAR's dollar price, and with it the
    // dollar price of a token paired with HBAR; the pool's own price, SAUCE per HBAR, is not moved by it.
    const hbarPool = [{ venueId: 'hedera:saucerswap-v2:0.0.9283328', at: '2026-12-03T12:12:00.000Z', pool: '0.0.9283328' }];
    const out = await priceWatcher(mirror, looks((sqrt0 * 90n) / 100n, usd[SAUCE]! * 1.3), { memory: mem, ownMoves: hbarPool }).poll(at(10));
    expect(out.map((s) => s.venueId)).toEqual([pool.id]);
  });

  it('counts a move of exactly the line as a move, though the float lands a hair under it', async () => {
    // A price of 0.1 that rises to 0.105 is a rise of 5%, which in floating point is 4.9999...%.
    expect(Math.trunc(((0.105 - 0.1) / 0.1) * 10_000)).toBe(499);
    const mem = memory();
    const poll = (price: number, min: number) => priceWatcher(mirror, [{ venue: held, state: tokenState(price) }], { memory: mem }).poll(at(min));
    expect(await poll(0.1, 0)).toEqual([]);
    expect(only(await poll(0.105, 5)).summary).toContain('rose 5%');
  });
});

describe('supply watcher', () => {
  it('reports a jump once, by the two figures it saw', async () => {
    let supply = 1_000_000n;
    const { mirror } = mirrorOf([when([`/tokens/${USDT0}`], () => tokenRecord(USDT0, 'USDT0', { total_supply: String(supply) })), when([`/tokens/${USDC}`], tokenRecord(USDC, 'USDC'))]);
    const w = supplyWatcher(mirror, [target]);
    expect(await w.poll(window)).toEqual([]); // the first look only sets the baseline
    supply = 1_010_000n; // +1%: below the line
    expect(await w.poll(window)).toEqual([]);
    supply = 1_300_000n; // +28.7%
    const s = only(await w.poll(window));
    expect(s.severity).toBe('alarm');
    expect(s.id).toBe(`token-supply:${USDT0}:1010000-1300000:${window.until}:${venue.id}`);
    expect(await w.poll(window)).toEqual([]);
    supply = 1_200_000n; // a burn is worth a look, not an alarm
    expect(only(await w.poll(window)).severity).toBe('unusual');
  });

  it('reports a second mint between the same two figures as a new signal', async () => {
    let supply = 1_000_000n;
    const { mirror } = mirrorOf([when([`/tokens/${USDT0}`], () => tokenRecord(USDT0, 'USDT0', { total_supply: String(supply) })), when([`/tokens/${USDC}`], tokenRecord(USDC, 'USDC'))]);
    const w = supplyWatcher(mirror, [target]);
    const seen = new SeenSignals();
    const at = (minute: number) => ({ since: `2026-12-03T12:${String(minute).padStart(2, '0')}:00.000Z`, until: `2026-12-03T12:${String(minute + 5).padStart(2, '0')}:00.000Z` });
    await runWatchers([w], at(0), seen);
    supply = 1_300_000n;
    expect((await runWatchers([w], at(5), seen)).signals.map((s) => s.severity)).toEqual(['alarm']);
    supply = 1_000_000n;
    expect((await runWatchers([w], at(10), seen)).signals.map((s) => s.severity)).toEqual(['unusual']);
    supply = 1_300_000n; // the same two figures as the first mint, and a separate event
    expect((await runWatchers([w], at(15), seen)).signals.map((s) => s.severity)).toEqual(['alarm']);
  });

  it('compares a new watcher\'s first look with a memory kept by an earlier one, as across a restart', async () => {
    // SAUCE's real record on testnet, then the same record after a mint of 25%.
    const tp = JSON.parse(readFileSync(new URL('./fixtures/trading-pool.testnet.json', import.meta.url), 'utf8')) as { tokenRecords: Record<string, Record<string, unknown> & { total_supply: string }> };
    const sauce = tp.tokenRecords['0.0.1183558']!;
    const minted = ((BigInt(sauce.total_supply) * 5n) / 4n).toString();
    const held: VenueRef = { id: 'hedera:token:0.0.1183558', chain: 'hedera', network: 'testnet', kind: 'token-holding', name: 'SAUCE token', tokens: ['0.0.1183558'], exposure: 'moving' };
    const disk: Record<string, { amount: string; at: string }> = {};
    const memory = { get: (id: string) => (disk[id] ? BigInt(disk[id].amount) : undefined), set: (id: string, v: bigint, at: string) => void (disk[id] = { amount: v.toString(), at }), since: (id: string) => disk[id]?.at };
    let record = sauce;
    const net = fakeNet([when(['/tokens/0.0.1183558'], () => record)]);
    const mirror = new Mirror(net.http, 'testnet');
    expect(await supplyWatcher(mirror, [targetFor(held)], { memory }).poll(window)).toEqual([]);
    expect(disk['0.0.1183558']).toEqual({ amount: sauce.total_supply, at: window.until });
    record = { ...sauce, total_supply: minted };
    const later = { since: '2026-12-03T13:00:00.000Z', until: '2026-12-03T13:05:00.000Z' };
    const s = only(await supplyWatcher(mirror, [targetFor(held)], { memory }).poll(later)); // a new watcher, as after a restart
    expect(s.severity).toBe('alarm');
    expect(s.summary).toContain(`${sauce.total_supply} -> ${minted}`);
    expect(s.summary).toContain(`since the look at ${window.until}`);
  });

  it('keeps an alarm it could not deliver: the baseline moves only when the whole poll succeeds', async () => {
    let supply = 1_000_000n;
    let usdcUp = true;
    const { mirror } = mirrorOf([
      when([`/tokens/${USDT0}`], () => tokenRecord(USDT0, 'USDT0', { total_supply: String(supply) })),
      when([`/tokens/${USDC}`], () => (usdcUp ? tokenRecord(USDC, 'USDC') : new Response('gone', { status: 404 }))),
    ]);
    const w = supplyWatcher(mirror, [targetFor({ ...venue, tokens: [USDT0, USDC] }, [SAFE])]);
    expect(await w.poll(window)).toEqual([]);
    supply = 1_300_000n;
    usdcUp = false; // the first token's jump is seen, then the second token cannot be read
    await expect(w.poll(window)).rejects.toThrow();
    usdcUp = true;
    expect(only(await w.poll(window)).severity).toBe('alarm');
  });
});

const word = (v: bigint): string => (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, '0');
const log = (ts: string, topic: string, words: bigint[], index = 0) => ({ address: '0x', contract_id: POOL, timestamp: ts, index, topics: [topic], data: `0x${words.map(word).join('')}` });

describe('pool events', () => {
  it('hashes the event signatures the live pools emit', () => {
    expect(POOL_EVENTS.swap).toBe('0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67');
    expect(POOL_EVENTS.collect).toBe('0x70935338e69775456a85ddef226c395fb668b63fa0115f5f20610b388e6ca9c0');
    expect(POOL_EVENTS.burn).toBe('0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c');
    expect(POOL_EVENTS.mint).toBe('0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde');
  });

  it('reads what each event paid out of the pool', () => {
    // A real swap log from the USDC/HBAR pool: the pool received 398.144303 USDC and paid 8,000 HBAR.
    const real = { address: '0x', contract_id: POOL, timestamp: '1.0', index: 4, topics: [POOL_EVENTS.swap], data: '0x0000000000000000000000000000000000000000000000000000000017bb332fffffffffffffffffffffffffffffffffffffffffffffffffffffff45bc48c000' + '0'.repeat(192) };
    expect(paidOut(real)).toEqual([0n, 800000000000n]);
    expect(paidOut(log('1.0', POOL_EVENTS.collect, [123n, 7n, 9n]))).toEqual([7n, 9n]);
    expect(paidOut(log('1.0', POOL_EVENTS.collectProtocol, [3n, 4n]))).toEqual([3n, 4n]);
    expect(paidOut(log('1.0', POOL_EVENTS.flash, [50n, 0n, 1n, 0n]))).toEqual([50n, 0n]);
    expect(paidOut(log('1.0', POOL_EVENTS.burn, [1n, 5n, 5n]))).toEqual([0n, 0n]); // a burn alone moves nothing
    expect(paidOut(log('1.0', POOL_EVENTS.mint, [1n, 1n, 5n, 5n]))).toEqual([0n, 0n]);
  });
});

describe('reserves watcher', () => {
  const child = (ts: string, parent: string, token: string, amount: number) => txRecord('CRYPTOTRANSFER', ts, null, { nonce: 1, parent_consensus_timestamp: parent, token_transfers: [{ token_id: token, account: POOL, amount }, { token_id: token, account: '0.0.777', amount: -amount }] });
  const setup = (transactions: unknown[], logs: unknown[], more: { txNext?: string } = {}) =>
    mirrorOf([
      when(['/api/v1/transactions', `account.id=${POOL}`], { transactions, links: { next: more.txNext ?? null } }),
      when([`/contracts/${POOL}/results/logs`], { logs, links: { next: null } }),
    ]);

  it('stays quiet when a swap accounts for what left', async () => {
    const parent = T(30);
    const { mirror } = setup([child(T(30, '000000002'), parent, USDC, 400_000_000), child(T(30, '000000003'), parent, USDT0, -399_000_000)], [log(parent, POOL_EVENTS.swap, [400_000_000n, -399_000_000n])]);
    expect(await reservesWatcher(mirror, [target]).poll(window)).toEqual([]);
  });

  it('raises an alarm when tokens leave with no event behind them', async () => {
    const parent = T(40);
    const { mirror } = setup([child(T(40, '000000005'), parent, USDC, -250_000_000_000)], []);
    const s = only(await reservesWatcher(mirror, [target]).poll(window));
    expect(s.severity).toBe('alarm');
    expect(s.id).toBe(`pool-reserves:${POOL}:${parent}:${USDC}`);
    expect(s.summary).toContain('no swap, collect or flash event');
    expect(s.evidence[0]!.url).toBe(`https://hashscan.io/mainnet/transaction/${parent}`);
  });

  it('is not fooled by an event in a different transaction', async () => {
    const { mirror } = setup([child(T(40, '000000005'), T(40), USDC, -1_000_000)], [log(T(41), POOL_EVENTS.swap, [-1_000_000n, 1_000_000n])]);
    expect(only(await reservesWatcher(mirror, [target]).poll(window)).severity).toBe('alarm');
  });

  it('reports more leaving than the events account for', async () => {
    const parent = T(50);
    const { mirror } = setup([child(T(50, '000000002'), parent, USDT0, -900_000_000)], [log(parent, POOL_EVENTS.collect, [1n, 0n, 100_000_000n])]);
    const s = only(await reservesWatcher(mirror, [target]).poll(window));
    expect(s.severity).toBe('unusual');
    expect(s.summary).toContain('account for only 100000000');
  });

  it('raises an alarm for a token with nothing behind it, even if the other token had an event', async () => {
    const parent = T(55);
    // A swap pays out USDT0 and takes USDC in; in the same call USDC also leaves with no event for it.
    const { mirror } = setup(
      [child(T(55, '000000002'), parent, USDT0, -399_000_000), child(T(55, '000000003'), parent, USDC, -250_000_000_000)],
      [log(parent, POOL_EVENTS.swap, [400_000_000n, -399_000_000n])],
    );
    const s = only(await reservesWatcher(mirror, [target]).poll(window));
    expect(s.id).toBe(`pool-reserves:${POOL}:${parent}:${USDC}`);
    expect(s.severity).toBe('alarm');
  });

  it('adds up several payouts in one transaction and allows rounding dust', async () => {
    const parent = T(60);
    const { mirror } = setup(
      [child(T(60, '000000002'), parent, USDC, -1_000_000), child(T(60, '000000003'), parent, USDC, -2_000_050)],
      [log(parent, POOL_EVENTS.swap, [-1_000_000n, 5n], 0), log(parent, POOL_EVENTS.collect, [1n, 2_000_000n, 0n], 1)],
    );
    expect(await reservesWatcher(mirror, [target]).poll(window)).toEqual([]);
  });

  it('ignores failed transactions and money coming in', async () => {
    const { mirror } = setup([{ ...child(T(70, '000000002'), T(70), USDC, -5_000_000), result: 'CONTRACT_REVERT_EXECUTED' }, child(T(71, '000000002'), T(71), USDC, 5_000_000)], []);
    expect(await reservesWatcher(mirror, [target]).poll(window)).toEqual([]);
  });

  it('says so when the window held more records than it read', async () => {
    const { mirror } = setup([child(T(80, '000000002'), T(80), USDC, 1)], [], { txNext: `/api/v1/transactions?account.id=${POOL}&timestamp=gt:${T(80, '000000002')}` });
    const s = only(await reservesWatcher(mirror, [target], { maxPages: 1 }).poll(window));
    expect(s.id).toBe(`pool-reserves:unread:${POOL}:${T(80, '000000002')}`);
  });
});

describe('contract watcher', () => {
  const noLogs: Route = when(['/results/logs'], { logs: [], links: { next: null } });
  const noSlot: Route = when(['/state'], { state: [], links: { next: null } });

  it('raises an alarm when a proxy implementation changes inside the window', async () => {
    const slot = { slot: EIP1967_IMPLEMENTATION_SLOT, value: `0x${'0'.repeat(24)}${'ab'.repeat(20)}`, timestamp: T(100) };
    const { mirror } = mirrorOf([noTxs, when([`/contracts/${SAFE}/state`], { state: [slot], links: { next: null } }), noSlot, noLogs]);
    const s = only(await contractWatcher(mirror, [target]).poll(window));
    expect(s.severity).toBe('alarm');
    expect(s.id).toBe(`contract-change:code:${SAFE}:${T(100)}:${venue.id}`);
    expect(s.summary).toContain(`0x${'ab'.repeat(20)}`);
  });

  it('ignores an implementation set before the window', async () => {
    const slot = { slot: EIP1967_IMPLEMENTATION_SLOT, value: `0x${'1'.repeat(64)}`, timestamp: '1771313539.576434000' };
    const { mirror } = mirrorOf([noTxs, when(['/state'], { state: [slot], links: { next: null } }), noLogs]);
    expect(await contractWatcher(mirror, [target]).poll(window)).toEqual([]);
  });

  it('reports control events of key-holding contracts, and does not read a pool\'s trade logs', async () => {
    const paused = { contract_id: SAFE, timestamp: T(120), index: 3, topics: [keccak('Paused(address)')], data: '0x' };
    const executed = { contract_id: SAFE, timestamp: T(121), index: 0, topics: [keccak('ExecutionSuccess(bytes32,uint256)')], data: '0x' };
    const other = { contract_id: SAFE, timestamp: T(122), index: 0, topics: [keccak('Transfer(address,address,uint256)')], data: '0x' };
    const { net, mirror } = mirrorOf([noTxs, noSlot, when([`/contracts/${SAFE}/results/logs`], { logs: [paused, executed, other], links: { next: null } })]);
    const out = await contractWatcher(mirror, [target]).poll(window);
    expect(out.map((s) => s.severity)).toEqual(['alarm', 'routine']);
    expect(out[0]!.id).toBe(`contract-change:event:${SAFE}:${T(120)}:3:${venue.id}`);
    expect(net.calls.some((c) => c.url.includes(`/contracts/${POOL}/results/logs`))).toBe(false);
    expect(Object.keys(CONTROL_EVENTS)).toContain('0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b'); // Upgraded(address)
  });

  it('reports a deleted contract as an alarm and a settings update as unusual', async () => {
    const { mirror } = mirrorOf([txs('CONTRACTDELETEINSTANCE', [txRecord('CONTRACTDELETEINSTANCE', T(5), POOL)]), txs('CONTRACTUPDATEINSTANCE', [txRecord('CONTRACTUPDATEINSTANCE', T(6), SAFE), txRecord('CONTRACTUPDATEINSTANCE', T(7), '0.0.1')]), noSlot, noLogs]);
    const out = await contractWatcher(mirror, [target]).poll(window);
    expect(out.map((s) => s.severity).sort()).toEqual(['alarm', 'unusual']);
  });

  it('says so when there were more records or events than it read', async () => {
    const more = `/api/v1/contracts/${SAFE}/results/logs?timestamp=gt:${T(120)}`;
    const { mirror } = mirrorOf([
      when(['/api/v1/transactions', 'transactiontype=CONTRACTUPDATEINSTANCE&'], { transactions: [txRecord('CONTRACTUPDATEINSTANCE', T(1), '0.0.5')], links: { next: '/api/v1/transactions?transactiontype=CONTRACTUPDATEINSTANCE&timestamp=gt:1' } }),
      noTxs,
      noSlot,
      when([`/contracts/${SAFE}/results/logs`], { logs: [{ contract_id: SAFE, timestamp: T(120), index: 0, topics: [keccak('Transfer(address,address,uint256)')], data: '0x' }], links: { next: more } }),
    ]);
    const out = await contractWatcher(mirror, [target]).poll(window);
    expect(out.map((s) => [s.id, s.severity])).toEqual([
      [`contract-change:unread:CONTRACTUPDATEINSTANCE:${T(1)}`, 'unusual'],
      [`contract-change:unread:${SAFE}:${T(120)}:${venue.id}`, 'unusual'],
    ]);
  });
});

describe('status watcher', () => {
  const incident = (id: string, over: Record<string, unknown>) => ({ id, name: 'Mainnet consensus delayed', status: 'investigating', impact: 'major', created_at: '2026-12-03T11:56:00Z', updated_at: '2026-12-03T11:57:00Z', resolved_at: null, shortlink: `https://stspg.io/${id}`, incident_updates: [{ id: 'u1', status: 'investigating', body: '', created_at: '2026-12-03T11:57:00Z', affected_components: [{ name: 'Hedera Mainnet | Network Uptime' }] }], ...over });
  const routes = (incidents: unknown[], active: unknown[] = []): Route[] => [
    when(['status.hedera.com/api/v2/incidents.json'], { incidents }),
    when(['scheduled-maintenances/upcoming.json'], { scheduled_maintenances: [] }),
    when(['scheduled-maintenances/active.json'], { scheduled_maintenances: active }),
  ];

  it('reports each update once, graded by impact, and leaves other networks out', async () => {
    const net = fakeNet(
      routes([
        incident('abc', {}),
        incident('tst', { name: 'Testnet reset', incident_updates: [{ id: 'u9', status: 'investigating', body: '', created_at: '2026-12-03T11:57:00Z', affected_components: [{ name: 'Hedera Testnet' }] }] }),
        incident('old', { incident_updates: [{ id: 'u0', status: 'resolved', body: '', created_at: '2026-05-20T18:38:48Z' }], status: 'resolved' }),
        incident('min', { impact: 'minor', name: 'Mirror node slow', incident_updates: [{ id: 'u2', status: 'monitoring', body: '', created_at: '2026-12-03T11:58:00Z' }], status: 'monitoring' }),
      ]),
    );
    const out = await statusWatcher(net.http, 'mainnet').poll(window);
    expect(out.map((s) => [s.id, s.severity])).toEqual([
      ['hedera-status:abc:u1', 'alarm'],
      ['hedera-status:min:u2', 'unusual'],
    ]);
    expect(out[0]!.venueId).toBeUndefined();
    expect(out[0]!.evidence[0]!.url).toBe('https://stspg.io/abc');
  });

  it('reports an incident that was opened and resolved inside one window, and maintenance under way', async () => {
    const update = (id: string, status: string, at: string) => ({ id, status, body: 'free text that is not kept', created_at: at });
    const quick = incident('qck', { status: 'resolved', incident_updates: [update('u3', 'resolved', '2026-12-03T11:59:00Z'), update('u2', 'investigating', '2026-12-03T11:56:00Z'), update('u1', 'investigating', '2026-12-03T11:40:00Z')] });
    const upgrade = incident('mnt', { name: 'Mainnet upgrade', status: 'in_progress', impact: 'maintenance', shortlink: 'javascript:alert(1)', incident_updates: [update('m1', 'in_progress', '2026-12-03T11:58:00Z')] });
    const out = await statusWatcher(fakeNet(routes([quick], [upgrade])).http, 'mainnet').poll(window);
    expect(out.map((s) => [s.id, s.severity])).toEqual([
      ['hedera-status:qck:u3', 'routine'],
      ['hedera-status:qck:u2', 'alarm'], // the opening is not lost behind the resolution; the update before the window is left out
      ['hedera-status:mnt:m1', 'unusual'],
    ]);
    expect(out[1]!.summary).toContain('was marked investigating');
    // A link that is not a plain https link is replaced by the entry's page on the status site.
    expect(out[2]!.evidence[0]!.url).toBe('https://status.hedera.com/incidents/mnt');
  });

  it('says so when a maintenance list cannot be read, and still reports the incidents', async () => {
    const net = fakeNet([when(['status.hedera.com/api/v2/incidents.json'], { incidents: [incident('abc', {})] }), when(['scheduled-maintenances/upcoming.json'], { scheduled_maintenances: [] })]);
    const run = await runWatchers([statusWatcher(net.http, 'mainnet')], window);
    expect(run.signals.map((s) => s.id)).toEqual(['hedera-status:abc:u1']);
    expect(run.failed).toHaveLength(1);
    expect(run.failed[0]).toMatchObject({ watcher: 'hedera-status' });
    expect(run.failed[0]!.error).toMatch(/^partly unread: maintenance under way on the status page/);
    // An incident list that is not a list is a failed read, not a quiet status page.
    const broken = fakeNet([when(['status.hedera.com/api/v2/incidents.json'], { error: 'busy' }), ...routes([]).slice(1)]);
    expect((await runWatchers([statusWatcher(broken.http, 'mainnet')], window)).failed[0]!.error).toContain('without an incident list');
  });
});

describe('nextWindow', () => {
  it('reaches back over the end of the last window, because the mirror node lags', () => {
    const now = Date.parse('2026-12-03T12:05:00Z');
    expect(nextWindow('2026-12-03T12:00:00.000Z', now)).toEqual({ since: '2026-12-03T11:59:00.000Z', until: '2026-12-03T12:05:00.000Z' });
    expect(nextWindow(undefined, now)).toEqual({ since: '2026-12-03T11:55:00.000Z', until: '2026-12-03T12:05:00.000Z' });
  });
});

describe('runWatchers', () => {
  it('keeps going when one watcher cannot read, and names it', async () => {
    const good = { name: 'good', poll: async (): Promise<Signal[]> => [{ id: 'good:1', at: window.until, watcher: 'good', severity: 'routine', summary: 'x', evidence: [] }] };
    const bad = { name: 'bad', poll: async (): Promise<Signal[]> => Promise.reject(new Error('mirror node down')) };
    const run = await runWatchers([good, bad], window);
    expect(run.signals).toHaveLength(1);
    expect(run.failed).toEqual([{ watcher: 'bad', error: 'mirror node down' }]);
  });
});
