// The grade with memory: the letter money follows must not move on a score that wanders around
// a line, must move after a confirmed change, and must fall to D at once on a finding that blocks.
import { describe, expect, it } from 'vitest';
import type { Grade, RiskFactor, RiskProfile, Scores } from '../../src/types.js';
import type { GradedProfile, OpenFinding } from '../../src/profile/score.js';
import { scoreVenue } from '../../src/profile/score.js';
import { forMoney, STEADY_RULES, steadyFromLetter, steadyGrade, steadyLines, type SteadyGrade } from '../../src/profile/steady.js';
import { DEFAULT_THRESHOLDS, gradeFor } from '../../src/profile/thresholds.js';
import { healthyPool, pool, POOL, poolVenue, USDC } from './facts.js';

const T = DEFAULT_THRESHOLDS; // lines: A 80, B 65, C 50
const START = Date.parse('2026-12-03T12:00:00Z');
const at = (minute: number): string => new Date(START + minute * 60_000).toISOString();
const blockingFactor: RiskFactor = { key: 'pause-state', finding: 'USDC is paused: every transfer of it is stopped.', concern: 'blocking', evidence: [{ what: 'record', url: 'https://example.org/r' }] };

/** A read whose weighted score is exactly `weighted` (all four scores equal to it). */
function read(weighted: number, minute: number, over: Partial<GradedProfile> = {}): GradedProfile {
  const scores: Scores = { security: weighted, price: weighted, profit: weighted, sentiment: weighted };
  return {
    venue: poolVenue,
    at: at(minute),
    grade: gradeFor(weighted, T),
    scores,
    summary: `Grade ${gradeFor(weighted, T)}: ${weighted} of 100.`,
    factors: [],
    hasStake: false,
    stakeNote: '',
    weighted,
    forcedD: false,
    unsure: false,
    nearLine: false,
    current: true,
    basis: [],
    estimates: {},
    sourcesDown: [],
    ...over,
  };
}

/** Feeds reads five minutes apart and returns the letter after each. */
function run(start: SteadyGrade | undefined, scores: number[], firstMinute = 0): { letters: Grade[]; last: SteadyGrade } {
  let state = start;
  const letters: Grade[] = [];
  scores.forEach((w, i) => {
    state = steadyGrade(state, read(w, firstMinute + i * 5), T);
    letters.push(state.grade);
  });
  return { letters, last: state! };
}

const held = (grade: Grade): SteadyGrade => steadyFromLetter(poolVenue.id, grade, at(-60));

describe('steadyGrade', () => {
  it('does not move on a score that wanders 64, 66, 64, 66 around the B line', () => {
    const wander = [64, 66, 64, 66, 64, 66, 64, 66, 64, 66, 64, 66];
    expect(run(held('B'), wander).letters.every((g) => g === 'B')).toBe(true);
    expect(run(held('C'), wander).letters.every((g) => g === 'C')).toBe(true);
    // With no memory at all it starts on the cautious side of the line and stays there.
    expect(run(undefined, wander).letters.every((g) => g === 'C')).toBe(true);
    // The raw letter did flip on every read, and stays in the state for the record.
    expect(run(held('B'), [64]).last.raw.grade).toBe('C');
    expect(run(held('B'), [64, 66]).last.raw.grade).toBe('B');
  });

  it('holds the two pools whose grades flipped between two runs', () => {
    // USDC/HBAR read 79.1 and then 80.3 against the A line at 80; USDC/USDT0 read 66 and then 62.9 against the B line at 65.
    expect(run(undefined, [79.1, 80.3, 80.3, 79.3, 80.3]).letters).toEqual(['B', 'B', 'B', 'B', 'B']);
    expect(run(undefined, [66, 62.9, 62.9, 66, 62.9]).letters).toEqual(['C', 'C', 'C', 'C', 'C']);
    expect(run(held('B'), [66, 62.9, 62.9, 66, 62.9]).letters).toEqual(['B', 'B', 'B', 'B', 'B']);
  });

  it('states its margin: 3 points past a line, both ways', () => {
    expect(STEADY_RULES.marginPoints).toBe(3);
    expect(steadyLines('B', T)).toEqual({ upAt: 83, downBelow: 62 });
    expect(steadyLines('A', T)).toEqual({ downBelow: 77 });
    expect(steadyLines('D', T)).toEqual({ upAt: 53 });
  });

  it('moves up only after the score has stayed above the line by the margin for 30 minutes', () => {
    // 67.9 is above the B line but not by 3 points: never.
    expect(run(held('C'), Array.from({ length: 12 }, () => 67.9)).letters.every((g) => g === 'C')).toBe(true);
    // 68 clears it: reads at 0, 5, ... 30 minutes; the move comes with the read at 30 minutes.
    const up = run(held('C'), Array.from({ length: 8 }, () => 68));
    expect(up.letters).toEqual(['C', 'C', 'C', 'C', 'C', 'C', 'B', 'B']);
    expect(up.last.since).toBe(at(30));
    // One read back inside the margin starts the wait again.
    expect(run(held('C'), [68, 68, 68, 68, 68, 66, 68, 68, 68, 68, 68, 68]).letters).toEqual(['C', 'C', 'C', 'C', 'C', 'C', 'C', 'C', 'C', 'C', 'C', 'C']);
    expect(run(held('C'), [68, 68, 68, 68, 68, 66, 68, 68, 68, 68, 68, 68, 68]).letters.at(-1)).toBe('B');
    // A single read long after the first is not "stayed above": two reads are needed.
    expect(steadyGrade(steadyGrade(held('C'), read(68, 0), T), read(68, 120), T).grade).toBe('B');
    expect(steadyGrade(held('C'), read(68, 120), T).grade).toBe('C');
  });

  it('moves down only after two reads in a row below the line by the margin', () => {
    expect(run(held('B'), [62, 62, 62]).letters).toEqual(['B', 'B', 'B']); // 62 is not below 62
    expect(run(held('B'), [61.9, 61.9]).letters).toEqual(['B', 'C']);
    // One bad read between good ones moves nothing.
    expect(run(held('B'), [61, 66, 61, 66, 61, 70]).letters.every((g) => g === 'B')).toBe(true);
  });

  it('crosses more than one line when every read of the run agrees, and only as far as they agree', () => {
    expect(run(held('B'), [40, 40]).letters).toEqual(['B', 'D']);
    expect(run(held('B'), [61, 40, 40]).letters).toEqual(['B', 'C', 'C']); // the two reads agreed on C only
    expect(run(held('B'), [61, 40, 40, 40]).letters.at(-1)).toBe('D');
    const fromD = run(held('D'), Array.from({ length: 7 }, () => 90));
    expect(fromD.letters).toEqual(['D', 'D', 'D', 'D', 'D', 'D', 'A']);
    expect(run(held('D'), [90, 90, 90, 70, 70, 70, 70]).letters.at(-1)).toBe('B'); // every read agreed on B at least
  });

  it('goes to D at once on a finding that blocks, and comes back only by the ordinary rule', () => {
    const calm = run(held('A'), [90, 90]).last;
    const blocked = steadyGrade(calm, read(90, 10, { grade: 'D', forcedD: true, factors: [blockingFactor] }), T);
    expect(blocked.grade).toBe('D');
    expect(blocked.since).toBe(at(10));
    expect(blocked.why).toContain('at once');
    // A plain RiskProfile with a blocking factor and no `forcedD` field is blocked just the same.
    const plain: RiskProfile = { venue: poolVenue, at: at(10), grade: 'A', scores: read(90, 10).scores, summary: '', factors: [blockingFactor], hasStake: false, stakeNote: '' };
    expect(steadyGrade(calm, plain, T).grade).toBe('D');
    // The block is lifted: the score is 90 again, and the letter still waits out the 30 minutes.
    const back = run(blocked, [90, 90, 90, 90, 90, 90, 90], 15);
    expect(back.letters).toEqual(['D', 'D', 'D', 'D', 'D', 'D', 'A']);
    // A first read that is blocked is D whatever its score.
    expect(steadyGrade(undefined, read(95, 0, { forcedD: true }), T).grade).toBe('D');
  });

  it('never moves on a read that is not current, holds the last current scores, and ends the hold after 6 hours', () => {
    const good = run(held('B'), [72]).last;
    const stale = (w: number, minute: number): GradedProfile => read(w, minute, { current: false, notCurrent: ['source defillama-hacks'] });
    // A cautious read 20 points lower: nothing moves, and money follows the scores of the last current read.
    let s = steadyGrade(good, stale(52, 5), T);
    expect(s.grade).toBe('B');
    expect(s.scores).toEqual(good.scores);
    expect(s.raw.scores.security).toBe(52);
    expect(s.heldSince).toBe(at(5));
    s = steadyGrade(s, stale(52, 10), T);
    expect(s.grade).toBe('B');
    // A not-current read never raises the letter either, however high.
    expect(run(held('C'), [70]).last.grade).toBe('C');
    let up = steadyGrade(run(held('C'), [70]).last, stale(95, 5), T);
    for (let m = 10; m <= 60; m += 5) up = steadyGrade(up, stale(95, m), T);
    expect(up.grade).toBe('C');
    // It also breaks a run toward a move: the wait starts over on the next current read.
    const broken = steadyGrade(steadyGrade(run(held('B'), [61]).last, stale(61, 5), T), read(61, 10), T);
    expect(broken.grade).toBe('B'); // two reads below the line, but not in a row
    expect(steadyGrade(broken, read(61, 15), T).grade).toBe('C');
    // Six hours after the last current read the hold is over: the cautious read is followed, downward only.
    const late = steadyGrade(s, stale(52, 6 * 60 + 1), T);
    expect(late.grade).toBe('C');
    expect(late.scores.security).toBe(52);
    expect(steadyGrade(s, stale(95, 6 * 60 + 1), T).grade).toBe('B');
    // A current read ends the hold.
    const fresh = steadyGrade(s, read(72, 15), T);
    expect(fresh.heldSince).toBeUndefined();
    expect(fresh.scores.security).toBe(72);
  });

  it('still blocks at once on a read that is not current', () => {
    const good = run(held('A'), [90]).last;
    expect(steadyGrade(good, read(90, 5, { current: false, forcedD: true }), T).grade).toBe('D');
  });

  it('is unsure only while a finding that needs judging is new, never because of where the score sits', () => {
    // A score sitting inside the old 3-point band around a line, round after round for a day.
    let s: SteadyGrade | undefined;
    let unsureRounds = 0;
    for (let m = 0; m < 24 * 60; m += 5) {
      s = steadyGrade(s, read(64 + (m % 10 === 0 ? 0 : 2), m, { nearLine: true }), T);
      if (s.unsure) unsureRounds++;
    }
    expect(unsureRounds).toBe(0);

    const open: OpenFinding = { id: 'peg-unconfirmed:0.0.10282787', what: 'USDT0 shows 3% off its dollar by the exchange\'s own price.' };
    const seen = steadyGrade(s, read(64, 24 * 60, { unsure: true, needsJudging: [open] }), T);
    expect(seen.unsure).toBe(true);
    expect(seen.judging).toEqual([{ ...open, since: at(24 * 60), open: true }]);
    // Still on record five hours later: still unsure. After six hours it is no longer news.
    expect(steadyGrade(seen, read(64, 29 * 60, { unsure: true, needsJudging: [open] }), T).unsure).toBe(true);
    const old = steadyGrade(seen, read(64, 30 * 60, { unsure: true, needsJudging: [open] }), T);
    expect(old.unsure).toBe(false);
    expect(old.judging[0]!.since).toBe(at(24 * 60));
    // A finding that goes and comes back inside its window is not new again.
    const gone = steadyGrade(seen, read(64, 24 * 60 + 5), T);
    expect(gone.unsure).toBe(false);
    const again = steadyGrade(gone, read(64, 24 * 60 + 10, { unsure: true, needsJudging: [open] }), T);
    expect(again.judging[0]!.since).toBe(at(24 * 60));
    // A blocked venue is not unsure: the answer is D.
    expect(steadyGrade(seen, read(64, 24 * 60 + 5, { forcedD: true, needsJudging: [open] }), T).unsure).toBe(false);
  });

  it('is pure, survives a round trip through JSON, and ignores a read older than its state', () => {
    const a = run(held('C'), [68, 68, 68]).last;
    const copy = JSON.parse(JSON.stringify(a)) as SteadyGrade;
    expect(copy).toEqual(a);
    const next = read(68, 30);
    expect(steadyGrade(copy, next, T)).toEqual(steadyGrade(a, next, T));
    expect(JSON.stringify(a)).toBe(JSON.stringify(run(held('C'), [68, 68, 68]).last));
    expect(steadyGrade(a, read(10, 5), T)).toBe(a); // an older read
    expect(steadyGrade(a, read(10, 10), T)).toBe(a); // the same read again
    expect(() => steadyGrade({ ...a, venueId: 'hedera:saucerswap-v2:0.0.1' }, next, T)).toThrow(/previous state is for/);
  });

  it('takes a plain risk profile and works the weighted score out from its four scores', () => {
    const plain: RiskProfile = { venue: poolVenue, at: at(0), grade: 'A', scores: { security: 90, price: 80, profit: 80, sentiment: 80 }, summary: '', factors: [], hasStake: false, stakeNote: '' };
    const s = steadyGrade(undefined, plain, T);
    expect(s.raw.weighted).toBe(85);
    expect(s.grade).toBe('A');
  });

  it('follows a real scored profile and hands money the steady letter with the raw one kept', () => {
    const p = scoreVenue(healthyPool(), T);
    const first = steadyGrade(undefined, p, T);
    expect(first.grade).toBe(gradeFor(p.weighted - 3, T));
    const m = forMoney(p, steadyFromLetter(p.venue.id, 'C', at(-60)));
    expect(m.grade).toBe('C');
    expect(m.rawGrade).toBe(p.grade);
    expect(m.rawScores).toEqual(p.scores);
    expect(m.weighted).toBe(p.weighted);
    expect(m.summary).toContain(`Acting on grade C`);
    expect(m.summary).toContain(p.summary);
    expect(m.steady.venueId).toBe(`hedera:saucerswap-v2:${POOL}`);
    expect(() => forMoney(p, steadyFromLetter('hedera:token:' + USDC, 'C', at(-60)))).toThrow(/steady grade is for/);
    // A pool that is all but empty is D for money at once.
    const empty = scoreVenue(healthyPool({ pool: pool({ reserves: [{ tokenId: USDC, amount: 1_000_000n, frozen: false, kycRevoked: false, associated: true }, { tokenId: '0.0.1456986', amount: 100_000_000n, frozen: false, kycRevoked: false, associated: true }] }) }), T);
    expect(forMoney(empty, steadyGrade(first, { ...empty, at: at(5) }, T)).grade).toBe('D');
  });
});
