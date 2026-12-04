// The owner's fingerprint of the policy on the governance topic: the agent acts only under the policy it
// was started with, and only watches while the log says another one, or none.
import { describe, expect, it } from 'vitest';
import { ENTER, makeHarness } from './harness.js';

describe('the policy fingerprint', () => {
  it('missing from the log: the agent grades and publishes, but moves nothing and asks no model', async () => {
    const h = makeHarness({ usdc: 40_000_000n, policy: false });
    await h.signLeash();
    h.drill('B');
    const report = await h.round();
    expect(report.notes.join('\n')).toContain("only watching: the owner has not put the policy's fingerprint");
    expect(report.modelCalls).toBe(0);
    expect(report.moved).toEqual([]);
    expect(report.said.some((m) => m.type === 'profile')).toBe(true);
  });

  it('changed on the log after the start: the agent stops acting, also on a loss stop, until it matches again', async () => {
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
    const watching = await h.round();
    expect(watching.notes.join('\n')).toContain('is not the one the agent runs under');
    expect(watching.moved).toEqual([]);
    expect(h.position().open).toBe(true);
  });
});
