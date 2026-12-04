// What every watcher has in common. A watcher reads public records for a time window and
// reports signals; it never decides and never signs. Signal ids are built from the record
// itself (a consensus timestamp, a status-page update id, a feed item id), so polling the same
// window twice, or two overlapping windows, yields the same ids and nothing is counted twice.
import type { Signal, VenueRef } from '../types.js';

export interface WatchWindow {
  since: string; // ISO; records at or before this time are left out
  until: string; // ISO; records after this time are left out
}

export interface Watcher {
  name: string;
  /**
   * Reads one window. A watcher that reads several sources and could not reach one of them still
   * returns what the others showed, and names the unread one through `unread`, so a partial read
   * is never taken for a quiet one.
   */
  poll(window: WatchWindow, unread?: (what: string) => void): Promise<Signal[]>;
}

/** What the on-chain watchers follow for one venue. */
export interface WatchTarget {
  venue: VenueRef;
  // The pool contract, which is also the account that holds its reserves: the venue's own pool, or for a
  // held token the pool it trades through.
  poolAccount?: string;
  poolTokens?: string[]; // that pool's two tokens, where they are not the venue's own (a held token's pool)
  tokens: string[];
  contracts: string[]; // contracts whose change would matter: the pool's own, and any that hold a token key
}

export function targetFor(venue: VenueRef, keyHolderContracts: string[] = []): WatchTarget {
  const trading = venue.kind === 'token-holding' ? venue.tradingPool : undefined;
  const pool = venue.kind === 'saucerswap-v2-pool' ? venue.contract : trading?.contract;
  return {
    venue,
    ...(pool ? { poolAccount: pool } : {}),
    ...(trading ? { poolTokens: [...trading.tokens] } : {}),
    tokens: [...venue.tokens],
    contracts: [...new Set([...(pool ? [pool] : []), ...keyHolderContracts])],
  };
}

/** The two tokens of the pool a target watches, or undefined when it watches no pool. */
export function poolPairOf(t: WatchTarget): string[] | undefined {
  if (!t.poolAccount) return undefined;
  const pair = t.poolTokens ?? t.tokens;
  return pair.length === 2 ? pair : undefined;
}

/** How a signal names a target's pool account: the venue's own pool, or the pool a held token trades through. */
export function poolWords(t: WatchTarget): string {
  return t.venue.kind === 'token-holding' ? `the pool account ${t.poolAccount} that ${t.venue.name} trades through` : `the pool account ${t.poolAccount} of ${t.venue.name}`;
}

/**
 * The window for the next poll. The mirror node shows a record 5 to 10 seconds after consensus,
 * so a window that starts exactly where the last one ended can miss a record that landed in
 * between. Each window therefore reaches back over the end of the one before; ids are built from
 * the record, so `SeenSignals` drops what was already reported.
 */
export function nextWindow(lastUntil: string | undefined, nowMs: number, opts: { overlapMs?: number; firstLookbackMs?: number } = {}): WatchWindow {
  const overlap = opts.overlapMs ?? 60_000;
  const since = lastUntil === undefined ? nowMs - (opts.firstLookbackMs ?? 10 * 60_000) : Date.parse(lastUntil) - overlap;
  return { since: new Date(since).toISOString(), until: new Date(nowMs).toISOString() };
}

/** Remembers which signal ids were already handed on. */
export class SeenSignals {
  private readonly seen = new Set<string>();
  /** Returns only the signals not seen before, and remembers them. */
  fresh(signals: Signal[]): Signal[] {
    const out: Signal[] = [];
    for (const s of signals) {
      if (this.seen.has(s.id)) continue;
      this.seen.add(s.id);
      out.push(s);
    }
    return out;
  }
  get size(): number {
    return this.seen.size;
  }
}

export interface WatchRun {
  signals: Signal[];
  // A watcher that could not read, wholly or in part, is reported and never silently dropped.
  // A partial read keeps its signals and is listed here with an error that starts "partly unread".
  failed: { watcher: string; error: string }[];
}

/** Polls every watcher for one window. One watcher failing does not stop the others. */
export async function runWatchers(watchers: Watcher[], window: WatchWindow, seen?: SeenSignals): Promise<WatchRun> {
  const unread: string[][] = watchers.map(() => []);
  const results = await Promise.allSettled(watchers.map((w, i) => w.poll(window, (what) => void unread[i]!.push(what))));
  const signals: Signal[] = [];
  const failed: WatchRun['failed'] = [];
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      failed.push({ watcher: watchers[i]!.name, error: (r.reason as Error)?.message ?? String(r.reason) });
      return;
    }
    signals.push(...r.value);
    if (unread[i]!.length) failed.push({ watcher: watchers[i]!.name, error: `partly unread: ${unread[i]!.join('; ')}` });
  });
  signals.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id));
  return { signals: seen ? seen.fresh(signals) : signals, failed };
}
