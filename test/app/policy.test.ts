// The owner's fingerprint of the policy on the governance topic: the agent enters only under the policy it
// was started with. While the log says another one, or none, nothing goes in; exits still run (see
// exits-always-run.test.ts).
import { describe, expect, it } from 'vitest';
import { ENTER, makeHarness } from './harness.js';

describe('the policy fingerprint', () => {
  it('missing from the log: the agent grades and publishes, enters nothing and asks no model', async () => {
    const h = makeHarness({ usdc: 40_000_000n, policy: false });
    await h.signLeash();
    h.drill('B');
    const report = await h.round();
    expect(report.notes.join('\n')).toContain("entries are blocked, exits still run: the owner has not put the policy's fingerprint");
    expect(report.modelCalls).toBe(0);
    expect(report.moved).toEqual([]);
    expect(report.said.some((m) => m.type === 'profile')).toBe(true);
  });

  it('changed on the log after the start: nothing goes in, and the loss stop still takes the money out', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);

    await h.ownerLog.publish({ v: 1, type: 'policy', hash: `sha256:${'cd'.repeat(32)}`, at: h.now().toISOString() });
    h.advance(1000);
    h.world.setTick(h.poolId, 37524 + 6000);
    h.drill('B');
    const stopped = await h.round();
    expect(stopped.notes.join('\n')).toContain('is not the one the agent runs under');
    expect(stopped.moved.map((r) => r.action)).toContain('exit');
    expect(h.position().open).toBe(false);
  });
});
