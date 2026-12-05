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

  it('a candidate on trial is asked only after the live exit has been said and done: a trial never holds an exit back', async () => {
    const h = makeHarness({ usdc: 40_000_000n, features: ['heir'], tune: { ghostSettleMs: 0 } });
    const store = new BrainStore(h.parts.brainsDir);
    const live = store.active()!;
    store.putCandidate(
      live.hash,
      { model: live.model, promptTemplate: live.promptTemplate, thresholds: { ...live.thresholds, unsureBand: live.thresholds.unsureBand + 1 } },
      { createdAt: h.now().toISOString(), writtenBy: 'the agent', note: 'A wider unsure band, for a test.' },
    );
    // What was already said and done on the chain when each model call started. Set before the trial begins:
    // the candidate's brain is built with the runner the agent has then.
    const seen: { said: number; open: boolean }[] = [];
    const inner = h.parts.brain.runner!;
    h.parts.brain = {
      ...h.parts.brain,
      runner: async (req) => {
        seen.push({ said: h.lines.filter((l) => l.startsWith('SAY call #') && l.includes('LEAVE')).length, open: h.position().open });
        return inner(req);
      },
    };
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    const first = await h.round();
    expect(first.notes.some((n) => n.includes('ghost run'))).toBe(true);
    expect(h.position().open).toBe(true);
    seen.length = 0;

    h.advance(3_600_000);
    h.drill('B');
    h.model({ word: 'LEAVE', kind: 'allocation', reason: 'The fees here do not pay for the risk this week (live).', evidence: [] }, { reason: 'Nothing unusual (candidate).' });
    const second = await h.round();
    expect(second.notes.some((n) => n.includes('heir: the candidate was shown the same records as the live version'))).toBe(true);
    // The live quick check starts with nothing said; the candidate's call starts with the LEAVE said and the money out.
    expect(seen).toEqual([
      { said: 0, open: true },
      { said: 1, open: false },
    ]);
    // The candidate was still shown the case as the live version saw it: money placed, and it answered STAY.
    expect(h.agent.heir.phase).toBe('ghost');
  });
});
