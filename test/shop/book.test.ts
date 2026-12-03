import { describe, expect, it } from 'vitest';
import { bookEntryFor, bookEntryToJson, parseTeamWallets, txUrl, usdValue, type Confirmation, type Sale } from '../../src/shop/book.js';
import { formatPrice, isEntityId, priceFor, x402Network } from '../../src/shop/pricing.js';

const hbar = priceFor('testnet');
const usdc = priceFor('mainnet');
const TX = '0.0.7162784@1796329000.123456789';

const sale = (over: Partial<Sale> = {}): Sale => ({
  route: 'GET /read/:venueId',
  path: '/read/hedera:saucerswap-v2:USDC-HBAR-1500',
  txId: TX,
  payer: '0.0.6001',
  payTo: '0.0.5001',
  price: hbar,
  settledAt: '2026-12-04T00:00:10.000Z',
  ...over,
});

const seen = (over: Partial<Confirmation> = {}): Confirmation => ({
  consensusAt: '2026-12-04T00:00:07.000Z',
  consensusTimestamp: '1796329007.000000001',
  credited: hbar.amount,
  payers: ['0.0.6001'],
  ...over,
});

describe('prices', () => {
  it('charges 0.02 USDC on mainnet and 0.4 HBAR on testnet', () => {
    expect(usdc).toEqual({ asset: '0.0.456858', token: 'USDC', decimals: 6, amount: 20_000n });
    expect(formatPrice(usdc)).toBe('0.02 USDC');
    expect(hbar).toEqual({ asset: '0.0.0', token: 'HBAR', decimals: 8, amount: 40_000_000n });
    expect(formatPrice(hbar)).toBe('0.4 HBAR');
    expect(formatPrice({ ...hbar, amount: 300_000_000n })).toBe('3 HBAR');
    expect(x402Network('mainnet')).toBe('hedera:mainnet');
  });

  it('knows a plain account id from an alias', () => {
    expect(isEntityId('0.0.11717768')).toBe(true);
    for (const bad of ['0.0.0', '0.0.01', '1.0.5', '0x79867c9238165ccdc8b6642685a50ff0a4f5177d', '0.0.5 ', '']) expect(isEntityId(bad), bad).toBe(false);
  });

  it('values USDC at a dollar and HBAR at the given price', () => {
    expect(usdValue(usdc, 20_000n, undefined)).toBe(0.02);
    expect(usdValue(hbar, 40_000_000n, 0.05)).toBe(0.02);
    expect(usdValue(hbar, 40_000_000n, undefined)).toBeUndefined();
  });
});

describe('book lines', () => {
  it('books an outside payer as revenue from a check sale, at the consensus time', () => {
    const entry = bookEntryFor(sale(), { network: 'testnet', teamWallets: ['0.0.9'], hbarUsd: 0.05, confirmation: seen() });
    expect(entry).toEqual({
      side: 'revenue',
      source: 'check-sale',
      at: '2026-12-04T00:00:07.000Z',
      usd: 0.02,
      token: 'HBAR',
      amount: 40_000_000n,
      txId: TX,
      url: 'https://hashscan.io/testnet/transaction/1796329007.000000001',
      counterparty: '0.0.6001',
      note: 'x402 sale of GET /read/:venueId (/read/hedera:saucerswap-v2:USDC-HBAR-1500)',
    });
  });

  it('books a team wallet as a test', () => {
    const entry = bookEntryFor(sale(), { network: 'testnet', teamWallets: ['0.0.6001'], hbarUsd: 0.05, confirmation: seen() });
    expect(entry).toMatchObject({ side: 'not-revenue', source: 'team-test', counterparty: '0.0.6001', amount: 40_000_000n });
    expect(entry.note).toContain('team wallet');
  });

  it('goes by the public record when it names a different payer than the facilitator did', () => {
    const entry = bookEntryFor(sale({ payer: '0.0.6001' }), { network: 'testnet', teamWallets: ['0.0.7777'], hbarUsd: 0.05, confirmation: seen({ payers: ['0.0.7777'] }) });
    expect(entry).toMatchObject({ side: 'not-revenue', source: 'team-test', counterparty: '0.0.7777' });
    expect(entry.note).toContain('the record shows 0.0.7777');
  });

  it('does not call a payment revenue when nobody can say who paid', () => {
    const entry = bookEntryFor(sale({ payer: undefined }), { network: 'testnet', teamWallets: [], hbarUsd: 0.05, confirmation: seen({ payers: ['0.0.6001', '0.0.6002'] }) });
    expect(entry.side).toBe('not-revenue');
    expect(entry.counterparty).toBeUndefined();
    expect(entry.note).toContain('could not be identified');
  });

  it('books what actually arrived when it differs from the quote', () => {
    const entry = bookEntryFor(sale({ price: usdc }), { network: 'mainnet', teamWallets: [], confirmation: seen({ credited: 19_000n }) });
    expect(entry).toMatchObject({ side: 'revenue', token: 'USDC', amount: 19_000n, usd: 0.019 });
    expect(entry.note).toContain('quoted 20000 but 19000 reached the account');
  });

  it('does not call a payment revenue on the facilitator\'s word alone', () => {
    const entry = bookEntryFor(sale(), { network: 'testnet', teamWallets: [] });
    expect(entry).toMatchObject({
      side: 'not-revenue',
      at: '2026-12-04T00:00:10.000Z',
      usd: 0,
      counterparty: '0.0.6001',
      url: 'https://hashscan.io/testnet/transactionsById/0.0.7162784-1796329000-123456789',
    });
    expect(entry.note).toContain('mirror node had not shown');
    expect(entry.note).toContain('no public record confirmed this payment');
    expect(entry.note).not.toContain('team wallet');
    expect(entry.note).toContain('no HBAR price');
  });

  it('still books a team wallet as a team test when the record is missing', () => {
    const entry = bookEntryFor(sale(), { network: 'testnet', teamWallets: ['0.0.6001'], hbarUsd: 0.05 });
    expect(entry).toMatchObject({ side: 'not-revenue', source: 'team-test', counterparty: '0.0.6001' });
    expect(entry.note).toContain('the payer is a team wallet');
  });

  it('does not call a payment revenue when the record shows nothing reaching the account', () => {
    const failed = bookEntryFor(sale(), { network: 'testnet', teamWallets: [], hbarUsd: 0.05, confirmation: seen({ credited: 0n, payers: [] }) });
    expect(failed).toMatchObject({ side: 'not-revenue', amount: 0n, usd: 0 });
    const elsewhere = bookEntryFor(sale(), { network: 'testnet', teamWallets: [], hbarUsd: 0.05, confirmation: seen({ credited: 0n }) });
    expect(elsewhere).toMatchObject({ side: 'not-revenue', amount: 0n });
    expect(elsewhere.note).toContain('nothing reaching the account');
  });

  it('books a test when a team wallet is among several accounts the record shows paying', () => {
    const confirmation = seen({ payers: ['0.0.6001', '0.0.9'] });
    const entry = bookEntryFor(sale({ payer: '0.0.6001' }), { network: 'testnet', teamWallets: ['0.0.9'], hbarUsd: 0.05, confirmation });
    expect(entry).toMatchObject({ side: 'not-revenue', source: 'team-test', counterparty: '0.0.9' });
    const unnamed = bookEntryFor(sale({ payer: undefined }), { network: 'testnet', teamWallets: ['0.0.9'], hbarUsd: 0.05, confirmation });
    expect(unnamed).toMatchObject({ side: 'not-revenue', source: 'team-test', counterparty: '0.0.9' });
  });

  it('writes amounts as strings in JSON', () => {
    const line = bookEntryToJson(bookEntryFor(sale(), { network: 'testnet', teamWallets: [], hbarUsd: 0.05, confirmation: seen() }));
    expect(JSON.parse(line)).toMatchObject({ amount: '40000000', side: 'revenue', txId: TX });
  });

  it('reads the team list, and refuses a blank one', () => {
    expect(parseTeamWallets('0.0.11, 0.0.12')).toEqual(['0.0.11', '0.0.12']);
    expect(parseTeamWallets('none')).toEqual([]);
    for (const bad of [undefined, '', ' ', ',', '0.0.11,', '0.0.11,,0.0.12', 'none,0.0.11', '0x79867c9238165ccdc8b6642685a50ff0a4f5177d']) {
      expect(() => parseTeamWallets(bad), JSON.stringify(bad)).toThrow(/STAKEOUT_TEAM_WALLETS/);
    }
  });

  it('links to the right explorer for each network', () => {
    expect(txUrl('mainnet', TX)).toBe('https://hashscan.io/mainnet/transactionsById/0.0.7162784-1796329000-123456789');
    expect(txUrl('mainnet', TX, '1796329007.000000001')).toBe('https://hashscan.io/mainnet/transaction/1796329007.000000001');
  });
});
