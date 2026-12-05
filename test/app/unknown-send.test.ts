// A send whose fate the process never learned: the mark on disk, the mirror node's answer, and the owner's
// order that ends a hold.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { ENTER, makeHarness } from './harness.js';

const REAL_QUERY_PAYMENTS: { transaction_id: string; consensus_timestamp: string }[] = JSON.parse(readFileSync(new URL('./fixtures/query-payments.testnet.json', import.meta.url), 'utf8'));

describe('a send the process never saw the end of', () => {
  it('holds entries and sales when the chain shows money moved with no receipt, until the owner marks it resolved', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    // The swap goes through on the chain, and the process dies before it hears back.
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    sender.contractCall = async (req) => {
      await real(req);
      throw new Error('the process was killed here');
    };
    await h.round().catch(() => undefined);
    sender.contractCall = real;
    expect(h.agent.state.unsettled).toBeDefined();

    h.restart();
    h.advance(5 * 60_000);
    h.drill('B');
    const held = await h.round();
    expect(held.moved).toEqual([]);
    expect(held.notes.join('\n')).toContain('money is held');
    const incident = (await h.messages()).find((m) => m.type === 'incident' && m.what.startsWith('Money moves are held'));
    expect(incident).toBeDefined();
    expect(incident!.type === 'incident' && incident!.evidence.length).toBeGreaterThan(0);

    // Nothing is placed, so there is nothing to leave: the loss stop is not measured on a book that may be
    // mismeasured, and nothing is sold while the hold stands.
    h.world.setTick(h.poolId, 37524 + 6000);
    h.drill('B');
    const still = await h.round();
    expect(still.moved).toEqual([]);
    expect((await h.messages()).filter((m) => m.type === 'incident' && m.what.startsWith('Money moves are held'))).toHaveLength(1);

    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'resolved', note: 'the swap went through; its HBAR is in the book', at: h.now().toISOString() });
    h.advance(1000);
    h.drill('B');
    const freed = await h.round();
    expect(freed.notes.join('\n')).toContain('the owner marked the unknown send resolved');
    expect(h.agent.state.held).toBeUndefined();
    expect(freed.notes.join('\n')).not.toContain('money is held:');
  });

  it('does not count its own payments for receipt and record queries as money that moved', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    // The swap never reaches the network, and the process dies before it hears so.
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    sender.contractCall = async () => {
      throw new Error('the process was killed here');
    };
    await h.round().catch(() => undefined);
    sender.contractCall = real;
    expect(h.agent.state.unsettled).toBeDefined();
    // Meanwhile the SDK paid nodes for receipt and record queries, as the real rows of December 2026 show.
    const sec = Math.floor(h.now().getTime() / 1000);
    REAL_QUERY_PAYMENTS.forEach((row, i) => {
      h.world.extraTransactions.push({ ...row, transaction_id: `${h.account.id}-${sec + i}-000000001`, consensus_timestamp: `${sec + i}.000000002` });
    });

    h.restart();
    h.advance(5 * 60_000);
    h.drill('B');
    const report = await h.round();
    expect(h.agent.state.held).toBeUndefined();
    expect(h.agent.state.unsettled).toBeUndefined();
    expect(report.notes.join('\n')).toContain('so it did not go through');
  });

  it('ignores a resolved order from anyone but the owner', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    sender.contractCall = async (req) => {
      await real(req);
      throw new Error('the process was killed here');
    };
    await h.round().catch(() => undefined);
    sender.contractCall = real;
    h.restart();
    h.advance(5 * 60_000);
    h.drill('B');
    await h.round();
    await h.arbitratorLog.publish({ v: 1, type: 'approval', what: 'resolved', note: 'not mine to say', at: h.now().toISOString() });
    h.advance(1000);
    h.drill('B');
    await h.round();
    expect(h.agent.state.held).toBeDefined();
  });

  it('stops every other send in the same round once one send ends with its fate unknown', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);
    // The book also holds HBAR, which the loss stop's sale would sell after the exit.
    h.agent.state.bookHbarTinybar = String(5n * 100_000_000n);
    // The loss stop fires: its exit ends with no word from the network, so its sale must wait.
    h.world.setTick(h.poolId, 37524 + 6000);
    h.drill('B');
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    let sends = 0;
    sender.contractCall = async (req) => {
      sends += 1;
      if (sends === 1) throw new Error('the connection dropped before the receipt came');
      return real(req);
    };
    const report = await h.round();
    sender.contractCall = real;
    expect(sends).toBe(1);
    expect(report.moved).toEqual([]);
    expect(report.notes.join('\n')).toContain('may or may not have gone through');
    expect(h.agent.state.unsettled).toMatchObject({ action: 'exit' });
  });
});
