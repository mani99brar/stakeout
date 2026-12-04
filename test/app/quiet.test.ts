// The plainest rounds: nothing in force, the first entry by grade, and a quiet round that costs no model call.
import { describe, expect, it } from 'vitest';
import { makeHarness } from './harness.js';

describe('a round with no leash in force', () => {
  it('watches and publishes grades, and moves nothing', async () => {
    const h = makeHarness({ leash: null });
    h.drill('B');
    const report = await h.round();
    expect(report.leash).toBeNull();
    expect(report.profiles.map((p) => p.grade)).toEqual(['B']);
    expect(report.said.map((m) => m.type)).toEqual(['profile', 'books']); // the grade, and the hour's books
    expect(report.moved).toEqual([]);
    expect(h.asked).toEqual([]); // the model is not asked about money that may not move
    expect(h.world.sent).toEqual([]);
    expect(h.position().open).toBe(false);
    expect(report.notes.join('\n')).toContain('no leash is in force');
  });
});

describe('the first entry', () => {
  it('goes in by grade under a published RE-ENTER, then a quiet round says nothing and asks no model', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model({}); // the quick check: nothing unusual
    const first = await h.round();
    // The first books under a signed leash already carry the score lines.
    expect(first.said.some((m) => m.type === 'books')).toBe(true);
    expect(first.notes.join('\n')).not.toContain('could not be worked out');

    const calls = await h.calls();
    expect(calls.map((c) => `${c.seq} ${c.word} ${c.decidedBy.by}`)).toEqual(['1 STAY model', '2 RE-ENTER rule']);
    expect(calls[1]!.decidedBy).toEqual({ by: 'rule', rule: 'allocation' });
    expect(calls.every((c) => c.drill === true)).toBe(true); // a drill round says so on every message
    expect(first.moved.map((r) => r.action)).toContain('enter');
    expect(h.position().open).toBe(true);
    // Every receipt is on the log, under the call that allowed it.
    const receipts = (await h.messages()).flatMap((m) => (m.type === 'receipt' ? [m] : []));
    expect(receipts.length).toBe(first.moved.length);
    expect(receipts.every((r) => r.callSeq === 2)).toBe(true);

    // The second round: nothing changed. No model call, no call on the log, nothing sent.
    const sentBefore = h.world.sent.length;
    const second = await h.round();
    expect(second.modelCalls).toBe(0);
    expect(second.said).toEqual([]);
    expect(h.world.sent.length).toBe(sentBefore);
    expect(second.notes.join('\n')).toContain('a quiet round');
    expect((await h.calls()).length).toBe(2);
  });
});
