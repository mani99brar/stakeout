// Where the log meets the parts that lean on it: an heir asking where its proposal stands, a ghost
// run ended early by the owner, and a snap-back cutting the leash. Each test runs the other part's
// real code against the real log class; only the network underneath is a fake.
import { describe, expect, it } from 'vitest';
import type { Brain, Leash, LogMessage, Proposal } from '../../src/types.js';
import { hashOf as heirHashOf } from '../../src/heir/canon.js';
import { GENESIS } from '../../src/heir/genesis.js';
import { GhostRun } from '../../src/heir/ghost.js';
import { makeVersion } from '../../src/heir/version.js';
import { ghostRunBypass, leashAt, proposalDigest, proposalStanding } from '../../src/log/governance.js';
import { HcsLog, type TopicIds } from '../../src/log/hcs-log.js';
import { Mirror } from '../../src/log/mirror.js';
import { readGovernance, readPostedProposal, readProposalStanding, type Roles } from '../../src/log/standing.js';
import { consensusToIso, isoToNanos, nanosToIso } from '../../src/log/time.js';
import { afterCostlyFalseAlarm, afterLossStop } from '../../src/rules/snapback.js';
import { FakeHedera } from './fake-hedera.js';
import { AGENT, ARBITRATOR, HOUR, MINUTE, OWNER, STRANGER, heirProposal, leash, leashProposal } from './helpers.js';

const TOPICS: TopicIds = { calls: '0.0.501', books: '0.0.502', approvals: '0.0.503' };
const ROLES: Roles = { owner: OWNER, arbitrator: ARBITRATOR, agent: AGENT };
const PERIOD = 4 * HOUR;
const LONG_AGO = '2026-12-01T00:00:00.000Z';

function world() {
  const hedera = new FakeHedera();
  hedera.createTopic(TOPICS.calls, AGENT);
  hedera.createTopic(TOPICS.books, AGENT);
  hedera.createTopic(TOPICS.approvals); // open: the owner, the arbitrator and any challenger write here
  const mirror = new Mirror('https://mirror.test', { fetch: hedera.fetch, retryDelayMs: 1 });
  const as = (payer: string): HcsLog => new HcsLog({ network: 'testnet', topics: TOPICS, mirror, submitter: hedera.submitter(payer) });
  const reader = new HcsLog({ network: 'testnet', topics: TOPICS, mirror }); // no key
  const nowIso = (): string => consensusToIso(hedera.now);
  return { hedera, as, reader, nowIso, state: () => readGovernance(reader, ROLES, PERIOD) };
}

const plusMs = (isoTime: string, ms: number): string => nanosToIso(isoToNanos(isoTime)! + BigInt(ms) * 1_000_000n);

describe('where a proposal stands', () => {
  it('gives the state, the digest of the published proposal and the consensus time the wait runs from', async () => {
    const w = world();
    // The proposal claims it was posted days ago and that its period is long over. Neither is believed.
    const proposal: Proposal = { ...heirProposal('heir:ghost-1', 0), at: LONG_AGO, challengeEndsAt: LONG_AGO };
    if (proposal.body.kind === 'heir') proposal.body.handover.at = LONG_AGO;
    w.hedera.advance(30 * MINUTE);
    const ref = await w.as(AGENT).publish({ v: 1, type: 'proposal', proposal });

    const standing = await readProposalStanding(w.reader, ROLES, PERIOD, 'heir:ghost-1');
    expect(standing).toEqual({
      proposalId: 'heir:ghost-1',
      kind: 'heir',
      state: 'waiting',
      digest: proposalDigest(proposal),
      waitFrom: ref.consensusAt,
      challengeEndsAt: plusMs(ref.consensusAt, PERIOD),
      ref,
      asOf: w.nowIso(),
    });
    // The heir's takeover fingerprints the proposal it holds with its own code. The two must agree,
    // or a proposal in force could never be matched to the one about to take the seat.
    expect(standing!.digest).toBe(heirHashOf(proposal));
    expect(standing!.digest).toMatch(/^[0-9a-f]{64}$/);

    w.hedera.advance(PERIOD - 1);
    expect((await readProposalStanding(w.reader, ROLES, PERIOD, 'heir:ghost-1'))!.state).toBe('waiting');
    w.hedera.advance(1);
    expect(await readProposalStanding(w.reader, ROLES, PERIOD, 'heir:ghost-1')).toMatchObject({
      state: 'in-force',
      how: 'unchallenged',
      decidedAt: plusMs(ref.consensusAt, PERIOD),
      digest: proposalDigest(proposal),
      waitFrom: ref.consensusAt,
    });
  });

  it('answers undefined, not rejected, for an id it cannot see', async () => {
    const w = world();
    await w.as(OWNER).publish({ v: 1, type: 'leash', leash: leash() });
    expect(await readProposalStanding(w.reader, ROLES, PERIOD, 'heir:never-posted')).toBeUndefined();
    // A proposal the mirror node has not ingested yet looks the same: not there, and not refused.
    await w.as(AGENT).publish({ v: 1, type: 'proposal', proposal: heirProposal('heir:fresh', 0) });
    w.hedera.hiddenRows = 1;
    expect(await readProposalStanding(w.reader, ROLES, PERIOD, 'heir:fresh')).toBeUndefined();
    w.hedera.hiddenRows = 0;
    expect((await readProposalStanding(w.reader, ROLES, PERIOD, 'heir:fresh'))!.state).toBe('waiting');
    // A proposal from an account that is not the agent never counts, whatever id it carries.
    await w.as(STRANGER).publish({ v: 1, type: 'proposal', proposal: heirProposal('heir:forged', 0) });
    expect(await readProposalStanding(w.reader, ROLES, PERIOD, 'heir:forged')).toBeUndefined();
  });

  it('shows by its digest when the proposal on the log is not the one the caller holds', async () => {
    const w = world();
    const first = heirProposal('heir:same-id', 0, 'model-b');
    const second = heirProposal('heir:same-id', 0, 'model-c');
    await w.as(AGENT).publish({ v: 1, type: 'proposal', proposal: first });
    await w.as(AGENT).publish({ v: 1, type: 'proposal', proposal: second }); // ignored: the id was used
    w.hedera.advance(PERIOD);
    const state = await w.state();
    const standing = proposalStanding(state, 'heir:same-id')!;
    expect(standing.state).toBe('in-force');
    expect(standing.digest).toBe(proposalDigest(first));
    expect(standing.digest).not.toBe(proposalDigest(second));
    expect(state.handovers.map((h) => h.handover.to.model)).toEqual(['model-b']);
  });

  it('does not depend on the order the keys were written in', () => {
    const proposal = leashProposal('p-1', leash({ version: 2, maxTotalUsd: 900 }), 0);
    const { id, kind, at, challengeEndsAt, promise, body } = proposal;
    const shuffled = { body, promise, challengeEndsAt, at, kind, id } as Proposal;
    expect(proposalDigest(shuffled)).toBe(proposalDigest(proposal));
    expect(proposalDigest({ ...proposal, promise: `${promise} ` })).not.toBe(proposalDigest(proposal));
  });

  it('tells the part that posted a proposal where that very proposal stands', async () => {
    const w = world();
    const mine = heirProposal('heir:ghost-7', 0, 'model-b');
    // Before it is readable: waiting, and marked as not seen. Never rejected.
    expect(await readPostedProposal(w.reader, ROLES, PERIOD, mine)).toMatchObject({ state: 'waiting', seen: false });
    const ref = await w.as(AGENT).publish({ v: 1, type: 'proposal', proposal: mine });
    w.hedera.hiddenRows = 1; // on the network, not yet on the mirror node
    expect(await readPostedProposal(w.reader, ROLES, PERIOD, mine)).toMatchObject({ state: 'waiting', seen: false });
    w.hedera.hiddenRows = 0;
    const waiting = await readPostedProposal(w.reader, ROLES, PERIOD, mine);
    expect(waiting).toMatchObject({ state: 'waiting', seen: true, standing: { waitFrom: ref.consensusAt, digest: proposalDigest(mine) } });

    // The same id with another body is somebody else's proposal as far as the caller is concerned.
    const other = heirProposal('heir:ghost-7', 0, 'model-c');
    expect(await readPostedProposal(w.reader, ROLES, PERIOD, other)).toMatchObject({ state: 'rejected', seen: true, why: 'the log holds a different proposal under this id' });

    w.hedera.advance(PERIOD);
    expect((await readPostedProposal(w.reader, ROLES, PERIOD, mine)).state).toBe('in-force');
    expect((await readPostedProposal(w.reader, ROLES, PERIOD, other)).state).toBe('rejected');
    // A read that fails is thrown, so the caller cannot mistake it for an answer.
    w.hedera.failNext = [500, 500, 500, 500];
    await expect(readPostedProposal(w.reader, ROLES, PERIOD, mine)).rejects.toThrow(/500/);
  });
});

describe("the owner's bypass of a ghost run", () => {
  const live = makeVersion(GENESIS);
  const candidate = makeVersion({ ...GENESIS, model: 'claude-fable-5-2' });
  const silent: Brain = {
    screen: async () => Promise.reject(new Error('not asked in this test')),
    review: async () => Promise.reject(new Error('not asked in this test')),
  };
  const RUN = 'ghost-20261204T0000-0a1b2c3d';
  const bypass = (target: 'ghost-run' | 'challenge-period', proposalId: string, at: string): LogMessage => ({
    v: 1,
    type: 'bypass',
    target,
    proposalId,
    note: 'Rehearsal: the owner ends this wait early.',
    at,
  });

  it('ends the heir’s run early, and only the owner’s bypass that names the run does', async () => {
    const w = world();
    const agentLog = w.as(AGENT);
    const now = (): Date => new Date(w.nowIso());
    const run = new GhostRun({ runId: RUN, live: live.config, candidate, candidateBrain: silent, log: agentLog, now });
    w.hedera.advance(10 * MINUTE);

    // Three messages that must not end it: a stranger's, the owner's for another run, and the
    // owner's bypass of a challenge period under the run's id.
    await w.as(STRANGER).publish(bypass('ghost-run', RUN, w.nowIso()));
    await w.as(OWNER).publish(bypass('ghost-run', 'ghost-some-other-run', w.nowIso()));
    await w.as(OWNER).publish(bypass('challenge-period', RUN, w.nowIso()));
    expect(await run.endEarlyOnBypass(OWNER)).toBeNull();
    expect(run.isOver()).toBe(false);
    let state = await w.state();
    expect(ghostRunBypass(state, RUN)).toBeUndefined();
    expect(state.ignored.map((i) => i.why)).toEqual(['only the owner may bypass a waiting period', `there is no proposal ${RUN} to bypass`]);

    // The owner's public bypass for this run.
    const ref = await w.as(OWNER).publish(bypass('ghost-run', RUN, w.nowIso()));
    expect(await run.endEarlyOnBypass(OWNER)).toEqual(ref);
    expect(run.isOver()).toBe(true);
    // The governance reading and the heir agree on which message did it.
    state = await w.state();
    expect(ghostRunBypass(state, RUN)).toMatchObject({ proposalId: RUN, ref });
  });

  it('ends the run only: the challenge period of the proposal that follows still runs', async () => {
    const w = world();
    await w.as(OWNER).publish(bypass('ghost-run', RUN, w.nowIso()));
    const proposal = heirProposal(`heir:${RUN}`, 0);
    const posted = await w.as(AGENT).publish({ v: 1, type: 'proposal', proposal });
    w.hedera.advance(HOUR);
    expect(await readProposalStanding(w.reader, ROLES, PERIOD, `heir:${RUN}`)).toMatchObject({ state: 'waiting', waitFrom: posted.consensusAt });
    expect((await w.state()).handovers).toEqual([]);

    // Ending that second wait takes its own labelled bypass, naming the proposal.
    const early = await w.as(OWNER).publish(bypass('challenge-period', `heir:${RUN}`, w.nowIso()));
    expect(await readProposalStanding(w.reader, ROLES, PERIOD, `heir:${RUN}`)).toMatchObject({
      state: 'in-force',
      how: 'bypass',
      decidedAt: early.consensusAt,
      digest: proposalDigest(proposal),
    });
  });
});

describe('a snap-back', () => {
  const first: Leash = leash();

  it('published by the agent is in force at once, with no waiting period', async () => {
    const w = world();
    const start = await w.as(OWNER).publish({ v: 1, type: 'leash', leash: first });
    w.hedera.advance(HOUR);

    // The loss stop fired: the agent cuts its own leash to exit-only and says so on the log.
    const cut = afterLossStop(first);
    const ref = await w.as(AGENT).publish({ v: 1, type: 'leash', leash: cut });
    const state = await w.state(); // read straight away: no time has passed since the message
    expect(state.asOf).toBe(ref.consensusAt);
    expect(state.leash).toMatchObject({ leash: cut, via: 'cut', signedBy: AGENT, since: ref.consensusAt, logRef: ref });
    expect(state.leash!.leash.exitOnly).toBe(true);
    expect(state.ignored).toEqual([]);
    // Up to the instant before the cut the old leash applied; from the cut's own consensus time the new one does.
    expect(leashAt(state, plusMs(ref.consensusAt, -1))!.logRef).toEqual(start);
    expect(leashAt(state, ref.consensusAt)!.logRef).toEqual(ref);
  });

  it('halves the caps at once after a costly false alarm, and lapses a request that was waiting', async () => {
    const w = world();
    await w.as(OWNER).publish({ v: 1, type: 'leash', leash: first });
    const request = leashProposal('more-1', leash({ version: 2, maxTotalUsd: 2000 }), 0);
    await w.as(AGENT).publish({ v: 1, type: 'proposal', proposal: request });
    w.hedera.advance(HOUR);

    const cut = afterCostlyFalseAlarm(first);
    const ref = await w.as(AGENT).publish({ v: 1, type: 'leash', leash: cut });
    const state = await w.state();
    expect(state.leash).toMatchObject({ via: 'cut', since: ref.consensusAt, signedBy: AGENT });
    expect(state.leash!.leash).toMatchObject({ version: 2, maxTotalUsd: 250, maxUsdByGrade: { A: 250, B: 150, C: 50, D: 0 }, maxMovingUsd: 150 });
    // The request was judged against the leash before the cut, so it cannot undo the cut later.
    expect(proposalStanding(state, 'more-1')).toMatchObject({ state: 'rejected', how: 'lapsed', decidedAt: ref.consensusAt });
    w.hedera.advance(PERIOD);
    expect((await w.state()).leash!.leash.maxTotalUsd).toBe(250);
  });

  it('counts only from the agent or the owner', async () => {
    const w = world();
    const start = await w.as(OWNER).publish({ v: 1, type: 'leash', leash: first });
    await w.as(STRANGER).publish({ v: 1, type: 'leash', leash: afterLossStop(first) });
    const state = await w.state();
    expect(state.leash!.logRef).toEqual(start);
    expect(state.leash!.leash.exitOnly).toBe(false);
    expect(state.ignored.map((i) => i.why)).toEqual(['only the owner or the agent may cut the leash']);
  });
});
