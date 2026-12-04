import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HttpError, parseJson, toBig } from '../../src/watch/http.js';
import { fakeNet, when } from './fake.js';

describe('parseJson', () => {
  it('keeps integers past 2^53 exact', () => {
    const v = parseJson<{ balance: unknown; small: unknown; price: unknown }>('{"balance":8294481897952340123,"small":42,"price":1.5}');
    expect(v.balance).toBe(8294481897952340123n);
    expect(v.small).toBe(42);
    expect(v.price).toBe(1.5);
    expect(toBig(v.balance)).toBe(8294481897952340123n);
    expect(toBig('17')).toBe(17n);
    expect(() => toBig(1.5)).toThrow();
  });
});

describe('Http', () => {
  it('asks the server once and reuses the answer', async () => {
    const net = fakeNet([when(['/api/v1/tokens/0.0.1'], { ok: true })]);
    const url = 'https://mainnet-public.mirrornode.hedera.com/api/v1/tokens/0.0.1';
    await net.http.getJson(url);
    await net.http.getJson(url);
    expect(net.calls).toHaveLength(1);
    net.clock.now += 31_000; // past the mirror node's 30 s reuse time
    await net.http.getJson(url);
    expect(net.calls).toHaveLength(2);
  });

  it('keeps mirror-node requests under 10 a second', async () => {
    const net = fakeNet([when(['/api/v1/'], { ok: true })]);
    await Promise.all(Array.from({ length: 25 }, (_, i) => net.http.getJson(`https://mainnet-public.mirrornode.hedera.com/api/v1/tokens/0.0.${i}`)));
    const gaps = net.calls.slice(1).map((c, i) => c.at - net.calls[i]!.at);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(110);
    expect(net.calls).toHaveLength(25);
  });

  it('leaves at least 2 seconds between SaucerSwap calls', async () => {
    const net = fakeNet([when(['saucerswap.finance'], [])]);
    await Promise.all([net.http.getJson('https://api.saucerswap.finance/v2/pools/'), net.http.getJson('https://api.saucerswap.finance/tokens/'), net.http.getJson('https://test-api.saucerswap.finance/tokens/')]);
    const main = net.calls.filter((c) => c.url.includes('//api.saucerswap'));
    expect(main[1]!.at - main[0]!.at).toBeGreaterThanOrEqual(2_000);
  });

  it('retries a busy server and then gives the answer', async () => {
    let n = 0;
    const net = fakeNet([when(['/busy'], () => (n++ < 2 ? new Response('slow down', { status: 429 }) : { ok: true }))]);
    expect(await net.http.getJson('https://api.llama.fi/busy')).toEqual({ ok: true });
    expect(net.calls).toHaveLength(3);
  });

  it('does not sit out a long wait a busy server asks for', async () => {
    const net = fakeNet([when(['/busy'], () => new Response('slow down', { status: 429, headers: { 'retry-after': '3600' } }))]);
    const before = net.clock.now;
    const err = await net.http.getJson('https://api.llama.fi/busy').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(429);
    expect(net.calls).toHaveLength(1);
    expect(net.clock.now - before).toBeLessThan(30_000);
  });

  it('does not retry a 404 and says which URL failed', async () => {
    const net = fakeNet([]);
    const err = await net.http.getJson('https://mainnet-public.mirrornode.hedera.com/api/v1/tokens/0.0.999').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(404);
    expect(net.calls).toHaveLength(1);
  });

  it('caches a POST read by its body', async () => {
    const net = fakeNet([when(['/contracts/call'], (_u, body) => ({ result: body?.includes('0xaa') ? '0x01' : '0x02' }))]);
    const url = 'https://mainnet-public.mirrornode.hedera.com/api/v1/contracts/call';
    expect(await net.http.postJson(url, { data: '0xaa' })).toEqual({ result: '0x01' });
    expect(await net.http.postJson(url, { data: '0xbb' })).toEqual({ result: '0x02' });
    await net.http.postJson(url, { data: '0xaa' });
    expect(net.calls).toHaveLength(2);
  });

  it('keeps nothing from a request that asked for a fresh answer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stakeout-cache-'));
    const net = fakeNet([when(['/api/v1/transactions'], { transactions: [] })], { cacheDir: dir });
    for (let i = 0; i < 5; i++) await net.http.getJson(`https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?timestamp=gt:${i}`, { ttlMs: 0 });
    expect(readdirSync(dir)).toEqual([]);
    await net.http.getJson('https://mainnet-public.mirrornode.hedera.com/api/v1/transactions?timestamp=gt:0', { ttlMs: 0 });
    expect(net.calls).toHaveLength(6);
  });

  it('reuses answers from disk across instances', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stakeout-cache-'));
    const a = fakeNet([when(['/hacks'], [{ name: 'x' }])], { cacheDir: dir });
    await a.http.getJson('https://api.llama.fi/hacks');
    const b = fakeNet([when(['/hacks'], [{ name: 'changed' }])], { cacheDir: dir });
    expect(await b.http.getJson('https://api.llama.fi/hacks')).toEqual([{ name: 'x' }]);
    expect(b.calls).toHaveLength(0);
  });

  it('gives the last answer for a stated time when the server goes down, and says so', async () => {
    let down = false;
    const net = fakeNet([when(['/v2/pools/'], () => (down ? new Response('down', { status: 503 }) : [{ id: 1 }]))]);
    const url = 'https://api.saucerswap.finance/v2/pools/';
    expect(await net.http.getJson(url)).toEqual([{ id: 1 }]);
    expect(net.http.heldNow()).toEqual([]);
    const fetchedAt = net.clock.now;
    down = true;
    net.clock.now += 10 * 60_000; // past the 5-minute reuse time
    expect(await net.http.getJson(url)).toEqual([{ id: 1 }]);
    expect(net.http.heldNow()).toEqual([{ url, fetchedAt, servedAt: net.clock.now, why: 'HTTP 503' }]);
    // A read that begins later and does not ask for it (another venue's, say) is not told it was held,
    // although the answer stays on the list until the server answers again.
    net.clock.now += 1_000;
    expect(net.http.heldNow(net.clock.now)).toEqual([]);
    expect(net.http.heldNow()).toHaveLength(1);
    // A URL that just failed is not asked again at once.
    const asked = net.calls.length;
    expect(await net.http.getJson(url)).toEqual([{ id: 1 }]);
    expect(net.calls).toHaveLength(asked);
    // Past the stated time the old answer is no longer given: the failure shows.
    net.clock.now += 6 * 60 * 60_000;
    await expect(net.http.getJson(url)).rejects.toBeInstanceOf(HttpError);
    expect(net.http.heldNow()).toEqual([]);
    // When the server is back the fresh answer replaces the held one.
    down = false;
    net.clock.now += 5 * 60_000;
    expect(await net.http.getJson(url)).toEqual([{ id: 1 }]);
    expect(net.http.heldNow()).toEqual([]);
  });

  it('holds nothing on a cold cache, and never puts an old answer in place of a 404', async () => {
    const cold = fakeNet([when(['/v2/pools/'], () => new Response('down', { status: 503 }))]);
    await expect(cold.http.getJson('https://api.saucerswap.finance/v2/pools/')).rejects.toBeInstanceOf(HttpError);
    expect(cold.http.heldNow()).toEqual([]);

    let gone = false;
    const net = fakeNet([when(['/api/v1/contracts/0.0.5'], () => (gone ? new Response('{}', { status: 404 }) : { contract_id: '0.0.5' }))]);
    const url = 'https://mainnet-public.mirrornode.hedera.com/api/v1/contracts/0.0.5';
    await net.http.getJson(url);
    gone = true;
    net.clock.now += 60_000;
    const err = await net.http.getJson(url).catch((e: unknown) => e);
    expect((err as HttpError).status).toBe(404);
    expect(net.http.heldNow()).toEqual([]);
  });

  it('leaves a host alone after a 429 and serves what it has meanwhile', async () => {
    let busy = false;
    const net = fakeNet([
      when(['/tokens/'], () => (busy ? new Response('slow down', { status: 429, headers: { 'retry-after': '300' } }) : [{ id: 't' }])),
      when(['/v2/pools/'], () => (busy ? new Response('slow down', { status: 429, headers: { 'retry-after': '300' } }) : [{ id: 'p' }])),
    ]);
    const tokens = 'https://api.saucerswap.finance/tokens/';
    const pools = 'https://api.saucerswap.finance/v2/pools/';
    await net.http.getJson(tokens);
    busy = true;
    net.clock.now += 10 * 60_000;
    expect(await net.http.getJson(tokens)).toEqual([{ id: 't' }]); // one request, answered 429
    const asked = net.calls.length;
    // The pause covers the whole host: a URL with nothing kept fails without a request.
    const err = await net.http.getJson(pools).catch((e: unknown) => e);
    expect((err as HttpError).status).toBe(429);
    expect(await net.http.getJson(tokens)).toEqual([{ id: 't' }]);
    expect(net.calls).toHaveLength(asked);
    // After the wait the server is asked again.
    busy = false;
    net.clock.now += 301_000;
    expect(await net.http.getJson(pools)).toEqual([{ id: 'p' }]);
    expect(net.calls).toHaveLength(asked + 1);
  });

  it('gives the same answers from a cold cache, a warm memory and a warm disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stakeout-cache-'));
    const route = [when(['/hacks'], [{ name: 'x', amount: 8294481897952340123n }])];
    const url = 'https://api.llama.fi/hacks';
    const cold = fakeNet(route, { cacheDir: dir });
    const first = await cold.http.getJson(url);
    const warmMemory = await cold.http.getJson(url);
    const warmDisk = await fakeNet(route, { cacheDir: dir }).http.getJson(url);
    expect(warmMemory).toEqual(first);
    expect(warmDisk).toEqual(first);
    expect(cold.calls).toHaveLength(1);
  });
});
