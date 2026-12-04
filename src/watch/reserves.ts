// Watches a pool's reserves for tokens that leave with nothing behind them.
//
// In a Uniswap-V3-style pool tokens only leave on a swap, a fee or liquidity collection, a
// protocol-fee collection or a flash loan, and each of those emits an event with the amounts.
// The mirror node shows every token transfer out of the pool account (as child records of the
// call that caused it) and every event the pool emitted. A transfer out that no event of the
// same call accounts for is exactly the pattern of an allowance or precompile drain.
import type { Signal } from '../types.js';
import { dataInt, dataWord, POOL_EVENTS } from './events.js';
import { toBig } from './http.js';
import { cmpTs, isoToTs, tsToIso, type Mirror, type MirrorLog } from './mirror.js';
import { poolPairOf, poolWords, type Watcher, type WatchTarget, type WatchWindow } from './watcher.js';

/** What a pool's events say left it, as [token0, token1] amounts, for one event. */
export function paidOut(log: MirrorLog): [bigint, bigint] {
  const topic = log.topics[0];
  const neg = (v: bigint): bigint => (v < 0n ? -v : 0n);
  switch (topic) {
    case POOL_EVENTS.swap: // amount0, amount1 signed: negative means the pool paid
      return [neg(dataInt(log.data, 0)), neg(dataInt(log.data, 1))];
    case POOL_EVENTS.collect: // recipient, amount0, amount1
      return [dataWord(log.data, 1), dataWord(log.data, 2)];
    case POOL_EVENTS.collectProtocol: // amount0, amount1
    case POOL_EVENTS.flash: // amount0, amount1 lent out (paid0 and paid1 follow)
      return [dataWord(log.data, 0), dataWord(log.data, 1)];
    default:
      return [0n, 0n];
  }
}

export interface ReservesOptions {
  maxPages?: number; // 100 records a page; a busy pool does a few thousand records a day
  toleranceBps?: number; // how far a transfer may exceed its events before it is reported (default 10 = 0.1%)
}

export function reservesWatcher(mirror: Mirror, targets: WatchTarget[], opts: ReservesOptions = {}): Watcher {
  const name = 'pool-reserves';
  const maxPages = opts.maxPages ?? 10;
  const tolerance = BigInt(opts.toleranceBps ?? 10);
  // One read per pool account, told to every venue that depends on it: a pool venue and a held token that
  // trades through the same pool share the read.
  const pools = new Map<string, WatchTarget[]>();
  for (const t of targets) if (poolPairOf(t)) pools.set(t.poolAccount!, [...(pools.get(t.poolAccount!) ?? []), t]);

  async function check(holders: WatchTarget[], since: string, until: string): Promise<Signal[]> {
    const pool = holders[0]!.poolAccount!;
    // token0 is the lower address; for Hedera tokens that is the lower entity number.
    const ordered = [...poolPairOf(holders[0]!)!].sort((a, b) => Number(a.split('.')[2]) - Number(b.split('.')[2]));
    // A pool venue's own ids stay as they were; a venue that only trades through the pool adds its id.
    const idFor = (base: string, target: WatchTarget): string => (target.venue.kind === 'saucerswap-v2-pool' && target.venue.contract === pool ? base : `${base}:${target.venue.id}`);
    const txs = await mirror.transactionsForAccount(pool, since, until, maxPages);
    const out: Signal[] = [];

    // Everything that left the pool account, grouped by the top-level call that caused it.
    const left = new Map<string, Map<string, bigint>>();
    for (const tx of txs.rows) {
      if (tx.result !== 'SUCCESS') continue;
      const root = tx.parent_consensus_timestamp ?? tx.consensus_timestamp;
      for (const tt of tx.token_transfers ?? []) {
        if (tt.account !== pool || !ordered.includes(tt.token_id)) continue;
        const amount = toBig(tt.amount);
        if (amount >= 0n) continue;
        const perToken = left.get(root) ?? new Map<string, bigint>();
        perToken.set(tt.token_id, (perToken.get(tt.token_id) ?? 0n) - amount);
        left.set(root, perToken);
      }
    }
    const roots = [...left.keys()].sort(cmpTs);
    const logs = roots.length ? await mirror.logs(pool, roots[0]!, roots[roots.length - 1]!, maxPages) : { rows: [], truncated: false };
    const explained = new Map<string, { paid: [bigint, bigint]; events: number }>();
    for (const log of logs.rows) {
      const paid = paidOut(log);
      const e = explained.get(log.timestamp) ?? { paid: [0n, 0n] as [bigint, bigint], events: 0 };
      e.paid = [e.paid[0] + paid[0], e.paid[1] + paid[1]];
      if (paid[0] > 0n || paid[1] > 0n) e.events += 1;
      explained.set(log.timestamp, e);
    }
    // If the log pages ran out, calls after the last log read cannot be judged this time.
    const lastLog = logs.rows[logs.rows.length - 1]?.timestamp;
    const judged = logs.truncated && lastLog ? roots.filter((r) => cmpTs(r, lastLog) < 0) : roots;

    for (const root of judged) {
      const e = explained.get(root) ?? { paid: [0n, 0n] as [bigint, bigint], events: 0 };
      for (const [tokenId, amount] of left.get(root)!) {
        const backed = e.paid[ordered.indexOf(tokenId)]!;
        if (amount <= backed) continue;
        const unexplained = amount - backed;
        if (unexplained * 10_000n <= amount * tolerance) continue;
        // Judged per token: an event that paid out only the other token is nothing behind this one.
        const nothing = backed === 0n;
        for (const target of holders) {
          out.push({
            id: idFor(`${name}:${pool}:${root}:${tokenId}`, target),
            at: tsToIso(root),
            watcher: name,
            venueId: target.venue.id,
            severity: nothing ? 'alarm' : 'unusual',
            summary: nothing
              ? `${amount} of token ${tokenId} (smallest unit) left ${poolWords(target)} in a transaction where no swap, collect or flash event of the pool accounts for any of that token: the reserves fell with nothing behind them.`
              : `${amount} of token ${tokenId} (smallest unit) left ${poolWords(target)}, but the pool's own events in that transaction account for only ${backed}.`,
            evidence: [
              mirror.txEvidence(`The transaction that moved the tokens out of ${pool}`, root),
              { what: `The pool's event logs at that moment`, url: `${mirror.base}/contracts/${pool}/results/logs?timestamp=${root}`, at: tsToIso(root) },
            ],
          });
        }
      }
    }

    const lastTx = txs.rows[txs.rows.length - 1];
    if ((txs.truncated && lastTx) || (logs.truncated && lastLog)) {
      const upTo = logs.truncated && lastLog ? lastLog : lastTx!.consensus_timestamp;
      for (const target of holders) {
        out.push({
          id: idFor(`${name}:unread:${pool}:${upTo}`, target),
          at: tsToIso(upTo),
          watcher: name,
          venueId: target.venue.id,
          severity: 'unusual',
          summary: `The pool ${pool} had more records in this window than one poll reads; movements after ${tsToIso(upTo)} were not checked this time.`,
          evidence: [{ what: `Pool account ${pool} on the explorer`, url: mirror.accountUrl(pool) }],
        });
      }
    }
    return out;
  }

  return {
    name,
    async poll(w: WatchWindow): Promise<Signal[]> {
      const since = isoToTs(w.since);
      const until = isoToTs(w.until);
      const out: Signal[] = [];
      for (const holders of pools.values()) out.push(...(await check(holders, since, until)));
      return out;
    },
  };
}
