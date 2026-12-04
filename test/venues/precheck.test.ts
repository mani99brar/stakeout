// A refusal at precheck is the one failure to send that proves nothing ran. Built from the shapes the SDK
// and ethers really produce: a node's PrecheckStatusError, and the relay's JSON-RPC errors as ethers wraps them.
import { AccountAllowanceApproveTransaction, AccountId, PrecheckStatusError, Status, TransactionId } from '@hiero-ledger/sdk';
import { JsonRpcProvider } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Signer } from '../../src/hedera.js';
import { HederaSender, MirrorChain, TxFailed } from '../../src/venues/index.js';
import { relayPrecheckRefusal, sdkPrecheckRefusal } from '../../src/venues/precheck.js';
import { sendAndWait } from '../../src/market/evm.js';

const precheck = (status: Status): PrecheckStatusError =>
  new PrecheckStatusError({ status, transactionId: TransactionId.generate(AccountId.fromString('0.0.5001')), nodeId: AccountId.fromString('0.0.7'), contractFunctionResult: null });

// What ethers makes of the relay's answer to eth_sendRawTransaction, built by ethers itself.
const provider = new JsonRpcProvider('http://127.0.0.1:1', 296, { staticNetwork: true });
const relayError = (code: number, message: string, method = 'eth_sendRawTransaction'): Error =>
  provider.getRpcError({ method, params: ['0x00'], id: 1, jsonrpc: '2.0' }, { id: 1, error: { code, message } } as never);
afterEach(() => vi.restoreAllMocks());

describe('a refusal at precheck', () => {
  it('is read from the node through the SDK only for statuses that hold on every node', () => {
    expect(sdkPrecheckRefusal(precheck(Status.InsufficientPayerBalance))).toBe('INSUFFICIENT_PAYER_BALANCE');
    expect(sdkPrecheckRefusal(precheck(Status.InsufficientTxFee))).toBe('INSUFFICIENT_TX_FEE');
    // An earlier copy may still reach consensus, or the node could not tell.
    expect(sdkPrecheckRefusal(precheck(Status.DuplicateTransaction))).toBeNull();
    expect(sdkPrecheckRefusal(precheck(Status.Busy))).toBeNull();
    expect(sdkPrecheckRefusal(precheck(Status.Unknown))).toBeNull();
    // Not the node's word: a timeout, a lost connection, any error with a status-like field.
    expect(sdkPrecheckRefusal(new Error('timeout exceeded'))).toBeNull();
    expect(sdkPrecheckRefusal({ status: Status.InsufficientPayerBalance })).toBeNull();
  });

  it('is read from the relay only for the errors it returns before submitting, or for a node refusal it passes on', () => {
    expect(relayPrecheckRefusal(relayError(-32000, 'Insufficient funds for transfer'))).toBe('Insufficient funds for transfer');
    expect(relayPrecheckRefusal(relayError(-32000, 'Nonce too high. Provided nonce: 5, current nonce: 4'))).toMatch(/^Nonce too high/);
    expect(relayPrecheckRefusal(relayError(-32003, 'Transaction rejected: INSUFFICIENT_PAYER_BALANCE'))).toMatch(/INSUFFICIENT_PAYER_BALANCE/);
    // A used nonce or a duplicate may mean an earlier copy of this very transaction went through.
    expect(relayPrecheckRefusal(relayError(-32000, 'Nonce too low. Provided nonce: 3, current nonce: 4'))).toBeNull();
    expect(relayPrecheckRefusal(relayError(-32003, 'Transaction rejected: DUPLICATE_TRANSACTION'))).toBeNull();
    expect(relayPrecheckRefusal(relayError(-32003, 'Transaction rejected: BUSY'))).toBeNull();
    expect(relayPrecheckRefusal(relayError(-32003, 'Transaction rejected: INSUFFICIENT_PAYER_BALANCE_X'))).toBeNull();
    expect(relayPrecheckRefusal(relayError(-32009, "Gas price '1' is below configured minimum gas price '710000000000'"))).toMatch(/below configured minimum/);
    // A timeout, an internal error of the relay, a server error page: the fate is unknown.
    expect(relayPrecheckRefusal(relayError(-32010, 'Request timeout. Please try again.'))).toBeNull();
    expect(relayPrecheckRefusal(relayError(-32603, 'Error invoking RPC: oops'))).toBeNull();
    expect(relayPrecheckRefusal(relayError(-32000, 'Consensus node error: BUSY (12): busy'))).toBeNull();
    expect(relayPrecheckRefusal(Object.assign(new Error('request timeout'), { code: 'TIMEOUT' }))).toBeNull();
    // The same words from a call or an estimate are not about a send.
    expect(relayPrecheckRefusal(relayError(-32000, 'Insufficient funds for transfer', 'eth_estimateGas'))).toBeNull();
  });
});

describe('the sender', () => {
  const native = { ledgerId: { toString: () => 'testnet' } };
  const signer = { network: 'testnet', accountId: '0.0.5001', evmAddress: '0x' + 'a1'.repeat(20), native, evm: {} } as unknown as Signer;
  const chain = new MirrorChain('testnet', { fetchFn: (async () => new Response('{}', { status: 500 })) as typeof fetch, pause: async () => {} });

  it('says a node refusal at precheck is one, with no transaction id', async () => {
    vi.spyOn(AccountAllowanceApproveTransaction.prototype, 'execute').mockRejectedValue(precheck(Status.InsufficientPayerBalance));
    const sender = new HederaSender(signer, chain);
    const err = await sender.approveToken({ tokenId: '0.0.5449', spenderId: '0.0.1414040', amount: 1n }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TxFailed);
    expect(err).toMatchObject({ status: 'INSUFFICIENT_PAYER_BALANCE', txId: null, refusedAtPrecheck: true });
  });

  it('says nothing is known when the network did not answer', async () => {
    vi.spyOn(AccountAllowanceApproveTransaction.prototype, 'execute').mockRejectedValue(new Error('timeout exceeded'));
    const sender = new HederaSender(signer, chain);
    const err = await sender.approveToken({ tokenId: '0.0.5449', spenderId: '0.0.1414040', amount: 1n }).catch((e: unknown) => e);
    expect(err).toMatchObject({ txId: null, refusedAtPrecheck: false });
  });
});

describe('a send through the relay', () => {
  const walletThatSends = (fail: unknown): Parameters<typeof sendAndWait>[0] =>
    ({
      address: '0x' + 'a1'.repeat(20),
      provider: {
        getNetwork: async () => ({ chainId: 296n }),
        getFeeData: async () => ({ gasPrice: 710_000_000_000n }),
        getTransactionCount: async () => 3,
      },
      sendTransaction: async () => {
        throw fail;
      },
    }) as never;

  it('says a refusal before it ran is one, and leaves anything else as it came', async () => {
    const refused = await sendAndWait(walletThatSends(relayError(-32000, 'Insufficient funds for transfer')), { to: '0x' + '00'.repeat(20), gasLimit: 30_000n }).catch((e: unknown) => e);
    expect(refused).toMatchObject({ name: 'TxFailed', txId: null, refusedAtPrecheck: true });
    const timeout = Object.assign(new Error('request timeout'), { code: 'TIMEOUT' });
    expect(await sendAndWait(walletThatSends(timeout), { to: '0x' + '00'.repeat(20), gasLimit: 30_000n }).catch((e: unknown) => e)).toBe(timeout);
  });
});
