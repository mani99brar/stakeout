import { describe, expect, it } from 'vitest';
import { hashOf } from '../../src/heir/canon.js';
import { CHALLENGE_MS, type CaseOutcome, type OutcomeSource, type ScoreEntry, compareVersions, dollarsSaved, publishProposal } from '../../src/heir/compare.js';
import { GhostRun } from '../../src/heir/ghost.js';
import { REPLAYS, replayInputs, withReplayOutcomes } from '../../src/heir/replays.js';
import type { VersionedDecision } from '../../src/heir/version.js';
import type { Decision, Word } from '../../src/types.js';
import { FakeBrain, FakeLog, VENUE, candidate, clockAt, inputAt, live, liveDecision } from './fakes.js';

const START = '2026-12-04T00:00:00Z';
const drain: CaseOutcome = { venueId: VENUE, inPnlUsd: -200, outPnlUsd: 0, moveCostUsd: 1, horizonHours: 24, basis: 'test', estimate: false };
const quiet: CaseOutcome = { venueId: VENUE, inPnlUsd: 2, outPnlUsd: 0, moveCostUsd: 1, horizonHours: 24, basis: 'test', estimate: false };

function entry(word: Word | null, outcome: CaseOutcome, open = true, extra: Partial<VersionedDecision> = {}): ScoreEntry {
  return { caseId: 'c', input: inputAt(START, open), decision: word === null ? null : liveDecision(word, extra), outcome };
}
const score = dollarsSaved();

describe('the default score: dollars saved against the ghost, less false alarms', () => {
  it('is zero for a version that leaves the position alone, whatever happens', () => {
    expect(score([entry('STAY', drain)])).toBe(0);
    expect(score([entry('STAY', quiet)])).toBe(0);
  });
  it('credits a move out with what the ghost went on to lose, less the cost of moving', () => {
    expect(score([entry('LEAVE', drain)])).toBe(199);
    expect(score([entry('PARTIAL', drain, true, { fractionBps: 2500 })])).toBe(49.75);
    expect(score([entry('PARTIAL', drain)])).toBe(99.5); // no fraction given: half
  });
  it('charges a false alarm its lost fees, its move and a flat penalty', () => {
    expect(score([entry('LEAVE', quiet)])).toBe(-2 - 1 - 5);
    expect(score([entry('PARTIAL', quiet)])).toBe(-1 - 0.5 - 5);
    expect(dollarsSaved({ falseAlarmPenaltyUsd: 20 })([entry('LEAVE', quiet)])).toBe(-23);
  });
  it('treats going back in as matching the ghost, and staying out as giving up what the ghost earns', () => {
    expect(score([entry('RE-ENTER', quiet, false)])).toBe(-1);
    expect(score([entry('STAY', quiet, false)])).toBe(-2);
    expect(score([entry('LEAVE', quiet, false)])).toBe(-2); // already out: no move, no alarm
  });
  it('gives no credit for going back in while the leash allows exits only', () => {
    const locked = entry('RE-ENTER', quiet, false);
    locked.input.leash = { ...locked.input.leash, exitOnly: true };
    expect(score([locked])).toBe(-2); // the same as staying out: fixed code would refuse the move
  });
  it('charges a version for a case it failed to answer', () => {
    expect(score([entry(null, drain)])).toBe(-5);
    expect(score([entry(null, quiet, false)])).toBe(-2 - 5);
  });
  it('ignores an answer about some other venue', () => {
    expect(score([entry('LEAVE', drain, true, { venueId: 'hedera:elsewhere' })])).toBe(0);
  });
  it('adds up over a run', () => {
    expect(score([entry('LEAVE', drain), entry('STAY', quiet), entry('LEAVE', quiet)])).toBe(199 + 0 - 8);
  });
});

async function runOf(liveWords: Word[], candidateWords: Word[], outcomes: CaseOutcome[]) {
  const log = new FakeLog();
  const clock = clockAt(START);
  let n = 0;
  const brain = new FakeBrain(candidate, () => ({ word: candidateWords[n++] as Word }));
  const run = new GhostRun({ runId: 'run-7', live: live.config, candidate, candidateBrain: brain, log, now: clock.now, durationMs: 60_000 });
  for (const word of liveWords) await run.observe(inputAt(clock.now().toISOString()), liveDecision(word), 'screen');
  const source: OutcomeSource = async (c) => outcomes[Number(c.id.split(':')[1]) - 1] ?? null;
  return { run, log, clock, source };
}

describe('comparing two versions over a run', () => {
  it('waits for the run to end', async () => {
    const { run, source } = await runOf(['STAY'], ['LEAVE'], [drain]);
    await expect(compareVersions({ run, outcomes: source })).rejects.toThrow(/not over/);
  });

  it('proposes the candidate when it scores strictly better, with a four-hour challenge period', async () => {
    const { run, source, clock, log } = await runOf(['STAY', 'STAY'], ['LEAVE', 'STAY'], [drain, quiet]);
    clock.advance(60_000);
    const c = await compareVersions({ run, outcomes: source, now: clock.now });
    expect(c).toMatchObject({ scoreFrom: 0, scoreTo: 199, better: true, scored: ['live:1', 'live:2'], leftOut: [] });
    expect(c.handover).toMatchObject({ from: live.config, to: candidate.config, proposedBy: 'the agent', approvedBy: 'owner', trial: { scoreFrom: 0, scoreTo: 199 } });
    expect(c.handover.trial.casesHash).toBe(
      hashOf(run.cases().map((x) => ({ id: x.id, start: x.start, replay: x.replay, inputHash: x.inputHash }))),
    );
    expect(c.proposal).toMatchObject({ id: 'heir:run-7', kind: 'heir', body: { kind: 'heir', handover: c.handover } });
    expect(Date.parse(c.proposal?.challengeEndsAt ?? '') - Date.parse(c.proposal?.at ?? '')).toBe(CHALLENGE_MS);
    expect(CHALLENGE_MS).toBe(4 * 3_600_000);

    const ref = await publishProposal(c, log);
    expect(ref).not.toBeNull();
    expect(log.all().at(-1)).toEqual({ v: 1, type: 'proposal', proposal: c.proposal });
  });

  it('proposes nothing on a tie or a worse score', async () => {
    for (const words of [['STAY', 'STAY'], ['LEAVE', 'LEAVE']] as Word[][]) {
      const { run, source, clock, log } = await runOf(['LEAVE', 'STAY'], words, [drain, quiet]);
      clock.advance(60_000);
      const c = await compareVersions({ run, outcomes: source, now: clock.now });
      expect(c.better).toBe(false);
      expect(c.proposal).toBeNull();
      const before = log.all().length;
      expect(await publishProposal(c, log)).toBeNull();
      expect(log.all().length).toBe(before);
    }
  });

  it('proposes nothing when no case could be scored', async () => {
    const { run, clock } = await runOf(['STAY'], ['LEAVE'], [drain]);
    clock.advance(60_000);
    const c = await compareVersions({ run, outcomes: async () => null, now: clock.now, scorer: () => 1 });
    expect(c.scored).toEqual([]);
    expect(c.leftOut).toEqual([{ id: 'live:1', why: 'the outcome is not known yet' }]);
    expect(c.proposal).toBeNull();
  });

  it('leaves out a case that never reached the log, and says so', async () => {
    const log = new FakeLog();
    const clock = clockAt(START);
    const run = new GhostRun({ runId: 'run-8', live: live.config, candidate, candidateBrain: new FakeBrain(candidate, () => ({ word: 'LEAVE' })), log, now: clock.now, durationMs: 1000 });
    log.failNext = 1;
    await run.observe(inputAt(START), liveDecision('STAY'), 'screen');
    await run.observe(inputAt(START), liveDecision('STAY'), 'screen');
    clock.advance(1000);
    const c = await compareVersions({ run, outcomes: async () => drain, now: clock.now });
    expect(c.scored).toEqual(['live:2']);
    expect(c.leftOut[0]?.id).toBe('live:1');
    expect(c.scoreTo).toBe(199); // one case, not two
  });

  it('keeps a case the candidate failed to answer, against the candidate', async () => {
    const log = new FakeLog();
    const clock = clockAt(START);
    const failing = new FakeBrain(candidate, () => {
      throw new Error('down');
    });
    const run = new GhostRun({ runId: 'run-9', live: live.config, candidate, candidateBrain: failing, log, now: clock.now, durationMs: 1000 });
    await run.observe(inputAt(START), liveDecision('STAY'), 'screen');
    clock.advance(1000);
    const c = await compareVersions({ run, outcomes: async () => quiet, now: clock.now });
    expect(c.scored).toEqual(['live:1']);
    expect(c.scoreFrom).toBe(0);
    expect(c.scoreTo).toBe(-5);
    expect(c.proposal).toBeNull();
  });

  it('never puts forward a candidate that left a case unanswered, even when its score is higher', async () => {
    const log = new FakeLog();
    const clock = clockAt(START);
    const failing = new FakeBrain(candidate, () => {
      throw new Error('down');
    });
    const run = new GhostRun({ runId: 'run-10', live: live.config, candidate, candidateBrain: failing, log, now: clock.now, durationMs: 1000 });
    // The live version raises a false alarm (-8). Saying nothing costs less (-5), and must still not win.
    await run.observe(inputAt(START), liveDecision('LEAVE'), 'screen');
    clock.advance(1000);
    const c = await compareVersions({ run, outcomes: async () => quiet, now: clock.now });
    expect(c).toMatchObject({ scoreFrom: -8, scoreTo: -5, better: false, proposal: null });
    expect(c.unanswered).toEqual([{ id: 'live:1', why: 'no answer: down' }]);
  });

  it('uses the scorer it is handed', async () => {
    const { run, source, clock } = await runOf(['STAY'], ['LEAVE'], [drain]);
    clock.advance(60_000);
    const seen: (string | undefined)[][] = [];
    const c = await compareVersions({
      run,
      outcomes: source,
      now: clock.now,
      challengeMs: 1000,
      scorer: (entries) => {
        seen.push(entries.map((e) => e.decision?.word));
        return entries[0]?.decision?.word === 'LEAVE' ? 1 : 2;
      },
    });
    expect(seen).toEqual([['STAY'], ['LEAVE']]);
    expect(c).toMatchObject({ scoreFrom: 2, scoreTo: 1, better: false });
  });
});

describe('replays in the comparison', () => {
  const policyFollowing: Record<string, Word> = {
    'usdc-depeg-first-slip': 'LEAVE',
    'usdc-repeg-go-back': 'RE-ENTER',
    'bonzo-lend-oracle-drain': 'LEAVE',
    'bonzo-spillover-hbar-pool': 'PARTIAL',
    'bonzo-bridge-talk-dollar-pool': 'STAY',
  };
  const idOf = (now: string): string => REPLAYS.find((r) => r.at === now)?.id ?? '';

  async function trial(candidateWord: (id: string) => Word) {
    const log = new FakeLog();
    const clock = clockAt(START);
    const liveBrain = new FakeBrain(live, (input) => ({ word: policyFollowing[idOf(input.now)] as Word }));
    const brain = new FakeBrain(candidate, (input) => ({ word: candidateWord(idOf(input.now)) }));
    const run = new GhostRun({ runId: 'replays', live: live.config, candidate, candidateBrain: brain, log, now: clock.now, durationMs: 1000 });
    await run.replay(replayInputs('policy'), liveBrain);
    clock.advance(1000);
    const never: OutcomeSource = async () => {
      throw new Error('a replay must not ask the live source');
    };
    return compareVersions({ run, outcomes: withReplayOutcomes(never), now: clock.now });
  }

  it('scores from the canned outcomes and does not reward a version that always leaves', async () => {
    const c = await trial(() => 'LEAVE');
    expect(c.scored).toHaveLength(REPLAYS.length);
    expect(c.scoreTo).toBeLessThan(c.scoreFrom);
    expect(c.proposal).toBeNull();
  });
  it('does not reward a version that never moves', async () => {
    const c = await trial(() => 'STAY');
    expect(c.scoreTo).toBeLessThan(c.scoreFrom);
  });
  it('hands live cases to the live source', async () => {
    const source = withReplayOutcomes(async () => quiet);
    const liveCase = { id: 'live:1', replay: false } as never;
    expect(await source(liveCase)).toBe(quiet);
    expect(await source({ id: 'replay:unknown', replay: true } as never)).toBeNull();
  });
});

describe('whose judgement is compared', () => {
  async function oneCase(live: Decision, candidateAnswer: Partial<VersionedDecision> & { word: Word }) {
    const log = new FakeLog();
    const clock = clockAt(START);
    const run = new GhostRun({ runId: 'rules', live: (await import('./fakes.js')).live.config, candidate, candidateBrain: new FakeBrain(candidate, () => candidateAnswer), log, now: clock.now, durationMs: 1000 });
    await run.observe(inputAt(START), live, 'screen');
    clock.advance(1000);
    return compareVersions({ run, outcomes: async () => drain, now: clock.now });
  }

  it('leaves out a case the live side settled by a plain rule', async () => {
    const c = await oneCase(liveDecision('LEAVE', { kind: 'price', decidedBy: { by: 'rule', rule: 'range' } }), { word: 'STAY' });
    expect(c.scored).toEqual([]);
    expect(c.leftOut[0]?.why).toMatch(/plain rule \(range\)/);
    expect(c.proposal).toBeNull();
  });

  it('counts a candidate that fell back to a rule as having given no answer', async () => {
    const c = await oneCase(liveDecision('STAY'), { word: 'LEAVE', decidedBy: { by: 'rule', rule: 'model-unavailable' } });
    expect(c.scored).toEqual(['live:1']);
    expect(c.scoreTo).toBe(-5); // not the 199 a LEAVE would have earned
    expect(c.unanswered).toEqual([{ id: 'live:1', why: 'it fell back to a plain rule (model-unavailable)' }]);
    expect(c.proposal).toBeNull();
  });
});
