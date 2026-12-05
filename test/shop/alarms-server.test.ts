// The alarms in the shop over HTTP: a real x402 client pays a real express server, the reference Hedera
// facilitator judges the payment over an in-memory ledger, and the agent's alarms come from a source whose
// clock the test moves.
import { afterEach, describe, expect, it } from 'vitest';
import { teamWallets } from '../../src/log/team-wallets.js';
import { keepAlarms, standingFor, type KeptAlarm } from '../../src/shop/alarms.js';
import { makeBuyer } from '../../src/shop/buyer.js';
import type { Confirmation, Sale } from '../../src/shop/book.js';
import { HBAR_ASSET, priceFor } from '../../src/shop/pricing.js';
import type { ReadContext } from '../../src/shop/reads.js';
import { createShop, type ShopDeps } from '../../src/shop/server.js';
import type { XrayReport } from '../../src/shop/xray.js';
import type { Signal } from '../../src/types.js';
import { SELLER, bookRecorder, listen, makeLedger, newWallet, profile, stubProfiles, type Ledger } from './helpers.js';

const PRICE = priceFor('testnet');
const VENUE = 'hedera:saucerswap-v2:USDC-HBAR-1500';
const EXTERNAL = profile({ id: 'base:aave-v3:USDC', chain: 'base' });
const HOUR = 3_600_000;
const REPORTED = '2026-12-05T10:05:00.000Z';
const PORTS = { from: 4520, to: 4529 };

const swaps: Signal = {
  id: 'swap-activity:0.0.9283328:2026-12-05T10:00:00.000Z',
  at: '2026-12-05T10:03:12.000Z',
  watcher: 'swap-activity',
  venueId: VENUE,
  severity: 'unusual',
  summary: 'In the 60 minutes to 2026-12-05T10:05:00.000Z, the pool took 10 swaps, paid for by 3 accounts. 96.9% of the volume went back the other way.',
  evidence: [{ what: "The pool's Swap events in that time on the mirror node", url: 'https://testnet.mirrornode.hedera.com/api/v1/contracts/0.0.9283328/results/logs' }],
};

interface Rig {
  url: string;
  ledger: Ledger;
  pay: typeof fetch;
  clock: { now: number };
  idle: () => Promise<void>;
  entries: ReturnType<typeof bookRecorder>['entries'];
}

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!();
});

/** A shop whose alarms are the agent's kept list, read with the shop's own clock. */
async function rig(kept: KeptAlarm[], over: Partial<ShopDeps> = {}): Promise<Rig> {
  const ledger = makeLedger();
  const buyer = newWallet('0.0.6001');
  ledger.open(buyer, 1_000_000_000n);
  const books = bookRecorder();
  const clock = { now: Date.parse(REPORTED) + 60_000 };
  const confirm = async (sale: Sale): Promise<Confirmation> => ({ consensusAt: new Date(clock.now).toISOString(), consensusTimestamp: '1796346123.000000001', credited: sale.price.amount, payers: [buyer.accountId] });
  const shop = createShop({
    network: 'testnet',
    payTo: SELLER,
    profiles: stubProfiles([profile(), EXTERNAL]),
    facilitator: ledger.facilitator,
    books: books.sink,
    team: teamWallets({ list: 'none' }),
    xray: async (account) => ({ kind: 'xray', account, network: 'testnet', at: 'now', positions: [], tokens: [], notes: [] }) satisfies XrayReport,
    confirm,
    hbarUsd: async () => 0.05,
    venueState: async (venueId) => ({ venueId, at: 'now', priceUsd: {}, tvlUsd: 1_000_000 }),
    context: async (venueId, now): Promise<ReadContext> => ({ alarms: standingFor(kept, venueId, now, 6) }),
    now: () => new Date(clock.now),
    ...over,
  });
  const server = await listen(shop.app, PORTS);
  open.push(server.close);
  const pay = makeBuyer({ network: 'testnet', accountId: buyer.accountId, privateKey: buyer.key, seller: SELLER, asset: HBAR_ASSET, maxAmount: PRICE.amount });
  return { url: server.url, ledger, pay, clock, idle: shop.idle, entries: books.entries };
}

const kept = (): KeptAlarm[] => keepAlarms([], [swaps], REPORTED, 6).kept;
const check = (r: Rig, venueId = VENUE): Promise<Response> =>
  r.pay(`${r.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ venueId, amountUsd: 100 }) });

describe('the alarms in a paid answer', () => {
  it('are listed in the read while they stand, and the read has an empty list after', async () => {
    const r = await rig(kept());
    const res = await r.pay(`${r.url}/read/${VENUE}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { grade: string; alarms: unknown[] };
    expect(body.grade).toBe('B');
    expect(body.alarms).toEqual([
      {
        watcher: 'swap-activity',
        severity: 'unusual',
        reportedAt: REPORTED,
        standsUntil: '2026-12-05T16:05:00.000Z',
        summary: swaps.summary,
        evidence: swaps.evidence,
        id: swaps.id,
        at: swaps.at,
        venueId: VENUE,
      },
    ]);
    r.clock.now = Date.parse(REPORTED) + 6 * HOUR;
    const later = (await (await r.pay(`${r.url}/read/${VENUE}`)).json()) as { alarms: unknown[] };
    expect(later.alarms).toEqual([]);
  });

  it('turn the check to no while one stands, by rule, and it says yes again once none does', async () => {
    const r = await rig(kept());
    const no = (await (await check(r)).json()) as { answer: string; reasons: string[]; evidence: unknown[]; decidedBy: unknown; alarms: unknown[] };
    expect(no.answer).toBe('no');
    expect(no.decidedBy).toMatchObject({ by: 'rule' });
    expect(no.reasons).toEqual([
      "1 alarm the agent's watchers reported for this venue stands now.",
      `swap-activity (unusual), reported ${REPORTED}, stands until 2026-12-05T16:05:00.000Z: ${swaps.summary}`,
    ]);
    expect(no.evidence).toEqual(swaps.evidence);
    expect(no.alarms).toHaveLength(1);

    r.clock.now = Date.parse(REPORTED) + 6 * HOUR - 1;
    expect(((await (await check(r)).json()) as { answer: string }).answer).toBe('no');
    r.clock.now = Date.parse(REPORTED) + 6 * HOUR;
    const yes = (await (await check(r)).json()) as { answer: string; reasons: string[]; alarms: unknown[] };
    expect(yes.answer).toBe('yes');
    expect(yes.reasons).toEqual(['All 6 checks passed.']);
    expect(yes.alarms).toEqual([]);

    // Three paid answers, each booked as a sale like any other.
    await r.idle();
    expect(r.entries.map((e) => `${e.side}/${e.source}`)).toEqual(['revenue/check-sale', 'revenue/check-sale', 'revenue/check-sale']);
  });

  it('are carried by the reads on another chain', async () => {
    const elsewhere = keepAlarms([], [{ ...swaps, id: 'talk:x', watcher: 'talk', venueId: EXTERNAL.venue.id }], REPORTED, 6).kept;
    const r = await rig(elsewhere);
    const body = (await (await r.pay(`${r.url}/read/external/aave-v3`)).json()) as { reads: { venueId: string; alarms: { id: string }[] }[] };
    expect(body.reads.map((x) => [x.venueId, x.alarms.map((a) => a.id)])).toEqual([[EXTERNAL.venue.id, ['talk:x']]]);
  });

  it('cost the buyer nothing when they cannot be read: the sale stops before payment', async () => {
    const r = await rig([], {
      context: async () => {
        throw new Error('down');
      },
    });
    for (const res of [await r.pay(`${r.url}/read/${VENUE}`), await check(r), await r.pay(`${r.url}/read/external/aave-v3`)]) {
      expect(res.status).toBe(503);
      expect(res.headers.get('payment-required')).toBeNull();
      expect(await res.json()).toEqual({ error: 'alarms_unavailable', why: "the agent's alarms could not be read just now; nothing was charged" });
    }
    expect(r.ledger.calls.settle).toBe(0);
    expect(r.ledger.balances.get(SELLER)).toBe(0n);
  });
});

describe('the discovery document', () => {
  it('names the alarms field and how long an alarm stands', async () => {
    const r = await rig([]);
    const doc = (await (await fetch(`${r.url}/`)).json()) as { paid: { path: string; description: string }[]; fields: { alarms: Record<string, string>; drill?: string } };
    expect(doc.paid.find((p) => p.path === '/read/:venueId')!.description).toContain("the alarms of the agent's watchers that stand for the venue");
    expect(doc.paid.find((p) => p.path === '/check')!.description).toContain('While an alarm stands for the venue the answer is no.');
    expect(doc.fields.alarms.holds).toContain('reportedAt');
    expect(doc.fields.alarms.holds).toContain('standsUntil');
    expect(doc.fields.alarms.standsFor).toContain('reenterAfterHours');
    expect(doc.fields.alarms.leftOut).toContain('network-wide');
    expect(doc.fields.drill).toContain("the rehearsal's note");
    expect(JSON.stringify(doc)).not.toContain('"grade"');
  });

  it('says so when the shop runs apart from the agent, and its answers then carry no alarms', async () => {
    const r = await rig([], { context: undefined });
    const doc = (await (await fetch(`${r.url}/`)).json()) as { paid: { path: string; description: string }[]; fields: { alarms: { holds: string } } };
    expect(doc.fields.alarms.holds).toContain("runs apart from the agent's watchers");
    expect(doc.paid.find((p) => p.path === '/read/:venueId')!.description).not.toContain('alarms');
    const read = (await (await r.pay(`${r.url}/read/${VENUE}`)).json()) as Record<string, unknown>;
    expect('alarms' in read).toBe(false);
    const body = (await (await check(r)).json()) as { answer: string; reasons: string[] };
    expect(body.answer).toBe('yes');
    expect(body.reasons).toContain("The agent's alarms were not available to this shop, so the deposit was not checked against them.");
  });
});
