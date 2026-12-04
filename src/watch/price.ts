// Watches each venue's price from one look to the next. A pool has the range rule, but that rule only
// speaks once the price has left the position's range, and a held token has none; a sharp move between
// two rounds is worth the model's eye before then.
//
// The price is the one the venue read already gives each round, so this watcher reads nothing itself:
//   - a pool: its own price, token1 per token0, from sqrtPriceX96 (the price the range rule uses);
//   - a held token: its dollar price through the pool it trades through. For a token paired with HBAR
//     that price also moves with HBAR's own dollar price.
// The agent's own swaps move prices too, and on a thin pool by more than the thresholds. A venue whose
// price a move of the agent's own may have set since the last look is left out of that round, and its
// baseline moves on. A pool's price is set by that pool; a held token's dollar price by the pool it trades
// through and, where that pool pairs it with HBAR, by the network's USDC/HBAR pool that prices HBAR.
import { LIMITS, NETWORKS } from '../config.js';
import type { Signal, VenueRef, VenueState } from '../types.js';
import { ownMoveSince, type OwnMove } from './liquidity.js';
import type { Mirror } from './mirror.js';
import type { Watcher, WatchWindow } from './watcher.js';

/** What the round read of one venue. */
export interface PriceLook {
  venue: VenueRef;
  state: VenueState;
}

/** The last look at a venue's price. */
export interface PriceSeen {
  at: string;
  sqrtPriceX96?: bigint; // a pool's own price
  priceUsd: Record<string, number>; // the dollar price of each token, as the venue read gave it
}

export interface PriceMemory {
  get(venueId: string): PriceSeen | undefined;
  set(venueId: string, seen: PriceSeen): void;
}

export interface PriceOptions {
  memory?: PriceMemory;
  unusualPct?: number;
  alarmPct?: number;
  ownMoves?: OwnMove[];
  overlapMs?: number; // how far before the last look a move of the agent's own still counts
}

const fmt = (n: number): string => (Number.isFinite(n) ? Number(n.toPrecision(6)).toString() : String(n));
// token0 is the lower address; for Hedera tokens that is the lower entity number.
const ordered = (pair: string[]): string[] => [...pair].sort((a, b) => Number(a.split('.')[2]) - Number(b.split('.')[2]));

/** The change from `before` to `now` in hundredths of a percent, or undefined when the two cannot be compared. */
function changeBps(venue: VenueRef, before: PriceSeen, now: PriceSeen): bigint | undefined {
  if (before.sqrtPriceX96 !== undefined && now.sqrtPriceX96 !== undefined) {
    const p0 = before.sqrtPriceX96 * before.sqrtPriceX96;
    const p1 = now.sqrtPriceX96 * now.sqrtPriceX96;
    return p0 > 0n ? ((p1 - p0) * 10_000n) / p0 : undefined;
  }
  const token = venue.tokens[0]!;
  const a = before.priceUsd[token];
  const b = now.priceUsd[token];
  if (a === undefined || b === undefined || !(a > 0) || !Number.isFinite(b)) return undefined;
  // Rounded, not cut: a float such as (0.105 - 0.1) / 0.1 lands a hair under 5% and must not fall below the line.
  return BigInt(Math.round(((b - a) / a) * 10_000));
}

/** The pool accounts whose state sets a venue's price, as the venue read works it out. */
function pricedBy(venue: VenueRef): string[] {
  if (venue.kind === 'saucerswap-v2-pool') return venue.contract ? [venue.contract] : [];
  const trading = venue.tradingPool;
  if (!trading) return [];
  const cfg = NETWORKS[venue.network];
  return trading.tokens.includes(cfg.tokens.whbar) ? [trading.contract, cfg.saucer.pool] : [trading.contract];
}

export function priceWatcher(mirror: Mirror, looks: PriceLook[], opts: PriceOptions = {}): Watcher {
  const name = 'price-move';
  const store = new Map<string, PriceSeen>();
  const memory: PriceMemory = opts.memory ?? { get: (v) => store.get(v), set: (v, s) => void store.set(v, s) };
  const unusualBps = BigInt(Math.round((opts.unusualPct ?? LIMITS.priceMoveUnusualPct) * 100));
  const alarmBps = BigInt(Math.round((opts.alarmPct ?? LIMITS.priceMoveAlarmPct) * 100));
  const overlapMs = opts.overlapMs ?? 60_000;

  return {
    name,
    async poll(w: WatchWindow): Promise<Signal[]> {
      const out: Signal[] = [];
      for (const { venue, state } of looks) {
        const isPool = venue.kind === 'saucerswap-v2-pool';
        if (isPool ? !state.pool : state.priceUsd[venue.tokens[0]!] === undefined) continue;
        const now: PriceSeen = { at: w.until, ...(isPool && state.pool ? { sqrtPriceX96: state.pool.sqrtPriceX96 } : {}), priceUsd: { ...state.priceUsd } };
        const before = memory.get(venue.id);
        memory.set(venue.id, now);
        if (!before) continue;
        if (ownMoveSince(opts.ownMoves ?? [], [venue.id], before.at, overlapMs, pricedBy(venue))) continue;
        const bps = changeBps(venue, before, now);
        if (bps === undefined) continue;
        const size = bps < 0n ? -bps : bps;
        if (size < unusualBps) continue;
        const severity: Signal['severity'] = size >= alarmBps ? 'alarm' : 'unusual';
        const dir = bps < 0n ? 'fell' : 'rose';
        const pct = `${Number(size) / 100}%`;
        let what: string;
        if (isPool) {
          const [t0, t1] = ordered(venue.tokens);
          const dollars = venue.tokens.map((t) => `${t} $${fmt(before.priceUsd[t] ?? NaN)} -> $${fmt(now.priceUsd[t] ?? NaN)}`).join(', ');
          what = `The price of ${venue.name} (the pool's own price, ${t1} per ${t0}) ${dir} ${pct} between two looks (since the look at ${before.at}): sqrtPriceX96 ${before.sqrtPriceX96} -> ${now.sqrtPriceX96}; in dollars ${dollars}.`;
        } else {
          const token = venue.tokens[0]!;
          what =
            `The dollar price of token ${token} (${venue.name}) ${dir} ${pct} between two looks (since the look at ${before.at}): $${fmt(before.priceUsd[token]!)} -> $${fmt(now.priceUsd[token]!)}, ` +
            `through the pool it trades through${venue.tradingPool ? ` (${venue.tradingPool.contract})` : ''}; where that pool pairs it with HBAR, HBAR's own move is part of it.`;
        }
        out.push({
          id: `${name}:${venue.id}:${before.at}:${w.until}`,
          at: w.until,
          watcher: name,
          venueId: venue.id,
          severity,
          summary: what,
          evidence: [isPool ? { what: `Pool contract ${venue.contract} on the explorer`, url: mirror.contractUrl(venue.contract!) } : { what: `Token ${venue.tokens[0]} on the explorer`, url: mirror.tokenUrl(venue.tokens[0]!) }],
        });
      }
      return out;
    },
  };
}

