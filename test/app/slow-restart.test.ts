// A slow public log, on an exit and on a STAY, and a restart in the middle of a move.
import { describe, expect, it } from 'vitest';
import { ENTER, makeHarness, type Harness } from './harness.js';

const FREEZE = 'https://hashscan.io/testnet/transaction/1764842400.000000001';

async function entered(delay: { ms: number }): Promise<Harness> {
  const h = makeHarness({ usdc: 40_000_000n, submitDelayMs: () => delay.ms, tune: { publishDeadlineMs: 60, lateWaitMs: 3_000 } });
  await h.signLeash();
  h.drill('B');
  h.model(ENTER);
  await h.round();
  expect(h.position().open).toBe(true);
  return h;
}

describe('a slow log', () => {
  it('does not hold back an exit that is due: the agent exits, then reports the late call itself', async () => {
    const delay = { ms: 0 };
    const h = await entered(delay);
    h.drill('B', [{ id: 'freeze', severity: 'alarm', summary: 'USDC was frozen in the pool account', evidence: [{ what: 'The freeze transaction', url: FREEZE }] }]);
    h.model({ word: 'LEAVE', kind: 'security', reason: 'A record shows USDC frozen in the pool account.', evidence: [FREEZE] });
    delay.ms = 300; // the call takes longer than the deadline to reach the log
    const pending = h.round();
    setTimeout(() => (delay.ms = 0), 250);
    const report = await pending;

    expect(h.position().open).toBe(false); // the exit did not wait
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    const messages = await h.messages();
    const calls = messages.flatMap((m) => (m.type === 'call' ? [m.call] : []));
    // The call landed once, late, and was never sent a second time.
    expect(calls.filter((c) => c.word === 'LEAVE').length).toBe(1);
    const incidents = messages.flatMap((m) => (m.type === 'incident' ? [m] : []));
    expect(incidents.length).toBe(1);
    expect(incidents[0]!.what).toMatch(/late|slow/i);
    const receipts = messages.flatMap((m) => (m.type === 'receipt' ? [m] : []));
    expect(receipts.filter((r) => r.action === 'exit').map((r) => r.callSeq)).toEqual([calls.find((c) => c.word === 'LEAVE')!.seq]);
  });

  it('holds everything on a STAY: nothing moves, and the next round decides again', async () => {
    const delay = { ms: 0 };
    const h = await entered(delay);
    h.advance(2 * 3_600_000); // the hourly check is due
    h.drill('B');
    h.model({ reason: 'Nothing unusual is on record this hour.' });
    const sentBefore = h.world.sent.length;
    delay.ms = 300;
    const pending = h.round();
    setTimeout(() => (delay.ms = 0), 250);
    const report = await pending;
    expect(report.moved).toEqual([]);
    expect(h.world.sent.length).toBe(sentBefore);
    expect(report.notes.join('\n')).toMatch(/slow|late|deadline/i);

    // The next round finds out what became of the call before it says anything, and asks the model afresh.
    h.model({ reason: 'Still nothing unusual on record.' });
    const next = await h.round();
    expect(next.modelCalls).toBe(1);
    const stays = (await h.calls()).filter((c) => c.word === 'STAY');
    const seqs = (await h.calls()).map((c) => c.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length); // no gaps filled twice, no number used twice
    expect(stays.length).toBeGreaterThanOrEqual(2);
    expect((await h.messages()).some((m) => m.type === 'incident')).toBe(false); // a late STAY moved nothing, so there is nothing to report
  });
});

describe('a restart in the middle of a move', () => {
  it('does not repeat what was done: the done-ledger and the chain say where things stand', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    const sentAfterEntry = h.world.sent.length;
    const liquidity = h.position().liquidity;
    const callsBefore = (await h.calls()).length;

    // A new process: same disk, same log, same chain. It must not enter a second time.
    h.restart();
    const report = await h.round();
    expect(report.moved).toEqual([]);
    expect(h.world.sent.length).toBe(sentAfterEntry);
    expect(h.position().liquidity).toBe(liquidity);
    // It picks its call numbers up from the log.
    const seqs = (await h.calls()).map((c) => c.seq);
    expect(seqs.slice(0, callsBefore)).toEqual([1]);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it('does not act again on an old call whose transaction was sent before the process died', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    // The process dies right after the swap of the entry: the enter itself is never sent.
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    let sends = 0;
    sender.contractCall = async (req) => {
      sends += 1;
      if (sends === 2) throw new Error('the process was killed here');
      return real(req);
    };
    await h.round().catch(() => undefined);
    const half = h.world.sent.length;
    expect(h.position().open).toBe(false);

    h.restart();
    // The enter was being sent when the process died. Until it can no longer land, nothing moves.
    const waiting = await h.round();
    expect(waiting.moved).toEqual([]);
    expect(waiting.notes.join('\n')).toContain('may still land');
    h.advance(5 * 60_000);
    h.model(ENTER);
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('so it did not go through');
    // The old RE-ENTER is not run again under its old number. The new round reads the chain, sees the
    // tokens the swap left, asks the model again, and says a fresh call before it places them.
    const calls = await h.calls();
    const entries = calls.filter((c) => c.word === 'RE-ENTER');
    expect(entries.length).toBe(2);
    expect(report.moved.every((r) => r.callSeq === entries[1]!.seq)).toBe(true);
    expect(h.position().open).toBe(true);
    // The swap that went through before the stop was not sent a second time for the same amount.
    const swaps = h.world.sent.slice(0, half).filter((s) => s.kind === 'call').length;
    expect(swaps).toBeGreaterThan(0);
  });
});
