// Exits always run. A policy fingerprint that is missing or differs blocks entries only, and so does a send
// whose fate is unknown: positions are still left, and only the sale of what came out waits. The one thing
// a send in doubt still stops on the way out is a second send of itself.
import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tokenRecord, when } from '../watch/fake.js';
import { ENTER, POLICY_HASH, makeHarness, type Harness, type ModelAnswer } from './harness.js';

const FREEZE = 'https://hashscan.io/testnet/transaction/0.0.1234-1796083200-000000000';
const OTHER_POLICY = `sha256:${'cd'.repeat(32)}`;
const STOP_TICK = 37524 + 6000; // HBAR falls by about 45%: far past the loss stop

async function entered(opts: Parameters<typeof makeHarness>[0] = {}, leash: Parameters<Harness['signLeash']>[0] = {}): Promise<Harness> {
  const h = makeHarness({ usdc: 40_000_000n, ...opts });
  await h.signLeash(leash);
  h.drill('B');
  h.model(ENTER);
  await h.round();
  expect(h.position().open).toBe(true);
  return h;
}

/** The owner puts another policy's fingerprint on the log: the agent's own no longer matches. */
async function policyChanged(h: Harness): Promise<void> {
  await h.ownerLog.publish({ v: 1, type: 'policy', hash: OTHER_POLICY, at: h.now().toISOString() });
  h.advance(1000);
}

/**
 * What a process that died while sending leaves behind: the mark on disk, and on the chain a transaction of
 * the agent's that moved money and has no receipt on the log. The next process finds both and holds.
 */
function diedWhileSending(h: Harness, action: 'swap' | 'exit' | 'collect', venueId = h.venueId): void {
  const sec = Math.floor(h.now().getTime() / 1000);
  h.agent.state.unsettled = { callSeq: 900, venueId, action, since: h.now().toISOString(), before: 0 };
  h.agent.save();
  h.world.extraTransactions.push({ transaction_id: `${h.account.id}-${sec}-000000001`, name: 'CONTRACTCALL', result: 'SUCCESS', consensus_timestamp: `${sec}.000000002` });
  h.restart();
}

/** Fees wait in the position, enough to be worth collecting. */
function feesOwed(h: Harness): void {
  for (const p of h.world.positionsOf(h.account.evm)) p.owed = [5_000_000n, 5_000_000n];
}

const receipts = async (h: Harness, action: string): Promise<number> => (await h.messages()).filter((m) => m.type === 'receipt' && m.action === action).length;
const resolve = async (h: Harness): Promise<void> => {
  await h.ownerLog.publish({ v: 1, type: 'approval', what: 'resolved', note: 'looked at it; the book is as the chain shows', at: h.now().toISOString() });
  h.advance(1000);
};

describe('a policy fingerprint that differs: exits still run', () => {
  it('carries out the loss stop: the position is left and the HBAR that came out is sold', async () => {
    const h = await entered();
    await policyChanged(h);
    h.world.setTick(h.poolId, STOP_TICK);
    h.drill('B');
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('entries are blocked, exits still run');
    expect(report.moved.map((r) => r.action)).toEqual(expect.arrayContaining(['exit', 'swap']));
    expect(h.position().open).toBe(false);
    const stop = (await h.calls()).at(-1)!;
    expect(stop.decidedBy).toEqual({ by: 'rule', rule: 'loss-stop' });
    expect(report.modelCalls).toBe(0);
  });

  it("carries out the owner's exit-only order", async () => {
    const h = await entered();
    await policyChanged(h);
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'exit-only', note: 'stop', at: h.now().toISOString() });
    h.advance(1000);
    h.drill('B');
    const report = await h.round();
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
    expect((await h.calls()).at(-1)!.decidedBy).toEqual({ by: 'rule', rule: 'owner-order' });
  });

  it('carries out a plain rule of the leash: a grade the leash funds with nothing comes out', async () => {
    const h = await entered();
    await policyChanged(h);
    h.drill('D');
    const report = await h.round();
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
    expect((await h.calls()).at(-1)!.decidedBy).toEqual({ by: 'rule', rule: 'leash' });
  });

  it("carries out the model's LEAVE on an alarm", async () => {
    const h = await entered();
    await policyChanged(h);
    h.drill('B', [{ id: 'freeze', severity: 'alarm', summary: 'USDC was frozen in the pool account', evidence: [{ what: 'The freeze transaction', url: FREEZE }] }]);
    h.model({ word: 'LEAVE', kind: 'security', reason: 'A record shows USDC frozen in the pool account, so the money there can be locked.', evidence: [FREEZE] });
    const report = await h.round();
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
    const leave = (await h.calls()).at(-1)!;
    expect(leave.word).toBe('LEAVE');
    expect(leave.decidedBy.by).toBe('model');
  });

  it('opens no market on a doubt: half comes out on the doubt alone', async () => {
    const h = await entered({ features: ['market'] });
    const before = h.position().liquidity;
    await policyChanged(h);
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
    expect(h.fakeMarket.sent).toEqual([]);
    expect(report.said.some((m) => m.type === 'question')).toBe(false);
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    const after = h.position().liquidity;
    expect(after * 2n - before >= -1n && after * 2n - before <= 1n).toBe(true);
  });
});

describe('a policy fingerprint that is missing or differs: nothing goes in', () => {
  it('missing from the first round on: the model is not asked and nothing is entered', async () => {
    const h = makeHarness({ usdc: 40_000_000n, policy: false });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('entries are blocked, exits still run');
    expect(report.modelCalls).toBe(0);
    expect(report.moved).toEqual([]);
    expect(h.world.sent).toEqual([]);
    expect(h.position().open).toBe(false);
  });

  it('asks for no more leash', async () => {
    const h = makeHarness({ usdc: 40_000_000n, policy: false, features: ['leash-requests'], leash: { maxTotalUsd: 20, maxUsdByGrade: { A: 20, B: 20, C: 10, D: 0 }, maxMovingUsd: 20 } });
    await h.signLeash();
    h.drill('B');
    await h.round();
    expect((await h.messages()).some((m) => m.type === 'proposal')).toBe(false);
  });
});

// Two venues, so that money is placed in one while the model says RE-ENTER for the other.
const TOKEN = '0.0.1183558';
const TOKEN_POOL = '0.0.2661057';
const HOLDING = `hedera:token:${TOKEN}`;
const SCORES = { security: 85, price: 70, profit: 70, sentiment: 80 };
const STAY: ModelAnswer = { word: 'STAY' };
const both = (pool: ModelAnswer, token: ModelAnswer): ModelAnswer => ({ venues: [pool, { venueId: HOLDING, ...token }] });

function drillBoth(h: Harness): void {
  writeFileSync(
    h.parts.drillFile!,
    JSON.stringify({
      drill: true,
      note: 'a test rehearsal',
      profiles: [
        { venueId: h.venueId, grade: 'B', scores: SCORES, summary: 'the pool is graded B for this rehearsal' },
        { venueId: HOLDING, grade: 'B', scores: SCORES, summary: 'the token is graded B for this rehearsal' },
      ],
      signals: [],
    }),
  );
}

/** The token is held, the pool is empty and USDC sits idle: the model's RE-ENTER for the pool would go through. */
async function holdingTokenBesideAnEmptyPool(): Promise<Harness> {
  const h = makeHarness({ usdc: 40_000_000n });
  h.extraRoutes.push(when([`/api/v1/tokens/${TOKEN}`], tokenRecord(TOKEN, 'OTHER')));
  await h.signLeash({ allowedVenues: [h.venueId, HOLDING] });
  drillBoth(h);
  h.model(both(ENTER, STAY));
  await h.round();
  h.advance(7 * 3_600_000);
  drillBoth(h);
  h.model(both({ word: 'LEAVE', kind: 'allocation', reason: 'The fees here do not pay for the risk this week.', evidence: [] }, STAY));
  await h.round();
  h.advance(7 * 3_600_000);
  drillBoth(h);
  h.model(both(STAY, { word: 'RE-ENTER', kind: 'allocation', reason: 'The token is graded B and the book holds HBAR it can be bought with.', evidence: [`https://hashscan.io/testnet/token/${TOKEN}`] }));
  await h.round();
  expect(h.world.tokenOf(TOKEN, h.account.evm)).toBeGreaterThan(0n);
  expect(h.position().open).toBe(false);
  h.advance(7 * 3_600_000);
  return h;
}

describe('the model says RE-ENTER while entries are blocked', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.STAKEOUT_TOKEN_POOLS;
    process.env.STAKEOUT_TOKEN_POOLS = `${TOKEN}=${TOKEN_POOL}`;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.STAKEOUT_TOKEN_POOLS;
    else process.env.STAKEOUT_TOKEN_POOLS = saved;
  });

  it('under a policy that differs: no call is said and nothing goes in', async () => {
    const h = await holdingTokenBesideAnEmptyPool();
    const sentBefore = h.world.sent.length;
    const callsBefore = (await h.calls()).length;
    await policyChanged(h);
    drillBoth(h);
    h.model(both(ENTER, STAY));
    const report = await h.round();
    expect(report.modelCalls).toBeGreaterThan(0);
    expect(report.notes.join('\n')).toContain('the policy fingerprint on the log is missing or differs');
    expect((await h.calls()).slice(callsBefore).some((c) => c.word === 'RE-ENTER')).toBe(false);
    expect(report.moved).toEqual([]);
    expect(h.world.sent.length).toBe(sentBefore);
    expect(h.position().open).toBe(false);

    // The owner publishes the agent's own policy again: the same answer now goes in.
    await h.ownerLog.publish({ v: 1, type: 'policy', hash: POLICY_HASH, at: h.now().toISOString() });
    h.advance(7 * 3_600_000);
    drillBoth(h);
    h.model(both(ENTER, STAY));
    await h.round();
    expect(h.position().open).toBe(true);
  });

  it('under a hold: no call is said and nothing goes in', async () => {
    const h = await holdingTokenBesideAnEmptyPool();
    diedWhileSending(h, 'swap');
    const sentBefore = h.world.sent.length;
    const callsBefore = (await h.calls()).length;
    drillBoth(h);
    h.model(both(ENTER, STAY));
    const report = await h.round();
    expect(h.agent.state.held).toBeDefined();
    expect(report.modelCalls).toBeGreaterThan(0);
    expect(report.notes.join('\n')).toContain('nothing goes in until that is known');
    expect((await h.calls()).slice(callsBefore).some((c) => c.word === 'RE-ENTER')).toBe(false);
    expect(report.moved).toEqual([]);
    expect(h.world.sent.length).toBe(sentBefore);
    expect(h.position().open).toBe(false);

    // The owner marks it resolved: the same answer now goes in.
    await resolve(h);
    h.advance(7 * 3_600_000);
    drillBoth(h);
    h.model(both(ENTER, STAY));
    await h.round();
    expect(h.agent.state.held).toBeUndefined();
    expect(h.position().open).toBe(true);
  });
});

describe('a send whose fate is unknown: positions are still left', () => {
  it("carries out the owner's exit-only order under a hold, and the hold stands", async () => {
    const h = await entered();
    diedWhileSending(h, 'swap');
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'exit-only', note: 'stop', at: h.now().toISOString() });
    h.advance(1000);
    h.drill('B');
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('money is held');
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
    expect(h.agent.state.held).toBeDefined();
    expect(h.agent.state.unsettled).toMatchObject({ callSeq: 900, action: 'swap' });
  });

  it('carries out the loss stop under a hold: the exit goes, the sale waits for the owner, and nothing is done twice', async () => {
    const h = await entered();
    diedWhileSending(h, 'swap');
    h.world.setTick(h.poolId, STOP_TICK);
    h.drill('B');
    const stopped = await h.round();
    expect(stopped.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
    expect(stopped.notes.join('\n')).toContain("the loss stop's sale waits");
    expect(h.agent.state.stopSale).toBeDefined();
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBeGreaterThan(0n);

    // Rounds go by under the hold: the sale keeps waiting, and no second exit is sent.
    h.drill('B');
    const waiting = await h.round();
    expect(waiting.moved).toEqual([]);
    expect(h.agent.state.stopSale).toBeDefined();
    expect(await receipts(h, 'swap')).toBe(1); // only the first entry's own swap

    // The owner looks and marks it resolved: the sale goes ahead, once.
    await resolve(h);
    h.drill('B');
    const freed = await h.round();
    expect(freed.moved.length).toBeGreaterThan(0);
    expect(freed.moved.every((r) => r.action === 'swap')).toBe(true);
    expect(h.agent.state.held).toBeUndefined();
    expect(h.agent.state.stopSale).toBeUndefined();
    expect(await receipts(h, 'exit')).toBe(1);
    // The HBAR that came out was counted into the book once, and the sale took it out again.
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(0n);
  });

  it("carries out the model's LEAVE on an alarm under a hold", async () => {
    const h = await entered();
    diedWhileSending(h, 'swap');
    h.drill('B', [{ id: 'freeze', severity: 'alarm', summary: 'USDC was frozen in the pool account', evidence: [{ what: 'The freeze transaction', url: FREEZE }] }]);
    h.model({ word: 'LEAVE', kind: 'security', reason: 'A record shows USDC frozen in the pool account, so the money there can be locked.', evidence: [FREEZE] });
    const report = await h.round();
    expect(h.agent.state.held).toBeDefined();
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
    expect((await h.calls()).at(-1)!.decidedBy.by).toBe('model');
  });

  it('collects fees under a hold', async () => {
    const h = await entered();
    feesOwed(h);
    diedWhileSending(h, 'swap');
    h.advance(2 * 3_600_000); // the hourly check is due
    h.drill('B');
    h.model(STAY);
    const report = await h.round();
    expect(h.agent.state.held).toBeDefined();
    expect(report.moved.map((r) => r.action)).toEqual(['collect']);
    expect(await receipts(h, 'collect')).toBe(1);
    expect(h.position().open).toBe(true);
  });

  it('still measures no loss stop under a hold when nothing is placed: a sale would wait anyway', async () => {
    const h = await entered();
    h.advance(7 * 3_600_000);
    h.drill('B');
    h.model({ word: 'LEAVE', kind: 'allocation', reason: 'The fees here do not pay for the risk this week.', evidence: [] });
    await h.round();
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBeGreaterThan(0n);
    diedWhileSending(h, 'swap');
    h.world.setTick(h.poolId, STOP_TICK);
    h.drill('B');
    const report = await h.round();
    expect(report.moved).toEqual([]);
    expect(h.agent.state.stopSale).toBeUndefined();
    expect((await h.messages()).some((m) => m.type === 'leash' && m.leash.exitOnly)).toBe(false);
  });
});

describe('a send whose fate is unknown: the same action on the same venue', () => {
  /** The loss stop's exit is handed over and no word comes back. `lands`: whether it went through unseen. */
  async function exitInDoubt(lands: boolean): Promise<{ h: Harness; sends: () => number }> {
    const h = await entered();
    h.world.setTick(h.poolId, STOP_TICK);
    h.drill('B');
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    let sends = 0;
    let first = true;
    sender.contractCall = async (req) => {
      sends += 1;
      if (!first) return real(req);
      first = false;
      if (lands) await real(req);
      throw new Error('the connection dropped before the receipt came');
    };
    const report = await h.round();
    expect(sends).toBe(1);
    expect(report.moved).toEqual([]);
    expect(h.agent.state.unsettled).toMatchObject({ action: 'exit', venueId: h.venueId });
    return { h, sends: () => sends };
  }

  it('is not sent a second time while the first may still land', async () => {
    const { h, sends } = await exitInDoubt(false);
    // A minute later the leash is exit-only and the position still reads open: the LEAVE is due again.
    h.drill('B');
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('a second one could act twice while the first may still land');
    expect(sends()).toBe(1);
    expect(report.moved).toEqual([]);
    expect(h.agent.state.unsettled).toMatchObject({ action: 'exit' });

    // Once the first can no longer land and the mirror node shows nothing of it, the exit goes ahead.
    h.advance(5 * 60_000);
    h.drill('B');
    const later = await h.round();
    expect(later.notes.join('\n')).toContain('so it did not go through');
    expect(later.moved.map((r) => r.action)).toEqual(expect.arrayContaining(['exit']));
    expect(h.position().open).toBe(false);
    expect(await receipts(h, 'exit')).toBe(1);
  });

  it('is not said again while the first may still land: no call without a receipt, round after round', async () => {
    const h = await entered();
    // As a process that died while sending the exit leaves it; the mirror node shows nothing of it yet.
    h.agent.state.unsettled = { callSeq: 900, venueId: h.venueId, action: 'exit', since: h.now().toISOString(), before: 0 };
    h.agent.save();
    h.restart();
    const callsBefore = (await h.calls()).length;
    const sentBefore = h.world.sent.length;
    for (let i = 0; i < 2; i++) {
      h.drill('D');
      const report = await h.round();
      expect(report.notes.join('\n')).toContain('is not said');
      expect(report.notes.join('\n')).toContain('a second one could act twice while the first may still land');
    }
    expect((await h.calls()).length).toBe(callsBefore);
    expect(h.world.sent.length).toBe(sentBefore);
    expect(h.position().open).toBe(true);
  });

  it('leaves a mark when it went ahead of a slow log and ended unknown, and is not sent again while it may still land', async () => {
    const delay = { ms: 0 };
    const h = await entered({ submitDelayMs: () => delay.ms, tune: { publishDeadlineMs: 60, lateWaitMs: 3_000 } });
    const sender = h.parts.sender!;
    let sends = 0;
    sender.contractCall = async () => {
      sends += 1;
      throw new Error('the connection dropped before the receipt came');
    };
    h.drill('D');
    delay.ms = 400;
    const report = await h.round();
    delay.ms = 0;
    expect(report.notes.join('\n')).toContain('the log is slow');
    expect(sends).toBe(1);
    expect(h.agent.state.unsettled).toMatchObject({ action: 'exit', venueId: h.venueId });

    // A new process on the same disk: the exit is due again, and waits for the first.
    h.restart();
    h.parts.sender!.contractCall = async () => {
      sends += 1;
      throw new Error('not expected');
    };
    h.drill('D');
    const next = await h.round();
    expect(sends).toBe(1);
    expect(next.notes.join('\n')).toContain('a second one could act twice while the first may still land');
    expect(h.position().open).toBe(true);
  });

  it('keeps no mark once an exit ahead of a slow log has its receipt on the log', async () => {
    const delay = { ms: 0 };
    const h = await entered({ submitDelayMs: () => delay.ms, tune: { publishDeadlineMs: 60, lateWaitMs: 3_000 } });
    h.drill('D');
    delay.ms = 400;
    const report = await h.round();
    delay.ms = 0;
    expect(report.notes.join('\n')).toContain('the log is slow');
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(await receipts(h, 'exit')).toBe(1);
    expect(h.agent.state.unsettled).toBeUndefined();
    h.drill('D');
    await h.round();
    expect(await receipts(h, 'exit')).toBe(1);
    expect(h.agent.state.unsettled).toBeUndefined();
    expect(h.agent.state.held).toBeUndefined();
  });

  it('leaves its own mark behind the first when an exit sent under a hold ends unknown too', async () => {
    const h = await entered();
    diedWhileSending(h, 'swap');
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'exit-only', note: 'stop', at: h.now().toISOString() });
    h.advance(1000);
    h.drill('B');
    const sender = h.parts.sender!;
    let sends = 0;
    sender.contractCall = async () => {
      sends += 1;
      throw new Error('the connection dropped before the receipt came');
    };
    await h.round();
    expect(sends).toBe(1);
    expect(h.agent.state.unsettled).toMatchObject({ callSeq: 900, action: 'swap' });
    expect(h.agent.state.unsettledMore).toMatchObject([{ action: 'exit', venueId: h.venueId }]);

    // The next round, and a new process on the same disk: the exit in doubt is not sent again yet.
    h.restart();
    h.parts.sender!.contractCall = async () => {
      sends += 1;
      throw new Error('not expected');
    };
    h.drill('B');
    const report = await h.round();
    expect(sends).toBe(1);
    expect(report.notes.join('\n')).toContain('a second one could act twice while the first may still land');
  });

  it('may be a full exit once the first can no longer land, even under a hold', async () => {
    const h = await entered();
    diedWhileSending(h, 'exit');
    // Inside the time the first may still land: the same exit waits.
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'exit-only', note: 'stop', at: h.now().toISOString() });
    h.advance(1000);
    h.drill('B');
    const early = await h.round();
    expect(h.agent.state.held).toBeDefined();
    expect(early.moved).toEqual([]);
    expect(early.notes.join('\n')).toContain('a second one could act twice while the first may still land');
    expect(h.position().open).toBe(true);

    // After it: the position was read again and still holds money, so leaving takes out only what is there.
    h.advance(5 * 60_000);
    h.drill('B');
    const late = await h.round();
    expect(late.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
    expect(h.agent.state.held).toBeDefined();
  });

  it('is never a partial exit under a hold: its share could come out twice', async () => {
    const h = await entered({}, { maxUsdByGrade: { A: 500, B: 300, C: 10, D: 0 } });
    const before = h.position().liquidity;
    diedWhileSending(h, 'exit');
    h.advance(5 * 60_000);
    // The grade slips to C, whose cap is under what the position holds: the leash rule says PARTIAL.
    const callsBefore = (await h.calls()).length;
    // Round after round the rule is due and waits, and it is not said: no call goes on the log with no receipt.
    for (let i = 0; i < 3; i++) {
      h.drill('C');
      const report = await h.round();
      expect(report.notes.join('\n')).toContain('the PARTIAL for');
      expect(report.notes.join('\n')).toContain('only a full exit may follow it until that is known');
      expect(report.moved).toEqual([]);
      expect(report.said.some((m) => m.type === 'call')).toBe(false);
    }
    expect((await h.calls()).length).toBe(callsBefore);
    expect(h.position().liquidity).toBe(before);

    await resolve(h);
    h.drill('C');
    const freed = await h.round();
    expect(freed.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().liquidity).toBeLessThan(before);
  });

  it('may be a second collect once the first can no longer land', async () => {
    const h = await entered();
    feesOwed(h);
    diedWhileSending(h, 'collect');
    h.advance(2 * 3_600_000);
    h.drill('B');
    h.model(STAY);
    const report = await h.round();
    expect(h.agent.state.held).toBeDefined();
    expect(report.moved.map((r) => r.action)).toEqual(['collect']);
  });

  it('is not a second collect while the first may still land', async () => {
    const h = await entered();
    feesOwed(h);
    h.advance(2 * 3_600_000);
    h.agent.state.unsettled = { callSeq: 900, venueId: h.venueId, action: 'collect', since: h.now().toISOString(), before: 0 };
    h.agent.save();
    h.restart();
    h.drill('B');
    h.model(STAY);
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('a second one could act twice while the first may still land');
    expect(report.moved).toEqual([]);
  });
});

describe("the owner's `resolved` and a hold's report", () => {
  it('`resolved` does not cover an exit sent under the hold: its mark stays, its fate is learned, and nothing books it', async () => {
    const h = await entered({}, { maxUsdByGrade: { A: 500, B: 300, C: 10, D: 0 } });
    const before = h.position().liquidity;
    diedWhileSending(h, 'swap');
    // Under the hold the grade slips: the part above the cap comes out. It lands, and no word comes back.
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    let sends = 0;
    sender.contractCall = async (req) => {
      sends += 1;
      if (sends > 1) return real(req);
      await real(req);
      throw new Error('the connection dropped before the receipt came');
    };
    h.drill('C');
    await h.round();
    expect(sends).toBe(1);
    const after = h.position().liquidity;
    expect(after).toBeLessThan(before);
    expect(h.agent.state.unsettledMore).toMatchObject([{ action: 'exit', venueId: h.venueId }]);
    const firstHold = h.agent.state.held!.since;

    // The owner marks the first hold resolved. The exit sent under it was never reported to him.
    await resolve(h);
    h.drill('C');
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('the owner marked the unknown send resolved');
    // Its fate is learned from the mirror node: it went through with no receipt, so a new hold names it.
    expect(h.agent.state.held).toBeDefined();
    expect(h.agent.state.held!.since > firstHold).toBe(true);
    expect(h.agent.state.held!.why).toContain(`the exit in ${h.venueId}`);
    expect(h.agent.state.held!.why).not.toContain('the swap');
    expect(h.agent.state.held!.txIds).toHaveLength(1);
    expect(h.agent.state.unsettled).toMatchObject({ action: 'exit', venueId: h.venueId });
    expect((await h.messages()).filter((m) => m.type === 'incident' && m.what.startsWith('Money moves are held')).length).toBe(2);
    // Nothing is sent again and nothing books the unseen exit.
    expect(sends).toBe(1);
    expect(report.moved).toEqual([]);
    expect(h.position().liquidity).toBe(after);
    expect(await receipts(h, 'exit')).toBe(0);

    // The owner looks at that one too: the hold ends and no mark is left.
    await resolve(h);
    h.drill('C');
    await h.round();
    expect(h.agent.state.held).toBeUndefined();
    expect(h.agent.state.unsettled).toBeUndefined();
  });

  it('`resolved` soon after an exit sent under the hold: the same partial exit still waits while the first may land', async () => {
    const h = await entered({}, { maxUsdByGrade: { A: 500, B: 300, C: 10, D: 0 } });
    const before = h.position().liquidity;
    diedWhileSending(h, 'swap');
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    let sends = 0;
    sender.contractCall = async (req) => {
      sends += 1;
      if (sends > 1) return real(req);
      throw new Error('the connection dropped before the receipt came');
    };
    h.drill('C');
    await h.round();
    expect(sends).toBe(1);
    await resolve(h);
    h.drill('C');
    const report = await h.round();
    expect(h.agent.state.held).toBeUndefined();
    expect(report.notes.join('\n')).toContain('a second one could act twice while the first may still land');
    expect(sends).toBe(1);
    expect(h.position().liquidity).toBe(before);

    // Once the first can no longer land and the mirror node shows nothing of it, the part comes out, once.
    h.advance(5 * 60_000);
    h.drill('C');
    const later = await h.round();
    expect(later.moved.map((r) => r.action)).toEqual(['exit']);
    expect(sends).toBe(2);
  });

  it('a hold names every send in doubt, not only the oldest', async () => {
    const h = await entered();
    const other = 'hedera:saucerswap-v2:0.0.777';
    const sec = Math.floor(h.now().getTime() / 1000);
    h.agent.state.unsettled = { callSeq: 900, venueId: h.venueId, action: 'enter', since: h.now().toISOString(), before: 0 };
    h.agent.state.unsettledMore = [{ callSeq: 901, venueId: other, action: 'exit', since: new Date(h.now().getTime() + 1000).toISOString(), before: 0 }];
    h.agent.save();
    h.world.extraTransactions.push({ transaction_id: `${h.account.id}-${sec + 2}-000000001`, name: 'CONTRACTCALL', result: 'SUCCESS', consensus_timestamp: `${sec + 2}.000000002` });
    h.advance(3000);
    h.restart();
    h.drill('B');
    await h.round();
    const why = h.agent.state.held!.why;
    expect(why).toContain('2 sends were in doubt');
    expect(why).toContain(`the enter in ${h.venueId} under call #900`);
    expect(why).toContain(`the exit in ${other} under call #901`);
    expect(why).toContain('which send each belongs to is not known');
  });
});
