// The plainest rounds: nothing in force, the first entry on the model's word, and a quiet round that costs no model call.
import { describe, expect, it } from 'vitest';
import { ENTER, makeHarness } from './harness.js';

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
  it('goes in on the model\'s RE-ENTER, sized by code, then a quiet round says nothing and asks no model', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER); // the quick check: put money in
    const first = await h.round();
    // The first books under a signed leash already carry the score lines.
    expect(first.said.some((m) => m.type === 'books')).toBe(true);
    expect(first.notes.join('\n')).not.toContain('could not be worked out');

    const calls = await h.calls();
    expect(calls.map((c) => `${c.seq} ${c.word} ${c.decidedBy.by}`)).toEqual(['1 RE-ENTER model']);
    expect(calls.every((c) => c.drill === true)).toBe(true); // a drill round says so on every message
    expect(first.moved.map((r) => r.action)).toContain('enter');
    expect(h.position().open).toBe(true);
    // Every receipt is on the log, under the call that allowed it.
    const receipts = (await h.messages()).flatMap((m) => (m.type === 'receipt' ? [m] : []));
    expect(receipts.length).toBe(first.moved.length);
    expect(receipts.every((r) => r.callSeq === 1)).toBe(true);

    // The second round: nothing changed. No model call, no call on the log, nothing sent.
    const sentBefore = h.world.sent.length;
    const second = await h.round();
    expect(second.modelCalls).toBe(0);
    expect(second.said).toEqual([]);
    expect(h.world.sent.length).toBe(sentBefore);
    expect(second.notes.join('\n')).toContain('a quiet round');
    expect((await h.calls()).length).toBe(1);
  });

  it('never happens on a STAY: with nothing placed, the model keeping a venue empty moves nothing and says nothing', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model({});
    const report = await h.round();
    expect(report.modelCalls).toBe(1);
    expect(await h.calls()).toEqual([]);
    expect(h.position().open).toBe(false);
  });

  it('never happens while the model cannot answer: the plain rules put no money in', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model({ unavailable: true });
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('nothing is entered');
    expect((await h.calls()).some((c) => c.word === 'RE-ENTER')).toBe(false);
    expect(h.position().open).toBe(false);
  });

  it('shows the model each venue it may place in, with the room code would place and what a move costs', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model({});
    await h.round();
    const stdin = (JSON.parse(h.asked[0]!) as { stdin: string }).stdin;
    const data = JSON.parse(/<<<DATA [0-9a-f]+>>>\n(.*)\n<<<END DATA/s.exec(stdin)![1]!) as { placements: { venueId: string; grade: string; roomUsd: number; moveCostUsd: number; placedUsd: number }[]; idleUsd: number };
    expect(data.idleUsd).toBe(40);
    expect(data.placements).toHaveLength(1);
    expect(data.placements[0]).toMatchObject({ venueId: h.venueId, grade: 'B', placedUsd: 0, roomUsd: 40 });
    expect(data.placements[0]!.moveCostUsd).toBeGreaterThan(0);
  });

  it('shows a pool move at what testnet measured: about 6.6 HBAR of network fees and the venue\'s charge, set in dollars', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model({});
    await h.round();
    const stdin = (JSON.parse(h.asked[0]!) as { stdin: string }).stdin;
    const data = JSON.parse(/<<<DATA [0-9a-f]+>>>\n(.*)\n<<<END DATA/s.exec(stdin)![1]!) as { placements: { moveCostUsd: number }[] };
    // 7.7 HBAR at $0.0492, measured, and the pool's 0.3% on the half of $40 that is swapped.
    expect(data.placements[0]!.moveCostUsd).toBeCloseTo(7.7 * 0.0492 + 20 * 0.003, 2);
  });
});
