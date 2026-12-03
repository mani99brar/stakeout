import { describe, expect, it } from 'vitest';
import { GHOST_RUN_MS, GhostRun, cleanDecision } from '../../src/heir/ghost.js';
import { replayInputs } from '../../src/heir/replays.js';
import { makeVersion, stampOf } from '../../src/heir/version.js';
import type { Brain, Decision, LogMessage } from '../../src/types.js';
import { FakeBrain, FakeLog, VENUE, candidate, clockAt, inputAt, live, liveDecision } from './fakes.js';

const START = '2026-12-04T00:00:00Z';

function setup(script: ConstructorParameters<typeof FakeBrain>[1] = () => ({ word: 'STAY' }), durationMs?: number) {
  const log = new FakeLog();
  const clock = clockAt(START);
  const brain = new FakeBrain(candidate, script);
  const run = new GhostRun({ runId: 'run-1', live: live.config, candidate, candidateBrain: brain, log, now: clock.now, durationMs });
  return { log, clock, brain, run };
}
const ghostCalls = (log: FakeLog): Extract<LogMessage, { type: 'ghost-call' }>[] =>
  log.all().filter((m): m is Extract<LogMessage, { type: 'ghost-call' }> => m.type === 'ghost-call');

describe('a ghost run', () => {
  it('lasts six hours unless told otherwise', () => {
    const { run, clock } = setup();
    expect(GHOST_RUN_MS).toBe(21_600_000);
    expect(run.endsAt.toISOString()).toBe('2026-12-04T06:00:00.000Z');
    clock.advance(GHOST_RUN_MS - 1);
    expect(run.isOver()).toBe(false);
    clock.advance(1);
    expect(run.isOver()).toBe(true);
  });

  it('gives the candidate the same input the live version had and publishes its answer as a ghost call', async () => {
    const { run, log, brain } = setup(() => ({ word: 'LEAVE', reason: 'a key was used to freeze the token' }));
    const input = inputAt('2026-12-04T00:05:00Z');
    const c = await run.observe(input, liveDecision('STAY'), 'screen');

    expect(brain.calls).toHaveLength(1);
    expect(brain.calls[0]?.how).toBe('screen');
    expect(brain.calls[0]?.input).toEqual(input);
    expect(c.id).toBe('live:1');
    expect(c.live?.word).toBe('STAY');
    expect(c.candidate?.word).toBe('LEAVE');

    const published = ghostCalls(log);
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      v: 1,
      type: 'ghost-call',
      runId: 'run-1',
      version: candidate.config,
      call: { seq: 1, venueId: VENUE, word: 'LEAVE', leashVersion: 3, decidedBy: { by: 'model', model: candidate.model, promptHash: candidate.config.promptHash } },
    });
    expect(published[0]?.call.drill).toBeUndefined();
    expect(c.refs.candidate?.sequenceNumber).toBe(1);
    // The case keeps the whole stamp; the call on the log has the shared shape, and the message's own
    // `version` field carries the thresholds fingerprint.
    expect(c.candidate?.decidedBy).toEqual({ by: 'model', ...candidate.config });
    expect(c.live?.decidedBy).toEqual({ by: 'model', ...live.config });
    expect(published[0]?.call.decidedBy).toEqual({ by: 'model', model: candidate.model, promptHash: candidate.config.promptHash });
    expect(published[0]?.version.thresholdsHash).toBe(candidate.config.thresholdsHash);
  });

  it('tells a candidate from a parent that differs in thresholds alone', async () => {
    // Same model, same prompt: only the full stamp can say whose answer it is.
    const sibling = makeVersion({ promptTemplate: live.promptTemplate, model: live.model, thresholds: { ...live.thresholds, unsureBand: 9 } });
    expect(sibling.config.promptHash).toBe(live.config.promptHash);
    const log = new FakeLog();
    const asParent = new GhostRun({ runId: 'run-t', live: live.config, candidate: sibling, candidateBrain: new FakeBrain(live, () => ({ word: 'STAY' })), log, now: clockAt(START).now });
    const wrong = await asParent.observe(inputAt(START), liveDecision('STAY'), 'review');
    expect(wrong.candidate).toBeNull();
    expect(wrong.candidateFault).toContain('not made by the version under trial');
    const asItself = new GhostRun({ runId: 'run-u', live: live.config, candidate: sibling, candidateBrain: new FakeBrain(sibling, () => ({ word: 'STAY' })), log, now: clockAt(START).now });
    expect((await asItself.observe(inputAt(START), liveDecision('STAY'), 'review')).candidate?.decidedBy).toEqual(stampOf(sibling.config));
  });

  it('does not count a live answer that does not name its version in full', async () => {
    const { run } = setup(() => ({ word: 'LEAVE' }));
    const cut = liveDecision('STAY', { decidedBy: { by: 'model', model: live.model, promptHash: live.config.promptHash } as never });
    const c = await run.observe(inputAt(START), cut, 'screen');
    expect(c.live).toBeNull();
    expect(c.liveFault).toContain('not made by the version under trial');
  });

  it('publishes nothing but ghost calls: never a call the action module could follow', async () => {
    const { run, log } = setup(() => ({ word: 'LEAVE' }));
    for (let i = 0; i < 5; i++) await run.observe(inputAt(START), liveDecision('STAY'), i % 2 ? 'review' : 'screen');
    await run.replay(replayInputs('policy text'), new FakeBrain(live, () => ({ word: 'STAY' })));
    const types = new Set(log.all().map((m) => m.type));
    expect([...types]).toEqual(['ghost-call']);
    expect(ghostCalls(log).map((m) => m.call.seq)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
  });

  it('holds no way to act: its only doors are a Brain and a log', () => {
    const { run } = setup();
    const reach = Object.values(run as unknown as Record<string, unknown>).filter((v) => v !== null && typeof v === 'object');
    for (const thing of reach) {
      expect(thing).not.toHaveProperty('execute');
      expect(thing).not.toHaveProperty('evm');
      expect(thing).not.toHaveProperty('native');
    }
  });

  it('cannot change the input the caller goes on to use', async () => {
    const meddling: Brain = {
      async screen(input) {
        input.leash.maxTotalUsd = 9e9;
        input.positions.length = 0;
        return { venueId: VENUE, word: 'STAY', reason: 'r', kind: 'security', evidence: [], decidedBy: stampOf(candidate.config) };
      },
      async review() {
        throw new Error('unused');
      },
    };
    const log = new FakeLog();
    const run = new GhostRun({ runId: 'run-2', live: live.config, candidate, candidateBrain: meddling, log, now: clockAt(START).now });
    const input = inputAt(START);
    const c = await run.observe(input, liveDecision('STAY'), 'screen');
    expect(input.leash.maxTotalUsd).toBe(500);
    expect(input.positions).toHaveLength(1);
    expect(c.input.leash.maxTotalUsd).toBe(500);
  });

  it('follows a quick check that asks for a closer look with a deep review', async () => {
    const { run, brain, log } = setup((_input, how) => (how === 'screen' ? { word: 'STAY', needsDeepReview: true } : { word: 'PARTIAL', fractionBps: 5000 }));
    const c = await run.observe(inputAt(START), liveDecision('STAY'), 'screen');
    expect(brain.calls.map((x) => x.how)).toEqual(['screen', 'review']);
    expect(c.candidate).toMatchObject({ word: 'PARTIAL', fractionBps: 5000 });
    expect(ghostCalls(log)).toHaveLength(1);
    expect(ghostCalls(log)[0]?.call.fractionBps).toBe(5000);
  });

  it('counts an answer it cannot use against the candidate and publishes nothing for it', async () => {
    const bad: Record<string, Partial<Decision> | { word: string }> = {
      'not one of the four words': { word: 'SELL' },
      'not in its input': { word: 'LEAVE', venueId: 'hedera:somewhere-else' },
      'only PARTIAL carries a fraction': { word: 'LEAVE', fractionBps: 5000 },
      'whole number of basis points': { word: 'PARTIAL', fractionBps: 20_000 },
      'not made by the version under trial': { word: 'STAY', decidedBy: stampOf(live.config) },
      'kind is not': { word: 'STAY', kind: 'vibes' as never },
    };
    for (const [why, answer] of Object.entries(bad)) {
      const { run, log } = setup(() => answer as never);
      const c = await run.observe(inputAt(START), liveDecision('STAY'), 'review');
      expect(c.candidate, why).toBeNull();
      expect(c.candidateFault, why).toContain(why);
      expect(log.all()).toHaveLength(0);
    }
    const { run } = setup(() => {
      throw new Error('model unavailable');
    });
    const c = await run.observe(inputAt(START), liveDecision('STAY'), 'screen');
    expect(c.candidateFault).toMatch(/no answer: model unavailable/);
  });

  it('strips anything a Brain adds beyond a decision before it reaches the log', async () => {
    const { run, log } = setup(() => ({ word: 'LEAVE', destination: '0.0.666', amount: 5n }) as never);
    await run.observe(inputAt(START), liveDecision('STAY'), 'screen');
    const call = ghostCalls(log)[0]?.call as unknown as Record<string, unknown>;
    expect(call.destination).toBeUndefined();
    expect(call.amount).toBeUndefined();
    expect(Object.keys(call).sort()).toEqual(['at', 'decidedBy', 'evidence', 'kind', 'leashVersion', 'policyHash', 'reason', 'seq', 'venueId', 'word']);
  });

  it('marks a case whose answer did not reach the log and reuses the sequence number', async () => {
    const { run, log } = setup(() => ({ word: 'LEAVE' }));
    log.failNext = 1;
    const lost = await run.observe(inputAt(START), liveDecision('STAY'), 'screen');
    expect(lost.unpublished).toMatch(/did not reach the log/);
    expect(lost.refs.candidate).toBeUndefined();
    const next = await run.observe(inputAt(START), liveDecision('STAY'), 'screen');
    expect(next.unpublished).toBeUndefined();
    expect(ghostCalls(log).map((m) => m.call.seq)).toEqual([1]);
  });

  it('shows the candidate what the live version saw, even if the caller changes it before its turn comes', async () => {
    const { run, brain } = setup(() => ({ word: 'STAY' }));
    const input = inputAt('2026-12-04T00:05:00Z');
    const answer = liveDecision('STAY');
    const waiting = run.observe(input, answer, 'screen');
    // The caller moves on at once: a fresh price arrives and it reuses its objects.
    const venue = input.venues[0];
    if (venue) venue.priceUsd.HBAR = 0.01;
    input.signals.push({ id: 'late', at: '2026-12-04T00:06:00Z', watcher: 'test', severity: 'alarm', summary: 'arrived after the live answer', evidence: [] });
    answer.word = 'LEAVE';
    const c = await waiting;
    expect(brain.calls[0]?.input.venues[0]?.priceUsd.HBAR).toBe(0.07);
    expect(brain.calls[0]?.input.signals).toEqual([]);
    expect(c.input.venues[0]?.priceUsd.HBAR).toBe(0.07);
    expect(c.inputHash).toBe((await run.observe(inputAt('2026-12-04T00:05:00Z'), liveDecision('STAY'), 'screen')).inputHash);
    expect(c.live?.word).toBe('STAY');
  });

  it('keeps cases in order when they arrive on top of each other', async () => {
    const { run, log } = setup(() => ({ word: 'STAY' }));
    const cases = await Promise.all([1, 2, 3, 4].map((n) => run.observe(inputAt(`2026-12-04T00:0${n}:00Z`), liveDecision('STAY'), 'screen')));
    expect(cases.map((c) => c.id)).toEqual(['live:1', 'live:2', 'live:3', 'live:4']);
    expect(ghostCalls(log).map((m) => m.call.seq)).toEqual([1, 2, 3, 4]);
  });

  it('takes no case before it starts or after it ends', async () => {
    const { run, clock, brain } = setup(undefined, 60_000);
    clock.advance(60_000);
    await expect(run.observe(inputAt(START), liveDecision('STAY'), 'screen')).rejects.toThrow(/is over/);
    await expect(run.replay(replayInputs('p'), new FakeBrain(live, () => ({ word: 'STAY' })))).rejects.toThrow(/is over/);
    expect(brain.calls).toHaveLength(0);
    const late = new GhostRun({ runId: 'r', live: live.config, candidate, candidateBrain: brain, log: new FakeLog(), now: clockAt(START).now, startsAt: new Date('2026-12-05T00:00:00Z') });
    await expect(late.observe(inputAt(START), liveDecision('STAY'), 'screen')).rejects.toThrow(/has not started/);
  });

  it('refuses to try a version against itself', () => {
    expect(() => new GhostRun({ runId: 'r', live: live.config, candidate: live, candidateBrain: new FakeBrain(live, () => ({ word: 'STAY' })), log: new FakeLog() })).toThrow(/nothing to try/);
  });

  it('ends early only on a public bypass from the owner for this run', async () => {
    const { run, log } = setup();
    const bypass = (runId: string): LogMessage => ({ v: 1, type: 'bypass', target: 'ghost-run', proposalId: runId, note: 'demo', at: START });
    await log.publishAs('0.0.4444', bypass('run-1')); // a stranger
    await log.publishAs('0.0.2002', bypass('some-other-run'));
    await log.publishAs('0.0.2002', { v: 1, type: 'bypass', target: 'challenge-period', proposalId: 'run-1', note: 'x', at: START });
    expect(await run.endEarlyOnBypass('0.0.2002')).toBeNull();
    expect(run.isOver()).toBe(false);
    const ref = await log.publishAs('0.0.2002', bypass('run-1'));
    expect(await run.endEarlyOnBypass('0.0.2002')).toEqual(ref);
    expect(run.isOver()).toBe(true);
    await expect(run.observe(inputAt(START), liveDecision('STAY'), 'screen')).rejects.toThrow(/is over/);
  });

  it('survives a restart through its snapshot, amounts and all', async () => {
    const { run, log, clock, brain } = setup(() => ({ word: 'LEAVE' }));
    await run.observe(inputAt(START), liveDecision('STAY'), 'screen');
    const again = GhostRun.resume(run.snapshot(), { candidate, candidateBrain: brain, log, now: clock.now });
    expect(again.cases()).toEqual(run.cases());
    expect(again.cases()[0]?.input.positions[0]?.holdings[0]?.amount).toBe(250_000_000n);
    expect(again.endsAt).toEqual(run.endsAt);
    const next = await again.observe(inputAt(START), liveDecision('STAY'), 'screen');
    expect(next.id).toBe('live:2');
    expect(ghostCalls(log).map((m) => m.call.seq)).toEqual([1, 2]);
    expect(() => GhostRun.resume(run.snapshot(), { candidate: live, candidateBrain: brain, log })).toThrow(/different candidate/);
  });
});

describe('replays inside a ghost run', () => {
  it('asks both versions and logs both answers as drills, each under its own version', async () => {
    const { run, log, brain } = setup(() => ({ word: 'LEAVE' }));
    const liveBrain = new FakeBrain(live, () => ({ word: 'STAY' }));
    const replays = replayInputs('the policy in force');
    const cases = await run.replay(replays, liveBrain);

    expect(cases).toHaveLength(replays.length);
    expect(liveBrain.calls).toHaveLength(replays.length);
    expect(brain.calls).toHaveLength(replays.length);
    const published = ghostCalls(log);
    expect(published).toHaveLength(replays.length * 2);
    for (const m of published) {
      expect(m.call.drill).toBe(true);
      expect(m.call.reason).toMatch(/^\[replay:[a-z0-9-]+\] /);
    }
    expect(published.filter((m) => m.version.promptHash === live.config.promptHash)).toHaveLength(replays.length);
    expect(published.filter((m) => m.version.promptHash === candidate.config.promptHash)).toHaveLength(replays.length);
    for (const c of cases) {
      expect(c.replay).toBe(true);
      expect(c.live?.word).toBe('STAY');
      expect(c.candidate?.word).toBe('LEAVE');
      expect(liveBrain.calls.find((x) => x.input.now === c.input.now)?.input).toEqual(c.input);
    }
  });

  it('counts each replay once per run', async () => {
    const { run, log } = setup(() => ({ word: 'STAY' }));
    const liveBrain = new FakeBrain(live, () => ({ word: 'STAY' }));
    await run.replay(replayInputs('p'), liveBrain);
    const before = log.all().length;
    expect(await run.replay(replayInputs('p'), liveBrain)).toEqual([]);
    expect(log.all().length).toBe(before);
  });
});

describe('cleaning a decision', () => {
  it('accepts a rule fallback and keeps its label', () => {
    const r = cleanDecision({ venueId: VENUE, word: 'STAY', reason: 'model down', kind: 'security', evidence: [], decidedBy: { by: 'rule', rule: 'model-unavailable' } }, inputAt(START), candidate.config);
    expect('decision' in r && r.decision.decidedBy).toEqual({ by: 'rule', rule: 'model-unavailable' });
  });
  it('refuses evidence that is not evidence', () => {
    const r = cleanDecision({ venueId: VENUE, word: 'STAY', reason: 'r', kind: 'security', evidence: [{ what: 'x' }], decidedBy: { by: 'rule', rule: 'range' } }, inputAt(START), candidate.config);
    expect('problems' in r && r.problems.join()).toMatch(/evidence item is malformed/);
  });
});
