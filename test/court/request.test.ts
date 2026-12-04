import { describe, expect, it } from 'vitest';
import type { LogMessage } from '../../src/types.js';
import { openPublicLog, readGovernanceTopic, readRequest, requestFromState, type LogReader } from '../../src/court/request.js';
import { REHEARSAL_LOG } from '../../src/court/fixture.js';
import { isoToConsensus } from '../../src/log/time.js';
import type { ReadEntry } from '../../src/log/hcs-log.js';
import { bypass, challenge, HOUR, iso, leash, LOG, MINUTE, PROMISE, REQUEST_ID, STRANGER, T0, Topic, topicWithRequest } from './helpers.js';

const reader = (topic: Topic, nowMs: number): LogReader => ({
  horizon: async () => iso(nowMs),
  read: async (name) => {
    if (name !== 'approvals') throw new Error(`the court reads the governance topic only, not ${name}`);
    return topic.entries as ReadEntry[];
  },
});

describe('finding a leash request on the governance topic', () => {
  it('gives its message number and consensus timestamp as the mirror node records them', () => {
    const request = requestFromState(topicWithRequest().at(T0 + HOUR), REQUEST_ID);
    expect(request.messageNumber).toBe(2);
    expect(request.messageTime).toBe(isoToConsensus(iso(T0 + MINUTE, 789)));
    expect(request.messageTime).toMatch(/^\d+\.000000789$/);
    expect(request.proposal.promise).toBe(PROMISE);
    expect(request.promise).toEqual({ kind: 'no-loss-stop', withinHours: 24 });
  });

  it('has no in-force time or deadline while the request waits', () => {
    const request = requestFromState(topicWithRequest().at(T0 + HOUR), REQUEST_ID);
    expect(request.state).toBe('waiting');
    expect(request.inForceAt).toBeUndefined();
    expect(request.deadline).toBeUndefined();
  });

  it("comes into force at the owner's bypass, to the nanosecond", () => {
    const topic = topicWithRequest();
    bypass(topic, T0 + 5 * MINUTE, 36_870_747);
    const request = requestFromState(topic.at(T0 + HOUR), REQUEST_ID);
    expect(request).toMatchObject({ state: 'in-force', how: 'bypass', inForceAt: iso(T0 + 5 * MINUTE, 36_870_747), deadline: iso(T0 + 5 * MINUTE + 24 * HOUR, 36_870_747) });
  });

  it('comes into force when its challenge period ends with no challenge', () => {
    const request = requestFromState(topicWithRequest().at(T0 + 5 * HOUR), REQUEST_ID);
    // Four hours after the request's own consensus time, which carried 789 extra nanoseconds.
    expect(request).toMatchObject({ state: 'in-force', how: 'unchallenged', inForceAt: iso(T0 + MINUTE + 4 * HOUR, 789), deadline: iso(T0 + MINUTE + 28 * HOUR, 789) });
  });

  it('after a challenge, comes into force only when the arbitrator upholds it', () => {
    const topic = topicWithRequest();
    challenge(topic, T0 + 10 * MINUTE);
    expect(requestFromState(topic.at(T0 + 9 * HOUR), REQUEST_ID)).toMatchObject({ state: 'challenged' });
    const ruling: LogMessage = { v: 1, type: 'ruling', proposalId: REQUEST_ID, upheld: true, note: 'the request stands', at: iso(T0 + 6 * HOUR) };
    topic.post(STRANGER, ruling, T0 + 6 * HOUR); // not the arbitrator: no effect
    expect(requestFromState(topic.at(T0 + 9 * HOUR), REQUEST_ID).state).toBe('challenged');
    topic.post(LOG.arbitrator, ruling, T0 + 7 * HOUR, 5);
    expect(requestFromState(topic.at(T0 + 9 * HOUR), REQUEST_ID)).toMatchObject({ state: 'in-force', how: 'upheld', inForceAt: iso(T0 + 7 * HOUR, 5), deadline: iso(T0 + 31 * HOUR, 5) });
  });

  it('gives no deadline for a promise that is not in the fixed form', () => {
    const topic = topicWithRequest('I will be careful for a day.');
    bypass(topic, T0 + 5 * MINUTE);
    const request = requestFromState(topic.at(T0 + HOUR), REQUEST_ID);
    expect(request.promise).toBeNull();
    expect(request.inForceAt).toBe(iso(T0 + 5 * MINUTE));
    expect(request.deadline).toBeUndefined();
  });

  it('refuses a request the log does not hold, one from another account, and one with no promise', () => {
    const topic = topicWithRequest();
    expect(() => requestFromState(topic.at(T0 + HOUR), 'leash-v9-none')).toThrow(/holds no request leash-v9-none from the agent's account/);

    const forged = new Topic();
    forged.post(LOG.owner, { v: 1, type: 'leash', leash: leash() } satisfies LogMessage, T0);
    const copy = (topic.entries[1]!.msg as Extract<LogMessage, { type: 'proposal' }>).proposal;
    forged.post(STRANGER, { v: 1, type: 'proposal', proposal: copy } satisfies LogMessage, T0 + MINUTE);
    expect(() => requestFromState(forged.at(T0 + HOUR), REQUEST_ID)).toThrow(/holds no request/);

    // The log's own rules set aside a leash request that carries no promise, so the court finds none to file about.
    expect(() => requestFromState(topicWithRequest(null).at(T0 + HOUR), REQUEST_ID)).toThrow(/holds no request/);
  });

  it('reads the topic through a log opened without a key, as far as the mirror node has caught up', async () => {
    const topic = topicWithRequest();
    bypass(topic, T0 + 5 * MINUTE);
    const { entries, state } = await readGovernanceTopic(reader(topic, T0 + HOUR), LOG);
    expect(entries).toHaveLength(3);
    expect(state.asOf).toBe(iso(T0 + HOUR));
    expect((await readRequest(reader(topic, T0 + HOUR), LOG, REQUEST_ID)).state).toBe('in-force');
    // Before the bypass was readable, the same request was still waiting.
    const early = new Topic();
    early.entries = topic.entries.slice(0, 2);
    expect((await readRequest(reader(early, T0 + 4 * MINUTE), LOG, REQUEST_ID)).state).toBe('waiting');
  });

  it('opens the three topics a deployment names, read-only', async () => {
    const log = openPublicLog(REHEARSAL_LOG);
    expect(log.topics).toEqual({ calls: '0.0.11720549', books: '0.0.11720550', approvals: '0.0.11720552' });
    expect(log.network).toBe('testnet');
    expect(log.sender).toBeUndefined();
    await expect(log.publish({ v: 1, type: 'ruling', proposalId: 'x', upheld: true, note: 'n', at: iso(T0) })).rejects.toThrow(/read-only/);
    expect(() => openPublicLog({ ...REHEARSAL_LOG, governanceTopic: 'x' })).toThrow(/governance topic/);
  });
});
