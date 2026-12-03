import { describe, expect, it } from 'vitest';
import type { Signer } from '../../src/hedera.js';
import { CallReverted, HederaSender, MirrorChain, NotFound, decodeRevert, getAllPages, mirrorTxId } from '../../src/venues/index.js';

type Reply = { status: number; body: string };
function fakeFetch(replies: Reply[]): { fetchFn: typeof fetch; requests: { url: string; method: string; body: unknown }[] } {
  const requests: { url: string; method: string; body: unknown }[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const reply = replies.shift();
    if (!reply) throw new Error('no more replies');
    return new Response(reply.body, { status: reply.status });
  }) as typeof fetch;
  return { fetchFn, requests };
}
const noPause = async (): Promise<void> => {};
const errorString = (text: string): string =>
  '0x08c379a0' + '20'.padStart(64, '0') + text.length.toString(16).padStart(64, '0') + Buffer.from(text).toString('hex').padEnd(64, '0');

describe('mirror node client', () => {
  it('reads JSON and keeps to the REST root', async () => {
    const { fetchFn, requests } = fakeFetch([{ status: 200, body: '{"a":1}' }]);
    const chain = new MirrorChain('testnet', { fetchFn, pause: noPause });
    expect(await chain.get('/api/v1/tokens/0.0.5449')).toEqual({ a: 1 });
    expect(requests[0]!.url).toBe('https://testnet.mirrornode.hedera.com/api/v1/tokens/0.0.5449');
    await expect(chain.get('/elsewhere')).rejects.toThrow(/must start/);
  });

  it('says not found for a 404 and does not retry it', async () => {
    const { fetchFn, requests } = fakeFetch([{ status: 404, body: '{}' }]);
    await expect(new MirrorChain('testnet', { fetchFn, pause: noPause }).get('/api/v1/accounts/0.0.1')).rejects.toBeInstanceOf(NotFound);
    expect(requests).toHaveLength(1);
  });

  it('retries throttling and gateway errors, then gives up', async () => {
    const ok = fakeFetch([{ status: 504, body: 'error code: 504' }, { status: 429, body: '' }, { status: 200, body: '{"ok":true}' }]);
    expect(await new MirrorChain('testnet', { fetchFn: ok.fetchFn, pause: noPause }).get('/api/v1/x')).toEqual({ ok: true });
    expect(ok.requests).toHaveLength(3);
    const down = fakeFetch([{ status: 503, body: '' }, { status: 503, body: '' }]);
    await expect(new MirrorChain('testnet', { fetchFn: down.fetchFn, pause: noPause, attempts: 2 }).get('/api/v1/x')).rejects.toThrow(/503/);
  });

  it('simulates a call with the value in tinybars', async () => {
    const { fetchFn, requests } = fakeFetch([{ status: 200, body: '{"result":"0x01"}' }]);
    const chain = new MirrorChain('mainnet', { fetchFn, pause: noPause });
    expect(await chain.call({ to: '0xabc', data: '0x1234', from: '0xdef', valueTinybar: 150_000_000n })).toBe('0x01');
    expect(requests[0]).toMatchObject({
      url: 'https://mainnet-public.mirrornode.hedera.com/api/v1/contracts/call',
      method: 'POST',
      body: { to: '0xabc', data: '0x1234', from: '0xdef', value: 150_000_000, estimate: false, block: 'latest' },
    });
  });

  it('turns a revert into words', async () => {
    const body = JSON.stringify({
      _status: { messages: [{ message: 'CONTRACT_REVERT_EXECUTED', detail: 'Too little received', data: errorString('Too little received') }] },
    });
    const { fetchFn } = fakeFetch([{ status: 400, body }]);
    const err = await new MirrorChain('testnet', { fetchFn, pause: noPause }).call({ to: '0xabc', data: '0x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CallReverted);
    expect((err as CallReverted).reason).toBe('Too little received; CONTRACT_REVERT_EXECUTED');
    expect(decodeRevert('0xace7dae0')).toBeUndefined();
    expect(decodeRevert(errorString('not authorized'))).toBe('not authorized');
  });

  it('keeps every message of a revert that carries no text', async () => {
    const body = JSON.stringify({ _status: { messages: [{ message: 'CONTRACT_REVERT_EXECUTED', detail: '', data: '0x' }, { message: 'INVALID_NFT_ID' }] } });
    const { fetchFn } = fakeFetch([{ status: 400, body }]);
    await expect(new MirrorChain('testnet', { fetchFn, pause: noPause }).call({ to: '0xabc', data: '0x' })).rejects.toThrow(/INVALID_NFT_ID/);
  });

  it('follows paging links', async () => {
    const { fetchFn, requests } = fakeFetch([
      { status: 200, body: JSON.stringify({ nfts: [{ n: 1 }], links: { next: '/api/v1/accounts/0.0.1/nfts?page=2' } }) },
      { status: 200, body: JSON.stringify({ nfts: [{ n: 2 }], links: { next: null } }) },
    ]);
    const chain = new MirrorChain('testnet', { fetchFn, pause: noPause });
    expect(await getAllPages(chain, '/api/v1/accounts/0.0.1/nfts', 'nfts')).toEqual([{ n: 1 }, { n: 2 }]);
    expect(requests[1]!.url).toContain('page=2');
  });
});

describe('transaction sender', () => {
  // Any use of the signer's clients would throw: these tests prove a refusal happens before the key is touched.
  const untouchable = new Proxy({}, { get: () => { throw new Error('the signer was used'); } });
  const signer = (network: 'mainnet' | 'testnet'): Signer =>
    ({ network, accountId: '0.0.5001', evmAddress: '0x' + 'a1'.repeat(20), native: untouchable, evm: untouchable }) as unknown as Signer;

  it('refuses every kind of mainnet send unless it was armed', async () => {
    const chain = new MirrorChain('mainnet', { fetchFn: fakeFetch([]).fetchFn, pause: noPause });
    const sender = new HederaSender(signer('mainnet'), chain);
    await expect(sender.contractCall({ contractId: '0.0.4053945', data: '0x', gas: 100_000 })).rejects.toMatchObject({ code: 'mainnet-not-armed' });
    await expect(sender.approveToken({ tokenId: '0.0.456858', spenderId: '0.0.4053945', amount: 1n })).rejects.toMatchObject({ code: 'mainnet-not-armed' });
    await expect(sender.associateTokens(['0.0.456858'])).rejects.toMatchObject({ code: 'mainnet-not-armed' });
  });

  it('will not pair a signer with a reader on another network', () => {
    const chain = new MirrorChain('mainnet', { fetchFn: fakeFetch([]).fetchFn });
    expect(() => new HederaSender(signer('testnet'), chain)).toThrow(/different networks/);
  });

  it('writes transaction ids the way the mirror node reads them', () => {
    expect(mirrorTxId('0.0.11717768@1796331509.903273293')).toBe('0.0.11717768-1796331509-903273293');
    expect(() => mirrorTxId('0x1234')).toThrow();
  });
});
