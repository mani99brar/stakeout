// Watches how much a pool trades. Volume and fees reach the grade only from finished days; this watcher
// sees the swaps as they come, so the model hears of trading far beyond a pool's size within the hour.
// It is a sense, not a detector: it reports what the hour held (how many swaps, the gross volume against
// what the pool holds, how much of it went back the other way, how many accounts paid for it) and never
// names an attack. What such numbers can mean (wash trading, a pump before a dump, a drain being set up)
// is the judgement's to say, in its prompt, so a new pattern needs words there and no code here.
//
// Each look reads only the Swap events since the last one it counted (filtered on the mirror node by the
// event's topic) and adds them to a tally of the last hour, one line a minute, kept between rounds. When
// that hour holds enough swaps and its gross volume of a token reaches a multiple of what the pool holds
// of it, the hour is read once more, whole, with who paid for each swap, so that the agent's own swaps
// are left out and the accounts behind the rest can be counted.
//
// On Hedera the account that paid for a swap's transaction is the trader for a swap sent with the SDK
// (checked on mainnet, 5 Dec 2026). A swap sent through a JSON-RPC relay was not checked, so the count of
// accounts is reported as evidence and never used to decide whether to report.
import type { Evidence, Signal } from '../types.js';
import { dataInt, POOL_EVENTS } from './events.js';
import { balanceOf, cmpTs, isoToTs, tsToIso, type Mirror, type MirrorLog } from './mirror.js';
import { poolPairOf, poolWords, type Watcher, type WatchTarget, type WatchWindow } from './watcher.js';

/** One minute of a pool's swaps: their number, gross volume and signed net of each token, as decimal strings. */
export interface ActivityMinute {
  n: number;
  g0: string;
  g1: string;
  s0: string;
  s1: string;
}

/** One pool's tally of the last hour, plain JSON so it can sit in the agent's state on disk. */
export interface ActivityTally {
  lastTs: string; // consensus timestamp of the last swap counted; '' before the first
  lastIndex: number; // its log index, since one transaction can hold several events
  reported?: string; // the hour (ISO) a report was last made for, so an hour is reported once
  minutes: Record<string, ActivityMinute>; // minute start (ISO) -> that minute's swaps
}

export interface ActivityMemory {
  get(poolAccount: string): ActivityTally | undefined;
  set(poolAccount: string, tally: ActivityTally): void;
}

export interface ActivityOptions {
  memory?: ActivityMemory; // leave out and each look reads the whole hour afresh
  ownAccounts?: string[]; // swaps these accounts paid for are left out
  lookbackMs?: number; // the hour the tally covers (default 60 minutes)
  minSwaps?: number; // default 10
  // Gross volume of a token over the lookback, as a multiple of the pool's balance of it. The busiest
  // mainnet pool (USDC/HBAR 0.15%, 0.0.3964804) peaked at 0.35 an hour in the 24 hours to 5 Dec 2026,
  // with 80-84% of it going back the other way (arbitrage); the other large pools stayed under 0.01.
  minTurnover?: number; // default 1
  maxPages?: number; // 100 records a page (default 10)
}

export const ACTIVITY_DEFAULTS = { lookbackMs: 60 * 60_000, minSwaps: 10, minTurnover: 1, maxPages: 10 } as const;

const abs = (v: bigint): bigint => (v < 0n ? -v : v);
const minuteOf = (ts: string): string => new Date(Math.floor(Number(ts.split('.')[0]) / 60) * 60_000).toISOString();
const ratio = (part: bigint, whole: bigint): number => (whole > 0n ? Number((part * 1_000_000n) / whole) / 1_000_000 : 0);
const times = (n: number): string => (n >= 10 ? n.toFixed(0) : n.toFixed(2));
const pct = (n: number): string => `${(n * 100).toFixed(1)}%`;

interface Sums {
  n: number;
  g: [bigint, bigint];
  s: [bigint, bigint];
}

function sumOf(minutes: Iterable<ActivityMinute>): Sums {
  const out: Sums = { n: 0, g: [0n, 0n], s: [0n, 0n] };
  for (const m of minutes) {
    out.n += m.n;
    out.g = [out.g[0] + BigInt(m.g0), out.g[1] + BigInt(m.g1)];
    out.s = [out.s[0] + BigInt(m.s0), out.s[1] + BigInt(m.s1)];
  }
  return out;
}

/** How a tally of swaps measures against the pool's balances. The share that went back the other way is
 * 1 - |net| / gross, the lower of the two tokens. */
export function measure(sums: Sums, balance: [bigint, bigint]): { turnover: [number, number]; cancelOut: number } {
  const turnover: [number, number] = [ratio(sums.g[0], balance[0]), ratio(sums.g[1], balance[1])];
  const back = (i: 0 | 1): number => (sums.g[i] > 0n ? 1 - ratio(abs(sums.s[i]), sums.g[i]) : 0);
  return { turnover, cancelOut: Math.min(back(0), back(1)) };
}

/** True when a tally crosses both bars. A pool that holds none of a token is measured on the other one. */
export function crosses(sums: Sums, balance: [bigint, bigint], o: Required<Pick<ActivityOptions, 'minSwaps' | 'minTurnover'>>): boolean {
  if (sums.n < o.minSwaps || (balance[0] === 0n && balance[1] === 0n)) return false;
  const m = measure(sums, balance);
  return Math.max(balance[0] > 0n ? m.turnover[0] : 0, balance[1] > 0n ? m.turnover[1] : 0) >= o.minTurnover;
}

export function swapActivityWatcher(mirror: Mirror, targets: WatchTarget[], opts: ActivityOptions = {}): Watcher {
  const name = 'swap-activity';
  const o = { ...ACTIVITY_DEFAULTS, ...opts };
  const own = new Set(opts.ownAccounts ?? []);
  // One read per pool account, told to every venue that depends on it, as the reserves watcher does.
  const pools = new Map<string, WatchTarget[]>();
  for (const t of targets) if (poolPairOf(t)) pools.set(t.poolAccount!, [...(pools.get(t.poolAccount!) ?? []), t]);

  const swapsOnly = (rows: MirrorLog[]): MirrorLog[] => rows.filter((l) => l.topics[0] === POOL_EVENTS.swap);

  async function check(holders: WatchTarget[], untilIso: string, unread?: (what: string) => void): Promise<Signal[]> {
    const pool = holders[0]!.poolAccount!;
    // token0 is the lower address; for Hedera tokens that is the lower entity number.
    const ordered = [...poolPairOf(holders[0]!)!].sort((a, b) => Number(a.split('.')[2]) - Number(b.split('.')[2])) as [string, string];
    const idFor = (base: string, target: WatchTarget): string => (target.venue.kind === 'saucerswap-v2-pool' && target.venue.contract === pool ? base : `${base}:${target.venue.id}`);
    const untilMs = Date.parse(untilIso);
    const untilTs = isoToTs(untilIso);
    const startIso = new Date(untilMs - o.lookbackMs).toISOString();
    const startTs = isoToTs(startIso);

    // 1. Bring the tally up to date with the swaps since the last one counted.
    const tally: ActivityTally = opts.memory?.get(pool) ?? { lastTs: '', lastIndex: -1, minutes: {} };
    const fromTs = tally.lastTs && cmpTs(tally.lastTs, startTs) >= 0 ? tally.lastTs : startTs;
    const page = await mirror.logs(pool, fromTs, untilTs, o.maxPages, POOL_EVENTS.swap);
    for (const log of swapsOnly(page.rows)) {
      const order = tally.lastTs ? cmpTs(log.timestamp, tally.lastTs) : 1;
      if (order < 0 || (order === 0 && log.index <= tally.lastIndex)) continue;
      if (cmpTs(log.timestamp, untilTs) > 0) continue;
      const a0 = dataInt(log.data, 0);
      const a1 = dataInt(log.data, 1);
      const key = minuteOf(log.timestamp);
      const m = tally.minutes[key] ?? { n: 0, g0: '0', g1: '0', s0: '0', s1: '0' };
      tally.minutes[key] = { n: m.n + 1, g0: String(BigInt(m.g0) + abs(a0)), g1: String(BigInt(m.g1) + abs(a1)), s0: String(BigInt(m.s0) + a0), s1: String(BigInt(m.s1) + a1) };
      tally.lastTs = log.timestamp;
      tally.lastIndex = log.index;
    }
    // Minutes that ended before the hour began drop out.
    for (const key of Object.keys(tally.minutes)) if (Date.parse(key) + 60_000 <= untilMs - o.lookbackMs) delete tally.minutes[key];
    if (page.truncated) unread?.(`the swaps of pool ${pool} after ${tsToIso(tally.lastTs || fromTs)}: more than one look reads; the next look goes on from there`);

    const hour = new Date(Math.floor(untilMs / 3_600_000) * 3_600_000).toISOString();
    const save = (): void => opts.memory?.set(pool, tally);
    const pre = sumOf(Object.values(tally.minutes));
    if (pre.n < o.minSwaps || tally.reported === hour) {
      save();
      return [];
    }

    // 2. The balances the volume is measured against: what the pool account holds now.
    const rels = await mirror.accountTokens(pool, 0);
    const balance: [bigint, bigint] = [balanceOf(rels, ordered[0]), balanceOf(rels, ordered[1])];
    if (!crosses(pre, balance, o)) {
      save();
      return [];
    }

    // 3. The whole hour once more, with who paid for each swap, leaving out the agent's own.
    const [logs, txs] = await Promise.all([mirror.logs(pool, startTs, untilTs, o.maxPages, POOL_EVENTS.swap), mirror.transactionsForAccount(pool, startTs, untilTs, o.maxPages)]);
    const payerOf = new Map<string, string>();
    for (const tx of txs.rows) {
      const root = tx.parent_consensus_timestamp ?? tx.consensus_timestamp;
      if (!payerOf.has(root)) payerOf.set(root, tx.transaction_id.split('-')[0]!);
    }
    const exact: Sums = { n: 0, g: [0n, 0n], s: [0n, 0n] };
    const byPayer = new Map<string, number>();
    let unknown = 0;
    for (const log of swapsOnly(logs.rows)) {
      const payer = payerOf.get(log.timestamp);
      if (payer && own.has(payer)) continue;
      const a0 = dataInt(log.data, 0);
      const a1 = dataInt(log.data, 1);
      exact.n += 1;
      exact.g = [exact.g[0] + abs(a0), exact.g[1] + abs(a1)];
      exact.s = [exact.s[0] + a0, exact.s[1] + a1];
      if (payer) byPayer.set(payer, (byPayer.get(payer) ?? 0) + 1);
      else unknown += 1;
    }
    if (logs.truncated) unread?.(`the hour of swaps of pool ${pool}: more than one read holds; what was read is reported`);
    if (!crosses(exact, balance, o)) {
      save();
      return [];
    }

    tally.reported = hour;
    save();
    const m = measure(exact, balance);
    const ranked = [...byPayer.entries()].sort((a, b) => b[1] - a[1]);
    const top = ranked[0];
    const minutes = Math.round(o.lookbackMs / 60_000);
    const accounts =
      byPayer.size === 0
        ? 'by accounts that could not be read'
        : `paid for by ${byPayer.size} account${byPayer.size === 1 ? '' : 's'}${byPayer.size > 1 && top ? ` (the busiest, ${top[0]}, paid for ${top[1]})` : ''}${unknown ? `, and ${unknown} whose payer was not read` : ''}`;
    const summary =
      `In the ${minutes} minutes to ${untilIso}, ${poolWords(holders[0]!)} took ${exact.n} swaps, ${accounts}. ` +
      `Their gross volume came to ${times(m.turnover[0])} times the pool's balance of ${ordered[0]} and ${times(m.turnover[1])} times its balance of ${ordered[1]}, ` +
      `and ${pct(m.cancelOut)} of it went back the other way: the net change over that time was ${exact.s[0]} of ${ordered[0]} and ${exact.s[1]} of ${ordered[1]} (smallest units, as the pool saw it). ` +
      `For scale, the busiest mainnet pool (0.0.3964804) peaked at 0.35 times its balance in an hour on 4-5 Dec 2026, with 80-84% going back (arbitrage). ` +
      `Swaps paid for by the agent's own account are left out. The account counted for a swap is the one that paid for its transaction.`;
    const evidence: Evidence[] = [
      { what: `The pool's Swap events in that time on the mirror node`, url: `${mirror.base}/contracts/${pool}/results/logs?topic0=${POOL_EVENTS.swap}&timestamp=gte:${startTs}&timestamp=lte:${untilTs}&order=asc&limit=100`, at: untilIso },
      { what: `What the pool account ${pool} holds`, url: mirror.accountTokensUrl(pool), at: untilIso },
      { what: `Pool account ${pool} on the explorer`, url: mirror.accountUrl(pool) },
      ...(top ? [{ what: `The account that paid for the most swaps, ${top[0]}`, url: mirror.accountUrl(top[0]) }] : []),
    ];
    return holders.map((target) => ({
      id: idFor(`${name}:${pool}:${hour}`, target),
      at: tsToIso(tally.lastTs || untilTs),
      watcher: name,
      venueId: target.venue.id,
      severity: 'unusual' as const,
      summary: target === holders[0] ? summary : summary.replace(poolWords(holders[0]!), poolWords(target)),
      evidence,
    }));
  }

  return {
    name,
    async poll(w: WatchWindow, unread?: (what: string) => void): Promise<Signal[]> {
      const out: Signal[] = [];
      for (const holders of pools.values()) out.push(...(await check(holders, w.until, unread)));
      return out;
    },
  };
}
