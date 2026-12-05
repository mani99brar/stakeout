// The shop inside the agent's process: it sells the profiles the agent graded this round, answers
// the pre-deposit check with the floor of the leash in force, and its sales go into the agent's books.
// A payment from a team wallet is booked, and is not revenue.
import { afterEach, describe, expect, it } from 'vitest';
import { LiveProfiles, buildShop } from '../../src/app/shop.js';
import { makeBuyer } from '../../src/shop/buyer.js';
import type { Confirmation, Sale } from '../../src/shop/book.js';
import { HBAR_ASSET, priceFor } from '../../src/shop/pricing.js';
import { listen, makeLedger, newWallet } from '../shop/helpers.js';
import { makeHarness } from './harness.js';

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

describe('the shop in the agent process', () => {
  it('books an outside sale as revenue and a team payment as a test, and checks against the leash floor', async () => {
    const h = makeHarness({ usdc: 40_000_000n, features: ['shop'], leash: { securityFloor: 90 } });
    await h.signLeash();
    h.drill('B'); // security 85: under this leash's floor of 90
    h.model({}, {});
    const report = await h.round();
    const live = new LiveProfiles();
    live.update(report.profiles, h.agent.lastStates, h.agent.lastFloor, h.agent.forShop());
    expect(live.securityFloor).toBe(90);

    const ledger = makeLedger();
    const outsider = newWallet('0.0.6001');
    const teammate = newWallet('0.0.7777'); // on the team list
    ledger.open(outsider, 1_000_000_000n);
    ledger.open(teammate, 1_000_000_000n);
    const price = priceFor('testnet');
    const confirm = async (sale: Sale): Promise<Confirmation> => ({
      consensusAt: h.now().toISOString(),
      consensusTimestamp: '1796346123.000000001',
      credited: sale.price.amount,
      payers: sale.payer ? [sale.payer] : [],
    });
    const shop = await buildShop({ agent: h.agent, team: h.team, live, facilitator: ledger.facilitator, overrides: { confirm, hbarUsd: async () => 0.05, xray: async (account) => ({ kind: 'xray', account, network: 'testnet', at: 'now', positions: [], tokens: [], notes: [] }) } });
    const server = await listen(shop.app);
    open.push(server.close);
    const payAs = (w: typeof outsider) => makeBuyer({ network: 'testnet', accountId: w.accountId, privateKey: w.key, seller: h.account.id, asset: HBAR_ASSET, maxAmount: price.amount });

    // The profile sold is the one the agent itself graded this round.
    const read = await payAs(outsider)(`${server.url}/read/${h.venueId}`);
    expect(read.status).toBe(200);
    const body = (await read.json()) as { grade?: string; profile?: { grade?: string } };
    expect(JSON.stringify(body)).toContain('"grade":"B"');

    expect((await payAs(teammate)(`${server.url}/read/${h.venueId}`)).status).toBe(200);

    // The pre-deposit check answers with the leash's own floor.
    const check = await payAs(outsider)(`${server.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ venueId: h.venueId, amountUsd: 10 }) });
    expect(check.status).toBe(200);
    const verdict = JSON.stringify(await check.json());
    expect(verdict).toContain('90');
    await shop.idle();

    const sales = h.parts.books!.all().filter((l) => l.counterparty === outsider.accountId || l.counterparty === teammate.accountId);
    expect(sales.filter((l) => l.counterparty === teammate.accountId).map((l) => `${l.side}/${l.source}`)).toEqual(['not-revenue/team-test']);
    expect(sales.filter((l) => l.counterparty === outsider.accountId).map((l) => l.side)).toEqual(['revenue', 'revenue']);

    // The books the agent publishes count the outsider's two purchases and leave the team's out of revenue.
    const snapshot = await h.parts.books!.snapshot({ at: h.now().toISOString(), periodStart: '2020-01-01T00:00:00.000Z', capital: { startUsd: 40, nowUsd: 40, holdUsd: 40, ghostUsd: 40, twinUsd: 40 } });
    const usd = (Number(price.amount) / 1e8) * 0.05;
    expect(snapshot.totals.revenueUsd).toBeCloseTo(2 * usd, 6);
  });
});
