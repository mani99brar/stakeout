import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { History } from '../../scripts/sim/history.js';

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
    expect(first.links.next).toContain('gt%3A1099.000000000');
    const second = JSON.parse(h.answer(`https://x${first.links.next}`.replace('https://x', M.replace('/api/v1', '')), undefined, 1200)!.text);
    expect(second.transactions.map((t: { transaction_id: string }) => t.transaction_id)[0]).toBe('t100');
    expect(second.transactions).toHaveLength(50); // rows 1100..1149
    expect(second.links.next).toBeNull();
    expect(h.answer(`${M}/transactions?account.id=${POOL}&timestamp=gt:999.000000000&timestamp=lte:1500.000000000&order=asc&limit=100`, undefined, 1200)).toBeUndefined();
  });
});
