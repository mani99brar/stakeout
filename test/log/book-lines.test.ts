import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NETWORKS } from '../../src/config.js';
import type { ActionReceipt, BookEntry } from '../../src/types.js';
import {
  LEDGER_LINES,
  dataPurchaseLine,
  failedActionLine,
  hbarToUsd,
  inferenceEstimateLine,
  marketRewardLine,
  networkFeeLine,
  ownerFundingLine,
  poolFeesLine,
  readChargedFee,
  receiptLines,
  venueFeeLine,
  type BookableReceipt,
  type LedgerEntry,
} from '../../src/log/book-lines.js';
import { Books, totalsByLine } from '../../src/log/books.js';
import { Mirror } from '../../src/log/mirror.js';
import { BookEntrySchema } from '../../src/log/schema.js';
import { teamWallets } from '../../src/log/team-wallets.js';
import type { PoolActionReceipt } from '../../src/venues/exec.js';
import { FakeHedera } from './fake-hedera.js';

const TEAM = '0.0.7001';
const CUSTOMER = '0.0.424242';
const OWNER = '0.0.1001';
const VENUE = 'hedera:saucerswap-v2:USDC-HBAR-3000';
const HBAR_USD = 0.05;
const at = (minute: number): string => `2026-12-04T10:${String(minute).padStart(2, '0')}:00.000Z`;
const tx = (n: number): string => `0.0.7002@1796342${String(n).padStart(3, '0')}.000000001`;
const fresh = (): Books => new Books({ file: join(mkdtempSync(join(tmpdir(), 'stakeout-lines-')), 'books.jsonl'), team: teamWallets({ list: [TEAM] }) });

describe('the kinds of book line', () => {
  it('each go in under their own label, read back, and add up on the right side', async () => {
    const books = fresh();
    const added: LedgerEntry[] = [
      // 1. network fees
      networkFeeLine({ at: at(1), tinybar: 1_000_000n, usdPerHbar: HBAR_USD, txId: tx(1) }),
      // 2. venue fees: SaucerSwap's fee to mint a position
      venueFeeLine({ at: at(2), tinybar: 100_000_000n, usdPerHbar: HBAR_USD, txId: tx(2), venueId: VENUE }),
      // 3. the cost of a failed action
      failedActionLine({ at: at(3), tinybar: 4_000_000n, usdPerHbar: HBAR_USD, txId: tx(3), what: `enter at ${VENUE}: CONTRACT_REVERT_EXECUTED` }),
      // 4. a market reward paid
      marketRewardLine({ at: at(4), tinybar: 40_000_000n, usdPerHbar: HBAR_USD, txId: tx(4), questionId: 'q-1', market: '0.0.9100' }),
      // 5. an estimate of model inference cost
      inferenceEstimateLine({ at: at(5), usd: 3.2, basis: '160 model calls at list price; the owner’s plan paid' }),
      // 6. paid data
      dataPurchaseLine({ at: at(6), token: 'USDC', amount: 100_000n, usd: 0.1, txId: tx(6), seller: '0.0.99', what: 'one day of paid posts' }),
      // 7. pool fees collected
      poolFeesLine({ at: at(7), token: 'USDC', amount: 310_000n, usd: 0.31, txId: tx(7), venueId: VENUE }),
      // 8. shop sales
      { side: 'revenue', source: 'check-sale', at: at(8), usd: 0.02, token: 'USDC', amount: 20_000n, txId: tx(8), counterparty: CUSTOMER },
      // 9. owner funding
      ownerFundingLine({ at: at(9), token: 'USDC', amount: 500_000_000n, usd: 500, txId: tx(9), from: OWNER }),
      // 10. team tests: a sale paid by a team wallet
      { side: 'revenue', source: 'check-sale', at: at(10), usd: 0.02, token: 'USDC', amount: 20_000n, txId: tx(10), counterparty: TEAM },
    ];
    for (const line of added) await books.add(line);

    const stored = books.all();
    expect(stored.map((e) => `${e.side}/${e.source}`)).toEqual([
      'cost/network-fee',
      'cost/venue-fee',
      'cost/failed-action',
      'cost/market-reward',
      'disclosed/inference-on-owner-plan',
      'cost/data-purchase',
      'revenue/pool-fees',
      'revenue/check-sale',
      'not-revenue/owner-funding',
      'not-revenue/team-test',
    ]);
    // Nine of the ten came back exactly as they went in; the team's payment came back relabelled.
    expect(stored.slice(0, 9)).toEqual(added.slice(0, 9));
    expect(stored.every((e) => e.side === 'disclosed' || typeof e.txId === 'string')).toBe(true);
    expect(stored[4]!.note).toMatch(/^estimate: /);
    expect(stored[1]!.note).toBe(`fee charged by ${VENUE}`);
    expect(stored[2]!.note).toBe(`failed: enter at ${VENUE}: CONTRACT_REVERT_EXECUTED`);
    expect(stored[3]).toMatchObject({ counterparty: '0.0.9100', note: 'reward paid to the winners of q-1' });

    const snapshot = await books.snapshot({ periodStart: at(0), at: at(30), capital: { startUsd: 500, nowUsd: 500, holdUsd: 500, ghostUsd: 500, twinUsd: 500 } });
    expect(totalsByLine(snapshot.entries)).toEqual({
      'cost/data-purchase': { lines: 1, usd: 0.1 },
      'cost/failed-action': { lines: 1, usd: 0.002 },
      'cost/market-reward': { lines: 1, usd: 0.02 },
      'cost/network-fee': { lines: 1, usd: 0.0005 },
      'cost/venue-fee': { lines: 1, usd: 0.05 },
      'disclosed/inference-on-owner-plan': { lines: 1, usd: 3.2 },
      'not-revenue/owner-funding': { lines: 1, usd: 500 },
      'not-revenue/team-test': { lines: 1, usd: 0.02 },
      'revenue/check-sale': { lines: 1, usd: 0.02 },
      'revenue/pool-fees': { lines: 1, usd: 0.31 },
    });
    // Revenue: pool fees and the one outside sale. Cost: all five cost labels and the model estimate.
    // The funding and the team's test are in neither.
    expect(snapshot.totals).toEqual({ revenueUsd: 0.33, costUsd: 3.3725, operatingProfitUsd: -3.0425 });
  });

  it('are all known to the line check, and no others are', () => {
    const common = { at: at(1), usd: 1, token: 'USDC' as const, amount: 1n, txId: 'tx' };
    for (const [side, sources] of Object.entries(LEDGER_LINES)) {
      for (const source of sources) expect(BookEntrySchema.safeParse({ side, source, ...common }).success, `${side}/${source}`).toBe(true);
    }
    expect(BookEntrySchema.safeParse({ side: 'revenue', source: 'venue-fee', ...common }).success).toBe(false);
    expect(BookEntrySchema.safeParse({ side: 'cost', source: 'tips', ...common }).success).toBe(false);
    expect(BookEntrySchema.safeParse({ side: 'cost', source: 'inference-on-owner-plan', ...common }).success).toBe(false);
  });

  it('take every line the shared type allows', () => {
    const shared: BookEntry = { side: 'cost', source: 'facilitator-fee', at: at(1), usd: 0.001, token: 'USDC', amount: 1000n, txId: 'tx' };
    const wider: LedgerEntry = shared; // compiles: a shared line is a book line
    expect(BookEntrySchema.parse(wider)).toEqual(shared);
  });

  it('value HBAR to a millionth of a dollar, and refuse a price that is not one', () => {
    expect(hbarToUsd(40_000_000n, 0.05)).toBe(0.02);
    expect(hbarToUsd(1n, 0.05)).toBe(0);
    expect(hbarToUsd(123_456_789n, 0.0731)).toBe(0.090247);
    expect(() => hbarToUsd(1n, Number.NaN)).toThrow(/HBAR price/);
    expect(() => hbarToUsd(1n, -1)).toThrow(/HBAR price/);
    expect(() => inferenceEstimateLine({ at: at(1), usd: 1, basis: ' ' })).toThrow(/how the estimate/);
  });
});

describe('book lines from an action’s receipt', () => {
  const usdc = NETWORKS.testnet.tokens.usdc;
  const whbar = NETWORKS.testnet.tokens.whbar;
  const base: ActionReceipt = {
    callSeq: 7,
    action: 'enter',
    venueId: VENUE,
    txId: tx(22),
    consensusAt: at(22),
    url: 'https://hashscan.io/testnet/transaction/22',
    received: [],
    spent: [
      { token: usdc, amount: 10_000_000n },
      { token: 'HBAR', amount: 300_000_000n },
    ],
    networkFee: { token: 'HBAR', amount: 9_000_000n },
  };
  const opts = { network: 'testnet' as const, usdPerHbar: HBAR_USD };

  it('books each transaction’s network fee, and the venue’s mint fee apart from it', () => {
    // The shape the pool adapter returns: checked here against its own type.
    const entered: PoolActionReceipt = {
      ...base,
      steps: [
        { what: 'allowance for USDC', txId: tx(20), url: 'u20', consensusAt: at(20), feeTinybar: 2_000_000n, gasUsed: 0 },
        { what: 'mint', txId: tx(22), url: 'u22', consensusAt: at(22), feeTinybar: 7_000_000n, gasUsed: 400_000 },
        { what: 'a step that was charged nothing', txId: tx(23), url: 'u23', consensusAt: at(23), feeTinybar: 0n, gasUsed: 0 },
      ],
      venueFee: { token: 'HBAR', amount: 100_000_000n },
    };
    const lines = receiptLines(entered, opts);
    expect(lines).toEqual([
      { side: 'cost', source: 'network-fee', at: at(20), usd: 0.001, token: 'HBAR', amount: 2_000_000n, txId: tx(20), url: 'u20', note: `enter at ${VENUE}: allowance for USDC` },
      { side: 'cost', source: 'network-fee', at: at(22), usd: 0.0035, token: 'HBAR', amount: 7_000_000n, txId: tx(22), url: 'u22', note: `enter at ${VENUE}: mint` },
      { side: 'cost', source: 'venue-fee', at: at(22), usd: 0.05, token: 'HBAR', amount: 100_000_000n, txId: tx(22), url: base.url, note: `fee charged by ${VENUE}` },
    ]);
    // What the enter put into the pool is capital: no line.
    expect(lines.some((l) => l.side === 'revenue')).toBe(false);
  });

  it('books the stated fee whole when the receipt lists no steps, or steps that do not add up to it', () => {
    expect(receiptLines(base, opts)).toEqual([
      { side: 'cost', source: 'network-fee', at: at(22), usd: 0.0045, token: 'HBAR', amount: 9_000_000n, txId: tx(22), url: base.url, note: `enter at ${VENUE}` },
    ]);
    const short: BookableReceipt = { ...base, steps: [{ what: 'mint', txId: tx(22), url: 'u', consensusAt: at(22), feeTinybar: 1n }] };
    expect(receiptLines(short, opts).map((l) => l.amount)).toEqual([9_000_000n]);
    expect(receiptLines({ ...base, networkFee: { token: 'HBAR', amount: 0n } }, opts)).toEqual([]);
  });

  it('books collected pool fees as revenue, one line per token, HBAR and its wrapped token as one', () => {
    const collected: ActionReceipt = {
      ...base,
      action: 'collect',
      spent: [],
      received: [
        { token: usdc, amount: 310_000n },
        { token: 'HBAR', amount: 5_000_000n },
        { token: whbar, amount: 1_000_000n },
      ],
      networkFee: { token: 'HBAR', amount: 2_000_000n },
    };
    const lines = receiptLines(collected, opts);
    expect(lines.map((l) => [l.side, l.source, l.token, l.amount, l.usd])).toEqual([
      ['cost', 'network-fee', 'HBAR', 2_000_000n, 0.001],
      ['revenue', 'pool-fees', 'USDC', 310_000n, 0.31],
      ['revenue', 'pool-fees', 'HBAR', 6_000_000n, 0.003],
    ]);
    expect(lines[1]).toMatchObject({ txId: tx(22), at: at(22), note: `fees collected from ${VENUE}` });
  });

  it('does not book what an exit returns as revenue, and books a token it has no price for instead of stopping', () => {
    const exited: ActionReceipt = { ...base, action: 'exit', spent: [], received: [{ token: usdc, amount: 10_100_000n }] };
    expect(receiptLines(exited, opts).map((l) => l.source)).toEqual(['network-fee']);
    const odd: ActionReceipt = { ...base, action: 'collect', received: [{ token: '0.0.999', amount: 5n }] };
    expect(receiptLines(odd, opts)[1]).toMatchObject({ side: 'revenue', source: 'pool-fees', token: '0.0.999', amount: 5n, usd: 0 });
    expect(receiptLines(odd, opts)[1]!.note).toMatch(/^price unknown \(no price was given for 0\.0\.999\)/);
    // A fee stated in another token is booked in that token; nothing is refused.
    expect(receiptLines({ ...base, networkFee: { token: usdc, amount: 1n } }, opts)).toMatchObject([{ side: 'cost', source: 'network-fee', token: 'USDC', amount: 1n, usd: 0.000001 }]);
  });

  it('gives lines the books accept', async () => {
    const books = fresh();
    const collected: ActionReceipt = { ...base, action: 'collect', spent: [], received: [{ token: usdc, amount: 310_000n }] };
    for (const line of receiptLines(collected, opts)) await books.add(line);
    expect(books.all().map((e) => e.source)).toEqual(['network-fee', 'pool-fees']);
    // The same receipt cannot be booked twice.
    await expect(books.add(receiptLines(collected, opts)[0]!)).rejects.toThrow(/already in the books/);
  });
});

describe('the fee of a failed transaction', () => {
  const failed = '0.0.7002@1796342100.000000007';
  function mirrored() {
    const hedera = new FakeHedera();
    const mirror = new Mirror('https://mirror.test', { fetch: hedera.fetch, retries: 1, retryDelayMs: 1 });
    return { hedera, mirror };
  }

  it('is read from its public record, with the records made inside it', async () => {
    const { hedera, mirror } = mirrored();
    hedera.transactions.set('0.0.7002-1796342100-000000007', [
      { charged_tx_fee: 4_210_000, consensus_timestamp: '1796342505.000000001', result: 'CONTRACT_REVERT_EXECUTED', nonce: 0, scheduled: false },
      { charged_tx_fee: 0, consensus_timestamp: '1796342505.000000002', result: 'REVERTED_SUCCESS', nonce: 1, scheduled: false },
    ]);
    const fee = await readChargedFee(mirror, failed);
    expect(fee).toEqual({ tinybar: 4_210_000n, consensusAt: '2026-12-04T00:01:45.000000001Z', result: 'CONTRACT_REVERT_EXECUTED' });
    const line = failedActionLine({ at: fee!.consensusAt, tinybar: fee!.tinybar, usdPerHbar: HBAR_USD, txId: failed, what: `enter at ${VENUE}: ${fee!.result}` });
    expect(await fresh().add(line)).toMatchObject({ side: 'cost', source: 'failed-action', amount: 4_210_000n, usd: 0.002105, txId: failed });
  });

  it('is not known yet while the mirror node does not show the transaction, or shows no fee', async () => {
    const { hedera, mirror } = mirrored();
    expect(await readChargedFee(mirror, failed)).toBeUndefined();
    hedera.transactions.set('0.0.7002-1796342100-000000007', [{ consensus_timestamp: '1796342505.000000001', result: 'SUCCESS', nonce: 0 }]);
    expect(await readChargedFee(mirror, failed)).toBeUndefined();
    await expect(readChargedFee(mirror, 'not-a-transaction')).rejects.toThrow(/not a Hedera transaction id/);
    hedera.failNext = [503, 503];
    await expect(readChargedFee(mirror, failed)).rejects.toThrow(/503/);
  });
});
