// The agent's own query payments are fees, not money moves. The fixture is the four transfers the agent's
// account made on Hedera testnet in December 2026 while it read receipts and records, as the mirror node
// lists them: 19 tinybars to the node that answered, and the network fee to 0.0.802.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isQueryPayment, movedMoney, type MirrorTxRow } from '../../src/app/money-tx.js';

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
