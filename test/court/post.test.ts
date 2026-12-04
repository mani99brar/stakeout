import { describe, expect, it } from 'vitest';
import { postDecision, relayedRuling, sameRuling } from '../../src/court/post.js';
import { courtRulingsOnLog, rulingMessage, type CaseRecord, type DecidedOutcome } from '../../src/court/ruling.js';
import { bypass, challenge, HOUR, iso, LOG, MINUTE, REQUEST_ID, T0, topicWithRequest, type Topic } from './helpers.js';

const CONTRACT = '0x52908400098527886E0F7030069857D2E4169EE7';
const record = (outcome: DecidedOutcome, disputeId = 226n): CaseRecord => ({
  arbitrable: CONTRACT,
  disputeId,
  requestId: REQUEST_ID,
  outcome,
  ruling: outcome === 'kept' ? 1n : outcome === 'broke' ? 2n : 0n,
  ruledAt: Date.UTC(2026, 11, 4, 5, 0, 0) / 1000,
});
const line = (outcome: DecidedOutcome, disputeId = 226n): string => {
  const result = rulingMessage(record(outcome, disputeId), record(outcome, disputeId));
  if (!result.ok) throw new Error(result.why);
  return JSON.stringify(result.message);
};
const decide = (topic: Topic, text: string) => postDecision(text, topic.at(T0 + 8 * HOUR), courtRulingsOnLog(topic.entries, LOG.arbitrator));

const challenged = (): Topic => {
  const topic = topicWithRequest();
  challenge(topic, T0 + 10 * MINUTE);
  return topic;
};
const inForce = (): Topic => {
  const topic = topicWithRequest();
  bypass(topic, T0 + 10 * MINUTE);
  return topic;
};

describe('the line the relay printed', () => {
  it('is read back as a ruling message with its court ruling', () => {
    const { message, ruling } = relayedRuling(line('broke'));
    expect(message).toMatchObject({ type: 'ruling', proposalId: REQUEST_ID, upheld: false });
    expect(ruling).toEqual({ outcome: 'broke', disputeId: 226n, ruling: 2n, chainId: 421614, contract: CONTRACT });
  });

  it('is refused when it is not JSON, not a ruling the log would take, or carries no court ruling', () => {
    expect(() => relayedRuling('Ruling message for the arbitrator')).toThrow(/not JSON/);
    expect(() => relayedRuling(JSON.stringify({ ...JSON.parse(line('kept')), extra: 1 }))).toThrow(/public log would refuse/);
    expect(() => relayedRuling(JSON.stringify({ ...JSON.parse(line('kept')), at: 'yesterday' }))).toThrow(/public log would refuse/);
    expect(() => relayedRuling(JSON.stringify({ v: 1, type: 'challenge', proposalId: REQUEST_ID, reason: 'r', evidence: [], at: iso(T0) }))).toThrow(/a challenge message, not a ruling/);
    expect(() => relayedRuling(JSON.stringify({ ...JSON.parse(line('kept')), note: 'the request stands' }))).toThrow(/court ruling head/);
    expect(() => relayedRuling(JSON.stringify({ ...JSON.parse(line('broke')), upheld: true }))).toThrow(/do not agree/);
    expect(() => relayedRuling(JSON.stringify({ ...JSON.parse(line('refused')), upheld: false }))).toThrow(/do not agree/);
  });
});

describe('whether a court ruling goes on the governance topic', () => {
  it('publishes kept and broke against a challenged request, and says what each will do', () => {
    const kept = decide(challenged(), line('kept'));
    expect(kept).toMatchObject({ post: true, effect: expect.stringContaining('brings it into force') });
    const broke = decide(challenged(), line('broke'));
    expect(broke).toMatchObject({ post: true, effect: expect.stringContaining('rejects it, and the agent goes to exit-only') });
  });

  it('never publishes a refusal against a challenged request', () => {
    const decision = decide(challenged(), line('refused'));
    expect(decision.post).toBe(false);
    expect(!decision.post && decision.why).toMatch(/refused to arbitrate[\s\S]*would bring the request into force[\s\S]*The owner decides/);
  });

  it('never publishes a refusal while the request is still inside its challenge period', () => {
    const topic = topicWithRequest();
    const decision = postDecision(line('refused'), topic.at(T0 + HOUR), courtRulingsOnLog(topic.entries, LOG.arbitrator));
    expect(decision.post).toBe(false);
    expect(!decision.post && decision.why).toMatch(/still inside its challenge period/);
  });

  it("publishes all three outcomes for a request already in force, as a record the log's rules take no step on", () => {
    for (const outcome of ['kept', 'broke', 'refused'] as const) {
      const decision = decide(inForce(), line(outcome));
      expect(decision, outcome).toMatchObject({ post: true, ruling: { outcome, disputeId: 226n }, effect: expect.stringContaining('in-force on Hedera, not challenged') });
      expect(decision.post && decision.message, outcome).toEqual(JSON.parse(line(outcome)));
    }
  });

  it('does not publish the same ruling twice, but does publish the ruling of a later case', () => {
    const topic = inForce();
    const ref = topic.post(LOG.arbitrator, JSON.parse(line('kept')), T0 + 6 * HOUR);
    const again = decide(topic, line('kept'));
    expect(again.post).toBe(false);
    expect(!again.post && again.why).toContain(`already on the topic as message ${ref.sequenceNumber}`);
    expect(decide(topic, line('broke', 231n)).post).toBe(true);
    // The same line posted by someone who is not the arbitrator does not count as published.
    const other = inForce();
    other.post(LOG.agent, JSON.parse(line('kept')), T0 + 6 * HOUR);
    expect(decide(other, line('kept')).post).toBe(true);
  });

  it('does not publish about a request the topic does not hold', () => {
    const topic = inForce();
    const stray = JSON.stringify({ ...JSON.parse(line('kept')), proposalId: 'leash-v9-none' });
    const decision = decide(topic, stray);
    expect(!decision.post && decision.why).toContain('holds no request leash-v9-none');
  });
});

describe('comparing a message with the ruling read again from the chain', () => {
  it('is the same ruling whatever the plain words after the head say', () => {
    const a = relayedRuling(line('broke')).message;
    const withTx = rulingMessage({ ...record('broke'), rulingTx: '0xabc' }, record('broke'));
    expect(withTx.ok && sameRuling(a, withTx.message)).toBe(true);
    expect(sameRuling(a, relayedRuling(line('broke', 227n)).message)).toBe(false);
    expect(sameRuling(a, { ...a, at: iso(T0) })).toBe(false);
    expect(sameRuling(a, { ...a, proposalId: 'leash-8' })).toBe(false);
    expect(sameRuling({ ...a, note: 'no head' }, { ...a, note: 'no head' })).toBe(false);
  });
});
