// A sale from the shop's door to the books, with nothing in between replaced: a real x402 client
// pays the real shop, the shop builds the line, and the real books write it to a file. The shop
// and the books are given the same team-wallet reader, which is the point of the test: the team
// list names a wallet by its EVM address, while Hedera records the payer by account id.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Books } from '../../src/log/books.js';
import { teamWallets, type AccountLookup } from '../../src/log/team-wallets.js';
import type { Confirmation, Sale } from '../../src/shop/book.js';
import { makeBuyer } from '../../src/shop/buyer.js';
import { HBAR_ASSET, priceFor } from '../../src/shop/pricing.js';
import { createShop } from '../../src/shop/server.js';
import type { XrayReport } from '../../src/shop/xray.js';
import { SELLER, listen, makeLedger, newWallet, profile, stubProfiles } from './helpers.js';

const PRICE = priceFor('testnet');
const VENUE = 'hedera:saucerswap-v2:USDC-HBAR-1500';
const BUYER = '0.0.6001';
const BUYER_ADDRESS = '0xabcdef0123456789abcdef0123456789abcdef01';
const TEAM_LIST = [BUYER_ADDRESS.toUpperCase().replace('0X', '0x')]; // the buyer's wallet, by address only
const OTHER_LIST = ['0x1111111111222222222233333333334444444444']; // somebody else's address
const CAPITAL = { startUsd: 500, nowUsd: 500, holdUsd: 500, ghostUsd: 500, twinUsd: 500 };
const PERIOD = { periodStart: '2026-12-04T00:00:00.000Z', at: '2026-12-04T02:00:00.000Z', capital: CAPITAL };

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!();
});

/** The mirror node's account records: the buyer, and the account behind the other listed address. */
const mirrorNode =
  (up: boolean): AccountLookup =>
  async (name) => {
    if (!up) throw new Error('mirror node unreachable');
    if (name === BUYER || name === BUYER_ADDRESS) return { accountId: BUYER, evmAddress: BUYER_ADDRESS };
    if (name === OTHER_LIST[0]) return { accountId: '0.0.7003', evmAddress: OTHER_LIST[0] };
    return undefined;
  };

async function sellOneRead(list: string[], lookup: AccountLookup) {
  const ledger = makeLedger();
  const buyer = newWallet(BUYER);
  ledger.open(buyer, 1_000_000_000n);
  // One reader of the one list, handed to both.
  const team = teamWallets({ list, lookup });
  const books = new Books({ file: join(mkdtempSync(join(tmpdir(), 'stakeout-sale-')), 'books.jsonl'), team });
  const logs: string[] = [];
  const shop = createShop({
    network: 'testnet',
    payTo: SELLER,
    profiles: stubProfiles([profile()]),
    facilitator: ledger.facilitator,
    books: (entry) => books.add(entry),
    team,
    xray: async (account) => ({ kind: 'xray', account, network: 'testnet', at: 'now', positions: [], tokens: [], notes: [] }) satisfies XrayReport,
    // The public record of the payment: it names the payer by account id, as Hedera does.
    confirm: async (sale: Sale): Promise<Confirmation> => ({
      consensusAt: '2026-12-04T01:02:03.000Z',
      consensusTimestamp: '1796346123.000000001',
      credited: sale.price.amount,
      payers: [buyer.accountId],
    }),
    hbarUsd: async () => 0.05,
    log: (line) => void logs.push(line),
  });
  const server = await listen(shop.app);
  open.push(server.close);
  const pay = makeBuyer({ network: 'testnet', accountId: buyer.accountId, privateKey: buyer.key, seller: SELLER, asset: HBAR_ASSET, maxAmount: PRICE.amount });

  const res = await pay(`${server.url}/read/${VENUE}`);
  expect(res.status).toBe(200);
  await shop.idle();
  // The money really moved, and the line really reached the file: no refusal was swallowed on the way.
  expect(ledger.balances.get(SELLER)).toBe(PRICE.amount);
  expect(logs.filter((line) => line.includes('was not written'))).toEqual([]);
  const lines = books.all();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ txId: ledger.submitted[0], counterparty: BUYER, token: 'HBAR', amount: PRICE.amount, usd: 0.02 });
  return { line: lines[0]!, snapshot: await books.snapshot(PERIOD) };
}

describe('a sale, from the shop into the books', () => {
  it('is revenue when an outsider pays', async () => {
    const { line, snapshot } = await sellOneRead(OTHER_LIST, mirrorNode(true));
    expect(line).toMatchObject({ side: 'revenue', source: 'check-sale' });
    expect(snapshot.totals).toEqual({ revenueUsd: 0.02, costUsd: 0, operatingProfitUsd: 0.02 });
  });

  it('is a test, not revenue, when a team wallet pays, even though the list names it by address and the record by account id', async () => {
    const { line, snapshot } = await sellOneRead(TEAM_LIST, mirrorNode(true));
    expect(line).toMatchObject({ side: 'not-revenue', source: 'team-test' });
    expect(line.note).toContain('the payer is a team wallet');
    expect(snapshot.entries).toHaveLength(1);
    expect(snapshot.entries[0]).toMatchObject({ side: 'not-revenue', source: 'team-test' });
    expect(snapshot.totals).toEqual({ revenueUsd: 0, costUsd: 0, operatingProfitUsd: 0 });
  });

  it('is not revenue when the payer cannot be told from the team', async () => {
    // The same sale as the first test, by the same outsider. The only difference is that the mirror
    // node does not answer, so nobody can say whose account the payer's is.
    const { line, snapshot } = await sellOneRead(OTHER_LIST, mirrorNode(false));
    expect(line).toMatchObject({ side: 'not-revenue', source: 'unidentified-payer' });
    expect(line.note).toContain(`${BUYER} could not be told from a team wallet`);
    expect(snapshot.entries[0]).toMatchObject({ side: 'not-revenue', source: 'unidentified-payer' });
    expect(snapshot.totals).toEqual({ revenueUsd: 0, costUsd: 0, operatingProfitUsd: 0 });
  });
});
