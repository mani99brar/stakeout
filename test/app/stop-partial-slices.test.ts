// Three edges of moving money: a loss stop whose exit-only leash never reached the log, a PARTIAL whose
// share the model tried to choose, and two sends under one call where only the first has a receipt.
import { describe, expect, it } from 'vitest';
import { ENTER, makeHarness } from './harness.js';

describe('a loss stop kept on disk with no exit-only leash on the log', () => {
  it('still takes every placement out and publishes the exit-only leash after a restart', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);
    // The stop fired and was kept on disk; the process stopped before the exit and before the shorter leash.
    h.agent.state.stopSale = { since: h.agent.state.armed!.since, slicesLeft: 4 };
    h.agent.save();

    h.restart();
    h.drill('B');
    const report = await h.round();
    expect(report.moved.some((r) => r.action === 'exit')).toBe(true);
    expect(h.position().open).toBe(false);
    const leashes = (await h.messages()).flatMap((m) => (m.type === 'leash' ? [m.leash] : []));
    expect(leashes.at(-1)?.exitOnly).toBe(true);
  });
});

describe("a model's PARTIAL", () => {
  it('takes out the share code sets, not the one the model named', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);
    h.drill('B', [{ severity: 'unusual', summary: 'something to weigh' }]);
    h.model({ word: 'PARTIAL', fractionBps: 9999, kind: 'security', reason: 'Most of it should come out.', evidence: ['https://hashscan.io/testnet/contract/0.0.9283328'] });
    await h.round();
    const partial = (await h.calls()).find((c) => c.word === 'PARTIAL');
    expect(partial).toBeDefined();
    // Inside the grade's cap: half, the policy's own share for caution.
    expect(partial!.fractionBps).toBe(5000);
  });
});

describe('two sends under one call', () => {
  it("does not take the first send's receipt for the second one's fate", async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    const entry = (await h.calls()).find((c) => c.word === 'RE-ENTER')!;
    const venueId = entry.venueId;
    // A second swap under the same call went out, and the process stopped before it heard back.
    h.agent.state.unsettled = { callSeq: entry.seq, venueId, action: 'swap', since: h.now().toISOString(), before: 1 };
    h.agent.save();
    h.restart();
    h.drill('B');
    const report = await h.round();
    expect(report.moved).toEqual([]);
    expect(report.notes.join('\n')).toContain('may still land');
    expect(h.agent.state.unsettled).toBeDefined();
  });
});
