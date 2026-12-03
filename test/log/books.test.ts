import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BookEntry, LogMessage, LogRef, PublicLog } from '../../src/types.js';
import { Books, booksMessage, classifyPayment, isTeamWallet, publishBooks, snapshotHash, totalsOf } from '../../src/log/books.js';
import { canonicalJson, decodeJson, encodeJson, hashOf } from '../../src/log/codec.js';

const TEAM = ['0.0.7001', '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01'];
const CUSTOMER = '0.0.424242';
const CAPITAL = { startUsd: 500, nowUsd: 503, holdUsd: 498, ghostUsd: 501, twinUsd: 500 };
const at = (minute: number): string => `2026-12-04T10:${String(minute).padStart(2, '0')}:00.000Z`;

const fresh = (): Books => new Books({ file: join(mkdtempSync(join(tmpdir(), 'stakeout-books-')), 'books.jsonl'), teamWallets: TEAM });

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

describe('team wallets', () => {
  it('are matched by account id or address, whatever the letter case', () => {
    expect(isTeamWallet('0.0.7001', TEAM)).toBe(true);
    expect(isTeamWallet('0xabcdef0123456789abcdef0123456789abcdef01', TEAM)).toBe(true);
    expect(isTeamWallet(' 0.0.7001 ', TEAM)).toBe(true);
    expect(isTeamWallet(CUSTOMER, TEAM)).toBe(false);
    expect(isTeamWallet(undefined, TEAM)).toBe(false);
  });

  it('pay for tests, customers pay revenue', () => {
    expect(classifyPayment({ from: '0.0.7001', source: 'check-sale' }, TEAM)).toEqual({ side: 'not-revenue', source: 'team-test' });
    expect(classifyPayment({ from: CUSTOMER, source: 'check-sale' }, TEAM)).toEqual({ side: 'revenue', source: 'check-sale' });
    expect(classifyPayment({ from: CUSTOMER, source: 'watch-sale' }, TEAM)).toEqual({ side: 'revenue', source: 'watch-sale' });
  });
});

describe('the books file', () => {
  it('keeps lines as JSON lines and reads them back with their amounts intact', () => {
    const books = fresh();
    books.add(sale(1, CUSTOMER, '0.0.424242@1.000000001'));
    books.add(fee(2, '0.0.7002@2.000000001', 482_290n, 0.00025));
    const lines = readFileSync(books.file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('"amount":{"$bigint":"50000"}');
    expect(books.all().map((e) => e.amount)).toEqual([50_000n, 482_290n]);
  });

  it('books a team wallet’s payment as a test even when the caller says revenue', () => {
    const books = fresh();
    const stored = books.add(sale(1, '0.0.7001', '0.0.7001@1.000000001'));
    expect(stored.side).toBe('not-revenue');
    expect(stored.source).toBe('team-test');
    expect(stored.note).toMatch(/team wallet/);
    expect(books.all()[0]!.side).toBe('not-revenue');
  });

  it('refuses a money line with no transaction id, and a sale with no payer', () => {
    const books = fresh();
    const { txId: _tx, ...noTx } = fee(1, 'x', 1n, 0.01);
    expect(() => books.add(noTx as BookEntry)).toThrow(/transaction/);
    const { counterparty: _c, ...noPayer } = sale(1, CUSTOMER, 'tx1');
    expect(() => books.add(noPayer as BookEntry)).toThrow(/paying account/);
    expect(books.all()).toEqual([]);
  });

  it('lets a disclosed line stand without a transaction id', () => {
    const books = fresh();
    books.add({ side: 'disclosed', source: 'inference-on-owner-plan', at: at(1), usd: 1.2, token: 'USDC', amount: 0n, note: 'model calls on the owner’s plan' });
    expect(books.all()).toHaveLength(1);
  });

  it('refuses the same line twice, and a line of the wrong shape', () => {
    const books = fresh();
    books.add(sale(1, CUSTOMER, 'tx1'));
    expect(() => books.add(sale(2, CUSTOMER, 'tx1'))).toThrow(/already in the books/);
    expect(() => books.add({ ...sale(3, CUSTOMER, 'tx3'), source: 'network-fee' } as unknown as BookEntry)).toThrow(/not a book line/);
    expect(() => books.add({ ...sale(3, CUSTOMER, 'tx3'), amount: 5 } as unknown as BookEntry)).toThrow(/not a book line/);
    expect(() => books.add({ ...sale(3, CUSTOMER, 'tx3'), usd: -1 })).toThrow(/positive/);
    expect(() => books.add({ ...sale(3, CUSTOMER, 'tx3'), extra: true } as unknown as BookEntry)).toThrow(/not a book line/);
  });

  it('never writes a line it could not read back', () => {
    const books = fresh();
    const stored = books.add({ ...sale(1, '0.0.7001', 'tx1'), note: 'n'.repeat(4000) });
    expect(stored.side).toBe('not-revenue');
    expect(stored.note).toHaveLength(4000);
    expect(stored.note).toMatch(/team wallet: booked as a test, not as revenue \(was check-sale\)$/);
    expect(() => books.add({ ...fee(2, 'tx2', 10n ** 78n, 0.01) })).toThrow(/not a book line/);
    expect(books.all()).toEqual([stored]);
  });

  it('stops on a damaged line instead of leaving it out', () => {
    const books = fresh();
    books.add(sale(1, CUSTOMER, 'tx1'));
    writeFileSync(books.file, readFileSync(books.file, 'utf8') + '{"side":"cost"\n');
    expect(() => books.all()).toThrow(/line 2/);
  });
});

describe('a snapshot', () => {
  function filled(): Books {
    const books = fresh();
    books.add(sale(1, CUSTOMER, 'tx1'));
    books.add(sale(2, '0.0.7001', 'tx2')); // the team testing its own shop
    books.add({ side: 'revenue', source: 'pool-fees', at: at(3), usd: 0.31, token: 'USDC', amount: 310_000n, txId: 'tx3' });
    books.add(fee(4, 'tx4', 482_290n, 0.00025));
    books.add({ side: 'cost', source: 'data-purchase', at: at(5), usd: 0.1, token: 'USDC', amount: 100_000n, txId: 'tx5', counterparty: '0.0.99' });
    books.add({ side: 'not-revenue', source: 'owner-funding', at: at(6), usd: 500, token: 'USDC', amount: 500_000_000n, txId: 'tx6' });
    books.add({ side: 'disclosed', source: 'inference-on-owner-plan', at: at(7), usd: 2, token: 'USDC', amount: 0n });
    books.add(sale(40, CUSTOMER, 'tx8')); // after the period
    return books;
  }

  it('totals revenue and cost only, and leaves tests, funding and disclosed lines out', () => {
    const snapshot = filled().snapshot({ periodStart: at(0), at: at(30), capital: CAPITAL });
    expect(snapshot.entries).toHaveLength(7);
    expect(snapshot.totals).toEqual({ revenueUsd: 0.36, costUsd: 0.10025, operatingProfitUsd: 0.25975 });
    expect(snapshot.capital).toEqual(CAPITAL);
  });

  it('sums without floating-point drift', () => {
    const entries = Array.from({ length: 10 }, (_v, i) => sale(i, CUSTOMER, `t${i}`)).map((e) => ({ ...e, usd: 0.1 }));
    expect(totalsOf(entries).revenueUsd).toBe(1);
  });

  it('never counts a team payment as revenue, even if the file was edited to say so', () => {
    const books = filled();
    const edited = readFileSync(books.file, 'utf8').replace('"side":"not-revenue","source":"team-test"', '"side":"revenue","source":"check-sale"');
    expect(edited).not.toBe(readFileSync(books.file, 'utf8'));
    writeFileSync(books.file, edited);
    const snapshot = books.snapshot({ periodStart: at(0), at: at(30), capital: CAPITAL });
    expect(snapshot.totals.revenueUsd).toBe(0.36);
    expect(snapshot.entries.filter((e) => e.source === 'team-test')).toHaveLength(1);
  });

  it('has a hash that changes with any line and can be recomputed from the file', () => {
    const books = filled();
    const input = { periodStart: at(0), at: at(30), capital: CAPITAL };
    const first = snapshotHash(books.snapshot(input));
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(snapshotHash(new Books({ file: books.file, teamWallets: TEAM }).snapshot(input))).toBe(first);
    books.add(fee(8, 'tx9', 1n, 0.000001));
    expect(snapshotHash(books.snapshot(input))).not.toBe(first);
  });

  it('refuses a period that runs backwards', () => {
    expect(() => filled().snapshot({ periodStart: at(30), at: at(0), capital: CAPITAL })).toThrow(/in that order/);
  });

  it('is published as its hash and totals', async () => {
    const snapshot = filled().snapshot({ periodStart: at(0), at: at(30), capital: CAPITAL });
    const sent: LogMessage[] = [];
    const ref: LogRef = { topicId: '0.0.502', sequenceNumber: 1, consensusAt: at(31), url: 'https://hashscan.io/testnet/transaction/1.000000001' };
    const log: PublicLog = { publish: async (msg) => (sent.push(msg), ref), read: async () => [] };
    const published = await publishBooks(log, snapshot);
    expect(published).toEqual({ ref, hash: snapshotHash(snapshot) });
    expect(sent).toEqual([booksMessage(snapshot)]);
    expect(sent[0]).toMatchObject({ type: 'books', totals: snapshot.totals, capital: CAPITAL, at: at(30) });
  });
});
