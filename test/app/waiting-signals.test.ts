// A signal that is not routine waits until a check that answered has been shown it: a round where a plain rule
// speaks, a model that cannot answer, or a restart in between loses none of them.
import { describe, expect, it } from 'vitest';
import { LIMITS } from '../../src/config.js';
import { ENTER, makeHarness, type Harness } from './harness.js';

const stdinOf = (h: Harness, i: number): string => (JSON.parse(h.asked[i]!) as { stdin: string }).stdin;

async function entered(): Promise<Harness> {
  const h = makeHarness({ usdc: 40_000_000n });
  await h.signLeash();
  h.drill('B');
  h.model(ENTER);
  await h.round();
  expect(h.position().open).toBe(true);
  return h;
}

describe('a signal the model has not been shown', () => {
  it('that lands in a round where a plain rule speaks is shown at the next check, after a restart too', async () => {
    const h = await entered();
    const askedBefore = h.asked.length;
    // The grade falls to D and an alarm lands in the same round: the leash rule takes the money out first.
    h.drill('D', [{ id: 'pool-account-frozen', summary: 'the pool account was frozen for one of its tokens' }], { security: 30, price: 40, profit: 40, sentiment: 40 });
    const ruled = await h.round();
    expect((await h.calls()).at(-1)!.decidedBy).toEqual({ by: 'rule', rule: 'leash' });
    expect(h.asked.length).toBe(askedBefore); // the model was not asked in that round
    expect(ruled.signals.map((s) => s.id)).toEqual(['drill:pool-account-frozen']);

    // A new process on the same disk: the alarm is still waiting, and the model is asked about it.
    h.restart();
    h.drill('D', [], { security: 30, price: 40, profit: 40, sentiment: 40 });
    h.model({});
    const next = await h.round();
    expect(next.signals).toEqual([]); // nothing new this round
    expect(h.asked.length).toBe(askedBefore + 1);
    const shown = stdinOf(h, askedBefore);
    expect(shown).toContain('drill:pool-account-frozen');
    expect(shown).toContain('the pool account was frozen for one of its tokens');

    // Shown to a check that answered: it waits no more, and a quiet round asks nothing.
    const quiet = await h.round();
    expect(quiet.modelCalls).toBe(0);
    expect(h.agent.state.waitingSignals ?? []).toEqual([]);
  });

  it('stays waiting while the model cannot answer, and is shown again at the next round', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B', [{ id: 'paused', summary: 'the token was paused' }]);
    h.model({ unavailable: true }, { unavailable: true }); // the check tries the model twice
    const failed = await h.round();
    expect(failed.notes.join('\n')).toContain('nothing is entered');
    expect((h.agent.state.waitingSignals ?? []).map((s) => s.id)).toEqual(['drill:paused']);
    const before = h.asked.length;

    h.drill('B');
    h.model({});
    const again = await h.round();
    expect(again.modelCalls).toBe(1);
    expect(stdinOf(h, before)).toContain('the token was paused');
    expect(h.agent.state.waitingSignals ?? []).toEqual([]);
  });

  it('is kept up to a bound, the oldest dropped first and said so', async () => {
    const h = makeHarness({ leash: null });
    const many = LIMITS.maxWaitingSignals + 7;
    h.drill('B', Array.from({ length: many }, (_, i) => ({ id: `finding-${String(i).padStart(3, '0')}`, severity: 'unusual' as const })));
    const report = await h.round();
    const waiting = h.agent.state.waitingSignals ?? [];
    expect(waiting).toHaveLength(LIMITS.maxWaitingSignals);
    expect(waiting[0]!.id).toBe('drill:finding-007');
    expect(report.notes.join('\n')).toContain('7 waiting signal(s) were dropped');
  });
});
