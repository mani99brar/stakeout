// The tier ladder in the running agent: it asks for the next tier only when its record has earned it, and a
// cut above the lowest tier drops the leash one tier instead of ending in exit-only.
import { rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildLeashRequest } from '../../src/leash/request.js';
import type { Leash, LogMessage } from '../../src/types.js';
import { ENTER, makeHarness, type Harness, type ModelAnswer } from './harness.js';

const HOUR = 3_600_000;
const requests = async (h: Harness) => (await h.messages()).flatMap((m) => (m.type === 'proposal' && m.proposal.kind === 'leash' ? [m.proposal] : []));
const leashes = async (h: Harness) => (await h.messages()).flatMap((m) => (m.type === 'leash' ? [m.leash] : []));
const incidents = async (h: Harness) => (await h.messages()).flatMap((m) => (m.type === 'incident' ? [m.what] : []));

/** One round an hour after the last one. `drill: false` is a real round: its calls are not labelled a rehearsal. */
async function hourOn(h: Harness, answer: ModelAnswer = {}, opts: { drill?: boolean; grade?: 'A' | 'B'; stepMs?: number } = {}) {
  h.advance((opts.stepMs ?? HOUR) - 60_000);
  if (opts.drill === false) rmSync(h.parts.drillFile!, { force: true });
  else h.drill(opts.grade ?? 'B');
  h.model(answer);
  return h.round();
}

/** What other traders' swaps do to a position: fees that wait to be collected, here in USDC. */
function poolEarns(h: Harness, usdc: bigint): void {
  for (const p of h.world.positionsOf(h.account.evm)) p.owed[0] += usdc;
}

/** A request of the agent's against the leash in force, challenged by the owner and ruled against. */
async function ruledAgainst(h: Harness, inForce: Leash, maxTotalUsd: number): Promise<string> {
  const proposal = buildLeashRequest(inForce, { maxTotalUsd, why: 'a request for this test', promise: { kind: 'no-loss-stop', withinHours: 24 } }, { now: h.now().toISOString() });
  await h.log.publish({ v: 1, type: 'proposal', proposal });
  h.advance(1000);
  await h.ownerLog.publish({ v: 1, type: 'challenge', proposalId: proposal.id, reason: 'not earned', evidence: [], at: h.now().toISOString() });
  h.advance(1000);
  await h.arbitratorLog.publish({ v: 1, type: 'ruling', proposalId: proposal.id, upheld: false, note: 'against the agent', at: h.now().toISOString() });
  h.advance(60_000);
  return proposal.id;
}

/** Makes the agent's leash messages fail on the way to the log. `landed`: the message is on the log all the same. */
function breakLeashPublish(h: Harness, how: 'lost' | 'landed'): { mend: () => void } {
  const real = h.log.publish.bind(h.log);
  h.log.publish = async (msg: LogMessage, opts?: Parameters<typeof real>[1]) => {
    if (msg.type !== 'leash') return real(msg, opts);
    if (how === 'landed') await real(msg, opts);
    throw new Error('the connection dropped');
  };
  return { mend: () => void (h.log.publish = real) };
}

describe('asking for the next tier', () => {
  // On this ladder tier 1 is $20 in all and tier 2 is $40. The agent holds $15 and its leash is tier 1.
  const tiers = { scale: 0.04, windowHours: 6 };
  const leash = { maxTotalUsd: 20, maxUsdByGrade: { A: 20, B: 20, C: 10, D: 0 }, maxMovingUsd: 20 };

  it('asks for nothing until the record of the window has earned it, then for exactly the next tier', async () => {
    const h = makeHarness({ usdc: 15_000_000n, features: ['leash-requests'], leash, tiers });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    const first = await h.round();
    expect(h.position().open).toBe(true);
    expect(first.moved.map((r) => r.action)).toContain('enter');
    expect(h.agent.state.tierSamples?.length).toBe(1); // the capital lines of the first published books
    // Nothing is earned yet, and the books do not cover a window.
    let report = await hourOn(h);
    expect(await requests(h)).toEqual([]);
    expect(report.notes.join('\n')).toMatch(/no request for tier 2 this hour: the books do not go back the whole window of 6 h yet/);

    // Six hours in the pool with no trade through it: it did not beat holding and earned nothing, so it does not ask.
    for (let i = 0; i < 5; i += 1) report = await hourOn(h);
    expect(await requests(h)).toEqual([]);
    expect(report.notes.join('\n')).toMatch(/no request for tier 2 this hour: it did not beat holding.*it is not net positive/);

    // Other traders' swaps leave $3 of fees on the position. The agent collects them in its next round: the
    // books get the line, and the record is not judged on a book read before the money moved.
    poolEarns(h, 3_000_000n);
    report = await hourOn(h);
    expect(report.moved.map((r) => r.action)).toEqual(['collect']);
    expect(await requests(h)).toEqual([]);

    // The round after: the samples, the book lines and the figures are all the agent's own.
    const earned = await hourOn(h);
    const made = await requests(h);
    expect(made.length).toBe(1);
    const body = made[0]!.body;
    if (body.kind !== 'leash') throw new Error('not a leash request');
    expect(body.leash).toMatchObject({ maxTotalUsd: 40, maxUsdByGrade: { A: 40, B: 24, C: 10, D: 0 }, maxMovingUsd: 24, exitOnly: false });
    expect(body.leash.allowedVenues).toEqual(h.leash.allowedVenues);
    expect(body.why).toMatch(/^Tier 1 \(\$20 in all\) asks for tier 2 \(\$40 in all\)\. Record since /);
    expect(body.why).toContain('1. beat holding by $3.00.');
    // The fees count once: $3 collected, and nothing left waiting on the position.
    expect(body.why).toMatch(/2\. net \$3\.00: pool fees \$3\.00, less network fees \$0\.\d+, less exit losses \$0\.00\./);
    expect(body.why).toContain('3. clean: no cut to the leash.');
    expect(body.why).toMatch(/Beside these, not counted: model cost \$\d+\.\d+ \(an estimate, on the owner's plan\); other costs \$0\.00\./);
    expect(made[0]!.promise).toMatch(/no-loss-stop/);
    expect(earned.leash?.version).toBe(1); // asking changes nothing by itself

    // At most one waits at a time.
    await hourOn(h);
    await hourOn(h);
    expect((await requests(h)).length).toBe(1);

    // The owner ends the wait: tier 2 is in force. The next tier needs a new window under the new leash.
    await h.ownerLog.publish({ v: 1, type: 'bypass', target: 'challenge-period', proposalId: made[0]!.id, note: 'agreed', at: h.now().toISOString() });
    for (let i = 0; i < 4; i += 1) report = await hourOn(h);
    expect(report.leash).toMatchObject({ version: 2, via: 'proposal' });
    expect((await requests(h)).length).toBe(1);
    expect(report.notes.join('\n')).toMatch(/no request for tier 3 this hour: the leash in force is younger than the window/);
  });

  it('does not ask while a cut to the leash is inside the window', async () => {
    const h = makeHarness({ usdc: 15_000_000n, features: ['leash-requests'], leash, tiers });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    // The owner cuts the grade C cap: a cut, at once.
    await h.ownerLog.publish({ v: 1, type: 'leash', leash: { ...h.leash, version: 2, maxUsdByGrade: { A: 20, B: 20, C: 5, D: 0 } } });
    await hourOn(h); // the books of this hour are the first under the cut leash
    poolEarns(h, 3_000_000n);
    let report = await hourOn(h);
    expect(report.moved.map((r) => r.action)).toEqual(['collect']);
    // Six hours after the cut the money tests pass, and the leash in force is not a window old yet.
    for (let i = 0; i < 4; i += 1) report = await hourOn(h);
    expect(await requests(h)).toEqual([]);
    expect(report.notes.join('\n')).toMatch(/no request for tier 2 this hour/);
    // A full window after the cut, the same record earns the request: no re-arm is needed.
    await hourOn(h);
    const made = await requests(h);
    expect(made.length).toBe(1);
    expect(made[0]!.body.kind === 'leash' && made[0]!.body.why).toContain('pool fees $3.00');
  });

  it('does not judge a record with a hole in it: the window is not stretched over the hours the agent was down', async () => {
    const h = makeHarness({ usdc: 15_000_000n, features: ['leash-requests'], leash, tiers });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    await hourOn(h);
    poolEarns(h, 3_000_000n);
    await hourOn(h); // the fees are collected two hours in
    // The agent is down for eighteen hours. Its last books are far older than a window; the fees of twenty
    // hours ago are not the record of the last six.
    h.advance(18 * HOUR);
    const back = await hourOn(h);
    expect(await requests(h)).toEqual([]);
    expect(back.notes.join('\n')).toMatch(/no request for tier 2 this hour: the last books before the window of 6 h are more than 2 h older than it/);
  });

  it('fails the record on what it cannot read: an exit that was never scored, a network fee not yet in the books', async () => {
    const h = makeHarness({ usdc: 15_000_000n, features: ['leash-requests'], leash, tiers: { scale: 0.04, windowHours: 2 } });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    await hourOn(h, { word: 'LEAVE', kind: 'security', reason: 'Something feels wrong.', evidence: [] }, { drill: false });
    // In the first real round the pool's own grade trims the position by rule; the model's answer waits a round.
    if (h.position().open) await hourOn(h, {}, { drill: false });
    const exit = (await h.calls()).find((c) => c.word === 'LEAVE')!;
    expect(h.agent.state.exits.map((e) => e.seq)).toEqual([exit.seq]);
    // The book kept for the exit cannot be read back, so the exit cannot be scored.
    h.agent.state.exits[0]!.before = 'not a book';
    const scored = await hourOn(h, {}, { drill: false });
    expect(scored.notes.join('\n')).toContain(`exit #${exit.seq} could not be scored`);
    expect(h.agent.state.exits).toEqual([]);
    expect(h.agent.state.tierExits).toContainEqual({ seq: exit.seq, at: expect.any(String), savedUsd: null });
    // It is not read as an exit that lost nothing: while it is inside the window the record fails on it.
    const judged = await hourOn(h, {}, { drill: false });
    expect(judged.notes.join('\n')).toContain(`no request for tier 2 this hour: the score of exit #${exit.seq} cannot be read`);

    // Three hours on the exit is out of the window. An action of an earlier round failed, and the mirror node
    // does not know its fee yet: the cost belongs to the window, so the record waits for it.
    await hourOn(h, {}, { drill: false });
    await hourOn(h, {}, { drill: false });
    h.agent.state.pendingFees.push({ txId: '0.0.5001@1764900000.000000009', what: 'failed: an exit' });
    const waiting = await hourOn(h, {}, { drill: false });
    expect(waiting.notes.join('\n')).toMatch(/no request for tier 2 this hour: .*1 network fee of earlier rounds is not in the books yet/);
    expect(waiting.notes.join('\n')).not.toContain('cannot be read');
    expect(await requests(h)).toEqual([]);
  });
});

describe('a cut above the lowest tier', () => {
  // On this ladder tier 1 is $250 in all and tier 2 is $500: the harness's $500 leash stands on tier 2.
  const tiers = { scale: 0.5, windowHours: 6 };
  // On this one tier 1 is $125, tier 2 is $250 and tier 3 is $625: the $500 leash stands on tier 2, with tier 1 under it.
  const three = { scale: 0.25, windowHours: 6 };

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
    expect(cut).toMatchObject({ version: 2, maxTotalUsd: 250, maxUsdByGrade: { A: 250, B: 150, C: 50, D: 0 }, maxMovingUsd: 150, exitOnly: false });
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

  it('a ruling against the agent drops the leash one tier, and money under the lower caps stays placed', async () => {
    const h = makeHarness({ usdc: 40_000_000n, features: ['leash-requests'], tiers });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    await ruledAgainst(h, h.leash, 1000);
    h.drill('B');
    h.model({});
    const report = await h.round();
    expect((await leashes(h)).at(-1)).toMatchObject({ maxTotalUsd: 250, exitOnly: false });
    expect(report.leash).toMatchObject({ exitOnly: false });
    expect(report.notes.join('\n')).toMatch(/the arbitrator ruled against .*the leash drops one tier, to \$250 in all/);
    expect(report.moved).toEqual([]);
    expect(h.position().open).toBe(true);
  });

  it('a second ruling against the agent is acted on too: one tier for each', async () => {
    const h = makeHarness({ usdc: 40_000_000n, tiers: three });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    const one = await ruledAgainst(h, h.leash, 1000);
    await hourOn(h);
    const dropped = (await leashes(h)).at(-1)!;
    expect(dropped).toMatchObject({ version: 2, maxTotalUsd: 250, exitOnly: false });

    // Rounds go by: the first ruling cuts nothing more.
    await hourOn(h);
    expect((await leashes(h)).length).toBe(2);

    // A request made under the lower leash, challenged and ruled against as well.
    const two = await ruledAgainst(h, dropped, 400);
    const report = await hourOn(h);
    expect(report.notes.join('\n')).toContain(`the arbitrator ruled against ${two}`);
    expect((await leashes(h)).map((l) => l.maxTotalUsd)).toEqual([500, 250, 125]);
    expect(h.agent.state.snapBacks).toEqual(expect.arrayContaining([`ruling:${one}`, `ruling:${two}`]));

    // On the lowest tier the older rule stands: a third ruling means exit-only until the owner re-arms.
    const three_ = await ruledAgainst(h, (await leashes(h)).at(-1)!, 200);
    const last = await hourOn(h);
    expect(last.notes.join('\n')).toContain(`the arbitrator ruled against ${three_}`);
    expect((await leashes(h)).at(-1)).toMatchObject({ maxTotalUsd: 125, exitOnly: true });
    expect(h.position().open).toBe(false);
  });

  it('takes out the money a drop leaves above the cap on moving money, by a plain rule and at once', async () => {
    // Tier 1 is $50 in all with $30 moving; tier 2 is $100 with $60. The position holds about $40.
    const h = makeHarness({ usdc: 40_000_000n, tiers: { scale: 0.1, windowHours: 6 }, leash: { maxTotalUsd: 100, maxUsdByGrade: { A: 100, B: 60, C: 20, D: 0 }, maxMovingUsd: 60 } });
    await h.signLeash();
    // The pool is graded A here, so its own grade's cap ($50 on tier 1) is not what binds.
    h.drill('A');
    h.model(ENTER);
    await h.round();
    const before = h.position().liquidity;
    await ruledAgainst(h, h.leash, 250);
    h.drill('A');
    const report = await h.round(); // no model answer is queued: the rule speaks first
    expect((await leashes(h)).at(-1)).toMatchObject({ maxTotalUsd: 50, maxUsdByGrade: { A: 50, B: 30, C: 10, D: 0 }, maxMovingUsd: 30, exitOnly: false });
    const trim = (await h.calls()).at(-1)!;
    expect(trim).toMatchObject({ word: 'PARTIAL', decidedBy: { by: 'rule', rule: 'leash' } });
    expect(trim.reason).toMatch(/the leash in force allows \$30\.00 in placements whose value moves, and more than that is placed\. Taking \$9\.\d\d out of this venue/);
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(report.modelCalls).toBe(0);
    // About a quarter came out: what is left fits the lower tier.
    const left = h.position().liquidity;
    expect(Number(left) / Number(before)).toBeGreaterThan(0.72);
    expect(Number(left) / Number(before)).toBeLessThan(0.76);

    // The next rounds take nothing more out.
    const next = await hourOn(h, {}, { grade: 'A' });
    expect(next.positions.find((p) => p.open)!.valueUsd).toBeLessThanOrEqual(30);
    expect(next.moved).toEqual([]);
    expect(h.position().liquidity).toBe(left);
  });

  it('a drop whose message landed although the send failed is found on the log, and costs no second tier', async () => {
    const h = makeHarness({ usdc: 40_000_000n, tiers: three });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    const id = await ruledAgainst(h, h.leash, 1000);
    const broken = breakLeashPublish(h, 'landed');
    const report = await hourOn(h);
    broken.mend();
    expect(report.notes.join('\n')).toContain('the shorter leash could not be published');
    expect(h.agent.state.snapBacks).not.toContain(`ruling:${id}`);
    expect(h.agent.state.cutOwed).toMatchObject([{ cause: `ruling:${id}`, tries: [{ over: 1, leash: { maxTotalUsd: 250 } }] }]);

    // A new process reads the dropped leash from the log. The cause is not marked done, and it is not cut again.
    h.restart();
    const next = await hourOn(h);
    expect(next.notes.join('\n')).toContain('the shorter leash for this cause is on the log already (version 2)');
    expect(next.leash).toMatchObject({ version: 2, exitOnly: false });
    expect(h.agent.state.snapBacks).toContain(`ruling:${id}`);
    expect(h.agent.state.cutOwed).toEqual([]);
    await hourOn(h);
    expect((await leashes(h)).map((l) => l.maxTotalUsd)).toEqual([500, 250]); // one drop, not two
  });

  it('a costly false alarm drops one tier; while its cut cannot reach the log the record is not clean, and the cut is sent once the log answers', async () => {
    // Tier 2 is $40 in all and tier 1 is $20. The window is two hours here. Any exit with no public record that
    // cost anything at all is a costly false alarm in this test.
    const h = makeHarness({
      usdc: 15_000_000n,
      features: ['leash-requests'],
      tiers: { scale: 0.04, windowHours: 2 },
      tune: { costlyFalseAlarmUsd: 0 },
      leash: { maxTotalUsd: 40, maxUsdByGrade: { A: 40, B: 24, C: 20, D: 0 }, maxMovingUsd: 24 },
    });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    // A real round, not a rehearsal: the model leaves and cites nothing.
    await hourOn(h, { word: 'LEAVE', kind: 'security', reason: 'Something feels wrong.', evidence: [] }, { drill: false });
    expect(h.position().open).toBe(false);
    const exit = (await h.calls()).find((c) => c.word === 'LEAVE')!;
    expect(exit.drill).toBeUndefined();

    // An hour on the exit is scored. The agent's leash messages do not reach the log.
    const broken = breakLeashPublish(h, 'lost');
    const scored = await hourOn(h, {}, { drill: false });
    expect(scored.notes.join('\n')).toMatch(new RegExp(`exit #${exit.seq} cited no public record and cost .* so the leash drops one tier, to \\$20 in all`));
    expect(scored.notes.join('\n')).toContain('the shorter leash could not be published');
    expect((await leashes(h)).length).toBe(1);
    expect(h.agent.state.cutOwed).toMatchObject([{ cause: `false-alarm:${exit.seq}`, tries: [{ over: 1, leash: { maxTotalUsd: 20 } }] }]);

    // The log holds no cut, and the gate still reads the false alarm: the record is not clean.
    const judged = await hourOn(h, {}, { drill: false });
    expect(await requests(h)).toEqual([]);
    expect(judged.notes.join('\n')).toMatch(new RegExp(`no request for tier 3 this hour: .*its record is not clean \\(exit #${exit.seq} cited no public record`));
    expect((await leashes(h)).length).toBe(1);

    // The log answers again: the cut decided two hours ago is sent, with the caps it decided, once.
    broken.mend();
    const sent = await hourOn(h, {}, { drill: false });
    expect(sent.leash).toMatchObject({ version: 2, exitOnly: false });
    expect((await leashes(h)).at(-1)).toMatchObject({ version: 2, maxTotalUsd: 20, maxUsdByGrade: { A: 20, B: 12, C: 4, D: 0 }, maxMovingUsd: 12, exitOnly: false });
    expect(h.agent.state.falseAlarmCuts).toMatchObject([{ seq: exit.seq }]);
    expect(h.agent.state.cutOwed).toEqual([]);
    await hourOn(h, {}, { drill: false });
    expect((await leashes(h)).length).toBe(2);
  });
});

describe('a broken promise above the lowest tier', () => {
  // Tier 1 is $125, tier 2 is $250 and tier 3 is $625. The owner's $500 leash stands on tier 2.
  const tiers = { scale: 0.25, windowHours: 6 };

  /** The agent's request for tier 3, in force by the owner's bypass. */
  async function granted(h: Harness, promise: Parameters<typeof buildLeashRequest>[1]['promise']): Promise<string> {
    const proposal = buildLeashRequest(h.leash, { maxTotalUsd: 625, maxUsdByGrade: { A: 625, B: 375, C: 125 }, maxMovingUsd: 375, why: 'tier 3, for this test', promise }, { now: h.now().toISOString() });
    await h.log.publish({ v: 1, type: 'proposal', proposal });
    h.advance(1000);
    await h.ownerLog.publish({ v: 1, type: 'bypass', target: 'challenge-period', proposalId: proposal.id, note: 'agreed', at: h.now().toISOString() });
    h.advance(1000);
    return proposal.id;
  }

  it('drops the leash one tier, with the records behind it on the log', async () => {
    const h = makeHarness({ usdc: 40_000_000n, tiers });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    // A round every eleven minutes: the books go out every 55, and the promise is read from books that are
    // never more than an hour apart.
    const half = { stepMs: 11 * 60_000 };
    await hourOn(h, {}, half);
    const id = await granted(h, { kind: 'fees-at-least-usd', usd: 5, withinHours: 1 });
    const first = await hourOn(h, {}, half);
    expect(first.leash).toMatchObject({ version: 2, via: 'proposal' });
    // The pool pays nothing. An hour after the deadline the books are final: the promise of $5 in fees is broken.
    let notes: string[] = [];
    for (let i = 0; i < 20; i += 1) notes = [...notes, ...(await hourOn(h, {}, half)).notes];
    expect(notes.join('\n')).toMatch(new RegExp(`the promise of ${id} was broken .*so the leash drops one tier, to \\$250 in all`));
    expect((await incidents(h)).some((what) => what.startsWith(`The promise of ${id} was broken`))).toBe(true);
    expect((await leashes(h)).at(-1)).toMatchObject({ version: 3, maxTotalUsd: 250, maxUsdByGrade: { A: 250, B: 150, C: 50, D: 0 }, maxMovingUsd: 150, exitOnly: false });
    expect(h.position().open).toBe(true);
    // Once: the hours after cut nothing more.
    await hourOn(h);
    await hourOn(h);
    expect((await leashes(h)).length).toBe(2);
  });

  it('a loss stop that also breaks the promise of no loss stop is one cut: one tier, not two', async () => {
    const h = makeHarness({ usdc: 40_000_000n, tiers });
    await h.signLeash();
    const id = await granted(h, { kind: 'no-loss-stop', withinHours: 24 });
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);

    // A real round, not a rehearsal: HBAR falls by about 45% and the loss stop fires.
    h.world.setTick(h.poolId, 37524 + 6000);
    const stopped = await hourOn(h, {}, { drill: false });
    const stop = (await h.calls()).find((c) => c.decidedBy.by === 'rule' && c.decidedBy.rule === 'loss-stop')!;
    expect(stop.drill).toBeUndefined();
    expect(stopped.notes.join('\n')).toContain('the loss stop fired, so the leash drops one tier, to $250 in all');
    expect((await leashes(h)).at(-1)).toMatchObject({ version: 3, maxTotalUsd: 250, exitOnly: false });

    // The hourly check finds the promise broken by that same stop. The leash is already no longer than it was
    // before the grant: the breach is put on the log, and no second tier is taken.
    let notes = stopped.notes;
    for (let i = 0; i < 3; i += 1) notes = [...notes, ...(await hourOn(h, {}, { drill: false })).notes];
    expect(notes.join('\n')).toContain(`the promise of ${id} was broken`);
    expect(notes.join('\n')).toContain('the leash is already no longer than before that grant, so nothing more is cut');
    expect((await incidents(h)).filter((what) => what.startsWith(`The promise of ${id} was broken`)).length).toBe(1);
    expect((await leashes(h)).map((l) => l.maxTotalUsd)).toEqual([500, 250]); // the owner's first leash and one drop
    expect(h.agent.state.snapBacks).toContain(`promise:${id}`);
  });
});
