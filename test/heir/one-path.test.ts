// One version of the judgement, one path: the live agent and a ghost run both get their Brain from
// `brainFromVersion`, and the active version comes from one loader. These tests join the parts that the
// other files test apart: the store, the loader, the brain, the ghost run, the cycle and the log's schema.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { brainFromVersion } from '../../src/brain/claude-brain.js';
import { renderPrompt } from '../../src/brain/prompt.js';
import type { RunRequest } from '../../src/brain/runner.js';
import { loadActiveJudgement } from '../../src/heir/active.js';
import { HeirCycle } from '../../src/heir/cycle.js';
import { GENESIS } from '../../src/heir/genesis.js';
import { GhostRun } from '../../src/heir/ghost.js';
import { REPLAYS } from '../../src/heir/replays.js';
import { BrainStore } from '../../src/heir/store.js';
import { type BrainVersion, sharedDecidedBy, stampOf } from '../../src/heir/version.js';
import { LogMessageSchema } from '../../src/log/schema.js';
import { gradeFor, weightedScore } from '../../src/profile/thresholds.js';
import type { LogMessage } from '../../src/types.js';
import { answer, fakeRunner, stream } from '../brain/fixtures.js';
import { FakeLog, VENUE, candidate, clockAt, inputAt, live } from './fakes.js';

const START = '2026-12-04T00:00:00Z';
const META = { createdAt: START, writtenBy: 'the agent' as const, note: 'test' };
const PARENT_ENV = { PATH: '/usr/bin:/bin', HOME: '/home/someone', CLAUDE_CODE_OAUTH_TOKEN: 'token-for-the-child' };

/** A stand-in CLI that answers as whichever model it is asked for, with the given word. */
function cli(word: 'STAY' | 'LEAVE' = 'STAY') {
  return fakeRunner([
    (req: RunRequest) => {
      const model = req.args[req.args.indexOf('--model') + 1]!;
      const venueId = (JSON.parse(req.args[req.args.indexOf('--json-schema') + 1]!) as { properties: { venues: { items: { properties: { venueId: { enum: string[] } } } } } }).properties.venues.items.properties.venueId.enum[0]!;
      return { stdout: stream({ model, structured: answer({ venueId, word, evidence: [] }) }) };
    },
  ]);
}
/** A prompt with its per-call fence code taken out, so two renderings can be compared. */
const unfenced = (stdin: string): string => stdin.replaceAll(/<<<DATA ([0-9a-f]{24})>>>/.exec(stdin)![1]!, 'FENCE');
const ghostCalls = (log: FakeLog): Extract<LogMessage, { type: 'ghost-call' }>[] =>
  log.all().filter((m): m is Extract<LogMessage, { type: 'ghost-call' }> => m.type === 'ghost-call');

describe('one path from a version to an answer', () => {
  it('a ghost run asks the candidate with exactly the launch and the prompt the live brain would use for that version', async () => {
    const asGhost = cli('LEAVE');
    const asLive = cli('LEAVE');
    const options = { parentEnv: PARENT_ENV };
    const log = new FakeLog();
    const run = new GhostRun({
      runId: 'run-1',
      live: live.config,
      candidate,
      candidateBrain: brainFromVersion(candidate, { ...options, runner: asGhost.runner }),
      log,
      now: clockAt(START).now,
    });
    const input = inputAt('2026-12-04T00:05:00Z');
    const liveAnswer = await brainFromVersion(live, { ...options, runner: cli().runner }).screen(input);
    const trial = await run.observe(input, liveAnswer, 'screen');

    // The same version, seated as the live brain, on the same input.
    const seated = await brainFromVersion(candidate, { ...options, runner: asLive.runner }).screen(input);

    const ghostReq = asGhost.recorded.requests[0]!;
    const liveReq = asLive.recorded.requests[0]!;
    expect(ghostReq.bin).toBe(liveReq.bin);
    expect(ghostReq.args).toEqual(liveReq.args); // flags, model, effort and the answer schema
    expect(Object.keys(ghostReq.env).sort()).toEqual(Object.keys(liveReq.env).sort());
    expect(unfenced(ghostReq.stdin)).toBe(unfenced(liveReq.stdin));
    expect(unfenced(ghostReq.stdin)).toBe(renderPrompt(candidate, 'screen', input, 'FENCE').text);
    expect(ghostReq.stdin).toContain('lean out, and say which record you lean on.'); // the candidate's own wording
    expect(ghostReq.stdin).toContain('"reenterAfterHours": 36'); // and its own thresholds

    // Both answers name their version in full, and the trial kept them.
    expect(trial.live?.decidedBy).toEqual(stampOf(live.config));
    expect(trial.candidate).toMatchObject({ word: 'LEAVE', decidedBy: stampOf(candidate.config) });
    expect(seated.decidedBy).toEqual(stampOf(candidate.config));
  });

  it('publishes a ghost call the public log accepts: the call in the shared shape, the version with all three fingerprints', async () => {
    const log = new FakeLog();
    const run = new GhostRun({ runId: 'run-2', live: live.config, candidate, candidateBrain: brainFromVersion(candidate, { parentEnv: PARENT_ENV, runner: cli('LEAVE').runner }), log, now: clockAt(START).now });
    const input = inputAt(START);
    await run.observe(input, await brainFromVersion(live, { parentEnv: PARENT_ENV, runner: cli().runner }).review(input), 'review');
    const [msg] = ghostCalls(log);
    expect(LogMessageSchema.safeParse(msg).success).toBe(true);
    expect(msg!.version).toEqual(candidate.config);
    expect(msg!.call.decidedBy).toEqual(sharedDecidedBy(stampOf(candidate.config)));
    // The shared type carries the thresholds fingerprint too, so a call with the full stamp is accepted as well.
    const full = { ...msg!, call: { ...msg!.call, decidedBy: stampOf(candidate.config) } };
    expect(LogMessageSchema.safeParse(full).success).toBe(true);
  });
});

describe('the store, the loader, the brain and a whole cycle', () => {
  let root: string;
  let store: BrainStore;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'one-path-'));
    store = new BrainStore(join(root, 'brains'));
    store.putFirst(GENESIS, { ...META, writtenBy: 'the owner' });
    store.activate(live.hash);
    store.putCandidate(live.hash, { promptTemplate: candidate.promptTemplate, thresholds: candidate.thresholds, model: candidate.model }, META);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('the loader returns the active version and the thresholds the grading must use, and follows a handover', () => {
    const before = loadActiveJudgement(store.root);
    expect(before.version.hash).toBe(live.hash);
    expect(before.thresholds).toEqual(live.thresholds);
    store.handOver(live.hash, candidate.hash);
    const after = loadActiveJudgement(store.root);
    expect(after.version.hash).toBe(candidate.hash);
    expect(after.thresholds.reenterAfterHours).toBe(36);
    // The grading takes these numbers as they are.
    const scores = { security: 80, price: 70, profit: 60, sentiment: 50 };
    expect(gradeFor(weightedScore(scores, after.thresholds), after.thresholds)).toBe('B');
  });

  it('the loader refuses a store with no pointer, a version that does not hash to its folder, and a model no version may use', () => {
    expect(() => loadActiveJudgement(join(root, 'nowhere'))).toThrow(/no active version/);
    expect(() => loadActiveJudgement(store.root, { allowedModels: ['some-other-model'] })).toThrow(/the model must be one of/);
    rmSync(join(store.root, live.hash, 'model.txt'));
    expect(() => loadActiveJudgement(store.root)).toThrow(/must hold exactly/);
  });

  it('a cycle whose brains all come from brainFromVersion asks each version with its own words, numbers and model', async () => {
    const seen: { version: string; stdin: string; model: string }[] = [];
    const brainFor = (v: BrainVersion) =>
      brainFromVersion(v, {
        parentEnv: PARENT_ENV,
        runner: fakeRunner([
          (req: RunRequest) => {
            const model = req.args[req.args.indexOf('--model') + 1]!;
            seen.push({ version: v.hash, stdin: req.stdin, model });
            const venueId = (JSON.parse(req.args[req.args.indexOf('--json-schema') + 1]!) as { properties: { venues: { items: { properties: { venueId: { enum: string[] } } } } } }).properties.venues.items.properties.venueId.enum[0]!;
            return { stdout: stream({ model, structured: answer({ venueId, word: 'STAY', evidence: [] }) }) };
          },
        ]).runner,
      });
    const log = new FakeLog();
    const clock = clockAt(START);
    const cycle = new HeirCycle({ store, log, brainFor, outcomes: async () => null, stateOf: async () => 'waiting', stateFile: join(root, 'cycle.json'), now: clock.now });
    const { version } = loadActiveJudgement(store.root);
    const liveBrain = brainFor(version);

    await cycle.begin(candidate.hash, { replayPolicy: 'Leave when a record shows the money can be taken.' });
    const input = inputAt('2026-12-04T00:10:00Z');
    const trial = await cycle.saw(input, await liveBrain.screen(input), 'screen');

    expect(trial?.live?.decidedBy).toEqual(stampOf(live.config));
    expect(trial?.candidate?.decidedBy).toEqual(stampOf(candidate.config));
    expect(trial?.liveFault).toBeUndefined();
    expect(trial?.candidateFault).toBeUndefined();
    // Every replay was put to both versions, then the live input to both.
    const byLive = seen.filter((s) => s.version === live.hash);
    const byCandidate = seen.filter((s) => s.version === candidate.hash);
    expect(byLive).toHaveLength(REPLAYS.length + 1);
    expect(byCandidate).toHaveLength(REPLAYS.length + 1);
    for (const s of byLive) expect(s.stdin).toContain('"reenterAfterHours": 6');
    for (const s of byCandidate) {
      expect(s.stdin).toContain('"reenterAfterHours": 36');
      expect(s.stdin).toContain('lean out, and say which record you lean on.');
      expect(s.model).toBe(candidate.model);
    }
    for (const m of ghostCalls(log)) expect(LogMessageSchema.safeParse(m).success, JSON.stringify(m.call.venueId)).toBe(true);
    expect(ghostCalls(log)).toHaveLength(REPLAYS.length * 2 + 1);
    expect(VENUE).toBe(input.leash.allowedVenues[0]);
  });
});
