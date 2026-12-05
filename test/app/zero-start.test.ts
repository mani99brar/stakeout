// A loss stop measured from a book worth $0 measures nothing. Such a start is never kept: the first whole read of
// a book with money in it sets it. And a round that has no start above $0 still runs every other rule.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENTER, makeHarness, type Harness } from './harness.js';

const STAY = { word: 'STAY' };

async function exitOnly(h: Harness): Promise<void> {
  await h.ownerLog.publish({ v: 1, type: 'approval', what: 'exit-only', note: 'stop', at: h.now().toISOString() });
  h.advance(1000);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a loss stop armed on a book worth $0', () => {
  it("is measured once the money arrives: after an entry the owner's exit-only order is carried out", async () => {
    // The leash is signed and a first round runs before the USDC lands.
    const h = makeHarness({ usdc: 0n });
    await h.signLeash();
    h.drill('B');
    h.model(STAY);
    const empty = await h.round();
    expect(empty.capitalUsd).toBe(0);

    // The USDC arrives and the model places some of it.
    h.world.give(h.account, h.usdc, 40_000_000n);
    h.drill('B');
    h.model(ENTER);
    const funded = await h.round();
    expect(h.position().open).toBe(true);

    // The owner orders exit-only: the next round leaves.
    await exitOnly(h);
    h.drill('B');
    const report = await h.round();
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
    // The $0 book set no start; the first round with money in the book did.
    expect(empty.notes.join('\n')).not.toContain('the loss stop is measured from $0.00');
    expect(funded.notes.join('\n')).toContain('the loss stop is measured from $40.00');
    expect(h.agent.state.armed?.startUsd).toBe(40);
  });

  it('a $0 start already kept on disk is measured again', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);
    // As an earlier version kept it.
    h.agent.state.armed = { ...h.agent.state.armed!, startUsd: 0 };
    h.agent.save();
    h.restart();
    await exitOnly(h);
    h.drill('B');
    const report = await h.round();
    expect(report.notes.join('\n')).toMatch(/the loss stop is measured from \$\d+\.\d\d/);
    expect(h.agent.state.armed!.startUsd).toBeGreaterThan(0);
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
  });
});

describe('a round with no start above $0', () => {
  it('measures no loss stop, and the range rule still takes the position out', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);
    const upkeep = h.agent.upkeep;
    const armed = upkeep.armed.bind(upkeep);
    vi.spyOn(upkeep, 'armed').mockImplementation((s) => ({ ...armed(s), startUsd: 0 }));
    // HBAR moves about 13%: out of the position's range.
    h.world.setTick(h.poolId, 37524 + 1200);
    h.drill('B');
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('the loss stop has no start above $0');
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
    expect(h.agent.state.stopSale).toBeUndefined();
  });
});
