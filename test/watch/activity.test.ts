import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { emptyState, readBaselinesFile, readState, writeState, type LocalState } from '../../src/app/local.js';
import type { VenueRef } from '../../src/types.js';
import { swapActivityWatcher, type ActivityMemory, type ActivityTally } from '../../src/watch/activity.js';
import { POOL_EVENTS } from '../../src/watch/events.js';
import { isoToTs, Mirror, type MirrorLog, type MirrorTransaction } from '../../src/watch/mirror.js';
import { nextWindow, runWatchers, SeenSignals, targetFor } from '../../src/watch/watcher.js';
import { fakeNet, when } from './fake.js';

// A made-up testnet pool with two tokens; token0 is the lower entity number.
const POOL = '0.0.9000001';
const T0 = '0.0.5449';
const T1 = '0.0.15058';
const AGENT = '0.0.11726336';
const venue: VenueRef = { id: `hedera:saucerswap-v2:${POOL}`, chain: 'hedera', network: 'testnet', kind: 'saucerswap-v2-pool', name: 'SaucerSwap V2 USDC/HBAR 0.30%', contract: POOL, tokens: [T0, T1], exposure: 'moving' };
const BALANCE: [bigint, bigint] = [1_000_000_000n, 30_000_000_000n];

const word = (v: bigint): string => (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, '0');

interface Swap {
  at: number; // ms
  a0: bigint; // what the pool took in (+) or paid out (-) of token0
  a1: bigint;
  payer: string;
  index?: number; // the event's log index; two swaps in one transaction share a time and differ here
}

/** Swaps that go back and forth: each pair buys and sells about the same amount. */
function backAndForth(startMs: number, n: number, size0: bigint, payers: string[], everyMs = 60_000): Swap[] {
  return Array.from({ length: n }, (_, i) => {
    const sign = i % 2 === 0 ? 1n : -1n;
    return { at: startMs + i * everyMs, a0: sign * size0, a1: -sign * size0 * 30n, payer: payers[i % payers.length]! };
  });
}

const tsOf = (ms: number): string => isoToTs(new Date(ms).toISOString());

/** A stand-in mirror node that answers from a list of swaps, filtering by time as the real one does. */
function chain(swaps: () => Swap[], opts: { extraLog?: MirrorLog; logPages?: number } = {}) {
  const inRange = (url: URL, ts: string): boolean => {
    for (const t of url.searchParams.getAll('timestamp')) {
      const [op, v] = t.split(':') as [string, string];
      const c = Number(ts) - Number(v);
      if ((op === 'gte' && c < 0) || (op === 'gt' && c <= 0) || (op === 'lte' && c > 0) || (op === 'lt' && c >= 0)) return false;
    }
    return true;
  };
  const logOf = (s: Swap, i: number): MirrorLog => ({
    address: '0x' + '0'.repeat(40),
    contract_id: POOL,
    timestamp: tsOf(s.at),
    index: s.index ?? i % 3,
    topics: [POOL_EVENTS.swap, '0x' + '0'.repeat(64), '0x' + '0'.repeat(64)],
    data: '0x' + [s.a0, s.a1, 1n, 1n, 0n].map(word).join(''),
  });
  const txOf = (s: Swap): MirrorTransaction => ({
    consensus_timestamp: tsOf(s.at + 1),
    parent_consensus_timestamp: tsOf(s.at),
    transaction_id: `${s.payer}-${Math.floor(s.at / 1000)}-000000001`,
    name: 'CRYPTOTRANSFER',
    nonce: 1,
    result: 'SUCCESS',
    scheduled: false,
    entity_id: null,
    transfers: [],
    token_transfers: [],
  });
  const net = fakeNet([
    when([`/contracts/${POOL}/results/logs`], (url) => {
      const all = [...swaps().map(logOf), ...(opts.extraLog ? [opts.extraLog] : [])].filter((l) => inRange(url, l.timestamp));
      const topic0 = url.searchParams.get('topic0');
      const logs = all.filter((l) => !topic0 || l.topics[0] === topic0 || l === opts.extraLog);
      // One page per request; with `logPages` set, the answer says more pages follow.
      return { logs, links: { next: opts.logPages ? `/api/v1/contracts/${POOL}/results/logs?page=2` : null } };
    }),
    when(['/api/v1/transactions', `account.id=${POOL}`], (url) => ({ transactions: swaps().map(txOf).filter((t) => inRange(url, t.consensus_timestamp)), links: { next: null } })),
    when([`/accounts/${POOL}/tokens`], {
      tokens: [
        { token_id: T0, balance: BALANCE[0], freeze_status: 'NOT_APPLICABLE', kyc_status: 'NOT_APPLICABLE' },
        { token_id: T1, balance: BALANCE[1], freeze_status: 'NOT_APPLICABLE', kyc_status: 'NOT_APPLICABLE' },
      ],
      links: { next: null },
    }),
  ]);
  return { net, mirror: new Mirror(net.http, 'testnet') };
}

function memory(): ActivityMemory & { tallies: Map<string, ActivityTally> } {
  const tallies = new Map<string, ActivityTally>();
  return { tallies, get: (p) => (tallies.has(p) ? structuredClone(tallies.get(p)!) : undefined), set: (p, t) => void tallies.set(p, structuredClone(t)) };
}

const NOW = Date.parse('2026-12-05T12:00:00Z');
const hourBefore = (ms: number) => ({ since: new Date(ms - 120_000).toISOString(), until: new Date(ms).toISOString() });

describe('the swap-activity watcher', () => {
  it('stays quiet when trading goes back and forth but stays below the pool\'s size', async () => {
    // 40 swaps of 2% of the pool each: 80% of its balance in the hour, nearly all of it going back.
    const swaps = backAndForth(NOW - 50 * 60_000, 40, BALANCE[0] / 50n, ['0.0.7001', '0.0.7002']);
    const { mirror } = chain(() => swaps);
    expect(await swapActivityWatcher(mirror, [targetFor(venue)]).poll(hourBefore(NOW))).toEqual([]);
  });

  it('reports trading far beyond the pool\'s size, with the numbers, the accounts and the links', async () => {
    // 30 swaps of 10% of the pool each, by two accounts: 3 times its balance in the hour.
    const swaps = backAndForth(NOW - 45 * 60_000, 30, BALANCE[0] / 10n, ['0.0.7001', '0.0.7001', '0.0.7002']);
    const { mirror, net } = chain(() => swaps);
    const out = await swapActivityWatcher(mirror, [targetFor(venue)]).poll(hourBefore(NOW));
    expect(out).toHaveLength(1);
    const s = out[0]!;
    expect(s.severity).toBe('unusual');
    expect(s.watcher).toBe('swap-activity');
    expect(s.venueId).toBe(venue.id);
    expect(s.id).toBe(`swap-activity:${POOL}:2026-12-05T12:00:00.000Z`);
    expect(s.summary).toContain('took 30 swaps, paid for by 2 accounts (the busiest, 0.0.7001, paid for 20)');
    expect(s.summary).toContain(`3.00 times the pool's balance of ${T0}`);
    expect(s.summary).toContain('100.0% of it went back the other way');
    expect(s.summary).not.toMatch(/wash/i); // it reports; the judgement names what it means
    expect(s.evidence.map((e) => e.url).join(' ')).toContain(`topic0=${POOL_EVENTS.swap}`);
    expect(s.evidence.some((e) => e.url.includes('0.0.7001'))).toBe(true);
    // Every read of the logs asked the mirror node for Swap events only.
    const logReads = net.calls.filter((c) => c.url.includes('/results/logs'));
    expect(logReads.length).toBeGreaterThan(0);
    expect(logReads.every((c) => c.url.includes(`topic0=${POOL_EVENTS.swap}`))).toBe(true);
  });

  it('reports trading far beyond the pool\'s size that goes one way too: it names no pattern', async () => {
    const swaps = Array.from({ length: 12 }, (_, i): Swap => ({ at: NOW - 30 * 60_000 + i * 60_000, a0: BALANCE[0] / 8n, a1: -(BALANCE[1] / 8n), payer: `0.0.80${i}` }));
    const { mirror } = chain(() => swaps);
    const [s] = await swapActivityWatcher(mirror, [targetFor(venue)]).poll(hourBefore(NOW));
    expect(s?.summary).toContain('0.0% of it went back the other way');
    expect(s?.summary).toContain('paid for by 12 accounts');
  });

  it('leaves out the swaps the agent paid for itself', async () => {
    const swaps = backAndForth(NOW - 45 * 60_000, 30, BALANCE[0] / 10n, [AGENT]);
    const { mirror } = chain(() => swaps);
    expect(await swapActivityWatcher(mirror, [targetFor(venue)], { ownAccounts: [AGENT] }).poll(hourBefore(NOW))).toEqual([]);
  });

  it('counts each swap once across overlapping looks, and an hour is reported once', async () => {
    // A swap a minute from 11:00, each 10% of the pool, looked at every two minutes with the agent's own windows.
    const all = backAndForth(Date.parse('2026-12-05T11:00:00Z'), 60, BALANCE[0] / 10n, ['0.0.7001', '0.0.7002']);
    let clock = Date.parse('2026-12-05T11:00:30Z');
    const { mirror } = chain(() => all.filter((s) => s.at <= clock));
    const mem = memory();
    const seen = new SeenSignals();
    let lastUntil: string | undefined;
    const ids: string[] = [];
    for (let round = 0; round < 25; round++) {
      const w = nextWindow(lastUntil, clock);
      const run = await runWatchers([swapActivityWatcher(mirror, [targetFor(venue)], { memory: mem })], w, seen);
      expect(run.failed).toEqual([]);
      ids.push(...run.signals.map((s) => s.id));
      lastUntil = w.until;
      clock += 120_000;
    }
    // 25 looks, two minutes apart: the bars are crossed after the tenth swap, and that hour is told once.
    expect(ids).toEqual([`swap-activity:${POOL}:2026-12-05T11:00:00.000Z`]);
    const tally = mem.tallies.get(POOL)!;
    const counted = Object.values(tally.minutes).reduce((n, m) => n + m.n, 0);
    expect(counted).toBe(all.filter((s) => s.at <= clock - 120_000).length);
  });

  it.each(['the state file', "a dry run's baselines file"])('keeps its tally in %s, written to disk and read back after every look, with no swap counted twice', async (where) => {
    // A swap a minute from 11:00, each 10% of the pool; every fifth minute holds two swaps in one
    // transaction (the same consensus time, log index 0 and 1), so the tally's last log index matters too.
    const start = Date.parse('2026-12-05T11:00:00Z');
    const all: Swap[] = [];
    for (let k = 0; k < 45; k++) {
      const sign = k % 2 === 0 ? 1n : -1n;
      const one = (index: number): Swap => ({ at: start + k * 60_000, a0: sign * (BALANCE[0] / 10n), a1: -sign * (BALANCE[1] / 10n), payer: k % 2 ? '0.0.7001' : '0.0.7002', index });
      all.push(one(0));
      if (k % 5 === 0) all.push(one(1));
    }
    let clock = Date.parse('2026-12-05T11:00:30Z');
    const { mirror, net } = chain(() => all.filter((s) => s.at <= clock));
    const dir = mkdtempSync(join(tmpdir(), 'activity-'));
    try {
      const file = join(dir, where === 'the state file' ? 'agent-state.testnet.json' : 'watch-baselines.dry-run.testnet.json');
      let state: LocalState = emptyState();
      // The tally lives where the agent keeps it (Agent.activityMemory): the state's baselines, by pool account.
      const mem: ActivityMemory = {
        get: (p) => {
          const t = state.baselines?.activity?.[p];
          return t ? structuredClone(t) : undefined;
        },
        set: (p, t) => void (((state.baselines ??= {}).activity ??= {})[p] = structuredClone(t)),
      };
      let lastUntil: string | undefined;
      const ids: string[] = [];
      for (let round = 0; round < 25; round++) {
        const before = mem.get(POOL);
        const callsBefore = net.calls.length;
        const w = nextWindow(lastUntil, clock);
        // A fresh memory of signals each look: only the tally's own record stops an hour being told twice.
        const run = await runWatchers([swapActivityWatcher(mirror, [targetFor(venue)], { memory: mem })], w, new SeenSignals());
        expect(run.failed).toEqual([]);
        ids.push(...run.signals.map((s) => s.id));
        // A look with a tally on record reads on from the last swap it counted, not the whole hour again.
        if (before?.lastTs) expect(net.calls[callsBefore]!.url).toContain(`timestamp=gte:${before.lastTs}`);
        // The round ends: the state goes to disk, and the next look starts from what is read back.
        if (where === 'the state file') {
          writeState(file, state);
          state = readState(file);
        } else {
          writeState(file, state.baselines ?? {});
          state = { ...emptyState(), baselines: readBaselinesFile(file) };
        }
        lastUntil = w.until;
        clock += 120_000;
      }
      expect(ids).toEqual([`swap-activity:${POOL}:2026-12-05T11:00:00.000Z`]);
      const onDisk = JSON.parse(readFileSync(file, 'utf8')) as { baselines?: { activity?: Record<string, ActivityTally> }; activity?: Record<string, ActivityTally> };
      const tally = (where === 'the state file' ? onDisk.baselines?.activity : onDisk.activity)?.[POOL];
      const counted = all.filter((s) => s.at <= clock - 120_000);
      expect(tally?.reported).toBe('2026-12-05T11:00:00.000Z');
      expect(Object.values(tally!.minutes).reduce((n, m) => n + m.n, 0)).toBe(counted.length);
      expect(Object.values(tally!.minutes).reduce((g, m) => g + BigInt(m.g0), 0n)).toBe(counted.reduce((g, s) => g + (s.a0 < 0n ? -s.a0 : s.a0), 0n));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets swaps older than the hour drop out of the tally', async () => {
    const swaps = backAndForth(NOW - 50 * 60_000, 30, BALANCE[0] / 10n, ['0.0.7001']);
    const { mirror } = chain(() => swaps);
    const mem = memory();
    await swapActivityWatcher(mirror, [targetFor(venue)], { memory: mem }).poll(hourBefore(NOW));
    expect(Object.keys(mem.tallies.get(POOL)!.minutes).length).toBeGreaterThan(0);
    const later = NOW + 2 * 3_600_000;
    expect(await swapActivityWatcher(mirror, [targetFor(venue)], { memory: mem }).poll(hourBefore(later))).toEqual([]);
    expect(mem.tallies.get(POOL)!.minutes).toEqual({});
  });

  it('counts only Swap events, even if another event comes back', async () => {
    const swaps = backAndForth(NOW - 45 * 60_000, 9, BALANCE[0] / 2n, ['0.0.7001']);
    // A Collect event in the answer is not a swap: nine swaps stay under the ten the watcher needs.
    const extraLog: MirrorLog = { address: '0x' + '0'.repeat(40), contract_id: POOL, timestamp: tsOf(NOW - 10 * 60_000), index: 0, topics: [POOL_EVENTS.collect], data: '0x' + [5n, BALANCE[0], BALANCE[0]].map(word).join('') };
    const { mirror } = chain(() => swaps, { extraLog });
    expect(await swapActivityWatcher(mirror, [targetFor(venue)]).poll(hourBefore(NOW))).toEqual([]);
  });

  it('says so when one look cannot read every swap', async () => {
    const swaps = backAndForth(NOW - 45 * 60_000, 3, BALANCE[0] / 10n, ['0.0.7001']);
    const { mirror } = chain(() => swaps, { logPages: 2 });
    const unread: string[] = [];
    await swapActivityWatcher(mirror, [targetFor(venue)], { maxPages: 1 }).poll(hourBefore(NOW), (what) => void unread.push(what));
    expect(unread.join(' ')).toContain(`the swaps of pool ${POOL}`);
  });
});
