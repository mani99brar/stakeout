// The plain rules, which run before any model call: the loss stop, the owner's exit-only order,
// a grade that falls under what the leash allows, and the model being unavailable.
import { describe, expect, it } from 'vitest';
import { ENTER, makeHarness, type Harness } from './harness.js';

async function entered(): Promise<Harness> {
  const h = makeHarness({ usdc: 40_000_000n });
  await h.signLeash();
  h.drill('B');
  h.model(ENTER);
  await h.round();
  expect(h.position().open).toBe(true);
  return h;
}

describe('the loss stop', () => {
  it('leaves, sells the HBAR side for USDC, and makes the leash exit-only at once', async () => {
    const h = await entered();
    const usdcBefore = h.world.tokenOf(h.usdc, h.account.evm);
    // HBAR falls by about 45% against the dollar: the pool's tick moves up.
    h.world.setTick(h.poolId, 37524 + 6000);
    h.drill('B');
    const report = await h.round();

    const stop = (await h.calls()).at(-1)!;
    expect(stop.word).toBe('LEAVE');
    expect(stop.kind).toBe('price'); // a price exit is never labelled a security exit
    expect(stop.decidedBy).toEqual({ by: 'rule', rule: 'loss-stop' });
    expect(report.modelCalls).toBe(0);
    expect(h.asked.length).toBe(2); // only the quick check of the first round and the deep review its RE-ENTER asked for
    expect(report.moved.map((r) => r.action)).toEqual(expect.arrayContaining(['exit', 'swap']));
    expect(h.position().open).toBe(false);
    expect(h.world.tokenOf(h.usdc, h.account.evm)).toBeGreaterThan(usdcBefore);

    // The shorter leash is on the log, from the agent, in the same round.
    const leashes = (await h.messages()).flatMap((m) => (m.type === 'leash' ? [m.leash] : []));
    expect(leashes.at(-1)!.exitOnly).toBe(true);

    // From here it never enters, whatever the grade says.
    h.advance(2 * 3_600_000);
    h.drill('A');
    h.model({}, {}, {});
    const later = await h.round();
    expect(later.leash?.exitOnly).toBe(true);
    expect(later.moved).toEqual([]);
    expect(h.position().open).toBe(false);
    expect((await h.calls()).some((c) => c.word === 'RE-ENTER' && c.seq > stop.seq)).toBe(false);
  });
});

describe('the loss stop over the whole book', () => {
  /** In the pool, then out again on the model's word: the HBAR that came out stays in the book as capital. */
  async function outWithHbar(): Promise<Harness> {
    const h = await entered();
    h.advance(7 * 3_600_000); // nothing changed for six hours: the model is asked again
    h.drill('B');
    h.model({ word: 'LEAVE', kind: 'allocation', reason: 'The fees here do not pay for the risk this week.', evidence: [] });
    await h.round();
    expect(h.position().open).toBe(false);
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBeGreaterThan(0n);
    return h;
  }

  it('fires with no position open and sells the HBAR the book holds, keeping the fee reserve', async () => {
    const h = await outWithHbar();
    const hbarBefore = h.world.hbarOf(h.account.evm);
    h.world.setTick(h.poolId, 37524 + 6000); // HBAR falls by about 45%
    h.drill('B');
    const report = await h.round();
    const stop = (await h.calls()).at(-1)!;
    expect(stop.decidedBy).toEqual({ by: 'rule', rule: 'loss-stop' });
    expect(stop.venueId).toBe(h.venueId);
    expect(report.moved.map((r) => r.action).every((a) => a === 'swap')).toBe(true);
    expect(report.moved.length).toBeGreaterThan(0);
    expect(h.agent.state.stopSale).toBeUndefined(); // the sale finished
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(0n);
    // The fee reserve stays: the account still holds at least the reserve.
    expect(h.world.hbarOf(h.account.evm)).toBeGreaterThanOrEqual(h.parts.tune.feeReserveTinybar);
    expect(h.world.hbarOf(h.account.evm)).toBeLessThan(hbarBefore);
    expect(report.notes.join('\n')).toContain("the loss stop's sale is done");
  });

  it('finishes its sale after a restart when the process stopped half way', async () => {
    const h = await outWithHbar();
    h.world.setTick(h.poolId, 37524 + 6000);
    h.drill('B');
    // The first slice is refused on the chain: the sale cannot finish in this round.
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    sender.contractCall = async () => {
      throw new Error('the connection dropped');
    };
    await h.round();
    expect(h.agent.state.stopSale).toBeDefined();
    sender.contractCall = real;

    h.restart();
    expect(h.agent.state.stopSale).toBeDefined(); // kept on disk
    // The dropped send's fate is learnt from the mirror node once it can no longer land.
    h.advance(5 * 60_000);
    h.drill('B');
    const report = await h.round();
    expect(report.moved.some((r) => r.action === 'swap')).toBe(true);
    expect(h.agent.state.stopSale).toBeUndefined();
    // It fired once: one shorter leash, and the stop's LEAVE of the first round is not said again for nothing.
    const leashes = (await h.messages()).flatMap((m) => (m.type === 'leash' && m.leash.exitOnly ? [m.leash] : []));
    expect(leashes.length).toBe(1);
  });
});

describe('exit-only set by something other than the owner', () => {
  it('takes every placement out as a rule, and puts nothing back in', async () => {
    const h = await entered();
    // A cut the agent itself put on the log (as after a ruling against it): exit-only.
    await h.log.publish({ v: 1, type: 'leash', leash: { ...h.leash, version: 2, exitOnly: true } });
    h.advance(1000);
    h.drill('A');
    const report = await h.round();
    const leave = (await h.calls()).at(-1)!;
    expect(leave.word).toBe('LEAVE');
    expect(leave.decidedBy).toEqual({ by: 'rule', rule: 'leash' });
    expect(report.moved.map((r) => r.action)).toEqual(['exit']); // no sale: only the loss stop sells
    expect(h.position().open).toBe(false);

    h.advance(7 * 3_600_000);
    h.drill('A');
    const later = await h.round();
    expect(later.moved).toEqual([]);
    expect(later.modelCalls).toBe(0);
  });
});

describe("the owner's exit-only order", () => {
  it('pulls everything out as a rule and the agent does not go back in', async () => {
    const h = await entered();
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'exit-only', note: 'stop', at: h.now().toISOString() });
    h.advance(1000);
    h.drill('B');
    const report = await h.round();
    const leave = (await h.calls()).at(-1)!;
    expect(leave.word).toBe('LEAVE');
    expect(leave.kind).toBe('owner');
    expect(leave.decidedBy).toEqual({ by: 'rule', rule: 'owner-order' });
    expect(report.leash?.exitOnly).toBe(true);
    expect(h.position().open).toBe(false);

    h.model({}, {});
    const next = await h.round();
    expect(next.moved).toEqual([]);
    expect(h.position().open).toBe(false);
  });

  it('never enters when the first leash it sees is already exit-only', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash({ exitOnly: true });
    h.drill('A');
    h.model({}, {});
    const report = await h.round();
    expect(report.moved).toEqual([]);
    expect(h.world.sent).toEqual([]);
    expect(report.entryChecks.every((c) => !c.ok)).toBe(true);
  });
});

describe('a grade that falls', () => {
  it('to D takes everything out as a leash rule, with no model call', async () => {
    const h = await entered();
    h.drill('D', [], { security: 30, price: 40, profit: 40, sentiment: 40 });
    const report = await h.round();
    const leave = (await h.calls()).at(-1)!;
    expect(leave.word).toBe('LEAVE');
    expect(leave.decidedBy.by).toBe('rule');
    expect(report.modelCalls).toBe(0);
    expect(h.position().open).toBe(false);
    // The changed grade was published before the call that rests on it.
    const types = report.said.map((m) => m.type);
    expect(types.indexOf('profile')).toBeLessThan(types.indexOf('call'));
  });

  it('to D still takes everything out when the changed grade itself cannot be published', async () => {
    const h = await entered();
    const real = h.log.publish.bind(h.log);
    h.log.publish = async (msg, opts) => {
      if (msg.type === 'profile') throw new Error('the consensus service refused the message');
      return real(msg, opts);
    };
    h.drill('D', [], { security: 30, price: 40, profit: 40, sentiment: 40 });
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('could not be published this round');
    expect(report.said.some((m) => m.type === 'profile')).toBe(false);
    expect((await h.calls()).at(-1)!.word).toBe('LEAVE');
    expect(h.position().open).toBe(false);
  });

  it('to C takes out the part above the cap the leash gives a C', async () => {
    const h = makeHarness({ usdc: 40_000_000n, leash: { maxUsdByGrade: { A: 500, B: 300, C: 10, D: 0 } } });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    const before = h.position().liquidity;
    h.drill('C', [], { security: 70, price: 50, profit: 50, sentiment: 60 });
    await h.round();
    const partial = (await h.calls()).at(-1)!;
    expect(partial.word).toBe('PARTIAL');
    expect(partial.decidedBy).toEqual({ by: 'rule', rule: 'leash' });
    const after = h.position().liquidity;
    expect(after).toBeLessThan(before / 2n);
    expect(after).toBeGreaterThan(0n);
  });
});

describe('the model being unavailable', () => {
  it('is said on the log as a rule, and nothing moves on its account', async () => {
    const h = await entered();
    h.advance(2 * 3_600_000); // the hourly check is due
    h.drill('B');
    h.model({ unavailable: true }, { unavailable: true }, { unavailable: true });
    const report = await h.round();
    const call = (await h.calls()).at(-1)!;
    expect(call.word).toBe('STAY');
    expect(call.decidedBy).toEqual({ by: 'rule', rule: 'model-unavailable' });
    expect(report.moved.filter((r) => r.action !== 'collect')).toEqual([]);
    expect(h.position().open).toBe(true);
  });
});
