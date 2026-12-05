// The tier ladder in the running agent: it asks for the next tier only when its record has earned it, and a
// cut above the lowest tier drops the leash one tier instead of ending in exit-only.
import { describe, expect, it } from 'vitest';
import { poolFeesLine } from '../../src/log/book-lines.js';
import { ENTER, makeHarness, type Harness } from './harness.js';

const requests = async (h: Harness) => (await h.messages()).flatMap((m) => (m.type === 'proposal' && m.proposal.kind === 'leash' ? [m.proposal] : []));
const leashes = async (h: Harness) => (await h.messages()).flatMap((m) => (m.type === 'leash' ? [m.leash] : []));

describe('asking for the next tier', () => {
  // On this ladder tier 1 is $20 in all and tier 2 is $40. The agent holds $40 and its leash is tier 1.
  const tiers = { scale: 0.04, windowHours: 6 };
  const leash = { maxTotalUsd: 20, maxUsdByGrade: { A: 20, B: 20, C: 10, D: 0 }, maxMovingUsd: 20 };

  it('asks for nothing until the record of the window has earned it, then for exactly the next tier', async () => {
    const h = makeHarness({ usdc: 40_000_000n, features: ['leash-requests'], leash, tiers });
    await h.signLeash();
    h.drill('B');
    h.model({});
    const first = await h.round();
    // It holds twice what the leash lets it place. That alone earns nothing: the books do not cover a window yet.
    expect(first.capitalUsd).toBeCloseTo(40, 0);
    expect(await requests(h)).toEqual([]);
    expect(first.notes.join('\n')).toMatch(/no request for tier 2 this hour: the books do not go back the whole window of 6 h yet/);
    expect(h.agent.state.tierSamples?.length).toBe(1); // the capital lines of the first published books

    // Seven hours on, with nothing placed: it did not beat holding and earned nothing, so it does not ask.
    h.advance(7 * 3_600_000);
    h.drill('B');
    h.model({});
    const idle = await h.round();
    expect(await requests(h)).toEqual([]);
    expect(idle.notes.join('\n')).toMatch(/no request for tier 2 this hour: .*it did not beat holding.*it is not net positive/);

    // The record this test stands in for: the book was $0.50 behind the hold line when the window began and is
    // level with it now, and $3 of pool fees were collected inside the window.
    h.agent.state.tierSamples![0]!.holdUsd += 0.5;
    await h.parts.books!.add(poolFeesLine({ at: h.now().toISOString(), txId: '0.0.5005@1764900000.000000001', token: 'USDC', amount: 3_000_000n, usd: 3, venueId: h.venueId }));
    h.advance(3_600_000);
    h.drill('B');
    h.model({});
    const earned = await h.round();
    const made = await requests(h);
    expect(made.length).toBe(1);
    const body = made[0]!.body;
    if (body.kind !== 'leash') throw new Error('not a leash request');
    expect(body.leash).toMatchObject({ maxTotalUsd: 40, maxUsdByGrade: { A: 40, B: 24, C: 10, D: 0 }, maxMovingUsd: 24, exitOnly: false });
    expect(body.leash.allowedVenues).toEqual(h.leash.allowedVenues);
    expect(body.why).toMatch(/^Tier 1 \(\$20 in all\) asks for tier 2 \(\$40 in all\)\. Record since /);
    expect(body.why).toContain('1. beat holding by $0.50.');
    expect(body.why).toMatch(/2\. net \$[23]\.\d\d: pool fees \$3\.00, less costs \$0\.\d+, less exit losses \$0\.00\./);
    expect(body.why).toContain('3. clean: no cut to the leash.');
    expect(body.why).toMatch(/Model cost beside these, not counted \(an estimate, on the owner's plan\): \$\d/);
    expect(made[0]!.promise).toMatch(/no-loss-stop/);
    expect(earned.leash?.version).toBe(1); // asking changes nothing by itself

    // At most one waits at a time.
    h.advance(2 * 3_600_000);
    h.drill('B');
    h.model({});
    await h.round();
    expect((await requests(h)).length).toBe(1);

    // The owner ends the wait: tier 2 is in force. The next tier needs a new window under the new leash.
    await h.ownerLog.publish({ v: 1, type: 'bypass', target: 'challenge-period', proposalId: made[0]!.id, note: 'agreed', at: h.now().toISOString() });
    h.advance(7 * 3_600_000);
    h.drill('B');
    h.model({}, {});
    const granted = await h.round();
    expect(granted.leash).toMatchObject({ version: 2, via: 'proposal' });
    expect((await requests(h)).length).toBe(1);
    expect(granted.notes.join('\n')).toMatch(/no request for tier 3 this hour: the leash in force is younger than the window/);
  });

  it('does not ask while a cut to the leash is inside the window', async () => {
    const h = makeHarness({ usdc: 40_000_000n, features: ['leash-requests'], leash, tiers });
    await h.signLeash();
    h.drill('B');
    h.model({});
    await h.round();
    // The owner cuts the grade C cap: a cut, at once.
    await h.ownerLog.publish({ v: 1, type: 'leash', leash: { ...h.leash, version: 2, maxUsdByGrade: { A: 20, B: 20, C: 5, D: 0 } } });
    h.advance(3_600_000);
    h.drill('B');
    h.model({});
    await h.round(); // the books of this hour are the first under the cut leash
    h.agent.state.tierSamples!.at(-1)!.holdUsd += 0.5;
    await h.parts.books!.add(poolFeesLine({ at: h.now().toISOString(), txId: '0.0.5005@1764900000.000000002', token: 'USDC', amount: 3_000_000n, usd: 3, venueId: h.venueId }));
    // Five hours after the cut the money tests would pass on the older books, and the cut is in the window.
    h.advance(4 * 3_600_000);
    h.drill('B');
    h.model({});
    const report = await h.round();
    expect(await requests(h)).toEqual([]);
    expect(report.notes.join('\n')).toMatch(/no request for tier 2 this hour/);
    // A full window after the cut, the same record earns the request: no re-arm is needed.
    h.advance(3 * 3_600_000);
    h.drill('B');
    h.model({});
    await h.round();
    expect((await requests(h)).length).toBe(1);
  });
});

describe('a cut above the lowest tier', () => {
  // On this ladder tier 1 is $250 in all and tier 2 is $500: the harness's $500 leash stands on tier 2.
  const tiers = { scale: 0.5, windowHours: 6 };

  it('a loss stop drops the leash one tier, sells, and then lets the agent in again with no re-arm', async () => {
    const h = makeHarness({ usdc: 40_000_000n, tiers });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);
    h.world.setTick(h.poolId, 37524 + 6000); // HBAR falls by about 45%
    h.drill('B');
    const report = await h.round();

    const stop = (await h.calls()).find((c) => c.decidedBy.by === 'rule' && c.decidedBy.rule === 'loss-stop')!;
    expect(stop.word).toBe('LEAVE');
    expect(stop.reason).toContain('going on one tier lower, with $250 in all, once the sale is done');
    expect(stop.reason).not.toContain('re-arms');
    expect(h.position().open).toBe(false);
    expect(report.moved.map((r) => r.action)).toEqual(expect.arrayContaining(['exit', 'swap']));

    // The agent's own leash message: tier 1, and not exit-only.
    const cut = (await leashes(h)).at(-1)!;
    expect(cut).toMatchObject({ version: 2, maxTotalUsd: 250, maxUsdByGrade: { A: 250, B: 150, C: 0, D: 0 }, maxMovingUsd: 150, exitOnly: false });
    expect(report.notes.join('\n')).toContain('the leash drops one tier, to $250 in all');
    expect(h.agent.state.stopSale).toBeUndefined();
    expect(h.agent.state.stopRebasedAt).toBeDefined();

    // The stop is measured from the book as the sale left it, so it does not fire again on the same fall,
    // and the model's RE-ENTER goes through under the lower tier.
    h.advance(2 * 3_600_000);
    h.drill('B');
    h.model(ENTER);
    const later = await h.round();
    expect(later.leash).toMatchObject({ version: 2, exitOnly: false, via: 'cut' });
    expect(later.notes.join('\n')).toContain('the loss stop is measured from');
    expect(h.position().open).toBe(true);
    expect((await leashes(h)).length).toBe(2); // the owner's first leash and the one drop
    const calls = await h.calls();
    const back = calls.find((c) => c.seq > stop.seq && c.word === 'RE-ENTER')!;
    expect(back).toBeDefined();
    expect(calls.filter((c) => c.seq > back.seq && c.decidedBy.by === 'rule' && c.decidedBy.rule === 'loss-stop')).toEqual([]);
  });

  it('lets nothing in while the sale of such a stop is under way, and drops one tier only once', async () => {
    const h = makeHarness({ usdc: 40_000_000n, tiers });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    h.world.setTick(h.poolId, 37524 + 6000);
    h.drill('B');
    // The exit goes through and every swap of the sale is refused on the chain: the sale cannot finish in this round.
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    sender.contractCall = async (...args: Parameters<typeof real>) => {
      if (h.position().open) return real(...args);
      throw new Error('the connection dropped');
    };
    await h.round();
    expect(h.position().open).toBe(false);
    expect(h.agent.state.stopSale).toBeDefined();
    expect(h.agent.state.stopRebasedAt).toBeUndefined();
    expect((await leashes(h)).at(-1)).toMatchObject({ maxTotalUsd: 250, exitOnly: false });
    sender.contractCall = real;

    h.restart();
    h.advance(5 * 60_000);
    h.drill('A');
    h.model(ENTER); // not asked: the stop still binds while its sale runs
    const report = await h.round();
    expect(report.modelCalls).toBe(0);
    expect(report.moved.every((r) => r.action === 'swap')).toBe(true);
    expect(report.moved.length).toBeGreaterThan(0);
    expect(h.position().open).toBe(false);
    expect(h.agent.state.stopSale).toBeUndefined();
    expect(h.agent.state.stopRebasedAt).toBeDefined();
    expect(report.notes.join('\n')).not.toContain('not on the log yet');
    expect((await leashes(h)).length).toBe(2); // one drop, not two
  });

  it('a ruling against the agent drops the leash one tier and takes nothing out', async () => {
    const h = makeHarness({ usdc: 40_000_000n, features: ['leash-requests'], tiers });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    // A request of the agent's, challenged and ruled against.
    const { buildLeashRequest } = await import('../../src/leash/request.js');
    const proposal = buildLeashRequest(h.leash, { maxTotalUsd: 1000, why: 'a request for this test', promise: { kind: 'no-loss-stop', withinHours: 24 } }, { now: h.now().toISOString() });
    await h.log.publish({ v: 1, type: 'proposal', proposal });
    h.advance(1000);
    await h.ownerLog.publish({ v: 1, type: 'challenge', proposalId: proposal.id, reason: 'not earned', evidence: [], at: h.now().toISOString() });
    h.advance(1000);
    await h.arbitratorLog.publish({ v: 1, type: 'ruling', proposalId: proposal.id, upheld: false, note: 'against the agent', at: h.now().toISOString() });
    h.advance(60_000);
    h.drill('B');
    h.model({});
    const report = await h.round();
    expect((await leashes(h)).at(-1)).toMatchObject({ maxTotalUsd: 250, exitOnly: false });
    expect(report.leash).toMatchObject({ exitOnly: false });
    expect(report.notes.join('\n')).toMatch(/the arbitrator ruled against .*the leash drops one tier, to \$250 in all/);
    expect(h.position().open).toBe(true);
  });
});
