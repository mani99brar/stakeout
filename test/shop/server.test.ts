// The shop end to end, in one process: a real x402 client pays a real express server, and the
// payment is judged by the reference Hedera facilitator over an in-memory ledger.
import { x402Client, x402HTTPClient } from '@x402/core/client';
import type { PaymentRequired } from '@x402/core/types';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { afterEach, describe, expect, it } from 'vitest';
import { teamWallets } from '../../src/log/team-wallets.js';
import { makeBuyer } from '../../src/shop/buyer.js';
import type { Confirmation, Sale } from '../../src/shop/book.js';
import { HBAR_ASSET, priceFor } from '../../src/shop/pricing.js';
import { createShop, type ShopDeps } from '../../src/shop/server.js';
import { makeTokenScan } from '../../src/shop/token-scan.js';
import { XrayError, type XrayReport } from '../../src/shop/xray.js';
import type { RiskProfile, VenueState } from '../../src/types.js';
import { FEE_PAYER, SELLER, TESTNET, bookRecorder, listen, makeLedger, newWallet, profile, stubProfiles, type Ledger, type Wallet } from './helpers.js';
import { createClientHederaSigner, type ClientHederaSigner } from './sdk.js';

const PRICE = priceFor('testnet');
const VENUE = 'hedera:saucerswap-v2:USDC-HBAR-1500';
const EXTERNAL = profile({ id: 'base:aave-v3:USDC', chain: 'base' });
const TOKEN = '0.0.5449';
const TOKEN_RECORD = {
  token_id: TOKEN, name: 'USD Coin', symbol: 'USDC', decimals: '6', deleted: false, freeze_default: false, pause_status: 'UNPAUSED',
  supply_type: 'INFINITE', max_supply: '0', total_supply: '1000', treasury_account_id: '0.0.7',
  admin_key: null, supply_key: { _type: 'ED25519', key: '11'.repeat(32) }, freeze_key: null, wipe_key: null, pause_key: null, kyc_key: null, fee_schedule_key: null,
  custom_fees: { fixed_fees: [], fractional_fees: [] },
};
/** The real scan over a mirror node that knows one token, or (down) answers nothing but errors. */
const scanOver = (down = false) =>
  makeTokenScan({
    network: 'testnet',
    getJson: async (url) => (down ? { status: 503, json: undefined } : url.includes(`/tokens/${TOKEN}`) ? { status: 200, json: TOKEN_RECORD } : { status: 404, json: { _status: { messages: [{ message: 'Not found' }] } } }),
  });

interface Rig {
  url: string;
  ledger: Ledger;
  buyer: Wallet;
  entries: ReturnType<typeof bookRecorder>['entries'];
  logs: string[];
  idle: () => Promise<void>;
  pay: typeof fetch;
  close: () => Promise<void>;
}

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!();
});

async function rig(over: Partial<ShopDeps> & { profiles_?: RiskProfile[]; funds?: bigint } = {}): Promise<Rig> {
  const { profiles_, funds, ...deps } = over;
  const ledger = makeLedger();
  const buyer = newWallet('0.0.6001');
  ledger.open(buyer, funds ?? 1_000_000_000n);
  const books = bookRecorder();
  const logs: string[] = [];
  const confirm = async (sale: Sale): Promise<Confirmation> => ({
    consensusAt: '2026-12-04T01:02:03.000Z',
    consensusTimestamp: '1796346123.000000001',
    credited: sale.price.amount,
    payers: [buyer.accountId],
  });
  const shop = createShop({
    network: 'testnet',
    payTo: SELLER,
    profiles: stubProfiles(profiles_ ?? [profile(), EXTERNAL]),
    facilitator: ledger.facilitator,
    books: books.sink,
    team: teamWallets({ list: 'none' }),
    xray: async (account) => ({ kind: 'xray', account, network: 'testnet', at: 'now', positions: [], tokens: [], notes: [] }) satisfies XrayReport,
    scan: scanOver(),
    confirm,
    hbarUsd: async () => 0.05,
    log: (line) => void logs.push(line),
    ...deps,
  });
  const server = await listen(shop.app);
  open.push(server.close);
  const pay = makeBuyer({ network: 'testnet', accountId: buyer.accountId, privateKey: buyer.key, seller: SELLER, asset: HBAR_ASSET, maxAmount: PRICE.amount });
  // Closing twice is harmless: the second call finds the server already closed.
  return { url: server.url, ledger, buyer, entries: books.entries, logs, idle: shop.idle, pay, close: server.close };
}

/** Does the 402 exchange by hand so a test can keep the payment header and send it again. */
async function quoteAndSign(url: string, buyer: Wallet, signer?: ClientHederaSigner, init?: RequestInit) {
  const first = await fetch(url, init);
  expect(first.status).toBe(402);
  const client = x402Client.fromConfig({
    schemes: [{ network: TESTNET, client: new ExactHederaScheme(signer ?? createClientHederaSigner(buyer.accountId, buyer.key, { network: TESTNET })) }],
    spendControls: false,
  });
  const http = new x402HTTPClient(client);
  const required: PaymentRequired = http.getPaymentRequiredResponse((name) => first.headers.get(name), await first.json());
  const payload = await http.createPaymentPayload(required);
  return { required, headers: http.encodePaymentSignatureHeader(payload) };
}

/** A refusal must carry no part of a paid answer: no grade, scores, findings, summary or check result. */
function expectNothingServed(body: string): void {
  for (const part of ['"grade"', '"scores"', '"evidence"', '"summary"', '"answer"', '"reasons"', '"stakeNote"']) expect(body, part).not.toContain(part);
}

describe('paid routes', () => {
  it('quotes the price in HBAR to the agent account, upfront, and serves nothing unpaid', async () => {
    const r = await rig();
    const res = await fetch(`${r.url}/read/${VENUE}`);
    expect(res.status).toBe(402);
    const body = await res.text();
    expect(body).not.toContain('grade');
    const required = new x402HTTPClient(new x402Client()).getPaymentRequiredResponse((name) => res.headers.get(name), {});
    expect(required.x402Version).toBe(2);
    expect(required.accepts).toHaveLength(1);
    expect(required.accepts[0]).toMatchObject({
      scheme: 'exact',
      network: 'hedera:testnet',
      asset: '0.0.0',
      amount: '40000000',
      payTo: SELLER,
      extra: { paymentFlow: 'upfront', feePayer: FEE_PAYER },
    });
    expect(r.ledger.calls.settle).toBe(0);
    expect(r.entries).toHaveLength(0);
  });

  it('sells a venue read: the money moves, the read is served, the sale is booked as revenue', async () => {
    const r = await rig();
    const res = await r.pay(`${r.url}/read/${VENUE}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      kind: 'venue-read',
      venueId: VENUE,
      grade: 'B',
      scores: { security: 78, price: 55, profit: 60, sentiment: 50 },
      hasStake: false,
      stakeNote: 'I have no money there; this is a read, not a stake.',
    });
    expect(body.evidence).toHaveLength(1);
    expect(res.headers.get('payment-response')).toBeTruthy();
    // The payment layer adds "private"; the shop adds "no-store" itself.
    expect(res.headers.get('cache-control')).toBe('no-store, private');

    expect(r.ledger.balances.get(SELLER)).toBe(PRICE.amount);
    expect(r.ledger.balances.get(r.buyer.accountId)).toBe(1_000_000_000n - PRICE.amount);
    expect(r.ledger.submitted).toHaveLength(1);
    const txId = r.ledger.submitted[0]!;
    expect(body.payment).toMatchObject({ transaction: txId, payer: r.buyer.accountId, network: 'hedera:testnet' });
    expect((body.payment as { url: string }).url).toBe(`https://hashscan.io/testnet/transactionsById/${txId.replace('@', '-').replace(/\.(\d+)$/, '-$1')}`);

    await r.idle();
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]).toMatchObject({
      side: 'revenue',
      source: 'check-sale',
      token: 'HBAR',
      amount: PRICE.amount,
      usd: 0.02,
      txId,
      counterparty: r.buyer.accountId,
      at: '2026-12-04T01:02:03.000Z',
      url: 'https://hashscan.io/testnet/transaction/1796346123.000000001',
    });
  });

  it('settles before it serves, and never asks the facilitator to verify without settling', async () => {
    const r = await rig();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    r.ledger.beforeSettle = () => held;
    let answered = false;
    const pending = r.pay(`${r.url}/read/${VENUE}`).then((res) => {
      answered = true;
      return res;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(r.ledger.calls.settle).toBe(1);
    expect(answered).toBe(false);
    release();
    expect((await pending).status).toBe(200);
    expect(r.ledger.calls.verify).toBe(0);
  });

  it('books a payment from a team wallet as a test, never as revenue', async () => {
    const r = await rig({ team: teamWallets({ list: ['0.0.6001'] }) });
    expect((await r.pay(`${r.url}/read/${VENUE}`)).status).toBe(200);
    await r.idle();
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]).toMatchObject({ side: 'not-revenue', source: 'team-test', counterparty: '0.0.6001', amount: PRICE.amount });
  });

  it('books a sale the mirror node has not shown, but not as revenue', async () => {
    const r = await rig({ confirm: async () => undefined });
    expect((await r.pay(`${r.url}/read/${VENUE}`)).status).toBe(200);
    await r.idle();
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]).toMatchObject({ side: 'not-revenue', source: 'unconfirmed-sale', counterparty: r.buyer.accountId, txId: r.ledger.submitted[0] });
    expect(r.entries[0]!.note).toContain('mirror node had not shown');
  });

  it('keeps a line the books refused, whole, in the log', async () => {
    const r = await rig({
      books: () => {
        throw new Error('disk full');
      },
    });
    expect((await r.pay(`${r.url}/read/${VENUE}`)).status).toBe(200);
    await r.idle();
    const line = r.logs.find((l) => l.includes('was not written'));
    expect(line).toContain('disk full');
    expect(line).toContain(`"txId":"${r.ledger.submitted[0]}"`);
    expect(line).toContain('"amount":"40000000"');
  });

  it('does not ask for money for a venue it has no profile of', async () => {
    const r = await rig();
    const res = await r.pay(`${r.url}/read/hedera:nowhere:X`);
    expect(res.status).toBe(404);
    expect(res.headers.get('payment-required')).toBeNull();
    expect(r.ledger.calls.settle).toBe(0);
    expect(r.ledger.balances.get(SELLER)).toBe(0n);
  });

  it('refuses a payment header that was already used', async () => {
    const r = await rig();
    const { headers } = await quoteAndSign(`${r.url}/read/${VENUE}`, r.buyer);
    const first = await fetch(`${r.url}/read/${VENUE}`, { headers });
    expect(first.status).toBe(200);
    const again = await fetch(`${r.url}/read/${VENUE}`, { headers });
    expect(again.status).toBe(402);
    expect(await again.text()).not.toContain('"grade"');
    expect(r.ledger.balances.get(SELLER)).toBe(PRICE.amount);
    await r.idle();
    expect(r.entries).toHaveLength(1);
  });

  it('serves nothing when the buyer cannot cover the price', async () => {
    const r = await rig({ funds: PRICE.amount - 1n });
    const { headers } = await quoteAndSign(`${r.url}/read/${VENUE}`, r.buyer);
    const res = await fetch(`${r.url}/read/${VENUE}`, { headers });
    expect(res.status).toBe(402);
    expect(await res.text()).not.toContain('"grade"');
    await r.idle();
    expect(r.entries).toHaveLength(0);
    expect(r.ledger.balances.get(SELLER)).toBe(0n);
  });

  it('serves nothing when the transfer fails at consensus', async () => {
    const r = await rig();
    r.ledger.failNextSubmit = 'INVALID_SIGNATURE';
    const { headers } = await quoteAndSign(`${r.url}/read/${VENUE}`, r.buyer);
    const res = await fetch(`${r.url}/read/${VENUE}`, { headers });
    expect(res.status).toBe(402);
    expect(await res.text()).not.toContain('"grade"');
    await r.idle();
    expect(r.entries).toHaveLength(0);
  });

  it('serves nothing for a payment that is one tinybar short', async () => {
    const r = await rig();
    const honest = createClientHederaSigner(r.buyer.accountId, r.buyer.key, { network: TESTNET });
    const short: ClientHederaSigner = {
      accountId: honest.accountId,
      createPartiallySignedTransferTransaction: (req) =>
        honest.createPartiallySignedTransferTransaction({ ...req, amount: (BigInt(req.amount) - 1n).toString() }),
    };
    const { headers } = await quoteAndSign(`${r.url}/read/${VENUE}`, r.buyer, short);
    const res = await fetch(`${r.url}/read/${VENUE}`, { headers });
    expect(res.status).toBe(402);
    expectNothingServed(await res.text());
    expect(r.ledger.balances.get(SELLER)).toBe(0n);
    await r.idle();
    expect(r.entries).toHaveLength(0);
  });

  it('serves nothing for a payment sent to someone else', async () => {
    const r = await rig();
    const other = newWallet('0.0.6002');
    r.ledger.open(other, 0n);
    const honest = createClientHederaSigner(r.buyer.accountId, r.buyer.key, { network: TESTNET });
    const diverted: ClientHederaSigner = {
      accountId: honest.accountId,
      createPartiallySignedTransferTransaction: (req) => honest.createPartiallySignedTransferTransaction({ ...req, payTo: other.accountId }),
    };
    const { headers } = await quoteAndSign(`${r.url}/read/${VENUE}`, r.buyer, diverted);
    const res = await fetch(`${r.url}/read/${VENUE}`, { headers });
    expect(res.status).toBe(402);
    expectNothingServed(await res.text());
    expect(r.ledger.balances.get(other.accountId)).toBe(0n);
    expect(r.ledger.balances.get(SELLER)).toBe(0n);
    await r.idle();
    expect(r.entries).toHaveLength(0);
  });

  it('serves nothing when a facilitator says "settled" without a transaction to show', async () => {
    const ledger = makeLedger();
    const r = await rig({
      facilitator: {
        verify: ledger.facilitator.verify,
        getSupported: ledger.facilitator.getSupported,
        settle: async () => ({ success: true, transaction: '', network: TESTNET, payer: '0.0.6001' }),
      },
    });
    const { headers } = await quoteAndSign(`${r.url}/read/${VENUE}`, r.buyer);
    const res = await fetch(`${r.url}/read/${VENUE}`, { headers });
    expect(res.status).toBe(402);
    expect(await res.text()).not.toContain('"grade"');
    await r.idle();
    expect(r.entries).toHaveLength(0);
    expect(r.logs.join('\n')).toContain('without a Hedera transaction id');
  });

  it('serves one answer per transfer even if a facilitator reports the same transfer twice', async () => {
    const ledger = makeLedger();
    const same = { success: true, transaction: '0.0.7001@1796329000.000000001', network: TESTNET, payer: '0.0.6001' };
    const r = await rig({ facilitator: { verify: ledger.facilitator.verify, getSupported: ledger.facilitator.getSupported, settle: async () => same } });
    const one = await quoteAndSign(`${r.url}/read/${VENUE}`, r.buyer);
    expect((await fetch(`${r.url}/read/${VENUE}`, { headers: one.headers })).status).toBe(200);
    const two = await quoteAndSign(`${r.url}/read/${VENUE}`, r.buyer);
    const res = await fetch(`${r.url}/read/${VENUE}`, { headers: two.headers });
    expect(res.status).toBe(402);
    expect(await res.text()).not.toContain('"grade"');
    await r.idle();
    expect(r.entries).toHaveLength(1);
  });

  it('still refuses a transfer reported again long after it was sold', async () => {
    const ledger = makeLedger();
    const same = { success: true, transaction: '0.0.7001@1796329000.000000001', network: TESTNET, payer: '0.0.6001' };
    let clock = Date.parse('2026-12-04T02:00:00.000Z');
    const r = await rig({
      facilitator: { verify: ledger.facilitator.verify, getSupported: ledger.facilitator.getSupported, settle: async () => same },
      now: () => new Date(clock),
    });
    const one = await quoteAndSign(`${r.url}/read/${VENUE}`, r.buyer);
    expect((await fetch(`${r.url}/read/${VENUE}`, { headers: one.headers })).status).toBe(200);
    clock += 6 * 60 * 60_000;
    const two = await quoteAndSign(`${r.url}/read/${VENUE}`, r.buyer);
    const res = await fetch(`${r.url}/read/${VENUE}`, { headers: two.headers });
    expect(res.status).toBe(402);
    expect(await res.text()).not.toContain('"grade"');
    await r.idle();
    expect(r.entries).toHaveLength(1);
  });

  it('sells a pre-deposit check and answers yes or no with reasons', async () => {
    const bad = profile({ id: 'hedera:risky:X', grade: 'D', scores: { security: 20, price: 40, profit: 30, sentiment: 30 } });
    const r = await rig({ profiles_: [profile(), bad], venueState: async (venueId) => ({ venueId, at: 'now', priceUsd: {}, tvlUsd: 1_000_000 }) });
    const ask = (venueId: string, amountUsd: number) =>
      r.pay(`${r.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ venueId, amountUsd }) });

    const yes = await ask(VENUE, 500);
    expect(yes.status).toBe(200);
    expect(await yes.json()).toMatchObject({ kind: 'pre-deposit-check', venueId: VENUE, amountUsd: 500, answer: 'yes', decidedBy: { by: 'rule' } });

    const no = await ask('hedera:risky:X', 500);
    const noBody = (await no.json()) as { answer: string; reasons: string[] };
    expect(noBody.answer).toBe('no');
    expect(noBody.reasons.join(' ')).toContain('graded D');

    const tooBig = (await (await ask(VENUE, 300_000)).json()) as { answer: string; reasons: string[] };
    expect(tooBig.answer).toBe('no');
    expect(tooBig.reasons.join(' ')).toContain('30.00%');

    await r.idle();
    expect(r.entries).toHaveLength(3);
    expect(r.entries.every((e) => e.side === 'revenue' && e.source === 'check-sale')).toBe(true);
    expect(r.entries[0]!.note).toContain('POST /check');
  });

  it('turns a malformed check away before any payment', async () => {
    const r = await rig();
    for (const body of [{}, { venueId: VENUE }, { venueId: VENUE, amountUsd: -5 }, { venueId: VENUE, amountUsd: '500' }, { venueId: 7, amountUsd: 5 }]) {
      const res = await r.pay(`${r.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status).toBe(400);
    }
    const unknown = await r.pay(`${r.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ venueId: 'x:y:z', amountUsd: 5 }) });
    expect(unknown.status).toBe(404);
    const garbled = await fetch(`${r.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
    expect(garbled.status).toBe(400);
    expect(r.ledger.calls.settle).toBe(0);
  });

  it('takes no money for a check when the venue size reader has no answer for that venue', async () => {
    const answers: Record<string, () => Promise<VenueState | undefined>> = {
      nothing: async () => undefined,
      'another venue': async () => ({ venueId: 'hedera:other:Y', at: 'now', priceUsd: {}, tvlUsd: 1_000_000 }),
      'an error': async () => {
        throw new Error('reader down');
      },
    };
    for (const [what, venueState] of Object.entries(answers)) {
      const r = await rig({ venueState });
      const res = await r.pay(`${r.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ venueId: VENUE, amountUsd: 500 }) });
      expect(res.status, what).toBe(503);
      expect(await res.text(), what).not.toContain('"answer"');
      expect(r.ledger.calls.settle, what).toBe(0);
      await r.close();
    }
  });

  it('does not sell the check on mainnet without the owner\'s limits and a venue size reader', async () => {
    const body = JSON.stringify({ venueId: VENUE, amountUsd: 500 });
    const state = async (venueId: string): Promise<VenueState> => ({ venueId, at: 'now', priceUsd: {}, tvlUsd: 1_000_000 });
    // A facilitator that settles on mainnet in name only: this test must never reach it.
    let asked = 0;
    const facilitator: ShopDeps['facilitator'] = {
      verify: async () => {
        asked++;
        throw new Error('not expected');
      },
      settle: async () => {
        asked++;
        throw new Error('not expected');
      },
      getSupported: async () => ({ kinds: [{ x402Version: 2, scheme: 'exact', network: 'hedera:mainnet', extra: { feePayer: FEE_PAYER } }], extensions: [], signers: {} }),
    };
    for (const deps of [{}, { venueState: state }, { checkRules: async () => ({ securityFloor: 80, maxShareOfVenuePct: 20 }) }]) {
      const r = await rig({ network: 'mainnet', facilitator, ...deps });
      const res = await fetch(`${r.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: 'check_unavailable' });
      expect(res.headers.get('payment-required')).toBeNull();
      await r.close();
    }
    // With both wired in, the same request is quoted a price as usual.
    const wired = await rig({ network: 'mainnet', facilitator, venueState: state, checkRules: async () => ({ securityFloor: 80, maxShareOfVenuePct: 20 }) });
    const quoted = await fetch(`${wired.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    expect(quoted.status).toBe(402);
    expect(asked).toBe(0);
  });

  it('takes no money for a check it cannot build from the profile', async () => {
    const broken = profile({ id: 'hedera:broken:X', factors: [null as unknown as RiskProfile['factors'][number]] });
    const r = await rig({ profiles_: [profile(), broken] });
    const res = await r.pay(`${r.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ venueId: 'hedera:broken:X', amountUsd: 5 }) });
    expect(res.status).toBe(500);
    expect(res.headers.get('payment-required')).toBeNull();
    expect(r.ledger.calls.settle).toBe(0);
    expect(r.ledger.balances.get(r.buyer.accountId)).toBe(1_000_000_000n);
  });

  it('sells reads on another chain, and only those', async () => {
    const r = await rig();
    const res = await r.pay(`${r.url}/read/external/aave-v3`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { kind: string; protocol: string; reads: { venueId: string }[]; note: string };
    expect(body).toMatchObject({ kind: 'external-read', protocol: 'aave-v3' });
    expect(body.reads.map((x) => x.venueId)).toEqual(['base:aave-v3:USDC']);
    expect(body.note).toContain('no money');

    // A Hedera protocol is not an "external" read, and an unknown one costs nothing.
    expect((await r.pay(`${r.url}/read/external/saucerswap-v2`)).status).toBe(404);
    expect((await r.pay(`${r.url}/read/external`)).status).toBe(404);
    expect(r.ledger.submitted).toHaveLength(1);
  });

  it('sells a token key scan: the money moves, the scan is served, the sale is booked', async () => {
    const r = await rig();
    const res = await r.pay(`${r.url}/scan/token/${TOKEN}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      kind: 'token-scan',
      token: { id: TOKEN, symbol: 'USDC', canMint: { held: true, kind: 'single-key' }, admin: { held: false, by: 'nobody' } },
      findings: [{ concern: 'low', finding: 'The supply key is held by one ED25519 key, so it can mint more at any time, or burn.' }],
      changedLately: { keys: [], supply: { changed: false } },
    });
    expect(body).not.toHaveProperty('grade');
    expect(r.ledger.balances.get(SELLER)).toBe(PRICE.amount);
    await r.idle();
    expect(r.entries).toHaveLength(1);
    // Booked like every other paid call: revenue from a sale, its route in the note.
    expect(r.entries[0]).toMatchObject({ side: 'revenue', source: 'check-sale', amount: PRICE.amount, note: expect.stringContaining('GET /scan/token/:tokenId') });
  });

  it('takes no money for a malformed token id, an unknown token, a mirror failure, or a shop without the scan', async () => {
    const r = await rig();
    const malformed = await fetch(`${r.url}/scan/token/not-a-token`);
    expect(malformed.status).toBe(400);
    const unknown = await fetch(`${r.url}/scan/token/0.0.999999`);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: 'unknown_token' });
    const down = await rig({ scan: scanOver(true) });
    expect((await fetch(`${down.url}/scan/token/${TOKEN}`)).status).toBe(503);
    const none = await rig({ scan: undefined });
    expect((await fetch(`${none.url}/scan/token/${TOKEN}`)).status).toBe(503);
    for (const x of [r, down, none]) {
      expect(x.ledger.calls.settle).toBe(0);
      expect(x.entries).toHaveLength(0);
    }
  });

  it('limits how often one client may make the scan look a token up', async () => {
    const r = await rig({ xrayPerMinute: 2 });
    expect((await fetch(`${r.url}/scan/token/${TOKEN}`)).status).toBe(402);
    expect((await fetch(`${r.url}/scan/token/${TOKEN}`)).status).toBe(402);
    expect((await fetch(`${r.url}/scan/token/${TOKEN}`)).status).toBe(429);
  });

  it('charges the same for odd spellings of a paid path, or does not serve them at all', async () => {
    const r = await rig();
    for (const path of [`/READ/${VENUE}`, `/read/${VENUE}/`, `/read/${encodeURIComponent(VENUE)}`, `//read/${VENUE}`, `/read/${VENUE}?x=1`]) {
      const res = await fetch(r.url + path);
      expect([402, 404], path).toContain(res.status);
      expect(await res.text(), path).not.toContain('"grade"');
    }
    expect((await fetch(`${r.url}/read/${VENUE}`, { method: 'HEAD' })).status).toBe(402);
  });
});

describe('free routes', () => {
  it('lists the paid routes and their price in the discovery document', async () => {
    const r = await rig();
    const res = await fetch(`${r.url}/`);
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { paid: { method: string; path: string; price: string }[]; venues: { id: string }[] } & Record<string, unknown>;
    expect(doc).toMatchObject({
      network: 'hedera:testnet',
      payTo: SELLER,
      paymentFlow: 'upfront',
      price: { asset: '0.0.0', token: 'HBAR', amount: '40000000', display: '0.4 HBAR' },
    });
    expect(doc.paid.map((p) => `${p.method} ${p.path} ${p.price}`)).toEqual([
      'GET /read/:venueId 0.4 HBAR',
      'POST /check 0.4 HBAR',
      'GET /read/external/:protocol 0.4 HBAR',
      'GET /scan/token/:tokenId 0.4 HBAR',
    ]);
    expect(JSON.stringify(doc)).toContain('second opinion');
    expect(doc.venues.map((v) => v.id)).toEqual([VENUE, 'base:aave-v3:USDC']);
    expect(JSON.stringify(doc)).not.toContain('"grade"');
  });

  it('serves the X-ray free, passes its refusals on, and limits how often one client may ask', async () => {
    const r = await rig({
      xrayPerMinute: 3,
      xray: async (account) => {
        if (account === 'nope') throw new XrayError('account must be a Hedera id such as 0.0.1234', 400);
        return { kind: 'xray', account, network: 'testnet', at: 'now', positions: [], tokens: [], notes: ['none'] };
      },
    });
    const ok = await fetch(`${r.url}/xray/0.0.1234`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ kind: 'xray', account: '0.0.1234' });
    expect((await fetch(`${r.url}/xray/nope`)).status).toBe(400);
    expect((await fetch(`${r.url}/xray/0.0.1234`)).status).toBe(200);
    expect((await fetch(`${r.url}/xray/0.0.1234`)).status).toBe(429);
    expect(r.ledger.calls.settle).toBe(0);
  });

  it('answers a browser preflight without running any route', async () => {
    const r = await rig();
    const res = await fetch(`${r.url}/check`, { method: 'OPTIONS' });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-headers')).toContain('PAYMENT-SIGNATURE');
    expect(res.headers.get('access-control-expose-headers')).toContain('PAYMENT-RESPONSE');
    expect((await fetch(`${r.url}/read/${VENUE}`, { method: 'OPTIONS' })).status).toBe(204);
    expect(r.ledger.calls.settle).toBe(0);
  });

  it('answers 404 for anything else', async () => {
    const r = await rig();
    expect((await fetch(`${r.url}/books`)).status).toBe(404);
  });
});

describe('setup', () => {
  it('refuses a payTo that is not a plain account id', () => {
    const base = { network: 'testnet' as const, profiles: stubProfiles([]), facilitator: makeLedger().facilitator, books: () => {}, team: teamWallets({ list: 'none' }), xray: async () => ({}) as XrayReport, confirm: async () => undefined };
    expect(() => createShop({ ...base, payTo: '0x79867c9238165ccdc8b6642685a50ff0a4f5177d' })).toThrow(/payTo/);
    expect(() => createShop({ ...base, payTo: '0.0.0' })).toThrow(/payTo/);
  });
});
