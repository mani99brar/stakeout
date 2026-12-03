import { describe, expect, it } from 'vitest';
import type { Sale } from '../../src/shop/book.js';
import { dashedTxId } from '../../src/shop/book.js';
import { consensusToIso, mirrorConfirmer, networkHbarUsd, readRecord } from '../../src/shop/confirm.js';
import type { JsonReply } from '../../src/shop/http.js';
import { priceFor } from '../../src/shop/pricing.js';

const TX = '0.0.7162784@1796329000.123456789';
const sale = (over: Partial<Sale> = {}): Sale => ({
  route: 'GET /read/:venueId',
  path: '/read/x',
  txId: TX,
  payTo: '0.0.5001',
  price: priceFor('testnet'),
  settledAt: '2026-12-04T00:00:10.000Z',
  ...over,
});

// The shape the mirror node returns for a transfer, with the fee payer's fee beside the payment.
const hbarRecord = {
  consensus_timestamp: '1796329007.332693104',
  name: 'CRYPTOTRANSFER',
  result: 'SUCCESS',
  staking_reward_transfers: [],
  token_transfers: [],
  transaction_id: '0.0.7162784-1796329000-123456789',
  transfers: [
    { account: '0.0.7', amount: 9000, is_approval: false },
    { account: '0.0.802', amount: 190328, is_approval: false },
    { account: '0.0.7162784', amount: -199328, is_approval: false },
    { account: '0.0.6001', amount: -40000000, is_approval: false },
    { account: '0.0.5001', amount: 40000000, is_approval: false },
  ],
};

describe('reading a payment record', () => {
  it('rewrites ids and timestamps', () => {
    expect(dashedTxId(TX)).toBe('0.0.7162784-1796329000-123456789');
    expect(() => dashedTxId('nonsense')).toThrow();
    expect(consensusToIso('1796329007.332693104')).toBe(new Date(1796329007332).toISOString());
    expect(consensusToIso('1796329007.5')).toBe(new Date(1796329007500).toISOString());
  });

  it('finds the credit and the payer of an HBAR payment, leaving the fee payer out', () => {
    expect(readRecord(hbarRecord, sale())).toEqual({
      consensusAt: new Date(1796329007332).toISOString(),
      consensusTimestamp: '1796329007.332693104',
      credited: 40_000_000n,
      payers: ['0.0.6001'],
    });
  });

  it('does not count a staking reward the transfer set off as part of the sale', () => {
    const record = {
      ...hbarRecord,
      staking_reward_transfers: [{ account: '0.0.5001', amount: 777 }],
      transfers: [
        ...hbarRecord.transfers.filter((t) => t.account !== '0.0.5001'),
        { account: '0.0.5001', amount: 40000777, is_approval: false },
        { account: '0.0.800', amount: -777, is_approval: false },
      ],
    };
    expect(readRecord(record, sale())).toMatchObject({ credited: 40_000_000n, payers: ['0.0.6001'] });
  });

  it('reads a token payment from the token transfers of that token only', () => {
    const usdc = priceFor('mainnet');
    const record = {
      consensus_timestamp: '1796329007.000000001',
      result: 'SUCCESS',
      transfers: [{ account: '0.0.7162784', amount: -5000 }],
      token_transfers: [
        { token_id: '0.0.456858', account: '0.0.6001', amount: -20000 },
        { token_id: '0.0.456858', account: '0.0.5001', amount: 20000 },
        { token_id: '0.0.999', account: '0.0.5001', amount: 5 },
      ],
    };
    expect(readRecord(record, sale({ price: usdc }))).toMatchObject({ credited: 20_000n, payers: ['0.0.6001'] });
  });

  it('counts nothing for a transaction that failed', () => {
    expect(readRecord({ ...hbarRecord, result: 'INSUFFICIENT_ACCOUNT_BALANCE' }, sale())).toMatchObject({ credited: 0n, payers: [] });
  });

  it('returns nothing for a body that is not a record', () => {
    expect(readRecord(undefined, sale())).toBeUndefined();
    expect(readRecord({ transfers: [] }, sale())).toBeUndefined();
  });
});

describe('asking the mirror node', () => {
  it('keeps asking until the record appears', async () => {
    const urls: string[] = [];
    const replies: JsonReply[] = [
      { status: 404, json: { _status: { messages: [{ message: 'Not found' }] } } },
      { status: 404, json: {} },
      { status: 200, json: { transactions: [hbarRecord] } },
    ];
    const confirm = mirrorConfirmer('testnet', {
      getJson: async (url) => {
        urls.push(url);
        return replies.shift()!;
      },
      sleep: async () => {},
    });
    expect(await confirm(sale())).toMatchObject({ credited: 40_000_000n });
    expect(urls).toHaveLength(3);
    expect(urls[0]).toBe('https://testnet.mirrornode.hedera.com/api/v1/transactions/0.0.7162784-1796329000-123456789');
  });

  it('reads the payment itself when other records share its transaction id', async () => {
    const duplicate = { ...hbarRecord, consensus_timestamp: '1796329006.000000001', result: 'DUPLICATE_TRANSACTION', nonce: 0, scheduled: false, transfers: [{ account: '0.0.7162784', amount: -100 }] };
    const child = { ...hbarRecord, consensus_timestamp: '1796329007.332693105', nonce: 1, scheduled: false, transfers: [{ account: '0.0.9', amount: -5 }, { account: '0.0.5001', amount: 5 }] };
    const payment = { ...hbarRecord, nonce: 0, scheduled: false };
    const confirm = mirrorConfirmer('testnet', { getJson: async () => ({ status: 200, json: { transactions: [duplicate, child, payment] } }), sleep: async () => {} });
    expect(await confirm(sale())).toEqual({
      consensusAt: new Date(1796329007332).toISOString(),
      consensusTimestamp: '1796329007.332693104',
      credited: 40_000_000n,
      payers: ['0.0.6001'],
    });
    // A transaction that only failed is still reported, as a failure, without waiting.
    const failed = mirrorConfirmer('testnet', { getJson: async () => ({ status: 200, json: { transactions: [{ ...payment, result: 'INSUFFICIENT_ACCOUNT_BALANCE' }] } }), sleep: async () => {} });
    expect(await failed(sale())).toMatchObject({ credited: 0n, payers: [] });
  });

  it('gives up after the wait, and treats a failing mirror node as "not there yet"', async () => {
    let asked = 0;
    const confirm = mirrorConfirmer('testnet', {
      getJson: async () => {
        asked++;
        throw new Error('network down');
      },
      sleep: async () => {},
      waitMs: 6_000,
      everyMs: 2_000,
    });
    expect(await confirm(sale())).toBeUndefined();
    expect(asked).toBe(4);
  });

  it('reads the network exchange rate as dollars per HBAR', async () => {
    const rate = { current_rate: { cent_equivalent: 150505, expiration_time: 1, hbar_equivalent: 30000 } };
    expect(await networkHbarUsd('testnet', async () => ({ status: 200, json: rate }))).toBeCloseTo(0.0501683, 6);
    expect(await networkHbarUsd('testnet', async () => ({ status: 500, json: undefined }))).toBeUndefined();
    expect(await networkHbarUsd('testnet', async () => ({ status: 200, json: { current_rate: { cent_equivalent: 5, hbar_equivalent: 0 } } }))).toBeUndefined();
    expect(
      await networkHbarUsd('testnet', async () => {
        throw new Error('down');
      }),
    ).toBeUndefined();
  });
});
