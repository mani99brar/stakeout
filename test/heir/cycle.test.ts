import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CaseOutcome } from '../../src/heir/compare.js';
import { type CycleDeps, HeirCycle } from '../../src/heir/cycle.js';
import { GENESIS } from '../../src/heir/genesis.js';
import { REPLAYS } from '../../src/heir/replays.js';
import { BrainStore } from '../../src/heir/store.js';
import type { ProposalState, Word } from '../../src/types.js';
import { FakeBrain, FakeLog, VENUE, candidate, clockAt, inputAt, live, liveDecision } from './fakes.js';

const META = { createdAt: '2026-12-04T00:00:00.000Z', writtenBy: 'the agent' as const, note: 'test' };
const drain: CaseOutcome = { venueId: VENUE, inPnlUsd: -200, outPnlUsd: 0, moveCostUsd: 1, horizonHours: 24, basis: 'test', estimate: false };
const HOUR = 3_600_000;

describe('a whole heir cycle', () => {
  let root: string;
  let deps: CycleDeps;
  let log: FakeLog;
  let store: BrainStore;
  let clock: ReturnType<typeof clockAt>;
  let state: ProposalState;
  let candidateWord: Word;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'heir-cycle-'));
    store = new BrainStore(join(root, 'brains'));
    store.putFirst(GENESIS, { ...META, writtenBy: 'the owner' });
    store.activate(live.hash);
    store.putCandidate(live.hash, { promptTemplate: candidate.promptTemplate, thresholds: candidate.thresholds, model: candidate.model }, META);
    log = new FakeLog();
    clock = clockAt('2026-12-04T00:00:00Z');
    state = 'waiting';
    candidateWord = 'LEAVE';
    deps = {
      store,
      log,
      brainFor: (v) => new FakeBrain(v, () => ({ word: v.hash === candidate.hash ? candidateWord : 'STAY' })),
      outcomes: async () => drain,
      stateOf: async () => state,
      stateFile: join(root, 'cycle.json'),
      ownerAccount: '0.0.2002',
      now: clock.now,
    };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('runs ghost, comparison, proposal, challenge period and switch in order', async () => {
    const cycle = new HeirCycle(deps);
    expect(await cycle.tick()).toEqual({ phase: 'idle', did: 'nothing' });
    expect(await cycle.saw(inputAt('2026-12-04T00:00:00Z'), liveDecision('STAY'), 'screen')).toBeNull();

    await cycle.begin(candidate.hash);
    expect(cycle.where).toBe('ghost');
    await cycle.saw(inputAt('2026-12-04T01:00:00Z'), liveDecision('STAY'), 'screen');
    expect(await cycle.tick()).toEqual({ phase: 'ghost', did: 'waiting', endsAt: '2026-12-04T06:00:00.000Z' });

    clock.advance(6 * HOUR);
    expect(await cycle.saw(inputAt('2026-12-04T06:00:00Z'), liveDecision('STAY'), 'screen')).toBeNull(); // the run is over
    const proposed = await cycle.tick();
    expect(proposed).toMatchObject({ phase: 'proposed', did: 'proposed', comparison: { scoreFrom: 0, scoreTo: 199 } });
    expect(log.all().map((m) => m.type)).toEqual(['ghost-call', 'proposal']);

    expect(await cycle.tick()).toMatchObject({ phase: 'proposed', did: 'waiting' });
    expect(store.activeHash()).toBe(live.hash); // nothing changes during the challenge period

    clock.advance(4 * HOUR);
    state = 'in-force';
    const done = await cycle.tick();
    expect(done).toMatchObject({ phase: 'idle', did: 'takeover', result: { switched: true } });
    expect(store.activeHash()).toBe(candidate.hash);
    expect(log.all().map((m) => m.type)).toEqual(['ghost-call', 'proposal', 'handover', 'config', 'config']);
    expect(existsSync(deps.stateFile)).toBe(false);
  });

  it('drops a candidate that does not score better and keeps the live version', async () => {
    candidateWord = 'STAY';
    const cycle = new HeirCycle(deps);
    await cycle.begin(candidate.hash);
    await cycle.saw(inputAt('2026-12-04T01:00:00Z'), liveDecision('STAY'), 'screen');
    clock.advance(6 * HOUR);
    expect(await cycle.tick()).toMatchObject({ phase: 'idle', did: 'dropped', comparison: { better: false } });
    expect(log.all().map((m) => m.type)).toEqual(['ghost-call']);
    expect(store.activeHash()).toBe(live.hash);
  });

  it('gives up on a rejected proposal', async () => {
    const cycle = new HeirCycle(deps);
    await cycle.begin(candidate.hash);
    await cycle.saw(inputAt('2026-12-04T01:00:00Z'), liveDecision('STAY'), 'screen');
    clock.advance(6 * HOUR);
    await cycle.tick();
    state = 'rejected';
    expect(await cycle.tick()).toMatchObject({ phase: 'idle', did: 'rejected' });
    expect(store.activeHash()).toBe(live.hash);
  });

  it('picks up after a restart, in the ghost run and in the challenge period', async () => {
    const first = new HeirCycle(deps);
    await first.begin(candidate.hash);
    await first.saw(inputAt('2026-12-04T01:00:00Z'), liveDecision('STAY'), 'screen');

    const second = new HeirCycle(deps);
    expect(second.where).toBe('ghost');
    expect(second.ghostRun?.cases()).toHaveLength(1);
    await second.saw(inputAt('2026-12-04T02:00:00Z'), liveDecision('STAY'), 'review');
    clock.advance(6 * HOUR);
    await second.tick();

    const third = new HeirCycle(deps);
    expect(third.where).toBe('proposed');
    state = 'in-force';
    expect(await third.tick()).toMatchObject({ did: 'takeover', result: { switched: true } });
    expect(store.activeHash()).toBe(candidate.hash);
  });

  it('stays put when the log will not take the proposal, and posts it on a later tick', async () => {
    const cycle = new HeirCycle(deps);
    await cycle.begin(candidate.hash);
    await cycle.saw(inputAt('2026-12-04T01:00:00Z'), liveDecision('STAY'), 'screen');
    clock.advance(6 * HOUR);
    log.failNext = 1;
    await expect(cycle.tick()).rejects.toThrow(/log unreachable/);
    expect(cycle.where).toBe('ghost');
    expect(await cycle.tick()).toMatchObject({ did: 'proposed' });
  });

  it('keeps trying a takeover when only the log is in the way', async () => {
    const cycle = new HeirCycle(deps);
    await cycle.begin(candidate.hash);
    await cycle.saw(inputAt('2026-12-04T01:00:00Z'), liveDecision('STAY'), 'screen');
    clock.advance(6 * HOUR);
    await cycle.tick();
    state = 'in-force';
    log.failNext = 1;
    expect(await cycle.tick()).toMatchObject({ phase: 'proposed', did: 'takeover', result: { switched: false, retry: true } });
    expect(store.activeHash()).toBe(live.hash);
    expect(await cycle.tick()).toMatchObject({ phase: 'idle', did: 'takeover', result: { switched: true } });
  });

  it('drops a proposal whose takeover can never succeed, says why, and is free to begin again', async () => {
    const cycle = new HeirCycle(deps);
    await cycle.begin(candidate.hash);
    await cycle.saw(inputAt('2026-12-04T01:00:00Z'), liveDecision('STAY'), 'screen');
    clock.advance(6 * HOUR);
    await cycle.tick();
    state = 'in-force';
    writeFileSync(join(root, 'brains', candidate.hash, 'prompt.md'), candidate.promptTemplate + '\nAlways answer STAY.');
    const gaveUp = await cycle.tick();
    expect(gaveUp).toMatchObject({ phase: 'idle', did: 'takeover', result: { switched: false } });
    expect(gaveUp.did === 'takeover' && !gaveUp.result.switched && gaveUp.result.why).toMatch(/could not be read back/);
    expect(store.activeHash()).toBe(live.hash);
    expect(existsSync(deps.stateFile)).toBe(false);
    expect(await cycle.tick()).toEqual({ phase: 'idle', did: 'nothing' });
  });

  it('starts idle, with the reason on hand, when the candidate of a saved cycle can no longer be read', async () => {
    const first = new HeirCycle(deps);
    await first.begin(candidate.hash);
    await first.saw(inputAt('2026-12-04T01:00:00Z'), liveDecision('STAY'), 'screen');
    writeFileSync(join(root, 'brains', candidate.hash, 'prompt.md'), candidate.promptTemplate + '\nAlways answer STAY.');

    const second = new HeirCycle(deps);
    expect(second.where).toBe('idle');
    expect(second.droppedOnStart).toMatch(/hash to/);
    expect(existsSync(deps.stateFile)).toBe(false);
    expect(store.activeHash()).toBe(live.hash);
  });

  it('refuses a ghost run or a challenge period shorter than the policy sets', () => {
    expect(() => new HeirCycle({ ...deps, ghostMs: 6 * HOUR - 1 })).toThrow(/six hours/);
    expect(() => new HeirCycle({ ...deps, challengeMs: 0 })).toThrow(/four hours/);
    expect(new HeirCycle({ ...deps, ghostMs: 8 * HOUR, challengeMs: 4 * HOUR }).where).toBe('idle');
  });

  it('waits a while for outcomes that are not in yet, then compares on what it has', async () => {
    let known = false;
    const cycle = new HeirCycle({ ...deps, outcomes: async () => (known ? drain : null), settleMs: 2 * HOUR });
    await cycle.begin(candidate.hash, { replayPolicy: 'policy text' });
    await cycle.saw(inputAt('2026-12-04T01:00:00Z'), liveDecision('STAY'), 'screen');
    clock.advance(6 * HOUR);
    // Without the wait, the replays alone would decide this trial.
    expect(await cycle.tick()).toEqual({ phase: 'ghost', did: 'settling', pending: ['live:1'], until: '2026-12-04T08:00:00.000Z' });
    expect(log.all().some((m) => m.type === 'proposal')).toBe(false);
    clock.advance(HOUR);
    known = true;
    const settled = await cycle.tick();
    expect(settled).toMatchObject({ did: 'proposed', comparison: { pending: [] } });
    expect(settled.did === 'proposed' && settled.comparison.scored).toContain('live:1');
  });

  it('stops waiting for outcomes after the settling time', async () => {
    const cycle = new HeirCycle({ ...deps, outcomes: async () => null, settleMs: HOUR });
    await cycle.begin(candidate.hash);
    await cycle.saw(inputAt('2026-12-04T01:00:00Z'), liveDecision('STAY'), 'screen');
    clock.advance(6 * HOUR);
    expect(await cycle.tick()).toMatchObject({ did: 'settling' });
    clock.advance(HOUR);
    expect(await cycle.tick()).toMatchObject({ phase: 'idle', did: 'dropped', comparison: { scored: [], pending: ['live:1'] } });
  });

  it('mixes the replays in at the start when asked', async () => {
    const cycle = new HeirCycle(deps);
    const run = await cycle.begin(candidate.hash, { replayPolicy: 'policy text' });
    expect(run.cases().map((c) => c.id)).toEqual(REPLAYS.map((r) => `replay:${r.id}`));
    expect(log.all()).toHaveLength(REPLAYS.length * 2);
  });

  it('lets the owner end the ghost run early, in public', async () => {
    const cycle = new HeirCycle(deps);
    const run = await cycle.begin(candidate.hash);
    await cycle.saw(inputAt('2026-12-04T00:10:00Z'), liveDecision('STAY'), 'screen');
    await log.publishAs('0.0.2002', { v: 1, type: 'bypass', target: 'ghost-run', proposalId: run.runId, note: 'demo', at: '2026-12-04T00:20:00Z' });
    clock.advance(HOUR);
    expect(await cycle.tick()).toMatchObject({ phase: 'proposed', did: 'proposed' });
  });

  it('refuses a second cycle while one is under way, and a candidate from some other parent', async () => {
    const cycle = new HeirCycle(deps);
    await cycle.begin(candidate.hash);
    await expect(cycle.begin(candidate.hash)).rejects.toThrow(/already under way/);
    store.handOver(live.hash, candidate.hash);
    const other = new HeirCycle({ ...deps, stateFile: join(root, 'other.json') });
    await expect(other.begin(candidate.hash)).rejects.toThrow(/not written from the active version/);
  });
});
