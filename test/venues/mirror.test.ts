import { describe, expect, it, vi } from 'vitest';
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

  it('fails a list read whose answer has no list, rather than reading it as empty', async () => {
    const { fetchFn } = fakeFetch([
      { status: 200, body: JSON.stringify({ links: { next: null } }) },
      { status: 200, body: 'null' },
      { status: 200, body: JSON.stringify({ nfts: [{ n: 1 }], links: { next: '/api/v1/accounts/0.0.1/nfts?page=2' } }) },
      { status: 200, body: JSON.stringify({ nfts: 'none', links: { next: null } }) },
    ]);
    const chain = new MirrorChain('testnet', { fetchFn, pause: noPause });
    await expect(getAllPages(chain, '/api/v1/accounts/0.0.1/nfts', 'nfts')).rejects.toThrow(/without a list of nfts/);
    await expect(getAllPages(chain, '/api/v1/accounts/0.0.1/nfts', 'nfts')).rejects.toThrow(/without a list of nfts/);
    await expect(getAllPages(chain, '/api/v1/accounts/0.0.1/nfts', 'nfts')).rejects.toThrow(/without a list of nfts/);
  });

  it('fails a list read that still points to another page at the page limit, rather than cutting it there', async () => {
    const page = (n: number, next: string | null): Reply => ({ status: 200, body: JSON.stringify({ nfts: [{ n }], links: { next } }) });
    const cut = fakeFetch([page(1, '/api/v1/accounts/0.0.1/nfts?page=2'), page(2, '/api/v1/accounts/0.0.1/nfts?page=3'), page(3, null)]);
    const chain = new MirrorChain('testnet', { fetchFn: cut.fetchFn, pause: noPause });
    await expect(getAllPages(chain, '/api/v1/accounts/0.0.1/nfts', 'nfts', 2)).rejects.toThrow(/more than 2 pages/);
    expect(cut.requests).toHaveLength(2);
    // A list that ends on the last page allowed is whole.
    const whole = fakeFetch([page(1, '/api/v1/accounts/0.0.1/nfts?page=2'), page(2, null)]);
    const wholeChain = new MirrorChain('testnet', { fetchFn: whole.fetchFn, pause: noPause });
    expect(await getAllPages(wholeChain, '/api/v1/accounts/0.0.1/nfts', 'nfts', 2)).toEqual([{ n: 1 }, { n: 2 }]);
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

  // A client that says which network it is on and throws on any other use.
  const clientOn = (ledger: string | null): unknown =>
    new Proxy({}, { get: (_target, prop) => {
      if (prop === 'ledgerId') return ledger === null ? null : { toString: () => ledger };
      throw new Error('the signer was used');
    } });
  const signerWith = (network: 'mainnet' | 'testnet', native: unknown): Signer =>
    ({ network, accountId: '0.0.5001', evmAddress: '0x' + 'a1'.repeat(20), native, evm: untouchable }) as unknown as Signer;
  const testnetChain = (replies: Reply[] = []) => {
    const fake = fakeFetch(replies);
    return { chain: new MirrorChain('testnet', { fetchFn: fake.fetchFn, pause: noPause }), requests: fake.requests };
  };

  it('signs nothing when the client is on another network than the signer says', async () => {
    for (const ledger of ['mainnet', 'previewnet', null]) {
      const sender = new HederaSender(signerWith('testnet', clientOn(ledger)), testnetChain().chain);
      await expect(sender.contractCall({ contractId: '0.0.1308184', data: '0x', gas: 100_000 })).rejects.toMatchObject({ code: 'wrong-ledger' });
      await expect(sender.approveToken({ tokenId: '0.0.5449', spenderId: '0.0.1308184', amount: 1n })).rejects.toMatchObject({ code: 'wrong-ledger' });
      await expect(sender.associateTokens(['0.0.5449'])).rejects.toMatchObject({ code: 'wrong-ledger' });
    }
    // Arming mainnet does not excuse a client that is somewhere else.
    const mainnet = new MirrorChain('mainnet', { fetchFn: fakeFetch([]).fetchFn, pause: noPause });
    const armed = new HederaSender(signerWith('mainnet', clientOn('testnet')), mainnet, { armMainnet: true });
    await expect(armed.associateTokens(['0.0.456858'])).rejects.toMatchObject({ code: 'wrong-ledger' });
  });

  it('gives allowances to the position manager or the swap router only, and never for wrapped HBAR', async () => {
    const sender = new HederaSender(signerWith('testnet', clientOn('testnet')), testnetChain().chain);
    for (const spenderId of ['0.0.15057', '0.0.9283328', '0.0.5002']) {
      await expect(sender.approveToken({ tokenId: '0.0.5449', spenderId, amount: 1n })).rejects.toMatchObject({ code: 'spender-not-allowed' });
    }
    await expect(sender.approveToken({ tokenId: '0.0.15058', spenderId: '0.0.1414040', amount: 1n })).rejects.toMatchObject({ code: 'spender-not-allowed' });
  });

  it('calls the position manager or the swap router only', async () => {
    const { chain, requests } = testnetChain();
    const sender = new HederaSender(signerWith('testnet', clientOn('testnet')), chain);
    for (const contractId of ['0.0.15057', '0.0.9283328', '0.0.1197038']) {
      await expect(sender.contractCall({ contractId, data: '0x', gas: 100_000, payableTinybar: 100_000_000n })).rejects.toMatchObject({ code: 'contract-not-allowed' });
    }
    expect(requests).toEqual([]);
  });

  it('reads the gas price again once it is ten minutes old, and keeps the old one if that read fails', async () => {
    const fees = (gas: number): Reply => ({ status: 200, body: JSON.stringify({ fees: [{ gas, transaction_type: 'ContractCall' }] }) });
    const { chain, requests } = testnetChain([fees(169), fees(250), { status: 404, body: '{}' }]);
    const sender = new HederaSender(signerWith('testnet', clientOn('testnet')), chain);
    const call = (): Promise<unknown> => sender.contractCall({ contractId: '0.0.1414040', data: '0x', gas: 100_000 });
    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      // The fake client throws at the send itself, after the price was read.
      await expect(call()).rejects.toMatchObject({ name: 'TxFailed' });
      vi.advanceTimersByTime(9 * 60_000);
      await expect(call()).rejects.toMatchObject({ name: 'TxFailed' });
      expect(requests).toHaveLength(1);
      vi.advanceTimersByTime(2 * 60_000);
      await expect(call()).rejects.toMatchObject({ name: 'TxFailed' });
      expect(requests).toHaveLength(2);
      vi.advanceTimersByTime(11 * 60_000);
      await expect(call()).rejects.toMatchObject({ name: 'TxFailed' }); // the 404 is not fatal: the last price stands
      expect(requests).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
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
