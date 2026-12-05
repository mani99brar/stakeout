// The history stand-in for HTTP. It answers each read the agent's own code makes as the record stood at
// the simulation's clock, from the files scripts/sim-fetch.ts pinned. It never touches the network, and
// it refuses what it has no pinned answer for: a refused read is counted, and the code's own rule for an
// unread source applies. No answer is ever later than the clock.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NETWORKS } from '../../src/config.js';

export interface Row {
  url: string;
  at: number;
  status: number;
  text: string;
  body?: string;
}

const cfg = NETWORKS.mainnet;
const MIRROR = `${cfg.mirror}/api/v1`;
export const POOLS = [cfg.saucer.pool, cfg.saucer.stablePool!];
export const USDT0 = '0.0.10282787';
export const TOKENS = [cfg.tokens.usdc, cfg.tokens.whbar, USDT0];
const SEL = { slot0: '0x3850c7bd', liquidity: '0x1a686502', fg0: '0xf3058399', fg1: '0x46141319' };

const readRows = (file: string): Row[] =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Row);

const longZero = (id: string): string => `0x${BigInt(id.split('.')[2]!).toString(16).padStart(40, '0')}`;
const word = (v: bigint): string => (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, '0');

/** The last entry at or before t, or undefined. Entries are sorted by `at`. */
function asOf<T extends { at: number }>(rows: T[] | undefined, t: number): T | undefined {
  if (!rows) return undefined;
  let lo = 0;
  let hi = rows.length - 1;
  let best: T | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid]!.at <= t) {
      best = rows[mid];
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return best;
}

interface SlotPoint {
  at: number; // the moment asked for
  value: bigint;
  timestamp: string; // when the slot was last written, as the mirror node says
}

export class History {
  readonly slots = new Map<string, SlotPoint[]>(); // `${pool}|${slot}`
  readonly balances = new Map<string, { at: number; tokens: Map<string, string> }[]>(); // raw integer text
  readonly tokenRecords = new Map<string, { at: number; text: string }[]>();
  readonly rates: { at: number; cents: number; hbars: number; text: string }[] = [];
  readonly poolDay = new Map<number, { timestampSeconds: number; text: string }[]>(); // SaucerSwap pool id
  readonly tokenDay = new Map<string, { timestampSeconds: number; text: string }[]>();
  readonly tokenHour = new Map<string, { at: number; closeUsd: number }[]>(); // `at` = the hour's end
  readonly held = new Map<string, Row>(); // key: url, or url + POST {to,data}
  readonly slot0Rest = new Map<string, string>(); // pool -> words 2.. of slot0() at the period's start
  tvl: { date: number; tvl: number }[] = [];
  readonly watch = new Map<string, WatchRow[]>();
  /** The stretch of time each list was read over: a question outside it has no pinned answer. */
  readonly watchCover = new Map<string, { from: string; fromStrict: boolean; to: string }>();
  watchPinned = false;
  /** Every URL refused, by its shape, with a count. */
  readonly refused = new Map<string, number>();
  /** Held answers given out, by what they are. */
  readonly heldUsed = new Set<string>();

  constructor(readonly dir: string) {
    for (const r of readRows(join(dir, 'slots.jsonl'))) {
      const m = /contracts\/(0\.0\.\d+)\/state\?slot=(0x[0-9a-f]+)/.exec(r.url)!;
      const key = `${m[1]}|${m[2]}`;
      const state = (JSON.parse(r.text) as { state?: { value: string; timestamp: string }[] }).state?.[0];
      if (!state) continue; // not written yet at that moment
      const list = this.slots.get(key) ?? [];
      list.push({ at: r.at, value: BigInt(state.value), timestamp: state.timestamp });
      this.slots.set(key, list);
    }
    for (const list of this.slots.values()) list.sort((a, b) => a.at - b.at);

    for (const r of readRows(join(dir, 'balances.jsonl'))) {
      const account = /account\.id=(0\.0\.\d+)/.exec(r.url)![1]!;
      // Balances near 2^53 must stay exact: read the integers from the text itself.
      const tokens = new Map<string, string>();
      for (const m of r.text.matchAll(/\{"token_id":"(0\.0\.\d+)","balance":(\d+)\}/g)) tokens.set(m[1]!, m[2]!);
      const list = this.balances.get(account) ?? [];
      list.push({ at: r.at, tokens });
      this.balances.set(account, list);
    }
    for (const list of this.balances.values()) list.sort((a, b) => a.at - b.at);

    for (const r of readRows(join(dir, 'tokens.jsonl'))) {
      const id = /tokens\/(0\.0\.\d+)/.exec(r.url)![1]!;
      const list = this.tokenRecords.get(id) ?? [];
      list.push({ at: r.at, text: r.text });
      this.tokenRecords.set(id, list);
    }
    for (const list of this.tokenRecords.values()) list.sort((a, b) => a.at - b.at);

    for (const r of readRows(join(dir, 'rates.jsonl'))) {
      const body = JSON.parse(r.text) as { current_rate: { cent_equivalent: number; hbar_equivalent: number; expiration_time: number } };
      // The rate in force at `at` is the current one of the answer for that moment.
      this.rates.push({ at: r.at, cents: body.current_rate.cent_equivalent, hbars: body.current_rate.hbar_equivalent, text: r.text });
    }
    this.rates.sort((a, b) => a.at - b.at);

    for (const r of readRows(join(dir, 'candles.jsonl'))) {
      const rows = JSON.parse(r.text) as { timestampSeconds: number; closeUsd?: number }[];
      const pool = /conversionRates\/(\d+)\?/.exec(r.url);
      const token = /tokens\/prices\/(0\.0\.\d+)\?/.exec(r.url);
      if (pool) {
        this.poolDay.set(Number(pool[1]), rows.map((x) => ({ timestampSeconds: x.timestampSeconds, text: JSON.stringify(x) })).sort((a, b) => a.timestampSeconds - b.timestampSeconds));
      } else if (token && r.url.includes('interval=DAY')) {
        this.tokenDay.set(token[1]!, rows.map((x) => ({ timestampSeconds: x.timestampSeconds, text: JSON.stringify(x) })).sort((a, b) => a.timestampSeconds - b.timestampSeconds));
      } else if (token) {
        const list = this.tokenHour.get(token[1]!) ?? [];
        for (const x of rows) if (typeof x.closeUsd === 'number' && x.closeUsd > 0) list.push({ at: x.timestampSeconds, closeUsd: x.closeUsd });
        this.tokenHour.set(token[1]!, list);
      }
    }
    for (const [k, list] of this.tokenHour) {
      const seen = new Map(list.map((x) => [x.at, x] as const));
      this.tokenHour.set(k, [...seen.values()].sort((a, b) => a.at - b.at));
    }

    for (const r of readRows(join(dir, 'slot0.jsonl'))) {
      const { to, data } = JSON.parse(r.body!) as { to: string; data: string };
      const pool = POOLS.find((p) => longZero(p) === to.toLowerCase());
      const result = (JSON.parse(r.text) as { result?: string }).result;
      if (pool && data === SEL.slot0 && result) this.slot0Rest.set(pool, result.slice(2 + 64 * 2));
    }

    const extra = existsSync(join(dir, 'held-extra.jsonl')) ? readRows(join(dir, 'held-extra.jsonl')) : [];
    for (const r of [...readRows(join(dir, 'held.jsonl')), ...extra]) {
      let row = r;
      if (r.url === 'https://api.llama.fi/protocols') {
        // Ten megabytes of protocols on every chain; the code only ever matches Hedera addresses and named slugs.
        const all = JSON.parse(r.text) as { chains?: string[] }[];
        row = { ...r, text: JSON.stringify(all.filter((p) => (p.chains ?? []).includes('Hedera'))) };
      }
      this.held.set(heldKey(r.url, r.body), row);
    }
    // The watchers' lists, one per kind: all rows over the period, in the mirror node's own order (by
    // timestamp, then by log index), and the stretch of time each list was read over.
    if (existsSync(join(dir, 'watch.jsonl'))) {
      this.watchPinned = true;
      const seen = new Map<string, Set<string>>();
      for (const r of readRows(join(dir, 'watch.jsonl'))) {
        const u = new URL(r.url);
        const key = watchKey(u);
        if (!key) continue;
        const body = JSON.parse(r.text) as { transactions?: WatchRow[]; logs?: WatchRow[] };
        const list = this.watch.get(key) ?? [];
        const ids = seen.get(key) ?? new Set<string>();
        for (const x of body.transactions ?? body.logs ?? []) {
          const id = `${x.consensus_timestamp ?? x.timestamp}|${x.transaction_id ?? x.index}`;
          if (ids.has(id)) continue;
          ids.add(id);
          list.push(x);
        }
        this.watch.set(key, list);
        seen.set(key, ids);
        // Each day was read whole; a day's first page names its stretch and later pages only narrow it.
        const b = bounds(u.searchParams.getAll('timestamp'));
        if (!b) continue;
        const c = this.watchCover.get(key);
        const earlier = !c || cmpTs(b.lower, c.from) < 0 || (cmpTs(b.lower, c.from) === 0 && !b.lowerStrict);
        const later = !c || cmpTs(b.upper, c.to) > 0;
        this.watchCover.set(key, { from: earlier ? b.lower : c.from, fromStrict: earlier ? b.lowerStrict : c.fromStrict, to: later ? b.upper : c.to });
      }
      for (const list of this.watch.values()) list.sort(byMirrorOrder);
    }
    const llama = readRows(join(dir, 'llama.jsonl'))[0];
    if (llama) {
      this.tvl = (JSON.parse(llama.text) as { tvl: { date: number; totalLiquidityUSD: number }[] }).tvl.map((x) => ({ date: x.date, tvl: x.totalLiquidityUSD }));
    }
  }

  // ----- reads the simulator uses directly -----

  slotAt(pool: string, slot: string, t: number): SlotPoint | undefined {
    return asOf(this.slots.get(`${pool}|${slot}`), t);
  }

  /** The pool's price and tick from slot 0x0, its in-range liquidity from slot 0x4, as of t. */
  poolAt(pool: string, t: number): { sqrtPriceX96: bigint; tick: number; liquidity: bigint } {
    const s0 = this.slotAt(pool, '0x0', t);
    const s4 = this.slotAt(pool, '0x4', t);
    if (!s0 || !s4) throw new Error(`no pinned price or liquidity for ${pool} at ${new Date(t * 1000).toISOString()}`);
    const sqrtPriceX96 = s0.value & ((1n << 160n) - 1n);
    const rawTick = Number((s0.value >> 160n) & 0xffffffn);
    const tick = rawTick >= 0x800000 ? rawTick - 0x1000000 : rawTick;
    return { sqrtPriceX96, tick, liquidity: s4.value };
  }

  /**
   * What a pool account held of each of its two tokens, from the hourly balance snapshot asked for at or before
   * t (the mirror node's snapshot itself is up to about 15 minutes older than the moment asked for).
   */
  poolBalancesAt(pool: string, t: number, tokens: [string, string]): [bigint, bigint] {
    const snap = asOf(this.balances.get(pool), t);
    if (!snap) throw new Error(`no pinned balance for ${pool} at ${new Date(t * 1000).toISOString()}`);
    const of = (id: string): bigint => {
      const v = snap.tokens.get(id);
      if (v === undefined) throw new Error(`the balance pinned for ${pool} at ${new Date(snap.at * 1000).toISOString()} has no ${id}`);
      return BigInt(v);
    };
    return [of(tokens[0]), of(tokens[1])];
  }

  feeGrowthAt(pool: string, t: number): [bigint, bigint] | undefined {
    const a = this.slotAt(pool, '0x1', t);
    const b = this.slotAt(pool, '0x2', t);
    return a && b ? [a.value, b.value] : undefined;
  }

  /** A token's dollar price from the last hourly bar that ended by t. */
  priceAt(token: string, t: number): number | undefined {
    return asOf(this.tokenHour.get(token), t)?.closeUsd;
  }

  rateAt(t: number): { cent_equivalent: number; hbar_equivalent: number } {
    const r = asOf(this.rates, t);
    if (!r) throw new Error(`no pinned exchange rate at ${new Date(t * 1000).toISOString()}`);
    return { cent_equivalent: r.cents, hbar_equivalent: r.hbars };
  }

  // ----- the HTTP stand-in -----

  /** A fetch that answers as of the clock (milliseconds). */
  fetchAt(clock: () => number): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      const body = typeof init?.body === 'string' ? init.body : undefined;
      const answer = this.answer(url, body, Math.floor(clock() / 1000));
      if (answer === undefined) {
        const shape = url.replace(/\d{9,}(\.\d+)?/g, '{t}').replace(/\?.*$/, '?…');
        this.refused.set(shape, (this.refused.get(shape) ?? 0) + 1);
        return new Response(JSON.stringify({ _status: { messages: [{ message: 'not pinned for the simulation' }] } }), { status: 503 });
      }
      return new Response(answer.text, { status: answer.status });
    }) as typeof fetch;
  }

  private held1(url: string, body: string | undefined, what: string): { status: number; text: string } | undefined {
    const r = this.held.get(heldKey(url, body));
    if (!r) return undefined;
    this.heldUsed.add(what);
    return { status: r.status, text: r.text };
  }

  answer(url: string, body: string | undefined, t: number): { status: number; text: string } | undefined {
    const u = new URL(url);
    const host = u.hostname;
    const path = u.pathname;
    const ok = (v: unknown): { status: number; text: string } => ({ status: 200, text: typeof v === 'string' ? v : JSON.stringify(v) });

    if (url.startsWith(MIRROR)) {
      const p = path.replace('/api/v1', '');
      // Contract calls: the pools' own state from their storage at the clock.
      if (p === '/contracts/call' && body) {
        const { to, data } = JSON.parse(body) as { to: string; data: string };
        const pool = POOLS.find((x) => longZero(x) === to.toLowerCase());
        if (pool) {
          if (data === SEL.slot0) {
            const { sqrtPriceX96, tick } = this.poolAt(pool, t);
            const rest = this.slot0Rest.get(pool);
            if (rest === undefined) return undefined;
            return ok({ result: `0x${word(sqrtPriceX96)}${word(BigInt(tick))}${rest}` });
          }
          if (data === SEL.liquidity) return ok({ result: `0x${word(this.poolAt(pool, t).liquidity)}` });
          if (data === SEL.fg0 || data === SEL.fg1) {
            const fg = this.feeGrowthAt(pool, t);
            return fg ? ok({ result: `0x${word(fg[data === SEL.fg0 ? 0 : 1])}` }) : undefined;
          }
        }
        return this.held1(url, body, 'contract calls to key holders and the factory (read on the fetch day)');
      }
      // Storage slots: the pools' counters as of the clock, or at the moment asked for when it is not later.
      const slot = /^\/contracts\/(0\.0\.\d+)\/state$/.exec(p);
      if (slot) {
        const id = slot[1]!;
        const which = u.searchParams.get('slot')!;
        const lte = u.searchParams.get('timestamp')?.replace(/^lte:/, '');
        const at = lte ? Math.floor(Number(lte)) : t;
        if (at > t) return undefined; // no look-ahead
        if (POOLS.includes(id) && ['0x1', '0x2', '0x0', '0x4'].includes(which)) {
          const s = this.slotAt(id, which, at);
          // An hourly counter pinned at a moment before `at` is the newest the file holds; a slot read every
          // round is never older than 5 minutes.
          return ok({ state: s ? [{ contract_id: id, slot: which, value: `0x${word(s.value)}`, timestamp: s.timestamp }] : [], links: { next: null } });
        }
        const held = this.held1(`${MIRROR}/contracts/${id}/state?slot=${which}`, undefined, 'proxy slots (read on the fetch day)');
        if (!held) return undefined;
        // A slot written after the clock did not exist yet in that form.
        const s = (JSON.parse(held.text) as { state: { timestamp: string }[] }).state[0];
        return s && Number(s.timestamp) > t ? undefined : held;
      }
      // A pool account's balance of one token, from the hourly balance snapshots.
      const rel = /^\/accounts\/(0\.0\.\d+)\/tokens$/.exec(p);
      if (rel && POOLS.includes(rel[1]!) && !u.searchParams.has('token.id')) return this.poolTokens(rel[1]!, u, t);
      if (rel && POOLS.includes(rel[1]!) && u.searchParams.get('token.id')) {
        const token = u.searchParams.get('token.id')!;
        const snap = asOf(this.balances.get(rel[1]!), t);
        const held = this.held.get(heldKey(`${MIRROR}/accounts/${rel[1]}/tokens?token.id=${token}&limit=2`, undefined));
        if (!snap || !held) return undefined;
        const amount = snap.tokens.get(token);
        if (amount === undefined) return ok({ tokens: [], links: { next: null } });
        // The freeze and KYC states are held from the fetch day; the token admin watcher reads any change.
        this.heldUsed.add('the pool accounts\' freeze and KYC states (read on the fetch day)');
        return ok(held.text.replace(/"balance":\d+/, `"balance":${amount}`));
      }
      const token = /^\/tokens\/(0\.0\.\d+)$/.exec(p);
      if (token) {
        const lte = u.searchParams.get('timestamp')?.replace(/^lte:/, '');
        const at = lte ? Math.floor(Number(lte)) : t;
        if (at > t) return undefined;
        const rec = asOf(this.tokenRecords.get(token[1]!), at);
        return rec ? ok(rec.text) : undefined;
      }
      if (p === '/network/exchangerate') {
        const r = asOf(this.rates, t);
        return r ? ok(r.text) : undefined;
      }
      if (/^\/contracts\/0\.0\.\d+$/.test(p)) return this.held1(url, undefined, 'contract records: bytecode and admin keys (read on the fetch day)');
      if (/^\/accounts\/0\.0\.\d+$/.test(p)) return this.held1(url, undefined, 'key holder account records (read on the fetch day)');
      // The watchers' windows, a page at a time, as the mirror node pages them.
      const key = watchKey(u);
      if (key && this.watchPinned) return this.list(u, key, t);
      return undefined;
    }

    if (host === 'api.saucerswap.finance') {
      if (path === '/v2/pools/') {
        const held = this.held1(url, undefined, 'SaucerSwap\'s pool list and fee tiers (read on the fetch day)');
        if (!held) return undefined;
        const list = JSON.parse(held.text) as Record<string, unknown>[];
        for (const row of list) {
          const id = row.contractId as string;
          if (!POOLS.includes(id)) continue;
          const s = this.poolAt(id, t);
          const snap = asOf(this.balances.get(id), t);
          const a = (row.tokenA as { id: string }).id;
          const b = (row.tokenB as { id: string }).id;
          Object.assign(row, { sqrtRatioX96: String(s.sqrtPriceX96), tickCurrent: s.tick, liquidity: String(s.liquidity), ...(snap ? { amountA: snap.tokens.get(a) ?? '0', amountB: snap.tokens.get(b) ?? '0' } : {}) });
        }
        return ok(list);
      }
      if (path === '/tokens/') {
        const held = this.held1(url, undefined, 'SaucerSwap\'s token list (read on the fetch day; prices of USDC, HBAR and USDT0 rebuilt hourly)');
        if (!held) return undefined;
        const list = JSON.parse(held.text) as { id: string; priceUsd: number }[];
        for (const row of list) {
          if (!TOKENS.includes(row.id)) continue;
          const price = this.priceAt(row.id, t);
          if (price === undefined) return undefined;
          row.priceUsd = price;
        }
        return ok(list);
      }
      const day = /^\/v2\/pools\/conversionRates\/(\d+)$/.exec(path);
      const tok = /^\/tokens\/prices\/(0\.0\.\d+)$/.exec(path);
      if ((day || tok) && u.searchParams.get('interval') === 'DAY') {
        const rows = day ? this.poolDay.get(Number(day[1])) : this.tokenDay.get(tok![1]!);
        if (!rows) return undefined;
        const from = Number(u.searchParams.get('from'));
        const to = Number(u.searchParams.get('to'));
        // Only bars that had ended by the clock existed then.
        return ok(`[${rows.filter((r) => r.timestampSeconds >= from && r.timestampSeconds <= to && r.timestampSeconds <= t).map((r) => r.text).join(',')}]`);
      }
      return undefined;
    }

    if (host === 'api.llama.fi') {
      if (path === '/hacks') {
        const held = this.held1(url, undefined, 'DefiLlama\'s hacks list (each hack shown only after its date)');
        if (!held) return undefined;
        return ok((JSON.parse(held.text) as { date: number }[]).filter((h) => h.date <= t));
      }
      if (path === '/protocols') {
        const held = this.held1(url, undefined, 'DefiLlama\'s protocol list (read on the fetch day; SaucerSwap V2\'s value and changes rebuilt by day)');
        if (!held) return undefined;
        const list = JSON.parse(held.text) as { slug: string; tvl?: number; change_1d?: number | null; change_7d?: number | null }[];
        const day = (back: number) => [...this.tvl].reverse().find((x) => x.date <= t - back * 86_400);
        const now = day(0);
        for (const p of list) {
          if (p.slug !== 'saucerswap-v2' || !now) continue;
          const d1 = day(1);
          const d7 = day(7);
          p.tvl = now.tvl;
          p.change_1d = d1 ? (now.tvl / d1.tvl - 1) * 100 : null;
          p.change_7d = d7 ? (now.tvl / d7.tvl - 1) * 100 : null;
        }
        return ok(list);
      }
      return undefined;
    }

    if (host === 'coins.llama.fi') {
      // Whether DefiLlama can give a past reference price is to confirm: held, stamped at the clock.
      const held = this.held1(url, undefined, 'DefiLlama\'s outside reference prices (read on the fetch day)');
      if (!held) return undefined;
      const body = JSON.parse(held.text) as { coins: Record<string, { timestamp: number }> };
      for (const c of Object.values(body.coins)) c.timestamp = t;
      return ok(body);
    }

    if (host === 'status.hedera.com') {
      const held = this.held1(url, undefined, 'the Hedera status page (each incident as it stood at the round)');
      if (!held) return undefined;
      const body = JSON.parse(held.text) as Record<string, unknown>;
      for (const key of ['incidents', 'scheduled_maintenances']) {
        const list = body[key] as { created_at: string; resolved_at?: string | null; status?: string; incident_updates?: { created_at: string; status?: string }[] }[] | undefined;
        if (!list) continue;
        body[key] = list
          .filter((i) => Date.parse(i.created_at) / 1000 <= t)
          .map((i) => {
            const updates = (i.incident_updates ?? []).filter((x) => Date.parse(x.created_at) / 1000 <= t);
            const resolved = i.resolved_at && Date.parse(i.resolved_at) / 1000 <= t ? i.resolved_at : null;
            return { ...i, incident_updates: updates, resolved_at: resolved, status: resolved ? i.status : (updates[0]?.status ?? 'investigating') };
          });
      }
      return ok(body);
    }

    return undefined; // news feeds: unread in a replay
  }

  /**
   * One page of a watcher's list, answered as the mirror node answers it (each point checked on mainnet,
   * 5 Dec 2026):
   *  - rows in the node's order: by consensus timestamp and, for logs, then by index;
   *  - `limit` rows at most (25 when not given, never more than 100);
   *  - a next link whenever the page is full, even when nothing follows, in the node's own form: the lower bound
   *    becomes the last row's timestamp, `gt:` for transactions, and for logs `gte:` with `index=gt:<its index>`,
   *    so that the logs of one transaction that a page break splits are all read;
   *  - logs filtered on topic0 to topic3, compared without regard to case;
   *  - the node's own refusals: `index` without a timestamp or without `gte`, and a topic filter without a range
   *    of both bounds, with the bounds reversed, or 7 days or more wide.
   * Any other parameter, operator or order, a list that was not read, or a range outside what was read is refused
   * as not pinned rather than ignored.
   */
  private list(u: URL, key: string, t: number): Answer | undefined {
    const logs = key.startsWith('logs:');
    const allowed = logs ? ['timestamp', 'index', 'order', 'limit', ...TOPICS] : [key.startsWith('type:') ? 'transactiontype' : 'account.id', 'timestamp', 'order', 'limit'];
    const names = [...new Set(u.searchParams.keys())];
    if (names.some((n) => !allowed.includes(n) || (n !== 'timestamp' && u.searchParams.getAll(n).length !== 1))) return undefined;
    const stamps = u.searchParams.getAll('timestamp');
    const ops = stamps.map((s) => /^(gt|gte|lt|lte|eq|ne):/.exec(s)?.[1] ?? 'eq');
    const topics = TOPICS.flatMap((n, i) => (u.searchParams.has(n) ? [[i, u.searchParams.get(n)!] as const] : []));
    const index = u.searchParams.get('index');
    if (index !== null) {
      if (stamps.length === 0) return refuse('index without a timestamp parameter filter');
      if (!ops.some((o) => o === 'gte' || o === 'eq')) return refuse('timestamp must have gte or eq operator');
    }
    if (topics.length > 0) {
      if (stamps.length === 0) return refuse(`${TOPIC_RANGE}: No timestamp range or eq operator provided`);
      const closed = ops.some((o) => o === 'gt' || o === 'gte') && ops.some((o) => o === 'lt' || o === 'lte');
      if (!closed && !ops.includes('eq')) return refuse(`${TOPIC_RANGE}: Timestamp range must have gt (or gte) and lt (or lte), or eq operator`);
    }
    const b = bounds(stamps);
    if (!b) return undefined;
    if (topics.length > 0) {
      const width = nanos(b.upper) + 1n - (nanos(b.lower) + (b.lowerStrict ? 1n : 0n));
      if (width <= 0n || width > SEVEN_DAYS_NS) return refuse(`${TOPIC_RANGE}: Timestamp range by the lower and upper bounds must be positive and within 7d`);
      if (topics.some(([, v]) => !/^0x[0-9a-fA-F]{64}$/.test(v))) return undefined;
    }
    const idx = index === null ? undefined : /^(gt|gte):(\d+)$/.exec(index);
    if (idx === null) return undefined;
    if (u.searchParams.get('order') !== 'asc') return undefined; // the node's default order is newest first
    const limit = parseLimit(u.searchParams.get('limit'));
    if (limit === undefined) return undefined;
    if (Number(b.upper) > t + 1) return undefined; // no look-ahead
    const rows = this.watch.get(key);
    const cover = this.watchCover.get(key);
    if (!rows || !cover) return undefined;
    const lowerIn = cmpTs(b.lower, cover.from) > 0 || (cmpTs(b.lower, cover.from) === 0 && (b.lowerStrict || !cover.fromStrict));
    if (!lowerIn || cmpTs(b.upper, cover.to) > 0) return undefined;

    // The first row past the lower bound (and, on its timestamp, past the index), by bisection: rows are in order.
    const past = (x: WatchRow): boolean => {
      const c = cmpTs(stampOf(x), b.lower);
      if (c !== 0) return c > 0;
      if (b.lowerStrict) return false;
      if (!idx) return true;
      return idx[1] === 'gt' ? x.index! > Number(idx[2]) : x.index! >= Number(idx[2]);
    };
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (past(rows[mid]!)) hi = mid;
      else lo = mid + 1;
    }
    const page: WatchRow[] = [];
    for (let i = lo; i < rows.length && page.length < limit; i++) {
      const x = rows[i]!;
      if (cmpTs(stampOf(x), b.upper) > 0) break;
      if (topics.every(([n, v]) => x.topics?.[n]?.toLowerCase() === v.toLowerCase())) page.push(x);
    }
    const next = page.length === limit ? nextLink(u, page[page.length - 1]!, logs) : null;
    return { status: 200, text: JSON.stringify({ [logs ? 'logs' : 'transactions']: page, links: { next } }) };
  }

  /**
   * A pool account's whole token list (`/accounts/<pool>/tokens` without `token.id`), built like its one-token
   * rows: each held row (read on the fetch day) with the balance of the hourly snapshot, in the node's order by
   * token id. A token in the snapshot with no held row, or a list longer than one page, is not pinned.
   */
  private poolTokens(pool: string, u: URL, t: number): Answer | undefined {
    if ([...u.searchParams.keys()].some((n) => n !== 'limit') || u.searchParams.getAll('limit').length > 1) return undefined;
    const limit = parseLimit(u.searchParams.get('limit'));
    const snap = asOf(this.balances.get(pool), t);
    if (limit === undefined || !snap) return undefined;
    const ids = [...snap.tokens.keys()].sort((a, b) => Number(a.split('.')[2]) - Number(b.split('.')[2]));
    if (ids.length >= limit) return undefined;
    const rows: string[] = [];
    for (const id of ids) {
      const held = this.held.get(heldKey(`${MIRROR}/accounts/${pool}/tokens?token.id=${id}&limit=2`, undefined));
      const one = held ? /^\{"tokens":\[(\{[^[\]]*\})\],"links":\{"next":null\}\}$/.exec(held.text) : null;
      if (!one) return undefined;
      rows.push(one[1]!.replace(/"balance":\d+/, `"balance":${snap.tokens.get(id)}`));
    }
    this.heldUsed.add('the pool accounts\' freeze and KYC states (read on the fetch day)');
    return { status: 200, text: `{"tokens":[${rows.join(',')}],"links":{"next":null}}` };
  }
}

type Answer = { status: number; text: string };

interface WatchRow {
  consensus_timestamp?: string;
  timestamp?: string;
  transaction_id?: string;
  index?: number;
  topics?: string[];
}
const stampOf = (x: WatchRow): string => (x.consensus_timestamp ?? x.timestamp)!;
/** The mirror node's order for a list: by consensus timestamp, then by log index. */
const byMirrorOrder = (a: WatchRow, b: WatchRow): number => cmpTs(stampOf(a), stampOf(b)) || (a.index ?? 0) - (b.index ?? 0);

const TOPICS = ['topic0', 'topic1', 'topic2', 'topic3'];
const TOPIC_RANGE = 'Cannot search topics without a valid timestamp range';
const SEVEN_DAYS_NS = 7n * 86_400n * 1_000_000_000n;
/** The mirror node's own refusal, with its words. */
const refuse = (message: string): Answer => ({ status: 400, text: JSON.stringify({ _status: { messages: [{ message }] } }) });
const nanos = (ts: string): bigint => {
  const [s, n = ''] = ts.split('.');
  return BigInt(s!) * 1_000_000_000n + BigInt(n.padEnd(9, '0'));
};
/** `limit` as the node reads it: 25 when not given, at most 100. Undefined for a value that is not a count. */
function parseLimit(raw: string | null): number | undefined {
  if (raw === null) return 25;
  return /^[1-9]\d{0,5}$/.test(raw) ? Math.min(Number(raw), 100) : undefined;
}

/** A list's time range as the watchers ask for it: one lower bound (gt or gte) and one upper bound (lte). Anything else is undefined. */
function bounds(stamps: string[]): { lower: string; lowerStrict: boolean; upper: string } | undefined {
  const parsed = stamps.map((s) => /^(gt|gte|lte):(\d{1,10}(?:\.\d{1,9})?)$/.exec(s));
  if (parsed.some((m) => !m)) return undefined;
  const lower = parsed.filter((m) => m![1] !== 'lte');
  const upper = parsed.filter((m) => m![1] === 'lte');
  if (lower.length !== 1 || upper.length !== 1) return undefined;
  return { lower: lower[0]![2]!, lowerStrict: lower[0]![1] === 'gt', upper: upper[0]![2]! };
}

/**
 * The next link in the mirror node's own form: the query's parameters in their order, the timestamp's lower bound
 * dropped and the new one put after its upper bound (or at the end when no other bound was left), and for logs
 * `index=gt:<last index>` at the end. As mainnet gave it on 5 Dec 2026:
 *   ?topic0=…&timestamp=lte:U&timestamp=gte:<last>&order=asc&limit=100&index=gt:<last index>
 *   ?account.id=…&timestamp=lte:U&timestamp=gt:<last>&order=asc&limit=100
 */
function nextLink(u: URL, last: WatchRow, logs: boolean): string {
  const params: [string, string[]][] = [];
  for (const k of u.searchParams.keys()) if (!params.some(([x]) => x === k)) params.push([k, u.searchParams.getAll(k)]);
  const lower = `${logs ? 'gte' : 'gt'}:${stampOf(last)}`;
  const at = params.findIndex(([k]) => k === 'timestamp');
  const kept = at >= 0 ? params[at]![1].filter((v) => !/^gte?:/.test(v)) : [];
  if (kept.length > 0) params[at] = ['timestamp', [...kept, lower]];
  else {
    if (at >= 0) params.splice(at, 1);
    params.push(['timestamp', [lower]]);
  }
  if (logs) {
    const i = params.findIndex(([k]) => k === 'index');
    if (i >= 0) params.splice(i, 1);
    params.push(['index', [`gt:${last.index}`]]);
  }
  return `${u.pathname}?${params.flatMap(([k, vs]) => vs.map((v) => `${k}=${v}`)).join('&')}`;
}
/** Compares two "seconds.nanos" stamps exactly. */
function cmpTs(a: string, b: string): number {
  const [as, an = '0'] = a.split('.');
  const [bs, bn = '0'] = b.split('.');
  return Number(as) - Number(bs) || Number(an.padEnd(9, '0')) - Number(bn.padEnd(9, '0'));
}
/** Which pinned list a watcher's URL reads: a transaction type, a pool account's transactions, or a contract's logs. */
function watchKey(u: URL): string | undefined {
  const p = u.pathname.replace('/api/v1', '');
  if (p === '/transactions' && u.searchParams.get('transactiontype')) return `type:${u.searchParams.get('transactiontype')}`;
  if (p === '/transactions' && u.searchParams.get('account.id')) return `account:${u.searchParams.get('account.id')}`;
  const logs = /^\/contracts\/(0\.0\.\d+)\/results\/logs$/.exec(p);
  return logs ? `logs:${logs[1]}` : undefined;
}

function heldKey(url: string, body: string | undefined): string {
  if (!body) return url;
  const { to, data } = JSON.parse(body) as { to: string; data: string };
  return `${url} ${to.toLowerCase()} ${data}`;
}
