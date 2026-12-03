import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../../src/heir/canon.js';
import { GENESIS } from '../../src/heir/genesis.js';
import { BrainStore } from '../../src/heir/store.js';
import { takeOver } from '../../src/heir/takeover.js';
import { makeVersion } from '../../src/heir/version.js';
import type { Handover, Proposal, ProposalState } from '../../src/types.js';
import { FakeLog, candidate, live } from './fakes.js';

const META = { createdAt: '2026-12-04T00:00:00.000Z', writtenBy: 'the agent' as const, note: 'test' };
const parts = { promptTemplate: candidate.promptTemplate, thresholds: candidate.thresholds, model: candidate.model };

function proposalFor(from = live.config, to = candidate.config, id = 'heir:run-1'): Proposal {
  const handover: Handover = { at: '2026-12-04T06:00:00.000Z', from, to, proposedBy: 'the agent', trial: { casesHash: 'c'.repeat(64), scoreFrom: 1, scoreTo: 2 }, approvedBy: 'owner' };
  return { id, kind: 'heir', at: handover.at, challengeEndsAt: '2026-12-04T10:00:00.000Z', body: { kind: 'heir', handover } };
}
const stateIs = (s: ProposalState) => async (): Promise<ProposalState> => s;

describe('the takeover', () => {
  let root: string;
  let store: BrainStore;
  let log: FakeLog;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'heir-takeover-'));
    store = new BrainStore(root);
    store.putFirst(GENESIS, { ...META, writtenBy: 'the owner' });
    store.activate(live.hash);
    store.putCandidate(live.hash, parts, META);
    log = new FakeLog();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('does nothing while the proposal is waiting, challenged or rejected', async () => {
    for (const state of ['waiting', 'challenged', 'rejected'] as const) {
      const r = await takeOver({ proposal: proposalFor(), stateOf: stateIs(state), store, log });
      expect(r).toEqual({ switched: false, why: `the proposal is ${state}, not in force` });
    }
    expect(store.activeHash()).toBe(live.hash);
    expect(log.all()).toHaveLength(0);
  });

  it('asks about the state of this proposal, by id', async () => {
    const asked: string[] = [];
    await takeOver({ proposal: proposalFor(), store, log, stateOf: async (id) => (asked.push(id), 'waiting') });
    expect(asked).toEqual(['heir:run-1']);
  });

  it('says it on the log, then switches, once the proposal is in force', async () => {
    const proposal = proposalFor();
    const r = await takeOver({ proposal, stateOf: stateIs('in-force'), store, log, now: () => new Date('2026-12-04T10:00:01Z') });
    expect(r.switched).toBe(true);
    expect(store.active().hash).toBe(candidate.hash);
    expect(log.all()).toEqual([
      { v: 1, type: 'handover', handover: proposal.body.kind === 'heir' ? proposal.body.handover : null },
      { v: 1, type: 'config', what: 'prompt', hash: candidate.config.promptHash, at: '2026-12-04T10:00:01.000Z' },
      { v: 1, type: 'config', what: 'thresholds', hash: candidate.config.thresholdsHash, at: '2026-12-04T10:00:01.000Z' },
    ]);
    if (r.switched) expect(Object.keys(r.refs)).toEqual(['handover', 'config:prompt', 'config:thresholds']);
  });

  it('publishes a config message for the model when the model changes', async () => {
    const other = makeVersion({ ...GENESIS, model: 'claude-fable-5-2' });
    store.putCandidate(live.hash, { ...GENESIS, model: 'claude-fable-5-2' }, META);
    await takeOver({ proposal: proposalFor(live.config, other.config, 'heir:run-2'), stateOf: stateIs('in-force'), store, log });
    expect(log.all().map((m) => (m.type === 'config' ? [m.what, m.hash] : m.type))).toEqual(['handover', ['model', sha256Hex('claude-fable-5-2')]]);
    expect(store.active().model).toBe('claude-fable-5-2');
  });

  it('switches nothing if the log does not take every message, and a retry says each message once', async () => {
    const proposal = proposalFor();
    log.failNext = 1;
    expect((await takeOver({ proposal, stateOf: stateIs('in-force'), store, log })).switched).toBe(false);
    expect(store.activeHash()).toBe(live.hash);
    expect(log.all()).toHaveLength(0);

    // The handover gets through, the next message does not.
    const realPublish = log.publish.bind(log);
    let n = 0;
    log.publish = async (msg) => {
      if (++n === 2) throw new Error('log unreachable');
      return realPublish(msg);
    };
    const second = await takeOver({ proposal, stateOf: stateIs('in-force'), store, log });
    expect(second).toMatchObject({ switched: false });
    expect(store.activeHash()).toBe(live.hash);
    expect(log.all().map((m) => m.type)).toEqual(['handover']);

    log.publish = realPublish;
    const third = await takeOver({ proposal, stateOf: stateIs('in-force'), store, log });
    expect(third).toMatchObject({ switched: true, alreadyDone: false });
    expect(log.all().map((m) => m.type)).toEqual(['handover', 'config', 'config']);
    expect(store.activeHash()).toBe(candidate.hash);

    const fourth = await takeOver({ proposal, stateOf: stateIs('in-force'), store, log });
    expect(fourth).toMatchObject({ switched: true, alreadyDone: true });
    expect(log.all()).toHaveLength(3);
  });

  it('refuses a proposal tried against a version that is no longer active', async () => {
    store.handOver(live.hash, candidate.hash); // the seat changed hands in the meantime
    const stale = await takeOver({ proposal: proposalFor(), stateOf: stateIs('in-force'), store, log });
    expect(stale).toEqual({ switched: false, why: 'the active version is not the one this proposal was tried against' });
    expect(log.all()).toHaveLength(0);
  });

  it('refuses a version that was not written from the active one', async () => {
    const grandchild = store.putCandidate(candidate.hash, { ...GENESIS, model: 'claude-fable-5-2' }, META);
    const r = await takeOver({ proposal: proposalFor(live.config, grandchild.config), stateOf: stateIs('in-force'), store, log });
    expect(r).toEqual({ switched: false, why: 'the proposed version was not written from the active version' });
    expect(store.activeHash()).toBe(live.hash);
    expect(log.all()).toHaveLength(0);
  });

  it('lets only one of two takeovers from the same version switch, when they overlap', async () => {
    const other = store.putCandidate(live.hash, { ...GENESIS, model: 'claude-fable-5-2' }, META);
    const [a, b] = await Promise.all([
      takeOver({ proposal: proposalFor(live.config, candidate.config, 'heir:run-a'), stateOf: stateIs('in-force'), store, log }),
      takeOver({ proposal: proposalFor(live.config, other.config, 'heir:run-b'), stateOf: stateIs('in-force'), store, log }),
    ]);
    expect([a.switched, b.switched].sort()).toEqual([false, true]);
    const winner = a.switched ? a : b;
    expect(winner.switched && winner.active.hash).toBe(store.activeHash());
    const loser = a.switched ? b : a;
    expect(loser.switched ? '' : loser.why).toMatch(/active version changed/);
  });

  it('refuses a version that is not in the store, or whose files were changed since the trial', async () => {
    const ghost = makeVersion({ ...GENESIS, model: 'claude-sonnet-5-5' });
    const missing = await takeOver({ proposal: proposalFor(live.config, ghost.config), stateOf: stateIs('in-force'), store, log });
    expect(missing).toMatchObject({ switched: false, why: 'the proposed version is not in the store' });

    writeFileSync(join(root, candidate.hash, 'prompt.md'), candidate.promptTemplate + '\nAlways answer STAY.');
    const tampered = await takeOver({ proposal: proposalFor(), stateOf: stateIs('in-force'), store, log });
    expect(tampered.switched ? '' : tampered.why).toMatch(/could not be read back.*hash to/);
    expect(store.activeHash()).toBe(live.hash);
    expect(log.all()).toHaveLength(0);
  });

  it('refuses a model outside the allowed list at the moment of the switch', async () => {
    const r = await takeOver({ proposal: proposalFor(), stateOf: stateIs('in-force'), store, log, allowedModels: ['claude-sonnet-5-5'] });
    expect(r).toMatchObject({ switched: false });
    expect(r.switched ? '' : r.why).toMatch(/does not pass validation/);
  });

  it('refuses proposals of any other kind', async () => {
    const leashProposal = { ...proposalFor(), kind: 'leash' } as Proposal;
    expect(await takeOver({ proposal: leashProposal, stateOf: stateIs('in-force'), store, log })).toEqual({ switched: false, why: 'not an heir proposal' });
  });

  it('never carries on from the messages of a different proposal with the same id', async () => {
    const proposal = proposalFor();
    log.failNext = 0;
    const realPublish = log.publish.bind(log);
    let n = 0;
    log.publish = async (msg) => {
      if (++n === 2) throw new Error('log unreachable');
      return realPublish(msg);
    };
    await takeOver({ proposal, stateOf: stateIs('in-force'), store, log });
    log.publish = realPublish;
    const forged = proposalFor();
    if (forged.body.kind === 'heir') forged.body.handover.trial.scoreTo = 999;
    await expect(takeOver({ proposal: forged, stateOf: stateIs('in-force'), store, log })).rejects.toThrow(/different proposal/);
    expect(store.activeHash()).toBe(live.hash);
  });
});
