// The heir beside the live agent: a stored candidate starts its ghost run, is shown each live
// decision, and the run ends early only on the owner's public bypass. Nothing takes over on its own.
import { describe, expect, it } from 'vitest';
import { BrainStore } from '../../src/heir/store.js';
import { ENTER, makeHarness } from './harness.js';

describe('an heir on trial', () => {
  it('runs as a ghost on the live decisions and cannot take over without the owner and the waiting period', async () => {
    const h = makeHarness({ usdc: 40_000_000n, features: ['heir'], tune: { ghostSettleMs: 0 } });
    const store = new BrainStore(h.parts.brainsDir);
    const live = store.active()!;
    const candidate = store.putCandidate(
      live.hash,
      { model: live.model, promptTemplate: live.promptTemplate, thresholds: { ...live.thresholds, unsureBand: live.thresholds.unsureBand + 1 } },
      { createdAt: h.now().toISOString(), writtenBy: 'the agent', note: 'A wider unsure band, for a test.' },
    );
    await h.signLeash();
    h.drill('B');
    h.model(ENTER); // the live quick check and the deep review it asks for; the run starts at the end of this round, in the hourly step
    const first = await h.round();
    const started = first.notes.find((n) => n.includes('ghost run'))!;
    expect(started).toContain(candidate.hash.slice(0, 12));
    const runId = /ghost run (\S+) started/.exec(started)![1]!;

    // An hour on, the live version decides; the candidate is shown the same records and answers too.
    h.advance(3_600_000);
    h.drill('B');
    h.model({ reason: 'Nothing unusual (live).' }, { reason: 'Nothing unusual (candidate).' });
    const second = await h.round();
    expect(second.modelCalls).toBe(2);
    expect(h.asked.length).toBe(4);
    const ghostCalls = (await h.messages()).filter((m) => m.type === 'call' && m.call.reason.includes('candidate'));
    // A ghost's answer is never a call of the agent: it moves nothing and takes no call number.
    expect(ghostCalls).toEqual([]);

    // Still running: only the owner's bypass on the public log ends it before its six hours.
    expect(h.agent.heir.phase).toBe('ghost');
    await h.ownerLog.publish({ v: 1, type: 'bypass', target: 'ghost-run', proposalId: runId, note: 'end the rehearsal run', at: h.now().toISOString() });
    h.advance(60_000);
    const third = await h.round();
    const outcome = third.notes.filter((n) => n.startsWith('heir:')).join('\n');
    expect(outcome).toMatch(/dropped|proposed|settling/);
    // The case the live version decided on a held pool is valued along the price record and scored.
    expect(outcome).toMatch(/1 case\(s\) scored/);
    // Whatever the comparison said, the live version is still the live one.
    expect(new BrainStore(h.parts.brainsDir).activeHash()).toBe(live.hash);
  });
});
