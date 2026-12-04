// Watches how much a pool holds, from one look to the next. An ordinary withdrawal by a liquidity
// provider emits Collect, so the reserves watcher counts it as explained; a provider pulling the
// pool out from under its holders shows only as the pool holding much less than it did.
//
// Each look reads the pool account's balance of its two tokens, the pool's price (slot0) and its
// liquidity in range. The two looks are compared by what each holds, valued at one price: the
// geometric mean of the two looks' prices. At that price a swap along the pool's curve leaves the
// figure where it was (for liquidity that stays in range it is exact, and close otherwise), so a
// trade, even a large one that moves the price far, does not read as a fall; a withdrawal or a
// drain takes the figure down. Liquidity in range alone would not do: it changes whenever the price
// crosses into a range where fewer positions sit.
//
// The agent's own entries and exits move the same reserves. A pool where a move of the agent's own
// landed after the last look is left out of that round, and its baseline moves on. A move is matched
// to the pool by its venue, or by the pool account it went through: buying a held token moves the
// pool it trades through.
import { id as keccak } from 'ethers';
import { LIMITS } from '../config.js';
import type { Signal } from '../types.js';
import { toBig } from './http.js';
import type { Mirror } from './mirror.js';
import { poolPairOf, poolWords, type Watcher, type WatchTarget, type WatchWindow } from './watcher.js';

/** One look at a pool. Amounts are in each token's smallest unit. */
export interface PoolLook {
  at: string;
  reserve0: bigint;
  reserve1: bigint;
  liquidity: bigint;
  sqrtPriceX96: bigint;
}

export interface PoolLookMemory {
  get(poolAccount: string): PoolLook | undefined;
  set(poolAccount: string, look: PoolLook): void;
}

/** A move of the agent's own: the venue it touched and when it reached consensus (or was sent). */
export interface OwnMove {
  venueId: string;
  at: string;
  pool?: string; // the pool account the move went through, where it is known
}

export interface LiquidityOptions {
  memory?: PoolLookMemory;
  unusualPct?: number; // a fall this large between two looks is worth a look
  alarmPct?: number; // a fall this large between two looks is an alarm
  ownMoves?: OwnMove[];
  /**
   * How far before the last look a move of the agent's own still counts. The mirror node shows a
   * record some seconds after consensus, so a move just before the last look may not have been in it.
   */
  overlapMs?: number;
}

const SLOT0 = keccak('slot0()').slice(0, 10);
const LIQUIDITY = keccak('liquidity()').slice(0, 10);
const Q192 = 1n << 192n;
const word = (result: string, index: number): bigint => BigInt(`0x${result.slice(2 + index * 64, 2 + (index + 1) * 64) || '0'}`);
// token0 is the lower address; for Hedera tokens that is the lower entity number.
const ordered = (pair: string[]): [string, string] => [...pair].sort((a, b) => Number(a.split('.')[2]) - Number(b.split('.')[2])) as [string, string];

/**
 * What a look holds, in the smallest unit of token1, valued at the price whose square root is
 * sqrtA * sqrtB / 2^192 (both in the pool's X96 form): pass the two looks' prices for their geometric mean.
 */
export function valueAt(look: Pick<PoolLook, 'reserve0' | 'reserve1'>, sqrtA: bigint, sqrtB: bigint): bigint {
  return (look.reserve0 * sqrtA * sqrtB) / Q192 + look.reserve1;
}

/**
 * Whether a move of the agent's own may sit between a look at `sinceIso` and now: one on any of `venueIds`,
 * or one that went through any of the pool accounts `pools`.
 */
export function ownMoveSince(moves: readonly OwnMove[], venueIds: readonly string[], sinceIso: string, overlapMs: number, pools: readonly string[] = []): OwnMove | undefined {
  const from = Date.parse(sinceIso) - overlapMs;
  return moves.find((m) => (venueIds.includes(m.venueId) || (m.pool !== undefined && pools.includes(m.pool))) && Date.parse(m.at) > from);
}

export function liquidityWatcher(mirror: Mirror, targets: WatchTarget[], opts: LiquidityOptions = {}): Watcher {
  const name = 'pool-liquidity';
  const store = new Map<string, PoolLook>();
  const memory: PoolLookMemory = opts.memory ?? { get: (p) => store.get(p), set: (p, l) => void store.set(p, l) };
  const unusualBps = BigInt(Math.round((opts.unusualPct ?? LIMITS.liquidityFallUnusualPct) * 100));
  const alarmBps = BigInt(Math.round((opts.alarmPct ?? LIMITS.liquidityFallAlarmPct) * 100));
  const overlapMs = opts.overlapMs ?? 60_000;
  const pools = new Map<string, WatchTarget[]>();
  for (const t of targets) if (poolPairOf(t)) pools.set(t.poolAccount!, [...(pools.get(t.poolAccount!) ?? []), t]);

  async function look(pool: string, pair: string[], at: string): Promise<PoolLook> {
    const [t0, t1] = ordered(pair);
    // Read fresh every time (no cache): the comparison is only as good as the two looks.
    const r0 = await mirror.accountToken(pool, t0, 0);
    const r1 = await mirror.accountToken(pool, t1, 0);
    const slot0 = await mirror.call(pool, SLOT0, 0);
    const liq = await mirror.call(pool, LIQUIDITY, 0);
    if (!slot0 || slot0.length < 2 + 64 || !liq) throw new Error(`pool ${pool} did not answer slot0() or liquidity()`);
    if (!r0 || !r1) throw new Error(`pool account ${pool} has no relationship with ${!r0 ? t0 : t1}`);
    return { at, reserve0: toBig(r0.balance), reserve1: toBig(r1.balance), liquidity: word(liq, 0), sqrtPriceX96: word(slot0, 0) };
  }

  return {
    name,
    async poll(w: WatchWindow, unread?: (what: string) => void): Promise<Signal[]> {
      const out: Signal[] = [];
      const seen = new Map<string, PoolLook>();
      for (const [pool, holders] of pools) {
        const pair = poolPairOf(holders[0]!)!;
        let now: PoolLook;
        try {
          now = await look(pool, pair, w.until);
        } catch (err) {
          // One pool that cannot be read does not hold up the others; its baseline stays where it was.
          if (!unread) throw err;
          unread(`pool ${pool}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
        seen.set(pool, now);
        const before = memory.get(pool);
        if (!before) continue;
        if (ownMoveSince(opts.ownMoves ?? [], holders.map((t) => t.venue.id), before.at, overlapMs, [pool])) continue;
        const was = valueAt(before, before.sqrtPriceX96, now.sqrtPriceX96);
        const is = valueAt(now, before.sqrtPriceX96, now.sqrtPriceX96);
        if (was <= 0n || is >= was) continue;
        const fallBps = ((was - is) * 10_000n) / was;
        if (fallBps < unusualBps) continue;
        const severity: Signal['severity'] = fallBps >= alarmBps ? 'alarm' : 'unusual';
        const [t0, t1] = ordered(pair);
        for (const target of holders) {
          out.push({
            id: `${name}:${pool}:${before.at}:${w.until}:${target.venue.id}`,
            at: w.until,
            watcher: name,
            venueId: target.venue.id,
            severity,
            summary:
              `What ${poolWords(target)} holds fell ${Number(fallBps) / 100}% between two looks (since the look at ${before.at}), both valued at one price between the two looks' prices, so a swap alone would not show: ` +
              `token ${t0} ${before.reserve0} -> ${now.reserve0}, token ${t1} ${before.reserve1} -> ${now.reserve1} (smallest units); liquidity in range ${before.liquidity} -> ${now.liquidity}. ` +
              `What is left for holders to leave through is smaller.`,
            evidence: [
              { what: `Pool account ${pool}'s token balances on the mirror node`, url: mirror.accountTokensUrl(pool), at: w.until },
              { what: `Pool contract ${pool} on the explorer`, url: mirror.contractUrl(pool) },
            ],
          });
        }
      }
      // The baselines move only for pools read in full, after the whole poll, as the supply watcher's do.
      for (const [pool, l] of seen) memory.set(pool, l);
      return out;
    },
  };
}
