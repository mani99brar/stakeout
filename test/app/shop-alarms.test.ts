// The shop inside the agent's process sells the alarms the agent's own watchers raised: from the round that
// reported one, for as long as the agent's own wait after an alarm, through a restart too. A venue whose grade
// a drill states is marked as such in the read and the check.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DRILL_MARK } from '../../src/app/drill.js';
import { readState } from '../../src/app/local.js';
import { LiveProfiles, buildShop } from '../../src/app/shop.js';
import type { RoundReport } from '../../src/app/agent.js';
import { makeBuyer } from '../../src/shop/buyer.js';
import type { Confirmation, Sale } from '../../src/shop/book.js';
import { HBAR_ASSET, priceFor } from '../../src/shop/pricing.js';
import { drillSentence } from '../../src/shop/reads.js';
import { POOL_EVENTS } from '../../src/watch/events.js';
import { isoToTs } from '../../src/watch/mirror.js';
import { KEYS, tokenRecord, when } from '../watch/fake.js';
import { listen, makeLedger, newWallet } from '../shop/helpers.js';
import { makeHarness, type Harness } from './harness.js';

const HOUR = 3_600_000;
const WASH = {
  id: 'wash',
  severity: 'unusual' as const,
  summary: '10 swaps by 3 accounts in the last hour; 96.9% of the volume went back the other way.',
  evidence: [{ what: "The pool's Swap events in that hour on the mirror node", url: 'https://testnet.mirrornode.hedera.com/api/v1/contracts/0.0.9283328/results/logs' }],
};

const open: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

/** The shop's source after a round, as src/run.ts updates it. */
function liveAfter(h: Harness, report: RoundReport): LiveProfiles {
  const live = new LiveProfiles();
  live.update(report.profiles, h.agent.lastStates, h.agent.lastFloor, h.agent.forShop());
  return live;
}

const ids = (live: LiveProfiles, h: Harness, at: Date | number): string[] => live.context(h.venueId, new Date(at)).alarms!.map((a) => a.id);

/** The shop on the agent's parts, paid through the reference facilitator, on its own clock. */
async function shopFor(h: Harness, live: LiveProfiles, clock: { now: number }) {
  const ledger = makeLedger();
  const buyer = newWallet('0.0.6001');
  ledger.open(buyer, 1_000_000_000n);
  const confirm = async (sale: Sale): Promise<Confirmation> => ({ consensusAt: new Date(clock.now).toISOString(), consensusTimestamp: '1796346123.000000001', credited: sale.price.amount, payers: [buyer.accountId] });
  const shop = await buildShop({
    agent: h.agent,
    team: h.team,
    live,
    facilitator: ledger.facilitator,
    overrides: { confirm, hbarUsd: async () => 0.05, now: () => new Date(clock.now), xray: async (account) => ({ kind: 'xray', account, network: 'testnet', at: 'now', positions: [], tokens: [], notes: [] }) },
  });
  const server = await listen(shop.app, { from: 4520, to: 4529 });
  open.push(server.close);
  const pay = makeBuyer({ network: 'testnet', accountId: buyer.accountId, privateKey: buyer.key, seller: h.account.id, asset: HBAR_ASSET, maxAmount: priceFor('testnet').amount });
  return {
    read: async () => (await (await pay(`${server.url}/read/${h.venueId}`)).json()) as Record<string, unknown> & { alarms: { id: string; reportedAt: string; summary: string }[] },
    check: async () =>
      (await (await pay(`${server.url}/check`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ venueId: h.venueId, amountUsd: 10 }) })).json()) as Record<string, unknown> & {
        answer: string;
        reasons: string[];
        evidence: unknown[];
      },
  };
}

describe('the alarms the shop sells', () => {
  it("keeps a signal for the venue that is not routine, as the watcher wrote it, and leaves routine and network-wide ones out", async () => {
    const h = makeHarness({ leash: null });
    h.drill('B', [WASH, { id: 'tidy', severity: 'routine', summary: 'a routine admin action' }, { id: 'network', severity: 'alarm', summary: 'a network-wide notice', venueId: undefined }]);
    const report = await h.round();
    expect(report.signals.map((s) => s.id).sort()).toEqual(['drill:network', 'drill:tidy', 'drill:wash']);
    expect(h.agent.lastAlarmHours).toBe(6);
    const alarms = liveAfter(h, report).context(h.venueId, h.now()).alarms!;
    expect(alarms).toEqual([
      {
        watcher: 'drill',
        severity: 'unusual',
        reportedAt: report.at,
        standsUntil: new Date(Date.parse(report.at) + 6 * HOUR).toISOString(),
        summary: `${DRILL_MARK} ${WASH.summary}`,
        evidence: WASH.evidence,
        id: 'drill:wash',
        at: report.signals.find((s) => s.id === 'drill:wash')!.at,
        venueId: h.venueId,
      },
    ]);
    expect((h.agent.state.shopAlarms ?? []).map((a) => a.id)).toEqual(['drill:wash']);
  });

  it("stands for the active judgement's wait from the round that reported it, and the round after that lets it go", async () => {
    const h = makeHarness({ leash: null });
    h.drill('B', [WASH]);
    const first = await h.round();
    const t0 = Date.parse(first.at);
    const live = liveAfter(h, first);
    expect(ids(live, h, t0 + 6 * HOUR - 1)).toEqual(['drill:wash']);
    expect(ids(live, h, t0 + 6 * HOUR)).toEqual([]);

    h.drill('B');
    h.advance(6 * HOUR);
    const later = await h.round();
    expect(h.agent.state.shopAlarms).toEqual([]);
    expect(ids(liveAfter(h, later), h, h.now())).toEqual([]);
  });

  it("is renewed by a later report: the venue's alarm stands until the wait after the latest", async () => {
    const h = makeHarness({ leash: null });
    h.drill('B', [{ ...WASH, id: 'wash-10h' }]);
    const first = await h.round();
    h.advance(HOUR);
    h.drill('B', [{ ...WASH, id: 'wash-11h' }]);
    const second = await h.round();
    const live = liveAfter(h, second);
    expect(ids(live, h, h.now())).toEqual(['drill:wash-11h', 'drill:wash-10h']);
    expect(ids(live, h, Date.parse(first.at) + 6 * HOUR)).toEqual(['drill:wash-11h']);
    expect(ids(live, h, Date.parse(second.at) + 6 * HOUR)).toEqual([]);
  });

  it('survives a restart inside the window through the state file, with the time it was first reported', async () => {
    const h = makeHarness({ leash: null });
    h.drill('B', [WASH]);
    const first = await h.round();
    const onDisk = readState(join(h.dir, 'data', 'agent-state.testnet.json')).shopAlarms ?? [];
    expect(onDisk.map((a) => [a.id, a.reportedAt])).toEqual([['drill:wash', first.at]]);

    h.advance(2 * HOUR);
    h.restart();
    h.drill('B', [WASH]); // the same signal again: it was seen before the restart, so it is not reported anew
    const after = await h.round();
    expect(after.signals).toEqual([]);
    const live = liveAfter(h, after);
    expect(live.context(h.venueId, h.now()).alarms!.map((a) => [a.id, a.reportedAt])).toEqual([['drill:wash', first.at]]);
    expect(ids(live, h, Date.parse(first.at) + 6 * HOUR)).toEqual([]);
  });

  it('is in the paid read and turns the paid check to no while it stands, and the check says yes again after', async () => {
    const h = makeHarness({ leash: null });
    h.drill('B', [WASH]);
    const report = await h.round();
    const clock = { now: h.now().getTime() };
    const shop = await shopFor(h, liveAfter(h, report), clock);

    const read = await shop.read();
    expect(read.grade).toBe('B');
    expect(read.alarms.map((a) => [a.id, a.reportedAt])).toEqual([['drill:wash', report.at]]);

    const no = await shop.check();
    expect(no.answer).toBe('no');
    expect(no.decidedBy).toMatchObject({ by: 'rule' });
    expect(no.reasons[0]).toBe("1 alarm the agent's watchers reported for this venue stands now.");
    expect(no.reasons[1]).toContain(`drill (unusual), reported ${report.at}, stands until `);
    expect(no.reasons[1]).toContain(WASH.summary);
    expect(no.evidence).toEqual(expect.arrayContaining(WASH.evidence));

    clock.now = Date.parse(report.at) + 6 * HOUR;
    const yes = await shop.check();
    expect(yes.answer).toBe('yes');
    expect(yes.reasons[0]).toBe('All 6 checks passed.');
  });
});

/**
 * An hour of trading back and forth in the harness pool, as the mirror node would show it: twelve swaps of 30%
 * of the pool's USDC each way, paid for by three outside accounts, the last one a minute before `endMs`.
 */
function washHour(h: Harness, endMs: number): void {
  const pool = h.poolId;
  const word = (v: bigint): string => (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, '0');
  const swaps = Array.from({ length: 12 }, (_, i) => ({ at: endMs - (12 - i) * 4 * 60_000 + 3 * 60_000, sign: i % 2 === 0 ? 1n : -1n, payer: ['0.0.8101', '0.0.8102', '0.0.8103'][i % 3]! }));
  const tsOf = (ms: number): string => isoToTs(new Date(ms).toISOString());
  // Filters by the time bounds a request names, as the mirror node does.
  const inRange = (url: URL, ts: string): boolean =>
    url.searchParams.getAll('timestamp').every((t) => {
      const [op, v] = t.split(':') as [string, string];
      const c = Number(ts) - Number(v);
      return !((op === 'gte' && c < 0) || (op === 'gt' && c <= 0) || (op === 'lte' && c > 0) || (op === 'lt' && c >= 0));
    });
  const zero = '0x' + '0'.repeat(64);
  h.extraRoutes.push(
    when([`/api/v1/contracts/${pool}/results/logs`], (url) => {
      const topic0 = url.searchParams.get('topic0');
      const logs = swaps
        .map((s) => ({ address: '0x' + '0'.repeat(40), contract_id: pool, timestamp: tsOf(s.at), index: 0, topics: [POOL_EVENTS.swap, zero, zero], data: '0x' + [s.sign * 9_000_000_000n, -s.sign * 180_000_000_000n, 1n, 1n, 0n].map(word).join('') }))
        .filter((l) => inRange(url, l.timestamp) && (!topic0 || l.topics[0] === topic0));
      return { logs, links: { next: null } };
    }),
    when(['/api/v1/transactions', `account.id=${pool}`], (url) => ({
      transactions: swaps
        .map((s) => ({ consensus_timestamp: tsOf(s.at + 1), parent_consensus_timestamp: tsOf(s.at), transaction_id: `${s.payer}-${Math.floor(s.at / 1000)}-000000001`, name: 'CRYPTOTRANSFER', nonce: 1, result: 'SUCCESS', scheduled: false, entity_id: null, transfers: [], token_transfers: [] }))
        .filter((t) => inRange(url, t.consensus_timestamp)),
      links: { next: null },
    })),
  );
}

describe("the swap check's report in the shop", () => {
  it('reaches the paid read and the paid check in the round the swap check fires, with its own words and links', async () => {
    const h = makeHarness({ leash: null });
    washHour(h, h.now().getTime());
    const report = await h.round();
    const fired = report.signals.find((s) => s.watcher === 'swap-activity');
    expect(fired?.venueId).toBe(h.venueId);
    expect(fired?.summary).toContain('took 12 swaps, paid for by 3 accounts');

    const shop = await shopFor(h, liveAfter(h, report), { now: h.now().getTime() });
    const read = await shop.read();
    expect(read.alarms).toEqual([expect.objectContaining({ id: fired!.id, watcher: 'swap-activity', severity: 'unusual', reportedAt: report.at, summary: fired!.summary, evidence: fired!.evidence })]);
    const check = await shop.check();
    expect(check.answer).toBe('no');
    expect(check.reasons[1]).toBe(`swap-activity (unusual), reported ${report.at}, stands until ${new Date(Date.parse(report.at) + 6 * HOUR).toISOString()}: ${fired!.summary}`);
    expect(check.evidence).toEqual(expect.arrayContaining(fired!.evidence));
  });
});

describe('a grade a drill states, in the shop', () => {
  it('is marked in the read and in the check with the drill note', async () => {
    const h = makeHarness({ leash: null });
    h.drill('B');
    const report = await h.round();
    expect(h.agent.lastStated).toEqual({ note: 'a test rehearsal', venues: [h.venueId] });
    const shop = await shopFor(h, liveAfter(h, report), { now: h.now().getTime() });
    const read = await shop.read();
    expect(read.drill).toBe('a test rehearsal');
    expect(read.alarms).toEqual([]);
    const check = await shop.check();
    expect(check.answer).toBe('yes');
    expect(check.drill).toBe('a test rehearsal');
    expect(check.reasons).toContain(drillSentence('a test rehearsal'));
  });

  it('is not marked when a real blocking finding stands and the real grade is sold', async () => {
    const paused = (JSON.parse(readFileSync(new URL('./fixtures/paused-token.testnet.json', import.meta.url), 'utf8')) as { token: Record<string, unknown> }).token;
    const h = makeHarness({ leash: null });
    h.extraRoutes.push(when([`/api/v1/tokens/${h.usdc}`], tokenRecord(h.usdc, 'USDC', { admin_key: KEYS.twoOfFour, freeze_key: KEYS.twoOfFour, supply_key: KEYS.twoOfFour, pause_key: paused.pause_key, pause_status: paused.pause_status })));
    h.drill('B');
    const report = await h.round();
    expect(report.profiles.find((p) => p.venue.id === h.venueId)!.grade).toBe('D');
    expect(h.agent.lastStated).toEqual({ note: 'a test rehearsal', venues: [] });
    const context = liveAfter(h, report).context(h.venueId, h.now());
    expect('drill' in context).toBe(false);
  });

  it('carries no mark in a round that is no drill', async () => {
    const h = makeHarness({ leash: null });
    const report = await h.round();
    expect(h.agent.lastStated).toBeNull();
    expect('drill' in liveAfter(h, report).context(h.venueId, h.now())).toBe(false);
  });
});
