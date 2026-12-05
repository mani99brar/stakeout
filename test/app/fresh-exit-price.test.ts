// A pool exit is planned from the pool's price read just before it, not from the round's read made before the
// model was asked. The venue checks the exit's minimums against the price it reads at send time, so minimums
// from a price minutes old refuse an exit that is due after an ordinary move.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SaucerV2Adapter } from '../../src/venues/saucer-v2-adapter.js';
import { tickAtSqrtRatio } from '../../src/venues/v3-math.js';
import { ENTER, makeHarness, type Harness } from './harness.js';

const FREEZE = 'https://hashscan.io/testnet/transaction/0.0.1234-1796083200-000000000';
const ALARM = { id: 'freeze', severity: 'alarm' as const, summary: 'USDC was frozen in the pool account', evidence: [{ what: 'The freeze transaction', url: FREEZE }] };
const LEAVE = { word: 'LEAVE', kind: 'security', reason: 'A record shows USDC frozen in the pool account, so the money there can be locked.', evidence: [FREEZE] };

async function entered(): Promise<Harness> {
  const h = makeHarness({ usdc: 40_000_000n });
  await h.signLeash();
  h.drill('B');
  h.model(ENTER);
  await h.round();
  expect(h.position().open).toBe(true);
  return h;
}

/** The pool's price moves by `ticks` while the model is asked: after the round read it, before any exit is planned. */
function movesWhileAsked(h: Harness, ticks: number): void {
  const brain = h.parts.brain;
  const runner = brain.runner!;
  const from = tickAtSqrtRatio(h.world.poolOf(h.poolId).sqrtPriceX96);
  brain.runner = async (req) => {
    h.world.setTick(h.poolId, from + ticks);
    return runner(req);
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a pool exit is planned from the pool's price now", () => {
  it('goes through when the price moved about 1% while the model was asked', async () => {
    const h = await entered();
    movesWhileAsked(h, 100);
    h.drill('B', [ALARM]);
    h.model(LEAVE);
    const report = await h.round();
    expect(report.modelCalls).toBe(1);
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
    expect(report.notes.join('\n')).not.toContain('is above what the exit would return now');
  });

  it('goes through on a move the other way too', async () => {
    const h = await entered();
    movesWhileAsked(h, -100);
    h.drill('B', [ALARM]);
    h.model(LEAVE);
    const report = await h.round();
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
  });

  it("is planned from the round's read when the price cannot be read again, and still goes when the price held", async () => {
    const h = await entered();
    vi.spyOn(SaucerV2Adapter.prototype, 'poolQuote').mockRejectedValue(new Error('the mirror node timed out'));
    h.drill('B', [ALARM]);
    h.model(LEAVE);
    const report = await h.round();
    expect(report.notes.join('\n')).toContain("could not be read again before its exit (the mirror node timed out); the exit is planned from the round's read");
    expect(report.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
  });
});
