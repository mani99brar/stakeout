import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BookEntry, LogMessage, LogRef, PublicLog } from '../../src/types.js';
import { inferenceEstimateLine, type LedgerEntry } from '../../src/log/book-lines.js';
import { Books, booksMessage, publishBooks, snapshotHash, totalsByLine, totalsOf } from '../../src/log/books.js';
import { canonicalJson, decodeJson, encodeJson, hashOf } from '../../src/log/codec.js';
import { teamWallets, type AccountForms, type AccountLookup, type TeamWallets } from '../../src/log/team-wallets.js';

// The team: one wallet listed by account id, one by its EVM address.
const TEAM_BY_ID = '0.0.7001';
const TEAM_BY_ADDRESS: AccountForms = { accountId: '0.0.7003', evmAddress: '0xabcdef0123456789abcdef0123456789abcdef01' };
const LIST = [TEAM_BY_ID, '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01'];
const CUSTOMER = '0.0.424242';
const CAPITAL = { startUsd: 500, nowUsd: 503, holdUsd: 498, ghostUsd: 501, twinUsd: 500 };
const at = (minute: number): string => `2026-12-04T10:${String(minute).padStart(2, '0')}:00.000Z`;

/** The mirror node as the team reader sees it; `down` makes every lookup fail. */
function mirror() {
  const state = { down: false };
  const accounts: AccountForms[] = [TEAM_BY_ADDRESS, { accountId: CUSTOMER, evmAddress: '0x9999999999888888888877777777776666666666' }];
  const lookup: AccountLookup = async (name) => {
    if (state.down) throw new Error('mirror node unreachable');
    return accounts.find((a) => a.accountId === name || a.evmAddress === name);
  };
  return { state, lookup };
}

const tempFile = (): string => join(mkdtempSync(join(tmpdir(), 'stakeout-books-')), 'books.jsonl');
const fresh = (team: TeamWallets = teamWallets({ list: LIST, lookup: mirror().lookup })): Books => new Books({ file: tempFile(), team });

const sale = (minute: number, from: string, tx: string): BookEntry => ({
  side: 'revenue',
  source: 'check-sale',
  at: at(minute),
  usd: 0.05,
  token: 'USDC',
  amount: 50_000n,
  txId: tx,
  counterparty: from,
});
const fee = (minute: number, tx: string, tinybar: bigint, usd: number): BookEntry => ({
  side: 'cost',
  source: 'network-fee',
  at: at(minute),
  usd,
  token: 'HBAR',
  amount: tinybar,
  txId: tx,
});

describe('the JSON codec', () => {
  it('carries a bigint through text and back', () => {
    const value = { amount: 12_345_678_901_234_567_890n, nested: [{ fee: -5n }], plain: 7 };
    const text = encodeJson(value);
    expect(text).toBe('{"amount":{"$bigint":"12345678901234567890"},"nested":[{"fee":{"$bigint":"-5"}}],"plain":7}');
    expect(decodeJson(text)).toEqual(value);
  });

  it('refuses values that JSON would silently change', () => {
    expect(() => encodeJson({ usd: NaN })).toThrow(/NaN at usd/);
    expect(() => encodeJson({ usd: Infinity })).toThrow(/Infinity/);
    expect(() => encodeJson([undefined])).toThrow(/undefined/);
    expect(() => encodeJson({ when: new Date(0) })).toThrow(/class instance/);
    expect(() => encodeJson(() => 1)).toThrow(/function/);
  });

  it('drops an absent optional field, as plain JSON does', () => {
    expect(encodeJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it('only decodes a bigint from the exact tagged shape', () => {
    expect(decodeJson('{"$bigint":"12"}')).toBe(12n);
    expect(decodeJson('{"$bigint":"12","x":1}')).toEqual({ $bigint: '12', x: 1 });
    expect(decodeJson('{"$bigint":"1e3"}')).toEqual({ $bigint: '1e3' });
    expect(decodeJson('{"$bigint":12}')).toEqual({ $bigint: 12 });
    expect(decodeJson(`{"$bigint":"${'9'.repeat(79)}"}`)).toEqual({ $bigint: '9'.repeat(79) });
  });

  it('gives one canonical text whatever order the keys were written in', () => {
    expect(canonicalJson({ b: 1, a: { d: 2n, c: [3, { z: 1, y: 2 }] } })).toBe('{"a":{"c":[3,{"y":2,"z":1}],"d":{"$bigint":"2"}},"b":1}');
    expect(hashOf({ a: 1, b: 2 })).toBe(hashOf({ b: 2, a: 1 }));
    expect(hashOf({ a: 1 })).not.toBe(hashOf({ a: 2 }));
  });

  it('keeps a key named __proto__ as data', () => {
    const parsed = decodeJson('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(encodeJson(parsed)).toBe('{"__proto__":{"polluted":true}}');
  });
});

describe('the books file', () => {
  it('keeps lines as JSON lines and reads them back with their amounts intact', async () => {
    const books = fresh();
    await books.add(sale(1, CUSTOMER, '0.0.424242@1.000000001'));
    await books.add(fee(2, '0.0.7002@2.000000001', 482_290n, 0.00025));
    const lines = readFileSync(books.file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"amount":{"$bigint":"50000"}');
    expect(books.all().map((e) => e.amount)).toEqual([50_000n, 482_290n]);
    expect(books.all()[0]).toMatchObject({ side: 'revenue', source: 'check-sale', counterparty: CUSTOMER });
  });

  it('books a team wallet’s payment as a test even when the caller says revenue', async () => {
    const books = fresh();
    const stored = await books.add(sale(1, TEAM_BY_ID, '0.0.7001@1.000000001'));
    expect(stored.side).toBe('not-revenue');
    expect(stored.source).toBe('team-test');
    expect(stored.note).toMatch(/team wallet/);
    expect(books.all()[0]!.side).toBe('not-revenue');
  });

  it('knows a team wallet under its other name: listed by address, paying by account id', async () => {
    const books = fresh();
    const byId = await books.add(sale(1, TEAM_BY_ADDRESS.accountId, 'tx1'));
    expect(byId).toMatchObject({ side: 'not-revenue', source: 'team-test', counterparty: TEAM_BY_ADDRESS.accountId });
    const byAddress = await books.add(sale(2, TEAM_BY_ADDRESS.evmAddress!.toUpperCase().replace('0X', '0x'), 'tx2'));
    expect(byAddress).toMatchObject({ side: 'not-revenue', source: 'team-test' });
    expect(totalsOf(books.all()).revenueUsd).toBe(0);
  });

  it('does not count a payer it cannot tell from the team, and labels the line so', async () => {
    const net = mirror();
    net.state.down = true;
    const books = fresh(teamWallets({ list: LIST, lookup: net.lookup }));
    const stored = await books.add(sale(1, CUSTOMER, 'tx1'));
    expect(stored).toMatchObject({ side: 'not-revenue', source: 'unidentified-payer', counterparty: CUSTOMER });
    expect(stored.note).toBe('the payer could not be told from a team wallet: not counted as revenue (was check-sale)');
    expect(totalsOf(books.all())).toEqual({ revenueUsd: 0, costUsd: 0, operatingProfitUsd: 0 });
    // A reader that throws outright is treated the same way.
    const broken = fresh({ listed: [], classify: async () => Promise.reject(new Error('boom')), isTeam: async () => false });
    expect(await broken.add(sale(1, CUSTOMER, 'tx1'))).toMatchObject({ side: 'not-revenue', source: 'unidentified-payer' });
  });

  it('refuses a money line with no transaction id, and a sale with no payer', async () => {
    const books = fresh();
    const { txId: _tx, ...noTx } = fee(1, 'x', 1n, 0.01);
    await expect(books.add(noTx as BookEntry)).rejects.toThrow(/transaction/);
    const { counterparty: _c, ...noPayer } = sale(1, CUSTOMER, 'tx1');
    await expect(books.add(noPayer as BookEntry)).rejects.toThrow(/paying account/);
    for (const source of ['venue-fee', 'failed-action', 'market-reward'] as const) {
      await expect(books.add({ ...noTx, source } as LedgerEntry)).rejects.toThrow(/transaction/);
    }
    expect(books.all()).toEqual([]);
  });

  it('lets a disclosed line stand without a transaction id, as long as it says it is an estimate', async () => {
    const books = fresh();
    await books.add(inferenceEstimateLine({ at: at(1), usd: 1.2, basis: '40 model calls at list price' }));
    await books.add({ side: 'disclosed', source: 'inference-on-owner-plan', at: at(2), usd: 2, token: 'USDC', amount: 0n, note: 'Estimate: one deep review' });
    expect(books.all().map((e) => e.note)).toEqual(['estimate: 40 model calls at list price', 'Estimate: one deep review']);
    const bare: BookEntry = { side: 'disclosed', source: 'inference-on-owner-plan', at: at(3), usd: 2, token: 'USDC', amount: 0n };
    await expect(books.add(bare)).rejects.toThrow(/estimate/);
    await expect(books.add({ ...bare, note: 'model calls on the owner’s plan' })).rejects.toThrow(/estimate/);
    expect(books.all()).toHaveLength(2);
  });

  it('refuses the same line twice, and a line of the wrong shape', async () => {
    const books = fresh();
    await books.add(sale(1, CUSTOMER, 'tx1'));
    await expect(books.add(sale(2, CUSTOMER, 'tx1'))).rejects.toThrow(/already in the books/);
    await expect(books.add({ ...sale(3, CUSTOMER, 'tx3'), source: 'network-fee' } as unknown as BookEntry)).rejects.toThrow(/not a book line/);
    await expect(books.add({ ...sale(3, CUSTOMER, 'tx3'), source: 'venue-fee' } as unknown as BookEntry)).rejects.toThrow(/not a book line/);
    await expect(books.add({ ...sale(3, CUSTOMER, 'tx3'), amount: 5 } as unknown as BookEntry)).rejects.toThrow(/not a book line/);
    await expect(books.add({ ...sale(3, CUSTOMER, 'tx3'), usd: -1 })).rejects.toThrow(/positive/);
    await expect(books.add({ ...sale(3, CUSTOMER, 'tx3'), extra: true } as unknown as BookEntry)).rejects.toThrow(/not a book line/);
    expect(books.all()).toHaveLength(1);
  });

  it('never writes a line it could not read back', async () => {
    const books = fresh();
    const stored = await books.add({ ...sale(1, TEAM_BY_ID, 'tx1'), note: 'n'.repeat(4000) });
    expect(stored.side).toBe('not-revenue');
    expect(stored.note).toHaveLength(4000);
    expect(stored.note).toMatch(/team wallet: booked as a test, not as revenue \(was check-sale\)$/);
    await expect(books.add({ ...fee(2, 'tx2', 10n ** 78n, 0.01) })).rejects.toThrow(/not a book line/);
    expect(books.all()).toEqual([stored]);
  });

  it('stops on a damaged line instead of leaving it out', async () => {
    const books = fresh();
    await books.add(sale(1, CUSTOMER, 'tx1'));
    writeFileSync(books.file, readFileSync(books.file, 'utf8') + '{"side":"cost"\n');
    expect(() => books.all()).toThrow(/line 2/);
  });
});

describe('a snapshot', () => {
  async function filled(team?: TeamWallets): Promise<Books> {
    const books = fresh(team);
    await books.add(sale(1, CUSTOMER, 'tx1'));
    await books.add(sale(2, TEAM_BY_ID, 'tx2')); // the team testing its own shop
    await books.add({ side: 'revenue', source: 'pool-fees', at: at(3), usd: 0.31, token: 'USDC', amount: 310_000n, txId: 'tx3' });
    await books.add(fee(4, 'tx4', 482_290n, 0.00025));
    await books.add({ side: 'cost', source: 'data-purchase', at: at(5), usd: 0.1, token: 'USDC', amount: 100_000n, txId: 'tx5', counterparty: '0.0.99' });
    await books.add({ side: 'not-revenue', source: 'owner-funding', at: at(6), usd: 500, token: 'USDC', amount: 500_000_000n, txId: 'tx6' });
    await books.add(inferenceEstimateLine({ at: at(7), usd: 2, basis: 'model calls at list price' }));
    await books.add(sale(40, CUSTOMER, 'tx8')); // after the period
    return books;
  }

  it('totals revenue and cost, counts the model estimate as cost, and leaves tests and funding out', async () => {
    const snapshot = await (await filled()).snapshot({ periodStart: at(0), at: at(30), capital: CAPITAL });
    expect(snapshot.entries).toHaveLength(7);
    expect(snapshot.totals).toEqual({ revenueUsd: 0.36, costUsd: 2.10025, operatingProfitUsd: -1.74025 });
    expect(snapshot.capital).toEqual(CAPITAL);
  });

  it('sums without floating-point drift', () => {
    const entries = Array.from({ length: 10 }, (_v, i) => sale(i, CUSTOMER, `t${i}`)).map((e) => ({ ...e, usd: 0.1 }));
    expect(totalsOf(entries).revenueUsd).toBe(1);
    expect(totalsByLine(entries)).toEqual({ 'revenue/check-sale': { lines: 10, usd: 1 } });
  });

  it('never counts a team payment as revenue, even if the file was edited to say so', async () => {
    const books = await filled();
    const edited = readFileSync(books.file, 'utf8').replace('"side":"not-revenue","source":"team-test"', '"side":"revenue","source":"check-sale"');
    expect(edited).not.toBe(readFileSync(books.file, 'utf8'));
    writeFileSync(books.file, edited);
    const snapshot = await books.snapshot({ periodStart: at(0), at: at(30), capital: CAPITAL });
    expect(snapshot.totals.revenueUsd).toBe(0.36);
    expect(snapshot.entries.filter((e) => e.source === 'team-test')).toHaveLength(1);
  });

  it('leaves a sale out of revenue while its payer cannot be told from the team', async () => {
    const net = mirror();
    const books = await filled(teamWallets({ list: LIST, lookup: net.lookup }));
    const input = { periodStart: at(0), at: at(30), capital: CAPITAL };
    // Built by a reader that has not resolved the list yet, with the mirror node down.
    net.state.down = true;
    const blind = await new Books({ file: books.file, team: teamWallets({ list: LIST, lookup: net.lookup }) }).snapshot(input);
    expect(blind.totals.revenueUsd).toBe(0.31); // pool fees only
    expect(blind.entries.find((e) => e.txId === 'tx1')).toMatchObject({ side: 'not-revenue', source: 'unidentified-payer' });
    // The file itself was not changed: with the mirror node back, the sale counts again.
    net.state.down = false;
    const clear = await new Books({ file: books.file, team: teamWallets({ list: LIST, lookup: net.lookup }) }).snapshot(input);
    expect(clear.totals.revenueUsd).toBe(0.36);
  });

  it('has a hash that changes with any line and can be recomputed from the file', async () => {
    const books = await filled();
    const input = { periodStart: at(0), at: at(30), capital: CAPITAL };
    const first = snapshotHash(await books.snapshot(input));
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    const again = new Books({ file: books.file, team: teamWallets({ list: LIST, lookup: mirror().lookup }) });
    expect(snapshotHash(await again.snapshot(input))).toBe(first);
    await books.add(fee(8, 'tx9', 1n, 0.000001));
    expect(snapshotHash(await books.snapshot(input))).not.toBe(first);
  });

  it('refuses a period that runs backwards', async () => {
    await expect((await filled()).snapshot({ periodStart: at(30), at: at(0), capital: CAPITAL })).rejects.toThrow(/in that order/);
  });

  it('is published as its hash and totals', async () => {
    const snapshot = await (await filled()).snapshot({ periodStart: at(0), at: at(30), capital: CAPITAL });
    const sent: LogMessage[] = [];
    const ref: LogRef = { topicId: '0.0.502', sequenceNumber: 1, consensusAt: at(31), url: 'https://hashscan.io/testnet/transaction/1.000000001' };
    const log: PublicLog = { publish: async (msg) => (sent.push(msg), ref), read: async () => [] };
    const published = await publishBooks(log, snapshot);
    expect(published).toEqual({ ref, hash: snapshotHash(snapshot) });
    expect(sent).toEqual([booksMessage(snapshot)]);
    expect(sent[0]).toMatchObject({ type: 'books', totals: snapshot.totals, capital: CAPITAL, at: at(30) });
  });
});
