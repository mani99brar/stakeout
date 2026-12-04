// A trial where the agent holds several venues: every held venue of a case is scored, each once.
import { describe, expect, it } from 'vitest';
import { outcomesSince } from '../../src/app/heir-flow.js';
import { type CaseOutcome, compareVersions } from '../../src/heir/compare.js';
import { GhostRun } from '../../src/heir/ghost.js';
import type { DecisionInput } from '../../src/types.js';
import { FakeBrain, FakeLog, VENUE, candidate, clockAt, inputAt, live, liveDecision } from './fakes.js';

const START = '2026-12-04T00:00:00Z';
const OTHER = 'hedera:token:0.0.731861';

/** The agent holds the pool and a token. */
function twoHeld(now: string): DecisionInput {
  const input = inputAt(now);
  const pool = input.positions[0]!;
  input.leash = { ...input.leash, allowedVenues: [VENUE, OTHER] };
  input.positions = [pool, { venueId: OTHER, at: now, open: true, holdings: [{ token: '0.0.731861', amount: 1_000_000n }], unclaimed: [], valueUsd: 300 }];
  return input;
}
const out = (venueId: string, inPnlUsd: number): CaseOutcome => ({ venueId, inPnlUsd, outPnlUsd: 0, moveCostUsd: 1, horizonHours: 6, basis: 'test', estimate: false });

async function oneCase(candidateAnswer: (() => { word: 'STAY' | 'LEAVE'; venueId: string }) | 'fails') {
  const log = new FakeLog();
  const clock = clockAt(START);
  const brain = new FakeBrain(candidate, () => {
    if (candidateAnswer === 'fails') throw new Error('down');
    return candidateAnswer();
  });
  const run = new GhostRun({ runId: 'run-several', live: live.config, candidate, candidateBrain: brain, log, now: clock.now, durationMs: 60_000 });
  // The live version stays everywhere; its answer names the pool.
  await run.observe(twoHeld(START), liveDecision('STAY'), 'screen');
  clock.advance(60_000);
  return { run, clock };
}

describe('a trial with several venues', () => {
  it("scores the candidate's word on the venue it names, even when that is not the first venue held", async () => {
    const { run, clock } = await oneCase(() => ({ word: 'LEAVE', venueId: OTHER }));
    // The token was drained; the pool was quiet.
    const c = await compareVersions({ run, outcomes: async () => [out(VENUE, 2), out(OTHER, -200)], now: clock.now });
    expect(c.scored).toEqual(['live:1']); // one case
    expect(c.scoreFrom).toBe(0); // the live version stayed in both
    expect(c.scoreTo).toBe(199); // leaving the token saved 200, less one move
    expect(c.better).toBe(true);
  });

  it('charges a case the candidate failed to answer once, however many venues were held', async () => {
    const { run, clock } = await oneCase('fails');
    const c = await compareVersions({ run, outcomes: async () => [out(VENUE, 2), out(OTHER, 3)], now: clock.now });
    expect(c.scoreTo).toBe(-5);
    expect(c.unanswered.map((u) => u.id)).toEqual(['live:1']);
  });

  it('refuses two outcomes for one venue of one case', async () => {
    const { run, clock } = await oneCase(() => ({ word: 'STAY', venueId: VENUE }));
    await expect(compareVersions({ run, outcomes: async () => [out(VENUE, 2), out(VENUE, 2)], now: clock.now })).rejects.toThrow(/scored once/);
  });

  it('treats an empty list as an outcome not known yet', async () => {
    const { run, clock } = await oneCase(() => ({ word: 'STAY', venueId: VENUE }));
    const c = await compareVersions({ run, outcomes: async () => [], now: clock.now });
    expect(c.pending).toEqual(['live:1']);
  });

  it('gives the agent one outcome for each venue it held at the case, each once', () => {
    const input = twoHeld(START);
    input.positions.push({ ...input.positions[0]! }); // the same venue read twice
    input.positions.push({ ...input.positions[1]!, venueId: 'hedera:token:0.0.1', open: false, valueUsd: 0 }); // not held
    const later = { at: '2026-12-04T02:00:00Z', positions: [{ ...input.positions[0]!, valueUsd: 510 }, { ...input.positions[1]!, valueUsd: 100 }] };
    const outcomes = outcomesSince(input, later)!;
    expect(outcomes.map((o) => [o.venueId, o.inPnlUsd, o.horizonHours])).toEqual([
      [VENUE, 10, 2],
      [OTHER, -200, 2],
    ]);
    expect(outcomesSince(input, { at: START, positions: later.positions })).toBeNull();
  });
});
