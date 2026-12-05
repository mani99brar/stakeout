import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { History } from '../../scripts/sim/history.js';
import { Http } from '../../src/watch/http.js';
import { Mirror } from '../../src/watch/mirror.js';

const M = 'https://mainnet-public.mirrornode.hedera.com/api/v1';
const POOL = '0.0.3964804';
const row = (url: string, at: number, body: unknown) => JSON.stringify({ url, at, status: 200, text: JSON.stringify(body) });
const slot = (s: string, at: number, value: bigint) =>
  row(`${M}/contracts/${POOL}/state?slot=${s}&timestamp=lte:${at}.000000000`, at, { state: [{ value: `0x${value.toString(16).padStart(64, '0')}`, timestamp: `${at - 10}.000000001` }] });

function fixture(): History {
  const dir = mkdtempSync(join(tmpdir(), 'sim-history-'));
  const sqrt = 3n << 96n;
  const negTick = (1n << 24n) - 75329n; // tick -75329, as 24-bit two's complement
  writeFileSync(join(dir, 'slots.jsonl'), [slot('0x0', 1000, (negTick << 160n) | sqrt), slot('0x4', 1000, 777n), slot('0x0', 1300, (75329n << 160n) | sqrt), slot('0x4', 1300, 888n)].join('\n'));
  for (const f of ['balances', 'tokens', 'rates', 'candles', 'slot0', 'held', 'llama']) writeFileSync(join(dir, `${f}.jsonl`), '');
  writeFileSync(
    join(dir, 'watch.jsonl'),
    row(`${M}/transactions?account.id=${POOL}&timestamp=gt:0&timestamp=lte:2000&order=asc&limit=100`, 2000, {
      transactions: Array.from({ length: 150 }, (_, i) => ({ consensus_timestamp: `${1000 + i}.000000000`, transaction_id: `t${i}` })),
    }),
  );
  return new History(dir);
}

describe('the simulation history stand-in', () => {
  it('decodes price, tick and liquidity from the pinned slots as of the clock', () => {
    const h = fixture();
    expect(h.poolAt(POOL, 1200)).toEqual({ sqrtPriceX96: 3n << 96n, tick: -75329, liquidity: 777n });
    expect(h.poolAt(POOL, 1300).tick).toBe(75329);
    expect(() => h.poolAt(POOL, 999)).toThrow(/no pinned price/);
  });

  it('refuses a slot read later than the clock, and anything it has no pin for', () => {
    const h = fixture();
    expect(h.answer(`${M}/contracts/${POOL}/state?slot=0x4&timestamp=lte:1300.000000000`, undefined, 1200)).toBeUndefined();
    expect(h.answer('https://rekt.news/rss/feed.xml', undefined, 1200)).toBeUndefined();
  });

  it('pages a watcher window 100 rows at a time and never past the clock', () => {
    const h = fixture();
    const first = JSON.parse(h.answer(`${M}/transactions?account.id=${POOL}&timestamp=gt:999.000000000&timestamp=lte:1200.000000000&order=asc&limit=100`, undefined, 1200)!.text);
    expect(first.transactions).toHaveLength(100);
    // The mainnet form: the upper bound first, then the last row's timestamp.
    expect(first.links.next).toBe(`/api/v1/transactions?account.id=${POOL}&timestamp=lte:1200.000000000&timestamp=gt:1099.000000000&order=asc&limit=100`);
    const second = JSON.parse(h.answer(`https://x${first.links.next}`.replace('https://x', M.replace('/api/v1', '')), undefined, 1200)!.text);
    expect(second.transactions.map((t: { transaction_id: string }) => t.transaction_id)[0]).toBe('t100');
    expect(second.transactions).toHaveLength(50); // rows 1100..1149
    expect(second.links.next).toBeNull();
    expect(h.answer(`${M}/transactions?account.id=${POOL}&timestamp=gt:999.000000000&timestamp=lte:1500.000000000&order=asc&limit=100`, undefined, 1200)).toBeUndefined();
  });
});

// ----- the watchers' lists, against what the mainnet mirror node does (each point checked there on 5 Dec 2026) -----

const SWAP = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';
const MINT = '0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde';
const LOGS = `${M}/contracts/${POOL}/results/logs`;

interface Log {
  timestamp: string;
  index: number;
  topics: string[];
  data: string;
}
const log = (sec: number, index: number, topic = SWAP): Log => ({ timestamp: `${sec}.000000007`, index, topics: [topic], data: '0x' });

/** A history holding only the pool's logs over 1000..2000 (read as one window, as the recorder reads a day) and its balances. */
function withLogs(logs: Log[], extra: { balances?: string; held?: string } = {}): History {
  const dir = mkdtempSync(join(tmpdir(), 'sim-history-'));
  for (const f of ['slots', 'tokens', 'rates', 'candles', 'slot0', 'llama']) writeFileSync(join(dir, `${f}.jsonl`), '');
  writeFileSync(join(dir, 'balances.jsonl'), extra.balances ?? '');
  writeFileSync(join(dir, 'held.jsonl'), extra.held ?? '');
  writeFileSync(join(dir, 'watch.jsonl'), row(`${LOGS}?timestamp=gte:1000.000000000&timestamp=lte:2000.000000000&order=asc&limit=100`, 2000, { logs }));
  return new History(dir);
}
/** The watchers' own reader over the stand-in, as the simulation wires it. */
const mirrorAt = (h: History, clock: number): Mirror => new Mirror(new Http({ fetch: h.fetchAt(() => clock * 1000), now: () => clock * 1000, sleep: async () => {}, cacheDir: null }), 'mainnet');
const get = (h: History, url: string, t = 2000) => h.answer(url, undefined, t);
const body = (h: History, url: string, t = 2000) => JSON.parse(get(h, url, t)!.text) as { logs: Log[]; links: { next: string | null } };

describe('the stand-in pages a contract\'s logs as the mirror node does', () => {
  // 150 logs, one a second, except that the transaction at second 1097 emitted seven: the first page of 100
  // ends inside it, after its third log.
  const busy = (): Log[] => {
    const out: Log[] = [];
    for (let s = 1000; out.length < 150; s++) {
      if (s === 1097) for (let i = 0; i < 7; i++) out.push(log(s, i, i % 2 ? MINT : SWAP));
      else out.push(log(s, 3));
    }
    return out;
  };

  it('loses no log of a transaction that a page break splits', async () => {
    const logs = busy();
    const h = withLogs(logs);
    const first = body(h, `${LOGS}?timestamp=gte:1000.000000000&timestamp=lte:1500.000000000&order=asc&limit=100`);
    expect(first.logs.at(-1)).toMatchObject({ timestamp: '1097.000000007', index: 2 });
    // The link mainnet gives: the upper bound, then the last row's timestamp with gte, and its index.
    expect(first.links.next).toBe(`/api/v1/contracts/${POOL}/results/logs?timestamp=lte:1500.000000000&timestamp=gte:1097.000000007&order=asc&limit=100&index=gt:2`);
    const second = body(h, `https://mainnet-public.mirrornode.hedera.com${first.links.next}`);
    expect(second.logs.slice(0, 4).map((l) => [l.timestamp, l.index])).toEqual([3, 4, 5, 6].map((i) => ['1097.000000007', i]));
    // Through the watchers' own reader: every log once, in the node's order.
    const page = await mirrorAt(h, 2000).logs(POOL, '1000.000000000', '1500.000000000');
    expect(page.rows.map((l) => `${l.timestamp}/${l.index}`)).toEqual(logs.map((l) => `${l.timestamp}/${l.index}`));
    expect(page.truncated).toBe(false);
  });

  it('serves the logs of one moment in index order, however they were recorded', () => {
    const logs = busy();
    const h = withLogs([...logs].reverse());
    expect(body(h, `${LOGS}?timestamp=gte:1097.000000000&timestamp=lte:1097.999999999&order=asc&limit=100`).logs.map((l) => l.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('links a full page to the next even when nothing follows, and that page is empty', () => {
    const h = withLogs(Array.from({ length: 100 }, (_, i) => log(1000 + i, 0)));
    const first = body(h, `${LOGS}?timestamp=gte:1000.000000000&timestamp=lte:1500.000000000&order=asc&limit=100`);
    expect(first.logs).toHaveLength(100);
    expect(first.links.next).not.toBeNull();
    const second = body(h, `https://mainnet-public.mirrornode.hedera.com${first.links.next}`);
    expect(second).toEqual({ logs: [], links: { next: null } });
  });

  it('gives only the logs whose topic0 is asked for, page by page, whatever the case of the hex', async () => {
    const logs = Array.from({ length: 300 }, (_, i) => log(1000 + i, 1, i % 2 ? MINT : SWAP));
    const h = withLogs(logs);
    const swaps = logs.filter((l) => l.topics[0] === SWAP).map((l) => l.timestamp);
    const page = await mirrorAt(h, 2000).logs(POOL, '1000.000000000', '1999.000000000', 10, SWAP);
    expect(page.rows.map((l) => l.timestamp)).toEqual(swaps);
    const first = body(h, `${LOGS}?topic0=${SWAP.toUpperCase().replace('0X', '0x')}&timestamp=gte:1000.000000000&timestamp=lte:1999.000000000&order=asc&limit=100`);
    expect(first.logs.every((l) => l.topics[0] === SWAP)).toBe(true);
    expect(first.links.next).toBe(`/api/v1/contracts/${POOL}/results/logs?topic0=${SWAP.toUpperCase().replace('0X', '0x')}&timestamp=lte:1999.000000000&timestamp=gte:${first.logs.at(-1)!.timestamp}&order=asc&limit=100&index=gt:1`);
  });

  it('refuses what the mirror node refuses, with its words', () => {
    const h = withLogs([log(1000, 0)]);
    const refusal = (url: string) => {
      const a = get(h, url);
      expect(a?.status).toBe(400);
      return (JSON.parse(a!.text) as { _status: { messages: { message: string }[] } })._status.messages[0]!.message;
    };
    expect(refusal(`${LOGS}?index=gt:4&order=asc&limit=3`)).toBe('index without a timestamp parameter filter');
    expect(refusal(`${LOGS}?timestamp=gt:1000.000000000&timestamp=lte:1500.000000000&index=gt:4&order=asc&limit=3`)).toBe('timestamp must have gte or eq operator');
    expect(refusal(`${LOGS}?topic0=${SWAP}&order=asc&limit=3`)).toMatch(/^Cannot search topics without a valid timestamp range: No timestamp range/);
    expect(refusal(`${LOGS}?topic0=${SWAP}&timestamp=gte:1000.000000000&order=asc&limit=3`)).toMatch(/must have gt \(or gte\) and lt \(or lte\), or eq operator$/);
    expect(refusal(`${LOGS}?topic0=${SWAP}&timestamp=gte:1500.000000000&timestamp=lte:1000.000000000&order=asc&limit=3`)).toMatch(/must be positive and within 7d$/);
    // Exactly seven days is already too wide (an upper bound with lte reaches one nanosecond past it).
    const week = 7 * 86_400;
    const wide = withLogs([log(1000, 0)]);
    const a = wide.answer(`${LOGS}?topic0=${SWAP}&timestamp=gte:1000.000000000&timestamp=lte:${1000 + week}.000000000&order=asc&limit=3`, undefined, 2 * week);
    expect(a?.status).toBe(400);
    // One moment, both bounds equal, is a valid range.
    expect(get(h, `${LOGS}?topic0=${SWAP}&timestamp=gte:1000.000000007&timestamp=lte:1000.000000007&order=asc&limit=3`)?.status).toBe(200);
  });

  it('never ignores a parameter it does not serve, a list never read or a time outside what was read', () => {
    const h = withLogs([log(1000, 0)]);
    const range = 'timestamp=gte:1000.000000000&timestamp=lte:1500.000000000';
    expect(get(h, `${LOGS}?${range}&order=asc&limit=100`)?.status).toBe(200);
    for (const url of [
      `${LOGS}?${range}&limit=100`, // the node's default order is newest first
      `${LOGS}?${range}&order=desc&limit=100`,
      `${LOGS}?${range}&order=asc&limit=100&transaction.hash=0x${'ab'.repeat(32)}`,
      `${LOGS}?${range}&order=asc&limit=100&index=lt:4`,
      `${LOGS}?timestamp=gte:999.000000000&timestamp=lte:1500.000000000&order=asc&limit=100`, // before the recorded stretch
      `${M}/contracts/0.0.42/results/logs?${range}&order=asc&limit=100`, // a contract whose logs were never read
      `${M}/transactions?transactiontype=TOKENWIPE&timestamp=gt:1000.000000000&timestamp=lte:1500.000000000&order=asc&limit=100`,
    ]) expect(get(h, url), url).toBeUndefined();
  });

  it('caps a page at 100 rows and reads a missing limit as 25', () => {
    const h = withLogs(Array.from({ length: 150 }, (_, i) => log(1000 + i, 0)));
    expect(body(h, `${LOGS}?timestamp=gte:1000.000000000&timestamp=lte:1500.000000000&order=asc&limit=101`).logs).toHaveLength(100);
    expect(body(h, `${LOGS}?timestamp=gte:1000.000000000&timestamp=lte:1500.000000000&order=asc`).logs).toHaveLength(25);
  });
});

describe('the stand-in\'s whole token list of a pool account', () => {
  const rel = (token: string, decimals: number, freeze: string) =>
    JSON.stringify({ url: `${M}/accounts/${POOL}/tokens?token.id=${token}&limit=2`, at: 1, status: 200, text: `{"tokens":[{"automatic_association":false,"balance":1,"created_timestamp":"1700239142.411483004","decimals":${decimals},"token_id":"${token}","freeze_status":"${freeze}","kyc_status":"NOT_APPLICABLE"}],"links":{"next":null}}` });
  const snap = (at: number, whbar: string, usdc: string) =>
    JSON.stringify({ url: `${M}/balances?account.id=${POOL}&timestamp=lte:${at}.000000000`, at, status: 200, text: `{"timestamp":"${at - 600}.000000001","balances":[{"account":"${POOL}","balance":9,"tokens":[{"token_id":"0.0.1456986","balance":${whbar}},{"token_id":"0.0.456858","balance":${usdc}}]}],"links":{"next":null}}` });

  it('answers as the node does: every relationship in token order, with the balance of the hour, exact past 2^53', async () => {
    const h = withLogs([], { held: [rel('0.0.456858', 6, 'UNFROZEN'), rel('0.0.1456986', 8, 'NOT_APPLICABLE')].join('\n'), balances: [snap(1000, '4295544228767001', '790399476223'), snap(4600, '9007199254740993', '790399476225')].join('\n') });
    const text = get(h, `${M}/accounts/${POOL}/tokens?limit=100`, 1200)!.text;
    expect(text).toBe('{"tokens":[{"automatic_association":false,"balance":790399476223,"created_timestamp":"1700239142.411483004","decimals":6,"token_id":"0.0.456858","freeze_status":"UNFROZEN","kyc_status":"NOT_APPLICABLE"},{"automatic_association":false,"balance":4295544228767001,"created_timestamp":"1700239142.411483004","decimals":8,"token_id":"0.0.1456986","freeze_status":"NOT_APPLICABLE","kyc_status":"NOT_APPLICABLE"}],"links":{"next":null}}');
    const rels = await mirrorAt(h, 4700).accountTokens(POOL, 0);
    expect(rels.map((r) => [r.token_id, r.balance])).toEqual([['0.0.456858', 790399476225], ['0.0.1456986', 9007199254740993n]]);
  });

  it('refuses a list it cannot build whole', () => {
    const h = withLogs([], { held: rel('0.0.456858', 6, 'UNFROZEN'), balances: snap(1000, '5', '6') });
    expect(get(h, `${M}/accounts/${POOL}/tokens?limit=100`, 1200)).toBeUndefined(); // no held row for WHBAR
    expect(get(h, `${M}/accounts/${POOL}/tokens?limit=100`, 999)).toBeUndefined(); // no snapshot yet
  });
});
