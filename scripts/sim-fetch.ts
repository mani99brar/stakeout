// Fetches the public mainnet history a simulation replays, and pins it to files. This is the only step
// of the simulation that uses the network; scripts/simulate.ts reads only what this writes.
//   npx tsx scripts/sim-fetch.ts --from 2026-11-26 --to 2026-12-03 [--only slots,balances,...]
// Every row keeps the URL it came from, the moment it stands for (`at`, seconds) and the raw answer text,
// so big integers stay exact. Each stage writes one file under sim/history/<from>_<to>/ and is skipped
// when its file already exists, so a broken fetch resumes where it stopped. Nothing is signed; no key is read.
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NETWORKS } from '../src/config.js';
import { collectFacts } from '../src/profile/collect.js';
import { makeReaders } from '../src/profile/profile.js';
import { poolToVenue } from '../src/watch/discover.js';
import { Http } from '../src/watch/http.js';

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const from = arg('--from') ?? '2026-11-26';
const to = arg('--to') ?? '2026-12-03';
const only = arg('--only')?.split(',');
const FROM = Date.parse(`${from}T00:00:00Z`) / 1000;
const TO = Date.parse(`${to}T00:00:00Z`) / 1000;
if (!(FROM < TO)) throw new Error('--from must be before --to (YYYY-MM-DD)');
const DAY = 86_400;
const WARM = FROM - 32 * DAY; // the grade needs 32 daily bars and 30 days of fee counters
export const STEP = 300; // a round every 5 minutes, as live

const cfg = NETWORKS.mainnet;
const M = `${cfg.mirror}/api/v1`;
const S = cfg.saucerApi;
export const SIM_POOLS = [
  { contract: cfg.saucer.pool, saucerId: 9 },
  { contract: cfg.saucer.stablePool!, saucerId: 49 },
];
export const SIM_TOKENS = [cfg.tokens.usdc, cfg.tokens.whbar, '0.0.10282787']; // USDC, WHBAR, USDT0
const dir = join('sim', 'history', `${from}_${to}`);
mkdirSync(dir, { recursive: true });

// ----- a gentle reader: the gaps the code keeps live, a few retries -----
const lastAt = new Map<string, number>();
const GAP: Record<string, number> = { 'mainnet-public.mirrornode.hedera.com': 110, 'api.saucerswap.finance': 2_100, 'api.llama.fi': 500 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function read(url: string, init?: RequestInit): Promise<{ status: number; text: string }> {
  const host = new URL(url).hostname;
  for (let attempt = 0; ; attempt++) {
    const wait = (lastAt.get(host) ?? 0) + (GAP[host] ?? 1_000) - Date.now();
    lastAt.set(host, Date.now() + Math.max(0, wait));
    if (wait > 0) await sleep(wait);
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
      const text = await res.text();
      if ((res.status === 429 || res.status >= 500) && attempt < 5) {
        await sleep(2_000 * (attempt + 1));
        continue;
      }
      return { status: res.status, text };
    } catch (err) {
      if (attempt >= 5) throw err;
      await sleep(2_000 * (attempt + 1));
    }
  }
}

interface Row {
  url: string;
  at: number; // the moment the row stands for, seconds
  status: number;
  text: string;
  body?: string; // POST body
}

/** Runs one stage unless its file exists. Rows are written whole at the end, through a temporary file. */
async function stage(name: string, make: (push: (r: Row) => void) => Promise<void>, parallel = false): Promise<void> {
  const file = join(dir, `${name}.jsonl`);
  if (existsSync(file) || (only && !only.includes(name))) return;
  const rows: Row[] = [];
  const t0 = Date.now();
  await make((r) => {
    rows.push(r);
    if (rows.length % 500 === 0) console.log(`  ${name}: ${rows.length} rows`);
  });
  if (parallel) rows.sort((a, b) => a.at - b.at || a.url.localeCompare(b.url));
  writeFileSync(`${file}.tmp`, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  renameSync(`${file}.tmp`, file);
  console.log(`${name}: ${rows.length} rows in ${Math.round((Date.now() - t0) / 1000)} s`);
}

/** Runs the jobs a few at a time; the per-host gap still holds. */
async function pool<T>(jobs: T[], n: number, run: (job: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < jobs.length) await run(jobs[next++]!);
  }));
}

const ts = (sec: number): string => `${sec}.000000000`;
const range = (a: number, b: number, step: number): number[] => Array.from({ length: Math.floor((b - a) / step) }, (_, i) => a + i * step);

// 1. Held inputs: one real read of both pools' facts today, every answer kept. The simulation replays
// these only where the past cannot be rebuilt (contract records, the pool and token lists, key holders),
// and lists them as held.
await stage('held', async (push) => {
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const res = await fetch(url, init);
    const text = await res.text();
    push({ url, at: Math.floor(Date.now() / 1000), status: res.status, text, ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    return new Response(text, { status: res.status, headers: res.headers });
  }) as typeof fetch;
  const readers = makeReaders('mainnet', { http: new Http({ fetch: fetchFn, cacheDir: null }) });
  const listed = await readers.saucer.v2Pools();
  for (const p of SIM_POOLS) {
    const venue = poolToVenue('mainnet', listed.find((x) => x.contractId === p.contract)!);
    const facts = await collectFacts(venue, { ...readers, feeds: [] });
    console.log(`  held: ${venue.name} read, gaps: ${facts.gaps.join('; ') || 'none'}`);
  }
});

// 2. Daily bars from before the warm-up, and hourly token prices over the period.
await stage('candles', async (push) => {
  const a = WARM - 3 * DAY;
  const b = TO + DAY;
  for (const p of SIM_POOLS) {
    const url = `${S}/v2/pools/conversionRates/${p.saucerId}?from=${a}&to=${b}&interval=DAY`;
    push({ url, at: b, ...(await read(url)) });
  }
  for (const t of SIM_TOKENS) {
    const url = `${S}/tokens/prices/${t}?from=${a}&to=${b}&interval=DAY`;
    push({ url, at: b, ...(await read(url)) });
    // HOUR answers one month per request.
    for (let s = FROM - DAY; s < TO; s += 28 * DAY) {
      const e = Math.min(s + 28 * DAY, TO + 3600);
      const hu = `${S}/tokens/prices/${t}?from=${s}&to=${e}&interval=HOUR`;
      push({ url: hu, at: e, ...(await read(hu)) });
    }
  }
});

// 3. Pool storage: price and tick (0x0) and liquidity (0x4) every round; both fee counters (0x1, 0x2)
// every hour of the period and at every midnight from the warm-up on.
await stage('slots', async (push) => {
  const jobs: { contract: string; slot: string; at: number }[] = [];
  for (const p of SIM_POOLS) {
    for (const t of range(FROM, TO + STEP, STEP)) for (const slot of ['0x0', '0x4']) jobs.push({ contract: p.contract, slot, at: t });
    for (const t of range(FROM, TO + 3600, 3600)) for (const slot of ['0x1', '0x2']) jobs.push({ contract: p.contract, slot, at: t });
    for (const t of range(WARM - DAY, FROM, DAY)) for (const slot of ['0x1', '0x2']) jobs.push({ contract: p.contract, slot, at: t });
  }
  await pool(jobs, 4, async (j) => {
    const url = `${M}/contracts/${j.contract}/state?slot=${j.slot}&timestamp=lte:${ts(j.at)}`;
    push({ url, at: j.at, ...(await read(url)) });
  });
}, true);

// 4. The rest of slot0() (the protocol's fee share and the observation words) as of the period's start,
// through a past contract call. The price and tick come from slot 0x0 every round.
await stage('slot0', async (push) => {
  const blk = await read(`${M}/blocks?timestamp=lte:${FROM}&limit=1&order=desc`);
  const block = String((JSON.parse(blk.text) as { blocks: { number: number }[] }).blocks[0]!.number);
  for (const p of SIM_POOLS) {
    const to = `0x${BigInt(p.contract.split('.')[2]!).toString(16).padStart(40, '0')}`;
    for (const data of ['0x3850c7bd', '0x1a686502']) {
      const body = JSON.stringify({ data, to, estimate: false, block });
      const url = `${M}/contracts/call`;
      push({ url, at: FROM, body, ...(await read(url, { method: 'POST', body, headers: { 'content-type': 'application/json' } })) });
    }
  }
});

// 5. Each pool account's token balances, hourly.
await stage('balances', async (push) => {
  const jobs = SIM_POOLS.flatMap((p) => range(FROM - 3600, TO + 3600, 3600).map((at) => ({ p, at })));
  await pool(jobs, 4, async ({ p, at }) => {
    const url = `${M}/balances?account.id=${p.contract}&timestamp=lte:${ts(at)}`;
    push({ url, at, ...(await read(url)) });
  });
}, true);

// 6. Token records (keys, supply, pause), every 6 hours.
await stage('tokens', async (push) => {
  const jobs = SIM_TOKENS.flatMap((id) => range(FROM - 6 * 3600, TO + 6 * 3600, 6 * 3600).map((at) => ({ id, at })));
  await pool(jobs, 4, async ({ id, at }) => {
    const url = `${M}/tokens/${id}?timestamp=lte:${ts(at)}`;
    push({ url, at, ...(await read(url)) });
  });
}, true);

// 7. The HBAR exchange rate in force, hourly.
await stage('rates', async (push) => {
  await pool(range(FROM - 3600, TO + 3600, 3600), 4, async (at) => {
    const url = `${M}/network/exchangerate?timestamp=lte:${at}`;
    push({ url, at, ...(await read(url)) });
  });
}, true);

// 8. SaucerSwap V2's locked value by day, to rebuild DefiLlama's 7-day change for each round.
await stage('llama', async (push) => {
  const url = 'https://api.llama.fi/protocol/saucerswap-v2';
  const r = await read(url);
  // About a megabyte of chains and tokens; only the dated total is used.
  const body = JSON.parse(r.text) as { tvl?: { date: number; totalLiquidityUSD: number }[] };
  push({ url, at: Math.floor(Date.now() / 1000), status: r.status, text: JSON.stringify({ tvl: body.tvl ?? [] }) });
});

// 8b. Records the watchers read now and then that the grading's read did not: the factory's proxy slot.
await stage('held-extra', async (push) => {
  const url = `${M}/contracts/${cfg.saucer.factory}/state?slot=0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc`;
  push({ url, at: Math.floor(Date.now() / 1000), ...(await read(url)) });
});

// 9. What the watchers read over the period: the network's admin transactions by type, every transaction of
// the two pool accounts, and the event logs of the pools and of the contracts that hold a token key. Read a
// day at a time, every page; each row keeps only the fields the watchers use.
export const WATCH_TYPES = ['TOKENUPDATE', 'TOKENFREEZE', 'TOKENUNFREEZE', 'TOKENWIPE', 'TOKENPAUSE', 'TOKENUNPAUSE', 'TOKENGRANTKYC', 'TOKENREVOKEKYC', 'TOKENFEESCHEDULEUPDATE', 'TOKENDELETION', 'CONTRACTUPDATEINSTANCE', 'CONTRACTDELETEINSTANCE'];
export const WATCH_LOG_CONTRACTS = [...SIM_POOLS.map((p) => p.contract), '0.0.10282786', '0.0.1456985', '0.0.9938995', cfg.saucer.factory];
const pick = <T extends Record<string, unknown>>(o: T, keys: string[]): Partial<T> => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]])) as Partial<T>;
const TX_KEYS = ['consensus_timestamp', 'parent_consensus_timestamp', 'result', 'name', 'entity_id', 'transaction_id', 'token_transfers'];
const LOG_KEYS = ['address', 'contract_id', 'timestamp', 'index', 'topics', 'data', 'root_contract_id', 'transaction_hash'];
await stage('watch', async (push) => {
  const days = range(FROM - DAY, TO, DAY);
  const lists: { path: (a: number, b: number) => string; field: 'transactions' | 'logs'; keys: string[] }[] = [
    ...WATCH_TYPES.map((t) => ({ path: (a: number, b: number) => `/transactions?transactiontype=${t}&timestamp=gt:${ts(a)}&timestamp=lte:${ts(b)}&order=asc&limit=100`, field: 'transactions' as const, keys: TX_KEYS })),
    ...SIM_POOLS.map((p) => ({ path: (a: number, b: number) => `/transactions?account.id=${p.contract}&timestamp=gt:${ts(a)}&timestamp=lte:${ts(b)}&order=asc&limit=100`, field: 'transactions' as const, keys: TX_KEYS })),
    ...WATCH_LOG_CONTRACTS.map((c) => ({ path: (a: number, b: number) => `/contracts/${c}/results/logs?timestamp=gte:${ts(a)}&timestamp=lte:${ts(b)}&order=asc&limit=100`, field: 'logs' as const, keys: LOG_KEYS })),
  ];
  const jobs = lists.flatMap((l) => days.map((d) => ({ l, d })));
  await pool(jobs, 4, async ({ l, d }) => {
    let next: string | null = `${M}${l.path(d, d + DAY)}`;
    while (next) {
      const r = await read(next);
      if (r.status !== 200) throw new Error(`HTTP ${r.status} from ${next}`);
      const body = JSON.parse(r.text) as Record<string, unknown> & { links?: { next?: string | null } };
      const rows = (body[l.field] as Record<string, unknown>[]).map((x) => pick(x, l.keys));
      push({ url: next, at: d + DAY, status: 200, text: JSON.stringify({ [l.field]: rows }) });
      next = body.links?.next ? new URL(body.links.next, cfg.mirror).toString() : null;
    }
  });
}, true);

console.log(`pinned in ${dir}`);
