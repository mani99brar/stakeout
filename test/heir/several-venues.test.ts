// A trial where the agent holds several venues: every held venue of a case is scored, each once.
import { describe, expect, it } from 'vitest';
import { outcomesSince, valueAlongSeries } from '../../src/app/heir-flow.js';
import { HOLD, USDC, WHBAR, point, tokens } from '../score/fixtures.js';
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

  it('waits on a list that leaves out a held venue or names one not held', async () => {
    const { run, clock } = await oneCase(() => ({ word: 'LEAVE', venueId: OTHER }));
    // Only the drained token: the pool's figure is missing, so the case cannot be scored yet.
    const partial = await compareVersions({ run, outcomes: async () => [out(OTHER, -200)], now: clock.now });
    expect(partial.scored).toEqual([]);
    expect(partial.pending).toEqual(['live:1']);
    const stranger = await compareVersions({ run, outcomes: async () => [out(VENUE, 2), out('hedera:token:0.0.1', -200)], now: clock.now });
    expect(stranger.scored).toEqual([]);
    expect(stranger.pending).toEqual(['live:1']);
  });

  it('gives the agent one outcome for each venue it held at the case, each once, valued as held then', () => {
    const input = twoHeld(START);
    input.positions.unshift({ ...input.positions[0]!, open: false, valueUsd: 0 }); // a closed read of the pool comes first
    input.positions.push({ ...input.positions[1]! }); // the same venue read twice
    input.positions.push({ ...input.positions[2]!, venueId: 'hedera:token:0.0.1', open: false, valueUsd: 0 }); // not held
    const asked: string[] = [];
    const value = (then: { venueId: string; valueUsd: number }) => {
      asked.push(then.venueId);
      return { inPnlUsd: then.venueId === VENUE ? 10 : -200, outPnlUsd: 0, basis: 'test' };
    };
    const outcomes = outcomesSince(input, { at: '2026-12-04T02:00:00Z' }, value)!;
    expect(outcomes.map((o) => [o.venueId, o.inPnlUsd, o.horizonHours])).toEqual([
      [VENUE, 10, 2],
      [OTHER, -200, 2],
    ]);
    expect(asked).toEqual([VENUE, OTHER]);
    expect(outcomesSince(input, { at: START }, value)).toBeNull();
    // A venue the series cannot value keeps the whole case waiting.
    expect(outcomesSince(input, { at: '2026-12-04T02:00:00Z' }, (then) => (then.venueId === OTHER ? null : value(then)))).toBeNull();
  });

  it('values a held position as it stood at the case, so a later exit by the live version is not read as a loss', () => {
    const at = (m: number): string => new Date(Date.parse(START) + m * 60_000).toISOString();
    const priced = (m: number, hbar: number) => ({ ...point(at(m), hbar), priceUsd: { ...point(at(m), hbar).priceUsd, [WHBAR]: hbar } });
    const value = valueAlongSeries({ series: [priced(0, 0.047), priced(30, 0.044), priced(60, 0.04)], tokens, pairs: {}, wrappedHbar: WHBAR, dollarToken: USDC });
    // 10,000 WHBAR held at the case. Whatever the live version did since, left alone it lost $70; taken out, nothing.
    const then = { venueId: HOLD, at: START, open: true, holdings: [{ token: WHBAR, amount: 1_000_000_000_000n }], unclaimed: [], valueUsd: 470 };
    const v = value(then, START, at(60))!;
    expect(v.inPnlUsd).toBeCloseTo(-70, 6);
    expect(v.outPnlUsd).toBeCloseTo(0, 6);
    expect(value(then, START, at(10))).toBeNull(); // no later point yet
    expect(value(then, at(-60), at(60))).toBeNull(); // no point near the case
  });
});
