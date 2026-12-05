// An alarm that leads to LEAVE with its evidence, the way back in, and a round where the model
// cannot tell: the question, the market, exactly half out, and the close on each side of the rule.
import { describe, expect, it } from 'vitest';
import { questionKey } from '../../src/market/client.js';
import { ENTER, makeHarness, type Harness } from './harness.js';

const FREEZE = 'https://hashscan.io/testnet/transaction/1764842400.000000001';
const CLEARED = 'https://hashscan.io/testnet/transaction/1764846000.000000001';
const WEI = 10_000_000_000n; // one tinybar on the JSON-RPC wire

/** A harness with a position already in the pool. */
async function entered(features: Harness['parts']['features'] extends ReadonlySet<infer F> ? F[] : never = []): Promise<Harness> {
  const h = makeHarness({ usdc: 40_000_000n, features });
  await h.signLeash();
  h.drill('B');
  h.model(ENTER);
  await h.round();
  expect(h.position().open).toBe(true);
  return h;
}

describe('an alarm', () => {
  it('leads to LEAVE with the public record cited, and the money comes out', async () => {
    const h = await entered();
    h.drill('B', [{ id: 'freeze', severity: 'alarm', summary: 'USDC was frozen in the pool account', evidence: [{ what: 'The freeze transaction', url: FREEZE }] }]);
    h.model({ word: 'LEAVE', kind: 'security', reason: 'A record shows USDC frozen in the pool account, so the money there can be locked.', evidence: [FREEZE] });
    const report = await h.round();

    const leave = (await h.calls()).at(-1)!;
    expect(leave.word).toBe('LEAVE');
    expect(leave.kind).toBe('security');
    expect(leave.decidedBy.by).toBe('model');
    expect(leave.evidence.map((e) => e.url)).toEqual([FREEZE]);
    expect(leave.drill).toBe(true);
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);

    // The allocator still has room, but going back is the model's judgement: no rule puts money in.
    h.drill('B');
    const quiet = await h.round();
    expect(quiet.moved).toEqual([]);
    expect(quiet.modelCalls).toBe(0);
    expect(h.position().open).toBe(false);
    expect((await h.calls()).filter((c) => c.word === 'RE-ENTER').every((c) => c.decidedBy.by === 'model')).toBe(true);
  });

  it('is followed by RE-ENTER only after the wait in the thresholds, on the model\'s word', async () => {
    const h = await entered();
    h.drill('B', [{ id: 'freeze', severity: 'alarm', summary: 'USDC was frozen in the pool account', evidence: [{ what: 'The freeze transaction', url: FREEZE }] }]);
    h.model({ word: 'LEAVE', kind: 'security', reason: 'A record shows USDC frozen in the pool account.', evidence: [FREEZE] });
    await h.round();
    expect(h.position().open).toBe(false);

    // One hour later the model already wants back in: the wait in the thresholds (six hours) holds it.
    h.advance(3_600_000);
    h.drill('B', [{ id: 'early', severity: 'unusual', summary: 'USDC was unfrozen in the pool account', evidence: [{ what: 'The unfreeze transaction', url: CLEARED }] }]);
    h.model({ word: 'RE-ENTER', kind: 'security', reason: 'The freeze was lifted on the record.', evidence: [CLEARED] });
    const early = await h.round();
    expect(early.moved).toEqual([]);
    expect(h.position().open).toBe(false);
    expect(early.notes.join('\n')).toContain('less than 6 hours ago');

    // Seven hours later the freeze is lifted on the record.
    h.advance(7 * 3_600_000);
    h.drill('B', [{ id: 'unfreeze', severity: 'unusual', summary: 'USDC was unfrozen in the pool account', evidence: [{ what: 'The unfreeze transaction', url: CLEARED }] }]);
    h.model({ word: 'RE-ENTER', kind: 'security', reason: 'The freeze was lifted on the record and the grade is above the floor.', evidence: [CLEARED] });
    const back = await h.round();
    const last = (await h.calls()).at(-1)!;
    expect(last.word).toBe('RE-ENTER');
    expect(last.decidedBy.by).toBe('model');
    expect(back.moved.map((r) => r.action)).toContain('enter');
    expect(h.position().open).toBe(true);
  });
});

describe('a round where the model cannot tell', () => {
  async function unsure(): Promise<{ h: Harness; before: bigint; marketId: string }> {
    const h = await entered(['market']);
    const before = h.position().liquidity;
    h.drill('B', [{ id: 'talk', severity: 'unusual', summary: 'A post claims the pool will be paused within the hour', evidence: [{ what: 'The post', url: FREEZE }] }]);
    h.model({
      word: 'PARTIAL',
      fractionBps: 2000,
      kind: 'security',
      reason: 'A claim of a pause is on record, with nothing yet to confirm it.',
      evidence: [FREEZE],
      unsure: { question: 'Will the pool be paused within the hour?', settlesBy: 'the pool contract record on the mirror node', chancePct: 40 },
    });
    const report = await h.round();
    const said = report.said.map((m) => m.type);
    // The order is the rule: the question first, then the call, then the exit.
    expect(said.indexOf('question')).toBeGreaterThanOrEqual(0);
    expect(said.indexOf('question')).toBeLessThan(said.indexOf('call'));
    const question = report.said.flatMap((m) => (m.type === 'question' ? [m.question] : []))[0]!;
    expect(question.market?.contract).toBe('0.0.9100');
    expect(question.rule).toEqual({ yesMeans: 'danger', leaveIfYesPctAtLeast: 60 });
    expect(h.fakeMarket.sent.map((s) => s.fn)).toEqual(['open']);
    const call = (await h.calls()).at(-1)!;
    expect(call.word).toBe('PARTIAL');
    expect(call.fractionBps).toBe(5000); // exactly half, whatever share the model named
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    const after = h.position().liquidity;
    expect(after * 2n - before >= -1n && after * 2n - before <= 1n).toBe(true);
    return { h, before, marketId: questionKey(question) };
  }

  it('publishes the question, opens the market and takes exactly half out; enough YES at the close forces LEAVE', async () => {
    const { h, marketId } = await unsure();
    h.fakeMarket.bet('0x' + '11'.repeat(20), marketId, true, 70_000_000n * WEI);
    h.fakeMarket.bet('0x' + '22'.repeat(20), marketId, false, 30_000_000n * WEI);

    // While it runs: a quiet round holds what is left where it is.
    h.drill('B');
    const mid = await h.round();
    expect(mid.moved).toEqual([]);
    expect(h.position().open).toBe(true);

    h.advance(3_600_000);
    const close = await h.round();
    const leave = (await h.calls()).at(-1)!;
    expect(leave.word).toBe('LEAVE');
    expect(leave.decidedBy).toEqual({ by: 'rule', rule: 'market' });
    expect(leave.reason).toContain('YES closed at 70%');
    expect(close.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
    // After the close the agent proposes the answer from its own watchers' records.
    const proposals = (await h.messages()).flatMap((m) => (m.type === 'proposal' ? [m.proposal] : []));
    expect(proposals.map((p) => p.kind)).toEqual(['market-answer']);
    const mine = (): string[] => h.fakeMarket.sent.filter((s) => s.from === h.account.evm).map((s) => s.fn);
    expect(mine()).toEqual(['open', 'proposeAnswer']);

    // The owner ends the challenge period on the contract. The answer waits until the log agrees.
    h.fakeMarket.bypass(h.fakeMarket.roleSet.owner, marketId);
    h.drill('B');
    const waiting = await h.round();
    expect(waiting.notes.join('\n')).toContain('its answer is not in force on the log yet');
    expect((await h.messages()).some((m) => m.type === 'answer')).toBe(false);
    // The same bypass on the log, for the same proposal: now both agree, and the agent publishes the answer.
    await h.ownerLog.publish({ v: 1, type: 'bypass', target: 'challenge-period', proposalId: proposals[0]!.id, note: 'ended early on the contract too', at: h.now().toISOString() });
    h.advance(1000);
    h.drill('B');
    await h.round();
    const answers = (await h.messages()).flatMap((m) => (m.type === 'answer' ? [m] : []));
    expect(answers.map((x) => x.answer)).toEqual(['no']); // no alarm was recorded while the market ran
    expect(answers[0]!.drill).toBe(true);
    // The reward went to the winners: a cost in the books, and never revenue.
    const lines = h.parts.books!.all();
    expect(lines.filter((l) => l.source === 'market-reward').map((l) => l.side)).toEqual(['cost']);
    // Nothing is owed to the agent (the reward went to the winners), so it sends no claim.
    expect(mine()).toEqual(['open', 'proposeAnswer']);
  });

  it('forces nothing when YES closes under the stated share', async () => {
    const { h, marketId } = await unsure();
    const half = h.position().liquidity;
    h.fakeMarket.bet('0x' + '11'.repeat(20), marketId, true, 30_000_000n * WEI);
    h.fakeMarket.bet('0x' + '22'.repeat(20), marketId, false, 70_000_000n * WEI);
    // A new finding arrives in the very round the market closes.
    h.drill('B', [{ id: 'at-the-close', summary: 'a freeze key was used on a token of this pool' }]);
    h.advance(3_600_000 + 60_000);
    const askedBefore = h.asked.length;
    h.model({}, {});
    const close = await h.round();
    const stay = (await h.calls()).find((c) => c.decidedBy.by === 'rule' && c.decidedBy.rule === 'market')!;
    expect(stay.word).toBe('STAY');
    expect(stay.reason).toContain('below the stated 60%');
    expect(close.moved.filter((r) => r.action === 'exit')).toEqual([]);
    expect(h.position().liquidity).toBe(half);
    // A result that forces nothing does not stand in for the round's judgement: the model still reads the finding.
    expect(h.asked.length).toBeGreaterThan(askedBefore);
    expect(h.asked.at(-1)).toContain('a freeze key was used');
  });
});

describe('market loose ends', () => {
  const UNSURE = {
    word: 'PARTIAL',
    fractionBps: 2000,
    kind: 'security',
    reason: 'A claim of a pause is on record, with nothing yet to confirm it.',
    evidence: [FREEZE],
    unsure: { question: 'Will the pool be paused within the hour?', settlesBy: 'the pool contract record on the mirror node', chancePct: 40 },
  };
  const talk = [{ id: 'talk', severity: 'unusual' as const, summary: 'A post claims the pool will be paused within the hour', evidence: [{ what: 'The post', url: FREEZE }] }];

  it('a half-exit that failed after the market opened is tried again the next round', async () => {
    const h = await entered(['market']);
    const before = h.position().liquidity;
    h.drill('B', talk);
    h.model(UNSURE);
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    sender.contractCall = async () => {
      throw new (await import('../../src/venues/ports.js')).TxFailed('CONTRACT_REVERT_EXECUTED', 'refused by the pool', '0.0.5001@1.1');
    };
    const first = await h.round();
    sender.contractCall = real;
    expect(first.moved).toEqual([]);
    expect(h.position().liquidity).toBe(before);

    h.drill('B');
    const retry = await h.round();
    const call = (await h.calls()).at(-1)!;
    expect(call.word).toBe('PARTIAL');
    expect(call.fractionBps).toBe(5000);
    expect(call.reason).toContain('Plain rule (market, half out)');
    expect(retry.moved.map((r) => r.action)).toEqual(['exit']);
    // The question is still running: the retry is not taken for the call at the close.
    expect(h.agent.market.holds(h.venueId)).toBe(true);
  });

  it('the call text states the window the market really runs', async () => {
    const h = await entered(['market']);
    h.drill('B', talk);
    h.model(UNSURE);
    await h.round();
    const call = (await h.calls()).at(-1)!;
    expect(call.reason).toContain(`open for ${h.parts.tune.marketWindowMs === 3_600_000 ? 'one hour' : ''}`);
    const question = (await h.messages()).flatMap((m) => (m.type === 'question' ? [m.question] : []))[0]!;
    expect(Date.parse(question.closesAt) - Date.parse(question.opensAt)).toBeLessThanOrEqual(h.parts.tune.marketWindowMs);
  });

  it('caps the reward by the leash in force: a cut between two markets lowers the second one\'s cap', async () => {
    const h = await entered(['market']); // the harness's leash: $500 in all
    h.drill('B', talk);
    h.model(UNSURE);
    const first = await h.round();
    const q1 = first.said.flatMap((m) => (m.type === 'question' ? [m.question] : []))[0]!;
    // $40 at risk x 40% is about $16 of value: the share of it would be about $8, and the leash caps it at $2.00.
    expect(q1.rewardUsd).toBe(2);
    expect(q1.rewardUsd).toBeLessThan(q1.answerValueUsd);
    expect(q1.valueNote).toContain('Reward offered: $2.00, less than the value. The cap under this leash ($500.00 in all) is $2.00.');
    expect(first.notes).toContain(`question ${q1.id}: a reward of $2.00, under a cap of $2.00 for this leash`);
    expect(h.fakeMarket.sent.map((s) => s.fn)).toEqual(['open']);

    // The first market closes with no bets: nothing is forced, and the question is no longer running.
    h.advance(3_600_000 + 60_000);
    h.drill('B');
    await h.round();
    expect(h.agent.market.holds(h.venueId)).toBe(false);

    // The owner cuts the leash to $250 in all. The next doubt's market is capped at $1.00.
    await h.signLeash({ version: 2, maxTotalUsd: 250, maxUsdByGrade: { A: 250, B: 150, C: 50, D: 0 }, maxMovingUsd: 150 });
    h.drill('B', [{ ...talk[0]!, id: 'talk-again' }]);
    h.model(UNSURE);
    const second = await h.round();
    expect(second.leash?.version).toBe(2);
    const q2 = second.said.flatMap((m) => (m.type === 'question' ? [m.question] : []))[0]!;
    expect(q2.id).not.toBe(q1.id);
    expect(q2.rewardUsd).toBe(1);
    expect(q2.rewardUsd).toBeLessThan(q2.answerValueUsd);
    expect(q2.valueNote).toContain('The cap under this leash ($250.00 in all) is $1.00.');
    // What went into the pots, in tinybars: the second is half the first, at the same HBAR price.
    const pots = h.fakeMarket.sent.filter((s) => s.fn === 'open').map((s) => s.valueWei / WEI);
    expect(pots).toHaveLength(2);
    expect(pots[0]! - pots[1]! * 2n >= 0n && pots[0]! - pots[1]! * 2n <= 1n).toBe(true);
  });

  it('a question published by a process that stopped before opening its market is closed void at the next start', async () => {
    const h = await entered(['market']);
    h.drill('B', talk);
    h.model(UNSURE);
    await h.round();
    const asked = (await h.messages()).flatMap((m) => (m.type === 'question' ? [m.question] : []))[0]!;
    // A second question, on the log with no market behind it: the process stopped between the two steps.
    const bare = { ...asked, id: `${asked.id}-x` };
    const orphan = { ...bare, market: { ...asked.market!, marketId: questionKey(bare) } };
    await h.log.publish({ v: 1, type: 'question', question: orphan });
    h.advance(1000);

    h.restart();
    h.drill('B');
    await h.round();
    const answers = (await h.messages()).flatMap((m) => (m.type === 'answer' ? [m] : []));
    expect(answers.map((x) => `${x.questionId} ${x.answer}`)).toEqual([`${orphan.id} void`]);
    expect((await h.messages()).some((m) => m.type === 'incident' && m.what.includes('before its market was opened'))).toBe(true);
    // The real question still runs.
    expect(h.agent.market.holds(h.venueId)).toBe(true);
  });
});
