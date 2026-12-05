// The agent's own query payments are fees, not money moves. The fixture is the four transfers the agent's
// account made on Hedera testnet in December 2026 while it read receipts and records, as the mirror node
// lists them: 19 tinybars to the node that answered, and the network fee to 0.0.802.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { chainEffect, isQueryPayment, movedMoney, type MirrorTxRow } from '../../src/app/money-tx.js';

const AGENT = '0.0.11717768';
const REAL: MirrorTxRow[] = JSON.parse(readFileSync(new URL('./fixtures/query-payments.testnet.json', import.meta.url), 'utf8'));
const first = REAL[0]!;
const withTransfers = (transfers: MirrorTxRow['transfers'], over: Partial<MirrorTxRow> = {}): MirrorTxRow => ({ ...first, transfers, ...over });

describe('which of the agent\'s transactions could have moved money', () => {
  it('does not count the four real query payments', () => {
    expect(REAL).toHaveLength(4);
    for (const row of REAL) {
      expect(isQueryPayment(row, AGENT)).toBe(true);
      expect(movedMoney(row, AGENT)).toBe(false);
    }
  });

  it('counts the same transfer when its tinybars go to an ordinary account', () => {
    const row = withTransfers([{ account: '0.0.5002', amount: 19 }, { account: '0.0.802', amount: 203432 }, { account: AGENT, amount: -203451 }]);
    expect(movedMoney(row, AGENT)).toBe(true);
  });

  it('counts a payment to a node other than the one the transaction went to, or a large one to its own node', () => {
    expect(movedMoney(withTransfers([{ account: '0.0.8', amount: 19 }, { account: '0.0.802', amount: 203432 }, { account: AGENT, amount: -203451 }]), AGENT)).toBe(true);
    expect(movedMoney(withTransfers([{ account: '0.0.7', amount: 5_000_000_000 }, { account: '0.0.802', amount: 203432 }, { account: AGENT, amount: -5_000_203_432 }]), AGENT)).toBe(true);
  });

  it('counts a transfer of real size to a network fee account', () => {
    const row = withTransfers([{ account: '0.0.7', amount: 19 }, { account: '0.0.802', amount: 5_000_203_432 }, { account: AGENT, amount: -5_000_203_451 }]);
    expect(movedMoney(row, AGENT)).toBe(true);
    expect(movedMoney(withTransfers([{ account: '0.0.98', amount: 5_000_000_000 }, { account: AGENT, amount: -5_000_000_000 }]), AGENT)).toBe(true);
  });

  it('counts a transfer that moves a token or an NFT, or that the mirror node lists without its transfers', () => {
    expect(movedMoney({ ...first, token_transfers: [{ token_id: '0.0.5449', account: '0.0.5002', amount: 1 }] }, AGENT)).toBe(true);
    expect(movedMoney({ ...first, nft_transfers: [{ token_id: '0.0.1310436', serial_number: 1 }] }, AGENT)).toBe(true);
    expect(movedMoney({ ...first, transfers: undefined }, AGENT)).toBe(true);
    expect(movedMoney({ ...first, node: null }, AGENT)).toBe(true);
  });

  it('always counts a contract call or an EVM transaction, and never a failed one or an allowance', () => {
    expect(movedMoney({ ...first, name: 'CONTRACTCALL' }, AGENT)).toBe(true);
    expect(movedMoney({ ...first, name: 'ETHEREUMTRANSACTION' }, AGENT)).toBe(true);
    expect(movedMoney({ ...first, result: 'INSUFFICIENT_PAYER_BALANCE' }, AGENT)).toBe(false);
    expect(movedMoney({ ...first, name: 'CRYPTOAPPROVEALLOWANCE' }, AGENT)).toBe(false);
  });
});

// One transaction's records as the mirror node's /api/v1/transactions/{id} lists them: the transaction itself
// (nonce 0), and a record for each token-service step inside it (nonce above 0), shaped as the testnet records
// in test/watch/fixtures/trading-pool.testnet.json are. Here an exit that paid out 15 USDC and 3 HBAR.
const PAYER = '0.0.5001';
const AT = '1796371015.539361100';
const top = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  transaction_id: `${PAYER}-1796371009-565580255`,
  consensus_timestamp: AT,
  parent_consensus_timestamp: null,
  nonce: 0,
  scheduled: false,
  name: 'CONTRACTCALL',
  result: 'SUCCESS',
  charged_tx_fee: 2_000_000,
  transfers: [
    { account: PAYER, amount: 300_000_000 - 2_000_000, is_approval: false },
    { account: '0.0.802', amount: 2_000_000, is_approval: false },
    { account: '0.0.15058', amount: -300_000_000, is_approval: false },
  ],
  token_transfers: [],
  ...over,
});
const child = (nonce: number, transfers: { token_id: string; account: string; amount: number }[], over: Record<string, unknown> = {}): Record<string, unknown> => ({
  transaction_id: `${PAYER}-1796371009-565580255`,
  consensus_timestamp: `1796371015.5393611${String(nonce).padStart(2, '0')}`,
  parent_consensus_timestamp: AT,
  nonce,
  scheduled: false,
  name: 'CRYPTOTRANSFER',
  result: 'SUCCESS',
  charged_tx_fee: 0,
  transfers: [],
  token_transfers: transfers,
  ...over,
});
const USDC = '0.0.5449';
const WHBAR = '0.0.15058';
const exitRecords = (): Record<string, unknown>[] => [
  top(),
  child(1, [{ token_id: USDC, account: '0.0.9283328', amount: -15_000_000 }, { token_id: USDC, account: PAYER, amount: 15_000_000 }]),
  // The wrapped HBAR goes from the pool to the manager, which unwraps it: none of it is the payer's.
  child(2, [{ token_id: WHBAR, account: '0.0.9283328', amount: -300_000_000 }, { token_id: WHBAR, account: '0.0.4058', amount: 300_000_000 }]),
];

describe("what one of the agent's transactions did to its account, from the mirror node's records", () => {
  it('reads the fee, the HBAR apart from the fee, and every token, as a receipt counts them', () => {
    const read = chainEffect(exitRecords(), PAYER);
    expect(read).toEqual({ ok: true, effect: { name: 'CONTRACTCALL', consensusTimestamp: AT, feeTinybar: 2_000_000n, hbarTinybar: 300_000_000n, tokens: { [USDC]: 15_000_000n } } });
  });

  it('leaves out a failed duplicate beside the transaction, and the records made inside that duplicate', () => {
    const duplicate = top({ consensus_timestamp: '1796371016.000000001', result: 'DUPLICATE_TRANSACTION', charged_tx_fee: 0, transfers: [] });
    const its = child(1, [{ token_id: USDC, account: PAYER, amount: 99 }], { parent_consensus_timestamp: '1796371016.000000001' });
    const read = chainEffect([duplicate, ...exitRecords(), its], PAYER);
    expect(read.ok && read.effect.tokens).toEqual({ [USDC]: 15_000_000n });
  });

  it('takes the HBAR from the transaction itself, never again from a record made inside it', () => {
    const records = [...exitRecords(), child(3, [], { transfers: [{ account: PAYER, amount: 300_000_000 }] })];
    expect(chainEffect(records, PAYER)).toMatchObject({ ok: true, effect: { hbarTinybar: 300_000_000n } });
  });

  it('settles nothing for a transaction that failed, and nothing it cannot read whole', () => {
    const refused = (records: unknown): string => {
      const read = chainEffect(records, PAYER);
      expect(read.ok).toBe(false);
      return read.ok ? '' : read.why;
    };
    expect(refused([top({ result: 'CONTRACT_REVERT_EXECUTED' })])).toContain('did not go through');
    expect(refused(undefined)).toContain('no records');
    expect(refused([])).toContain('no records');
    expect(refused([top(), top({ consensus_timestamp: '1796371016.000000001' })])).toContain('more than one');
    expect(refused([top({ transaction_id: '0.0.7314364-1796371009-565580255' })])).toContain('not paid for by');
    expect(refused([top({ scheduled: true })])).toContain('did not go through');
    expect(refused([top({ transfers: [{ account: '0.0.802', amount: 2_000_000 }, { account: '0.0.15058', amount: -2_000_000 }] })])).toContain(PAYER);
    expect(refused([top({ transfers: undefined })])).toContain('transfers');
    expect(refused([top({ charged_tx_fee: undefined })])).toContain('fee');
    expect(refused([top({ transfers: [{ account: PAYER, amount: 2 ** 60 }] })])).toContain('amount');
    expect(refused([top({ nonce: undefined })])).toContain('nonce');
    expect(refused([top({ consensus_timestamp: '1796371015.5' })])).toContain('consensus time');
    expect(refused([...exitRecords(), child(3, [{ token_id: USDC, account: PAYER, amount: 1 }], { result: 'REVERTED_SUCCESS' })])).toContain('inside');
    expect(refused([...exitRecords(), child(3, [{ token_id: USDC, account: PAYER, amount: 1 }], { parent_consensus_timestamp: undefined })])).toContain('inside');
    expect(refused([...exitRecords(), child(3, [{ token_id: USDC, account: PAYER, amount: 1.5 }])])).toContain('amount');
  });
});
