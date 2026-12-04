import type { Situation } from '../../src/app/agent.js';
// A cost is never dropped on the way to the books: the fee of a message the agent sent is kept on
// disk from the round that sent it, and stays pending until its line is really in the books.
import { describe, expect, it } from 'vitest';
import { LogRecord } from '../../src/app/record.js';
import { makeHarness } from './harness.js';

describe('fees on their way to the books', () => {
  it('are written to disk in the round that paid them, not only at the hourly step', async () => {
    const h = makeHarness({ leash: null });
    h.drill('B');
    await h.round(); // the hourly step runs in the first round
    h.parts.logTxIds.push('0.0.5001@1800000100.000000001');
    h.drill('B');
    await h.round(); // not due again for an hour
    expect(h.agent.state.pendingFees.map((p) => p.txId)).toContain('0.0.5001@1800000100.000000001');
    h.restart();
    expect(h.agent.state.pendingFees.map((p) => p.txId)).toContain('0.0.5001@1800000100.000000001');
  });

  it('stay pending when the books cannot take the line', async () => {
    const h = makeHarness({ leash: null });
    const txId = '0x' + 'ab'.repeat(32);
    h.agent.state.pendingFees.push({ txId, what: 'opening a market' });
    h.parts.feeMirror = {
      get: async (path: string) =>
        path.includes('/contracts/results/') ? { timestamp: '1800000000.000000001' } : { transactions: [{ charged_tx_fee: 12_000_000, consensus_timestamp: '1800000000.000000001' }] },
    } as NonNullable<typeof h.parts.feeMirror>;
    const books = h.parts.books!;
    const real = books.add.bind(books);
    books.add = async () => {
      throw new Error('the disk is full');
    };
    h.drill('B');
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('a book line was refused');
    expect(h.agent.state.pendingFees.map((p) => p.txId)).toContain(txId);

    // Once the books take lines again, the fee is booked and leaves the list.
    books.add = real;
    h.advance(2 * 3_600_000);
    h.drill('B');
    await h.round();
    expect(h.agent.state.pendingFees.map((p) => p.txId)).not.toContain(txId);
    expect(books.all().some((l) => l.txId === txId && l.side === 'cost')).toBe(true);
  });
});

describe('a receipt on its way to the books', () => {
  it('is booked whole when it pays out a token the agent has no price for', async () => {
    const h = makeHarness({ leash: null });
    const books = h.parts.books!;
    const other = '0.0.10282787'; // a dollar token that is neither HBAR nor the network's USDC
    const txId = '0.0.5001@1800000200.000000001';
    // The round's situation as far as the books read it: the network's HBAR rate and no venue prices.
    const round = { networkHbarUsd: 0.05, states: [], adapters: [] } as unknown as Situation;
    await h.agent.upkeep.bookReceipt(round, {
      callSeq: 3,
      action: 'collect',
      venueId: 'hedera:saucerswap-v2:0.0.10418141',
      txId,
      consensusAt: '2026-12-04T10:00:00.000Z',
      url: 'https://example.org/tx',
      received: [
        { token: other, amount: 290_000n },
        { token: 'HBAR', amount: 5_000_000n },
      ],
      spent: [],
      networkFee: { token: 'HBAR', amount: 2_000_000n },
    });
    // The fee, the fees earned in the unpriced token and the fees earned in HBAR: none is lost.
    const booked = books.all().filter((l) => l.txId === txId);
    expect(booked.map((l) => [l.side, l.source, l.token, l.amount, l.usd])).toEqual([
      ['cost', 'network-fee', 'HBAR', 2_000_000n, 0.001],
      ['revenue', 'pool-fees', other, 290_000n, 0],
      ['revenue', 'pool-fees', 'HBAR', 5_000_000n, 0.0025],
    ]);
    expect(booked[1]!.note).toMatch(/^price unknown /);
  });
});

describe('call numbers', () => {
  it('never reuse a number that already has a receipt, even when its call did not reach the log', () => {
    const record = new LogRecord();
    const ref = (n: number) => ({ topicId: '0.0.9001', sequenceNumber: n, consensusAt: '2026-12-04T00:00:00.000Z', url: 'https://example.org' });
    record.take({ v: 1, type: 'receipt', callSeq: 3, action: 'exit', venueId: 'v', txId: '0.0.1@1.1', consensusAt: '2026-12-04T00:00:00.000Z' }, ref(7));
    expect(record.nextCallSeq).toBe(4);
  });
});
