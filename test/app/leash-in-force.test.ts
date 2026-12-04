// An entry is made only under the leash in force at the moment it is made: a cut the agent makes
// in a round counts in that round, and an order that lands while the round is busy is seen before
// the entry is said.
import { describe, expect, it } from 'vitest';
import { buildLeashRequest } from '../../src/leash/request.js';
import { ENTER, makeHarness } from './harness.js';

describe('a leash that changes during a round', () => {
  it("does not enter when the owner's exit-only order lands while the model is asked", async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    const inner = h.parts.brain.runner!;
    h.parts.brain.runner = async (req) => {
      await h.ownerLog.publish({ v: 1, type: 'approval', what: 'exit-only', note: 'stop', at: h.now().toISOString() });
      h.advance(1000);
      return inner(req);
    };
    const report = await h.round();
    expect(h.asked.length).toBe(2); // the quick check, and the deep review its RE-ENTER asked for
    expect(report.moved).toEqual([]);
    expect(h.world.sent).toEqual([]);
    expect(h.position().open).toBe(false);
    expect((await h.calls()).some((c) => c.word === 'RE-ENTER')).toBe(false);
    expect(report.notes.join('\n')).toContain('the leash is exit-only');
  });

  it('does not enter in the round that reads a ruling against the agent', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    // A request of the agent's own, challenged, and ruled against by the arbitrator.
    const request = buildLeashRequest(h.leash, { maxTotalUsd: 750, why: 'more room', promise: { kind: 'no-loss-stop', withinHours: 24 } }, { now: h.now().toISOString() });
    await h.log.publish({ v: 1, type: 'proposal', proposal: request });
    h.advance(1000);
    await h.ownerLog.publish({ v: 1, type: 'challenge', proposalId: request.id, reason: 'not earned', evidence: [], at: h.now().toISOString() });
    h.advance(1000);
    await h.arbitratorLog.publish({ v: 1, type: 'ruling', proposalId: request.id, upheld: false, note: 'the request fails', at: h.now().toISOString() });
    h.advance(1000);

    h.drill('B');
    h.model({}, {});
    const report = await h.round();
    const leashes = (await h.messages()).flatMap((m) => (m.type === 'leash' ? [m.leash] : []));
    expect(leashes.at(-1)!.exitOnly).toBe(true); // the cut is on the log, from the agent
    expect(report.leash?.exitOnly).toBe(true);
    expect(report.moved).toEqual([]);
    expect(h.world.sent).toEqual([]);
    expect(h.position().open).toBe(false);
    expect((await h.calls()).some((c) => c.word === 'RE-ENTER')).toBe(false);
  });
});
