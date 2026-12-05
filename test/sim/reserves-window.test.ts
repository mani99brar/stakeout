// The pool-reserves watcher over recorded mainnet rows, through the replay's stand-in. The fixture is cut from
// the history scripts/sim-fetch.ts pinned for 2026-11-26 to 2026-12-03: every row of both pools' transaction
// and log lists in the round window 2026-11-26T00:09:00Z to 00:15:00Z, with only the fields the watcher reads
// (a log keeps its timestamp, index, topic0 and data). In that window the busy pool's logs fill more than one
// page and the page break falls inside one transaction, a swap that paid out 10,000 WHBAR. The real mirror
// node shows the watcher nothing to report there.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { History } from '../../scripts/sim/history.js';
import { Http } from '../../src/watch/http.js';
import { Mirror } from '../../src/watch/mirror.js';
import { reservesWatcher } from '../../src/watch/reserves.js';
import { targetFor } from '../../src/watch/watcher.js';
import type { VenueRef } from '../../src/types.js';

const M = 'https://mainnet-public.mirrornode.hedera.com/api/v1';
const fixture = JSON.parse(gunzipSync(readFileSync(join(import.meta.dirname, 'fixtures', 'reserves-window-2026-11-26T0009.json.gz'))).toString('utf8')) as {
  from: string;
  to: string;
  lists: Record<string, { timestamp?: string; index?: number }[]>;
};

function history(): History {
  const dir = mkdtempSync(join(tmpdir(), 'sim-reserves-'));
  for (const f of ['slots', 'balances', 'tokens', 'rates', 'candles', 'slot0', 'held', 'llama']) writeFileSync(join(dir, `${f}.jsonl`), '');
  // As the recorder pins them: one answer per list, naming the stretch it was read over.
  const rows = Object.entries(fixture.lists).map(([key, list]) => {
    const [kind, id] = key.split(':') as [string, string];
    const url =
      kind === 'logs'
        ? `${M}/contracts/${id}/results/logs?timestamp=gte:${fixture.from}&timestamp=lte:${fixture.to}&order=asc&limit=100`
        : `${M}/transactions?account.id=${id}&timestamp=gt:${fixture.from}&timestamp=lte:${fixture.to}&order=asc&limit=100`;
    return JSON.stringify({ url, at: Number(fixture.to.split('.')[0]), status: 200, text: JSON.stringify({ [kind === 'logs' ? 'logs' : 'transactions']: list }) });
  });
  writeFileSync(join(dir, 'watch.jsonl'), rows.join('\n'));
  return new History(dir);
}

const pool = (contract: string, tokens: [string, string], name: string): VenueRef => ({ id: `hedera:saucerswap-v2:${contract}`, chain: 'hedera', network: 'mainnet', kind: 'saucerswap-v2-pool', name, contract, tokens, exposure: 'moving' });
const targets = [targetFor(pool('0.0.3964804', ['0.0.456858', '0.0.1456986'], 'SaucerSwap V2 USDC/HBAR 0.15%')), targetFor(pool('0.0.10418141', ['0.0.456858', '0.0.10282787'], 'SaucerSwap V2 USDC/USDT0 0.05%'))];

describe('the pool-reserves watcher over the recorded window of 26 Nov 2026, 00:09 to 00:15 UTC', () => {
  it('reports nothing, as on mainnet, though the logs page breaks inside one transaction', async () => {
    const h = history();
    const clock = Date.parse('2026-11-26T00:15:00Z');
    const pages: { url: string; logs?: { timestamp: string; index: number }[] }[] = [];
    const fetchAt = h.fetchAt(() => clock);
    const watched = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await fetchAt(input, init);
      pages.push({ url: String(input), ...((await res.clone().json()) as { logs?: { timestamp: string; index: number }[] }) });
      return res;
    }) as typeof fetch;
    const mirror = new Mirror(new Http({ fetch: watched, now: () => clock, sleep: async () => {}, cacheDir: null }), 'mainnet');

    const signals = await reservesWatcher(mirror, targets).poll({ since: '2026-11-26T00:09:00.000Z', until: '2026-11-26T00:15:00.000Z' });
    expect(signals).toEqual([]);

    // The case is the one that matters: the busy pool's logs came in two pages, and the break fell inside one transaction.
    const logPages = pages.filter((p) => p.url.includes('/contracts/0.0.3964804/results/logs'));
    expect(logPages).toHaveLength(2);
    const end = logPages[0]!.logs!.at(-1)!;
    const start = logPages[1]!.logs![0]!;
    expect(start.timestamp).toBe(end.timestamp);
    expect(start.index).toBeGreaterThan(end.index);
    // Each log was read once.
    const read = logPages.flatMap((p) => p.logs!.map((l) => `${l.timestamp}/${l.index}`));
    expect(new Set(read).size).toBe(read.length);
    // Among them the swap after the break, whose 10,000 WHBAR out the old stand-in lost.
    expect(read).toContain('1795652049.442211064/7');
    expect(h.refused.size).toBe(0);
  });
});
