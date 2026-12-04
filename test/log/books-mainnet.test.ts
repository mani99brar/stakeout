// Books that hold on mainnet: any token a venue pays out gets its line, HBAR has one price (the
// network's own rate) for costs and revenue alike, fees that leave with an exit are booked only
// when they are stated, an action that stopped half-way still books what it was charged, and the
// totals keep the owner's money and the team's tests apart from what was earned.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NETWORKS } from '../../src/config.js';
import type { ActionReceipt, TokenAmount } from '../../src/types.js';
import {
  PRICE_UNKNOWN_LABEL,
  bookPrices,
  bookToken,
  failedActionLine,
  inferenceEstimateLine,
  isUnpriced,
  marketRewardLine,
  networkFeeLine,
  ownerFundingLine,
  pricedFields,
  ranStepsOf,
  readNetworkHbarUsd,
  receiptLines,
  unfinishedActionLines,
  valueOf,
  type BookPricing,
  type BookableReceipt,
  type LedgerEntry,
} from '../../src/log/book-lines.js';
import { Books, statementLine, summaryOf, totalsByLine, totalsOf } from '../../src/log/books.js';
import { teamWallets } from '../../src/log/team-wallets.js';
import { TxFailed, VenueRefused, type ChainReader } from '../../src/venues/ports.js';

const { usdc: USDC, whbar: WHBAR } = NETWORKS.mainnet.tokens;
// The other dollar token of the mainnet dollar-to-dollar pool (6 decimals), as the pool itself lists it.
const USDT0 = '0.0.10282787';
const STABLE = `hedera:saucerswap-v2:${NETWORKS.mainnet.saucer.stablePool}`;
const MOVING = `hedera:saucerswap-v2:${NETWORKS.mainnet.saucer.pool}`;
const TEAM = '0.0.7001';
const OWNER = '0.0.1001';
const ALICE = '0.0.424242';
const BOB = '0.0.515151';
const RATE = 0.05; // dollars per HBAR by the network's exchange rate
const at = (minute: number): string => `2026-12-04T10:${String(minute).padStart(2, '0')}:00.000Z`;
const tx = (n: number): string => `0.0.7002@1796342${String(n).padStart(3, '0')}.000000001`;
const fresh = (): Books => new Books({ file: join(mkdtempSync(join(tmpdir(), 'stakeout-mainnet-')), 'books.jsonl'), team: teamWallets({ list: [TEAM] }) });

const PRICED: BookPricing = { network: 'mainnet', usdPerHbar: RATE, priceUsd: { [USDT0]: 0.9998 }, decimals: { [USDT0]: 6 } };

const receipt = (over: Partial<BookableReceipt>): BookableReceipt => ({
  callSeq: 7,
  action: 'collect',
  venueId: STABLE,
  txId: tx(22),
  consensusAt: at(22),
  url: 'https://hashscan.io/mainnet/transaction/22',
  received: [],
  spent: [],
  networkFee: { token: 'HBAR', amount: 2_000_000n },
  ...over,
});

describe('a receipt in any token', () => {
  const collected = receipt({
    received: [
      { token: USDC, amount: 310_000n },
      { token: USDT0, amount: 290_000n },
    ],
  });

  it('books fees collected in the pool’s other dollar token at the price handed in', async () => {
    const lines = receiptLines(collected, PRICED);
    expect(lines).toEqual([
      { side: 'cost', source: 'network-fee', at: at(22), usd: 0.001, token: 'HBAR', amount: 2_000_000n, txId: tx(22), url: collected.url, note: `collect at ${STABLE}` },
      { side: 'revenue', source: 'pool-fees', at: at(22), usd: 0.31, token: 'USDC', amount: 310_000n, txId: tx(22), url: collected.url, note: `fees collected from ${STABLE}` },
      { side: 'revenue', source: 'pool-fees', at: at(22), usd: 0.289942, token: USDT0, amount: 290_000n, txId: tx(22), url: collected.url, note: `fees collected from ${STABLE}` },
    ]);
    // The books file takes all three and reads them back unchanged.
    const books = fresh();
    for (const line of lines) await books.add(line);
    expect(books.all()).toEqual(lines);
    expect(totalsOf(books.all())).toEqual({ revenueUsd: 0.599942, costUsd: 0.001, operatingProfitUsd: 0.598942 });
  });

  it('books the line with its amount, zero dollars and a label when the token has no price', async () => {
    // The call shape the running agent used before it had a price map: still every line, none refused.
    const lines = receiptLines(collected, { network: 'mainnet', usdPerHbar: RATE });
    expect(lines.map((l) => [l.source, l.token, l.amount, l.usd])).toEqual([
      ['network-fee', 'HBAR', 2_000_000n, 0.001],
      ['pool-fees', 'USDC', 310_000n, 0.31],
      ['pool-fees', USDT0, 290_000n, 0],
    ]);
    expect(lines[2]!.note).toBe(`${PRICE_UNKNOWN_LABEL} (no price was given for ${USDT0}), counted as $0: fees collected from ${STABLE}`);
    expect(lines.map(isUnpriced)).toEqual([false, false, true]);
    const books = fresh();
    for (const line of lines) await books.add(line);
    expect(books.all()).toHaveLength(3);
    expect(totalsByLine(books.all())['revenue/pool-fees']).toEqual({ lines: 2, usd: 0.31 });
    // A price with no decimals to read the amount by is no price either.
    const noDecimals = receiptLines(collected, { network: 'mainnet', usdPerHbar: RATE, priceUsd: { [USDT0]: 1 } });
    expect(noDecimals[2]).toMatchObject({ token: USDT0, amount: 290_000n, usd: 0 });
    expect(noDecimals[2]!.note).toContain(`the decimals of ${USDT0} were not given`);
  });

  it('takes decimals as a number or as a token table, and a price that is not above zero as no price', () => {
    const held: TokenAmount = { token: USDT0, amount: 2_500_000n };
    expect(valueOf(held, { ...PRICED, decimals: { [USDT0]: { decimals: 6 } } })).toEqual({ token: USDT0, amount: 2_500_000n, usd: 2.4995 });
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(valueOf(held, { ...PRICED, priceUsd: { [USDT0]: bad } })).toMatchObject({ usd: 0, priceUnknown: `no price was given for ${USDT0}` });
      expect(valueOf({ token: 'HBAR', amount: 100_000_000n }, { network: 'mainnet', usdPerHbar: bad })).toEqual({ token: 'HBAR', amount: 100_000_000n, usd: 0, priceUnknown: 'no HBAR price was given' });
    }
    expect(valueOf(held, { ...PRICED, decimals: { [USDT0]: 6.5 } }).priceUnknown).toContain('decimals');
  });

  it('counts HBAR and its wrapped token as one asset, under either name in the price map', () => {
    expect(bookToken(WHBAR, 'mainnet')).toBe('HBAR');
    expect(bookToken(USDC, 'mainnet')).toBe('USDC');
    expect(bookToken(USDT0, 'mainnet')).toBe(USDT0);
    const both = receipt({
      venueId: MOVING,
      received: [
        { token: 'HBAR', amount: 5_000_000n },
        { token: WHBAR, amount: 1_000_000n },
      ],
    });
    for (const priceUsd of [{ HBAR: RATE }, { [WHBAR]: RATE }]) {
      const lines = receiptLines(both, { network: 'mainnet', priceUsd });
      expect(lines.map((l) => [l.source, l.token, l.amount, l.usd])).toEqual([
        ['network-fee', 'HBAR', 2_000_000n, 0.001],
        ['pool-fees', 'HBAR', 6_000_000n, 0.003],
      ]);
    }
    // The network rate wins over a map entry: a pool's HBAR price never values a line.
    expect(receiptLines(both, { network: 'mainnet', usdPerHbar: RATE, priceUsd: { HBAR: 0.21, [WHBAR]: 0.21 } })[1]!.usd).toBe(0.003);
  });

  it('never throws and never drops an amount, whatever tokens and prices it is given', async () => {
    const odd = receipt({
      action: 'collect',
      networkFee: { token: '0.0.777', amount: 9n },
      venueFee: { token: '0.0.888', amount: 4n },
      steps: [{ what: 'collect', txId: tx(22), url: 'u', consensusAt: at(22), feeTinybar: 9n }],
      received: [
        { token: USDT0, amount: 100n },
        { token: '0x00000000000000000000000000000000000000Aa', amount: 7n },
        { token: USDT0, amount: 50n },
        { token: USDC, amount: 0n },
      ],
    });
    const pricings: BookPricing[] = [
      { network: 'mainnet' },
      { network: 'mainnet', usdPerHbar: Number.NaN, priceUsd: { [USDT0]: Number.NaN } },
      { network: 'mainnet', usdPerHbar: -3, priceUsd: {}, decimals: {} },
      { network: 'testnet', usdPerHbar: RATE, priceUsd: { '0x00000000000000000000000000000000000000aa': 2 }, decimals: { '0x00000000000000000000000000000000000000AA': 0 } },
    ];
    for (const pricing of pricings) {
      const lines = receiptLines(odd, pricing);
      // One line per token: two amounts of one token are added up, so no line can push another out of the books.
      expect(lines.map((l) => [l.source, l.token, l.amount])).toEqual([
        ['network-fee', '0.0.777', 9n],
        ['venue-fee', '0.0.888', 4n],
        ['pool-fees', USDT0, 150n],
        ['pool-fees', '0x00000000000000000000000000000000000000Aa', 7n],
      ]);
      expect(lines.every((l) => Number.isFinite(l.usd) && l.usd >= 0)).toBe(true);
      const books = fresh();
      for (const line of lines) await books.add(line);
      expect(books.all()).toHaveLength(4);
    }
    // An address is matched whatever its case.
    expect(receiptLines(odd, pricings[3]!)[3]).toMatchObject({ usd: 14 });
    // An HBAR fee with no HBAR price at all is still booked.
    const unpriced = receiptLines(receipt({}), { network: 'mainnet' });
    expect(unpriced).toMatchObject([{ source: 'network-fee', token: 'HBAR', amount: 2_000_000n, usd: 0 }]);
    expect(unpriced[0]!.note).toBe(`${PRICE_UNKNOWN_LABEL} (no HBAR price was given), counted as $0: collect at ${STABLE}`);
  });
});

describe('one HBAR price', () => {
  // The reply of /api/v1/network/exchangerate, as both networks' mirror nodes give it.
  const reply = { current_rate: { cent_equivalent: 150278, expiration_time: 1796349600, hbar_equivalent: 30000 }, next_rate: { cent_equivalent: 151795, expiration_time: 1796353200, hbar_equivalent: 30000 }, timestamp: '1796346060.608491104' };

  it('is read from the network’s own exchange rate', async () => {
    const asked: string[] = [];
    const mirror = { get: async (path: string): Promise<unknown> => (asked.push(path), reply) };
    expect(await readNetworkHbarUsd(mirror)).toBeCloseTo(0.0500927, 7);
    expect(asked).toEqual(['/api/v1/network/exchangerate']);
    // The venues' chain reader fits as well as the log's mirror: both answer a path with the reply.
    const chain: Pick<ChainReader, 'get'> = { get: async <T>(): Promise<T> => reply as T };
    expect(await readNetworkHbarUsd(chain)).toBeCloseTo(0.0500927, 7);
  });

  it('is not known when the mirror node does not answer or gives no rate', async () => {
    expect(await readNetworkHbarUsd({ get: async () => Promise.reject(new Error('503')) })).toBeUndefined();
    expect(await readNetworkHbarUsd({ get: async () => ({}) })).toBeUndefined();
    expect(await readNetworkHbarUsd({ get: async () => null })).toBeUndefined();
    expect(await readNetworkHbarUsd({ get: async () => ({ current_rate: { cent_equivalent: 5, hbar_equivalent: 0 } }) })).toBeUndefined();
    expect(await readNetworkHbarUsd({ get: async () => ({ current_rate: { cent_equivalent: 'x', hbar_equivalent: 30000 } }) })).toBeUndefined();
  });

  it('replaces a pool’s HBAR price in the price map, so a thin pool cannot inflate the books', () => {
    // A testnet pool that prices HBAR at four times the network rate.
    const pool = { HBAR: 0.21, [NETWORKS.testnet.tokens.whbar]: 0.21, [NETWORKS.testnet.tokens.usdc]: 1, '0.0.999': 3 };
    const prices = bookPrices({ network: 'testnet', usdPerHbar: RATE, venuePrices: [pool] });
    expect(prices).toEqual({ HBAR: RATE, [NETWORKS.testnet.tokens.whbar]: RATE, [NETWORKS.testnet.tokens.usdc]: 1, '0.0.999': 3 });

    // 100 HBAR of fees is $5 of cost at the network rate, not $21, and HBAR earned is valued the same way.
    const pricing: BookPricing = { network: 'testnet', priceUsd: prices };
    const spent = receiptLines(receipt({ action: 'enter', venueId: 'v', networkFee: { token: 'HBAR', amount: 10_000_000_000n } }), pricing);
    expect(spent.map((l) => l.usd)).toEqual([5]);
    const earned = receiptLines(receipt({ venueId: 'v', networkFee: { token: 'HBAR', amount: 0n }, received: [{ token: NETWORKS.testnet.tokens.whbar, amount: 10_000_000_000n }] }), pricing);
    expect(earned.map((l) => [l.source, l.usd])).toEqual([['pool-fees', 5]]);
  });

  it('leaves HBAR without a price, not at the pool’s, when the network rate could not be read', () => {
    const prices = bookPrices({ network: 'testnet', usdPerHbar: undefined, venuePrices: [{ HBAR: 0.21, [NETWORKS.testnet.tokens.whbar]: 0.21, '0.0.999': Number.NaN }] });
    expect(prices).toEqual({});
    const lines = receiptLines(receipt({ venueId: 'v' }), { network: 'testnet', priceUsd: prices });
    expect(lines).toMatchObject([{ source: 'network-fee', amount: 2_000_000n, usd: 0 }]);
    expect(isUnpriced(lines[0]!)).toBe(true);
  });

  it('values every HBAR line the same way, and labels one booked without a price', async () => {
    const base = { at: at(1), tinybar: 100_000_000n };
    const priced = [
      networkFeeLine({ ...base, usdPerHbar: RATE, txId: tx(1) }),
      failedActionLine({ ...base, usdPerHbar: RATE, txId: tx(2), what: 'enter' }),
      marketRewardLine({ ...base, usdPerHbar: RATE, txId: tx(3), questionId: 'q-1' }),
      ownerFundingLine({ at: at(1), txId: tx(4), from: OWNER, ...pricedFields({ token: 'HBAR', amount: 100_000_000n }, { network: 'mainnet', usdPerHbar: RATE }, 'HBAR from the owner') }),
    ];
    expect(priced.map((l) => l.usd)).toEqual([0.05, 0.05, 0.05, 0.05]);
    expect(priced[3]).toMatchObject({ side: 'not-revenue', source: 'owner-funding', token: 'HBAR', amount: 100_000_000n, counterparty: OWNER, note: 'HBAR from the owner' });

    const blind = networkFeeLine({ ...base, usdPerHbar: undefined, txId: tx(5), note: 'a message on the public log' });
    expect(blind).toMatchObject({ side: 'cost', source: 'network-fee', token: 'HBAR', amount: 100_000_000n, usd: 0 });
    expect(blind.note).toBe(`${PRICE_UNKNOWN_LABEL} (no HBAR price was given), counted as $0: a message on the public log`);
    expect((await fresh().add(blind)).amount).toBe(100_000_000n);
  });
});

describe('fees that come out with an exit', () => {
  const exited = receipt({
    action: 'exit',
    received: [
      { token: USDC, amount: 250_400_000n },
      { token: USDT0, amount: 249_700_000n },
    ],
    steps: [
      { what: 'associate 0.0.10282787', txId: tx(21), url: 'u21', consensusAt: at(21), feeTinybar: 500_000n },
      { what: 'take 100% of position 31 out', txId: tx(22), url: 'u22', consensusAt: at(22), feeTinybar: 1_500_000n },
    ],
    position: { tokenSerial: 31, tickLower: -10, tickUpper: 10, liquidity: 0n },
  });

  it('are booked as pool fees when the receipt states them apart from the money taken out', async () => {
    const lines = receiptLines({ ...exited, feesCollected: [{ token: USDC, amount: 400_000n }, { token: USDT0, amount: 300_000n }] }, PRICED);
    expect(lines.map((l) => [l.side, l.source, l.token, l.amount, l.usd, l.txId])).toEqual([
      ['cost', 'network-fee', 'HBAR', 500_000n, 0.00025, tx(21)],
      ['cost', 'network-fee', 'HBAR', 1_500_000n, 0.00075, tx(22)],
      ['revenue', 'pool-fees', 'USDC', 400_000n, 0.4, tx(22)],
      ['revenue', 'pool-fees', USDT0, 300_000n, 0.29994, tx(22)],
    ]);
    expect(lines[2]!.note).toBe(`fees that came out with the exit from ${STABLE}`);
    expect(lines[1]!.note).toBe(`exit at ${STABLE}: take 100% of position 31 out`);
    // The money taken out is capital: the half-million dollars' worth of tokens is in no line.
    expect(totalsOf(lines).revenueUsd).toBe(0.69994);
    const books = fresh();
    for (const line of lines) await books.add(line);
    expect(books.all()).toHaveLength(4);
  });

  it('are never booked above what the exit returned of that token', () => {
    const lines = receiptLines({ ...exited, feesCollected: [{ token: USDC, amount: 999_000_000n }, { token: '0.0.999', amount: 5n }, { token: USDT0, amount: 0n }] }, PRICED);
    const fees = lines.filter((l) => l.source === 'pool-fees');
    expect(fees.map((l) => [l.token, l.amount])).toEqual([['USDC', 250_400_000n]]);
    expect(fees[0]!.note).toContain('the receipt states 999000000 in fees and only 250400000 returned, so the smaller is booked');
  });

  it('are not guessed when the receipt does not state them: the exit’s fee line says so', () => {
    const lines = receiptLines(exited, PRICED);
    expect(lines.map((l) => l.source)).toEqual(['network-fee', 'network-fee']);
    expect(lines[0]!.note).toBe(`exit at ${STABLE}: associate 0.0.10282787`);
    expect(lines[1]!.note).toBe(
      `exit at ${STABLE}: take 100% of position 31 out; pool fees that came out with this exit are not stated apart from the money taken out, so none are booked as revenue for it`,
    );
    // With no step list the one fee line carries the note.
    const whole = receiptLines({ ...exited, steps: [] }, PRICED);
    expect(whole).toHaveLength(1);
    expect(whole[0]!.note).toMatch(/^exit at .*; pool fees that came out with this exit are not stated apart/);
  });

  it('says nothing of fees where there is no liquidity position, or where the receipt states there were none', () => {
    const { position: _position, ...sold } = exited; // a held token sold back: no position, no pool fees of its own
    expect(receiptLines(sold, PRICED).every((l) => !(l.note ?? '').includes('not stated apart'))).toBe(true);
    const none = receiptLines({ ...exited, feesCollected: [] }, PRICED);
    expect(none.map((l) => l.source)).toEqual(['network-fee', 'network-fee']);
    expect(none.every((l) => !(l.note ?? '').includes('not stated apart'))).toBe(true);
    // Fees named on an enter or a swap are not revenue of that action.
    expect(receiptLines({ ...exited, action: 'swap', feesCollected: [{ token: USDC, amount: 1n }] }, PRICED).some((l) => l.side === 'revenue')).toBe(false);
  });
});

describe('an action that stopped after some of its transactions had run', () => {
  const allow = { what: 'allow 0.0.3949434 to take 5000000 of 0.0.456858', txId: tx(40), url: 'u40', consensusAt: at(40), feeTinybar: 2_000_000n, gasUsed: 0 };
  const takeBack = { what: 'take back the unused allowance of 5000000 0.0.456858 from 0.0.3949434', txId: tx(42), url: 'u42', consensusAt: at(42), feeTinybar: 2_100_000n, gasUsed: 0 };
  const failedTx = tx(41);

  it('books the fee of each transaction that did run, from the steps the error carries', async () => {
    const refused = Object.assign(new VenueRefused('simulation-failed', 'swap would fail: STF'), { steps: [allow, takeBack] });
    const steps = ranStepsOf(refused);
    expect(steps).toEqual([
      { what: allow.what, txId: tx(40), consensusAt: at(40), feeTinybar: 2_000_000n, url: 'u40' },
      { what: takeBack.what, txId: tx(42), consensusAt: at(42), feeTinybar: 2_100_000n, url: 'u42' },
    ]);
    const lines = unfinishedActionLines({ action: 'swap', venueId: MOVING, steps }, PRICED);
    expect(lines).toEqual([
      { side: 'cost', source: 'failed-action', at: at(40), usd: 0.001, token: 'HBAR', amount: 2_000_000n, txId: tx(40), url: 'u40', note: `failed: swap at ${MOVING} did not go through; this step had run and was charged: ${allow.what}` },
      { side: 'cost', source: 'failed-action', at: at(42), usd: 0.00105, token: 'HBAR', amount: 2_100_000n, txId: tx(42), url: 'u42', note: `failed: swap at ${MOVING} did not go through; this step had run and was charged: ${takeBack.what}` },
    ]);
    const books = fresh();
    for (const line of lines) await books.add(line);
    expect(totalsByLine(books.all())).toEqual({ 'cost/failed-action': { lines: 2, usd: 0.00205 } });
  });

  it('reads steps kept the way the adapters’ runner keeps them, and leaves the failed transaction to its own line', async () => {
    // A runner holds each step as { what, outcome }; the transaction that failed has no outcome and is not among them.
    const outcome = (step: typeof allow) => ({ txId: step.txId, consensusAt: step.consensusAt, url: step.url, feeTinybar: step.feeTinybar, hbarDelta: -step.feeTinybar, tokenDeltas: {}, nfts: [], callResult: null, gasUsed: 0 });
    const failed = Object.assign(new TxFailed('CONTRACT_REVERT_EXECUTED', 'STF', failedTx), { steps: [allow, takeBack].map((step) => ({ what: step.what, outcome: outcome(step) })) });
    const steps = ranStepsOf(failed);
    expect(steps.map((s) => [s.txId, s.feeTinybar, s.what])).toEqual([
      [tx(40), 2_000_000n, allow.what],
      [tx(42), 2_100_000n, takeBack.what],
    ]);
    const books = fresh();
    for (const line of unfinishedActionLines({ action: 'swap', venueId: MOVING, steps, failedTxId: failed.txId }, PRICED)) await books.add(line);
    // The failed transaction's own fee comes from its public record, as before, under its own id.
    await books.add(failedActionLine({ at: at(41), tinybar: 4_000_000n, usdPerHbar: RATE, txId: failedTx, what: `swap in ${MOVING}: CONTRACT_REVERT_EXECUTED` }));
    expect(books.all().map((l) => [l.source, l.txId, l.amount])).toEqual([
      ['failed-action', tx(40), 2_000_000n],
      ['failed-action', tx(42), 2_100_000n],
      ['failed-action', failedTx, 4_000_000n],
    ]);
    expect(totalsOf(books.all()).costUsd).toBe(0.00405);
    // A step that names the failed transaction is not booked a second time under this path.
    const withFailed = [...steps, { what: 'the swap', txId: failedTx, consensusAt: at(41), feeTinybar: 4_000_000n }];
    expect(unfinishedActionLines({ action: 'swap', venueId: MOVING, steps: withFailed, failedTxId: failedTx }, PRICED)).toHaveLength(2);
  });

  it('gives no steps for an error that carries none, and skips what is not a step', () => {
    expect(ranStepsOf(new VenueRefused('no-position', 'no open position'))).toEqual([]);
    expect(ranStepsOf(new TxFailed('INSUFFICIENT_GAS', '', failedTx))).toEqual([]);
    expect(ranStepsOf(new Error('boom'))).toEqual([]);
    expect(ranStepsOf('boom')).toEqual([]);
    expect(ranStepsOf(null)).toEqual([]);
    expect(ranStepsOf({ steps: 'two' })).toEqual([]);
    const mixed = { steps: [null, 7, { what: 'no record' }, { txId: tx(1), consensusAt: at(1), feeTinybar: 5 }, { txId: tx(2), consensusAt: at(2), feeTinybar: 5n }] };
    expect(ranStepsOf(mixed)).toEqual([{ what: 'a step of the action', txId: tx(2), consensusAt: at(2), feeTinybar: 5n }]);
    // Nothing ran, or nothing was charged: no lines.
    expect(unfinishedActionLines({ action: 'enter', venueId: MOVING, steps: [] }, PRICED)).toEqual([]);
    expect(unfinishedActionLines({ action: 'enter', venueId: MOVING, steps: [{ what: 'free', txId: tx(3), consensusAt: at(3), feeTinybar: 0n }] }, PRICED)).toEqual([]);
  });

  it('books the steps without an HBAR price too, at zero dollars and labelled', () => {
    const lines = unfinishedActionLines({ action: 'enter', venueId: MOVING, steps: [allow] }, { network: 'mainnet' });
    expect(lines).toMatchObject([{ source: 'failed-action', amount: 2_000_000n, usd: 0 }]);
    expect(isUnpriced(lines[0]!)).toBe(true);
  });
});

describe('the totals and the hourly statement', () => {
  const sale = (minute: number, from: string, usd: number, source: 'check-sale' | 'watch-sale' = 'check-sale'): LedgerEntry => ({
    side: 'revenue',
    source,
    at: at(minute),
    usd,
    token: 'USDC',
    amount: BigInt(Math.round(usd * 1_000_000)),
    txId: tx(minute),
    counterparty: from,
  });

  async function filled(): Promise<Books> {
    const books = fresh();
    await books.add(sale(1, ALICE, 0.05));
    await books.add(sale(2, ALICE, 0.05)); // the same payer again: still one payer
    await books.add(sale(3, BOB, 0.25, 'watch-sale'));
    await books.add(sale(4, TEAM, 0.05)); // the team testing its own shop
    await books.add(ownerFundingLine({ at: at(5), txId: tx(5), from: OWNER, token: 'USDC', amount: 500_000_000n, usd: 500 }));
    for (const line of receiptLines(receipt({ txId: tx(6), consensusAt: at(6), received: [{ token: USDC, amount: 310_000n }, { token: USDT0, amount: 290_000n }] }), PRICED)) await books.add(line);
    await books.add(networkFeeLine({ at: at(7), tinybar: 200_000_000n, usdPerHbar: RATE, txId: tx(7) }));
    await books.add(marketRewardLine({ at: at(8), tinybar: 400_000_000n, usdPerHbar: RATE, txId: tx(8), questionId: 'q-1' }));
    await books.add(inferenceEstimateLine({ at: at(9), usd: 1.75, basis: '35 model calls at list price' }));
    return books;
  }

  it('give revenue, cost and net, with the owner’s money and the team’s tests kept apart', async () => {
    const books = await filled();
    const snapshot = await books.snapshot({ periodStart: at(0), at: at(30), capital: { startUsd: 500, nowUsd: 500, holdUsd: 500, ghostUsd: 500, twinUsd: 500 } });
    const summary = summaryOf(snapshot.entries);
    expect(summary).toEqual({
      revenueUsd: 0.949942,
      salesUsd: 0.35,
      poolFeesUsd: 0.599942,
      outsidePayers: 2,
      costUsd: 0.301,
      netUsd: 0.648942,
      inferenceEstimateUsd: 1.75,
      spentUsd: 2.051,
      netAfterInferenceUsd: -1.101058,
      ownerFundingUsd: 500,
      teamTestsUsd: 0.05,
      otherNotRevenueUsd: 0,
      unpricedLines: 0,
    });
    // The published totals count the model estimate as cost: revenue, spent and the net after it, to the millionth.
    expect({ revenueUsd: summary.revenueUsd, costUsd: summary.spentUsd, operatingProfitUsd: summary.netAfterInferenceUsd }).toEqual(snapshot.totals);
    // The estimate is part of what was spent, never more than it.
    expect(summary.inferenceEstimateUsd).toBeLessThanOrEqual(summary.spentUsd);
    expect(summary.spentUsd).toBeCloseTo(summary.costUsd + summary.inferenceEstimateUsd, 9);
  });

  it('make one sentence the agent can publish', async () => {
    const books = await filled();
    const { summary, line } = await books.statement({ periodStart: at(0), at: at(30) });
    expect(line).toBe('earned $0.95: $0.35 from 2 payers who are not the team and $0.60 in pool fees, spent $2.05, of which model inference $1.75 (an estimate)');
    expect(line).toBe(statementLine(summary));
    // With no pool fees it is the plain sentence.
    const shopOnly = summaryOf([sale(1, ALICE, 0.05), sale(2, BOB, 0.25), networkFeeLine({ at: at(3), tinybar: 200_000_000n, usdPerHbar: RATE, txId: tx(3) }), inferenceEstimateLine({ at: at(4), usd: 0.4, basis: 'eight model calls' })]);
    expect(statementLine(shopOnly)).toBe('earned $0.30 from 2 payers who are not the team, spent $0.50, of which model inference $0.40 (an estimate)');
    expect(statementLine(summaryOf([sale(1, ALICE, 0.05)]))).toBe('earned $0.05 from 1 payer who is not the team, spent $0.00, of which model inference $0.00 (an estimate)');
    expect(statementLine(summaryOf([]))).toBe('earned $0.00 from 0 payers who are not the team, spent $0.00, of which model inference $0.00 (an estimate)');
    // A figure under a cent is shown, not rounded away.
    expect(statementLine(summaryOf([networkFeeLine({ at: at(3), tinybar: 1_000_000n, usdPerHbar: RATE, txId: tx(3) })]))).toContain('spent $0.0005,');
  });

  it('never count the team, an unidentified payer or the owner among the payers or in what was earned', async () => {
    const books = fresh();
    await books.add(sale(1, TEAM, 5));
    await books.add(ownerFundingLine({ at: at(2), txId: tx(2), from: OWNER, token: 'USDC', amount: 2_000_000_000n, usd: 2000 }));
    await books.add({ side: 'not-revenue', source: 'unidentified-payer', at: at(3), usd: 0.05, token: 'USDC', amount: 50_000n, txId: tx(3), counterparty: BOB });
    await books.add({ side: 'not-revenue', source: 'bond-return', at: at(4), usd: 10, token: 'USDC', amount: 10_000_000n, txId: tx(4) });
    const { summary, line } = await books.statement({ periodStart: at(0), at: at(30) });
    expect(summary).toMatchObject({ revenueUsd: 0, outsidePayers: 0, netUsd: 0, ownerFundingUsd: 2000, teamTestsUsd: 5, otherNotRevenueUsd: 10.05 });
    expect(line).toBe('earned $0.00 from 0 payers who are not the team, spent $0.00, of which model inference $0.00 (an estimate)');
  });

  it('say how many lines had no price, since those count as zero', async () => {
    const books = fresh();
    for (const line of receiptLines(receipt({ received: [{ token: USDT0, amount: 290_000n }] }), { network: 'mainnet' })) await books.add(line);
    const { summary, line } = await books.statement({ periodStart: at(0), at: at(30) });
    expect(summary.unpricedLines).toBe(2);
    expect(line).toBe('earned $0.00 from 0 payers who are not the team, spent $0.00, of which model inference $0.00 (an estimate); 2 lines have no price and count as zero');
  });
});
