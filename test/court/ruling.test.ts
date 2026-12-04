import { describe, expect, it } from 'vitest';
import type { LogMessage } from '../../src/types.js';
import { LogMessageSchema } from '../../src/log/schema.js';
import {
  courtRulingsOnLog,
  OUTCOMES,
  outcomeFromChain,
  readCourtRuling,
  RULING_TAG,
  rulingMessage,
  type CaseRecord,
  type DecidedOutcome,
  type RulingMessage,
} from '../../src/court/ruling.js';
import { bypass, challenge, HOUR, iso, LOG, MINUTE, REQUEST_ID, STRANGER, T0, topicWithRequest, type Topic } from './helpers.js';

const CONTRACT = '0x52908400098527886E0F7030069857D2E4169EE7'; // a checksummed address
const base: CaseRecord = {
  arbitrable: CONTRACT,
  disputeId: 226n,
  requestId: REQUEST_ID,
  outcome: 'kept',
  ruling: 1n,
  ruledAt: Date.UTC(2026, 11, 2, 8, 52, 8) / 1000,
};
const RECORDS: Record<DecidedOutcome, CaseRecord> = {
  kept: base,
  broke: { ...base, outcome: 'broke', ruling: 2n },
  refused: { ...base, outcome: 'refused', ruling: 0n },
};
const messageFor = (outcome: DecidedOutcome, record: CaseRecord = RECORDS[outcome]): RulingMessage => {
  const result = rulingMessage(record, record);
  if (!result.ok) throw new Error(result.why);
  return result.message;
};

describe('the ruling message', () => {
  it('says the request is upheld when the jurors found the promise kept', () => {
    const message: LogMessage = messageFor('kept'); // it is a member of the shared log message type
    expect(message).toEqual({
      v: 1,
      type: 'ruling',
      proposalId: REQUEST_ID,
      upheld: true,
      note: expect.stringContaining('ruled that the agent kept its promise (dispute 226, ruling 1)'),
      at: '2026-12-02T08:52:08.000Z',
    });
    expect(messageFor('kept').note).toContain('https://v2-testnet.kleros.builders/#/cases/226/overview');
    expect(messageFor('kept').note).toContain(CONTRACT);
  });

  it('says the request is not upheld when the jurors found the promise broken', () => {
    const message = messageFor('broke', { ...RECORDS.broke, rulingTx: '0xabc' });
    expect(message.upheld).toBe(false);
    expect(message.note).toContain('ruled that the agent broke its promise');
    expect(message.note).toContain('https://sepolia.arbiscan.io/tx/0xabc');
  });

  it('gives a message for a refusal too, and says in its words that nothing was decided', () => {
    const message = messageFor('refused');
    expect(message.note.startsWith(`${RULING_TAG} outcome=refused dispute=226 ruling=0 chain=421614 contract=${CONTRACT} | `)).toBe(true);
    expect(message.note).toContain('refused to arbitrate, so nothing was decided');
    expect(message.note).toContain('it does not say the promise was kept');
    // The log's message has only two words. A refusal found nothing against the request.
    expect(message.upheld).toBe(true);
    // A court number outside its two answers is a refusal as well.
    expect(readCourtRuling(messageFor('refused', { ...RECORDS.refused, ruling: 7n }).note)).toMatchObject({ outcome: 'refused', ruling: 7n });
  });

  it("is accepted by the public log's schema for each of the three outcomes, and names the court's dispute id", () => {
    for (const outcome of ['kept', 'broke', 'refused'] as const) {
      const message = messageFor(outcome, { ...RECORDS[outcome], disputeId: 240n, rulingTx: `0x${'ab'.repeat(32)}` });
      const parsed = LogMessageSchema.safeParse(JSON.parse(JSON.stringify(message)));
      expect(parsed.success, outcome).toBe(true);
      expect(parsed.data, outcome).toEqual(message);
      expect(message.note, outcome).toContain(' dispute=240 ');
      expect(message.note, outcome).toContain('(dispute 240, ruling ');
      expect(message.note, outcome).toContain('/#/cases/240/overview');
      expect(readCourtRuling(message.note)?.disputeId, outcome).toBe(240n);
      expect(message.note.length, outcome).toBeLessThan(1000); // the schema allows 4000
    }
  });

  it('stays inside the schema with the longest request id and the largest dispute id the court can give', () => {
    const record: CaseRecord = { ...RECORDS.refused, requestId: 'r'.repeat(64), disputeId: 2n ** 256n - 1n, ruling: 2n ** 256n - 1n, rulingTx: `0x${'ab'.repeat(32)}` };
    const message = messageFor('refused', record);
    expect(LogMessageSchema.safeParse(message).success).toBe(true);
    expect(readCourtRuling(message.note)).toMatchObject({ disputeId: 2n ** 256n - 1n, ruling: 2n ** 256n - 1n });
  });

  it('gives no message before the court has delivered its ruling', () => {
    expect(rulingMessage({ ...base, outcome: 'pending', ruling: 0n, ruledAt: 0 }, base)).toEqual({ ok: false, why: expect.stringContaining('no delivered ruling') });
    expect(rulingMessage({ ...base, outcome: 'none', ruledAt: 0 }, base).ok).toBe(false);
    expect(rulingMessage({ ...base, ruledAt: 0 }, base).ok).toBe(false);
  });

  it("gives no message when the recorded outcome and the court's number disagree", () => {
    for (const record of [
      { ...base, outcome: 'broke', ruling: 1n },
      { ...base, outcome: 'kept', ruling: 2n },
      { ...base, outcome: 'kept', ruling: 0n },
      { ...base, outcome: 'broke', ruling: 3n },
      { ...base, outcome: 'refused', ruling: 1n },
      { ...base, outcome: 'refused', ruling: 2n },
    ] satisfies CaseRecord[]) {
      const result = rulingMessage(record, record);
      expect(result.ok, `${record.outcome} ${record.ruling}`).toBe(false);
      expect(!result.ok && result.why).toContain('do not agree');
    }
  });

  it('gives no message for an older case once a later case about the same request is in court or decided', () => {
    const later = { ...base, disputeId: 230n };
    for (const outcome of ['pending', 'kept', 'broke'] as const) {
      for (const older of [RECORDS.kept, RECORDS.refused]) {
        const result = rulingMessage(older, { ...later, outcome });
        expect(result.ok, `${older.outcome} then ${outcome}`).toBe(false);
        expect(!result.ok && result.why).toMatch(/dispute 226 is not the latest case about request leash-v2-test: dispute 230 was filed later/);
      }
    }
    // The later case itself is the one that speaks for the request.
    expect(messageFor('broke', { ...RECORDS.broke, disputeId: 230n }).upheld).toBe(false);
  });

  it('lets a kept ruling stand when the only later case was refused, but never an older refusal', () => {
    const laterRefused = { ...base, disputeId: 230n, outcome: 'refused' as const };
    const kept = rulingMessage(base, laterRefused);
    expect(kept.ok && kept.message.upheld).toBe(true);
    expect(rulingMessage(RECORDS.refused, laterRefused).ok).toBe(false);
  });

  it('gives no message when the latest case the contract names is about another request', () => {
    expect(rulingMessage(base, { disputeId: 230n, requestId: 'leash-8', outcome: 'refused' }).ok).toBe(false);
  });

  it('reads outcomes in the contract order', () => {
    expect(OUTCOMES).toEqual(['none', 'pending', 'kept', 'broke', 'refused']);
    expect(outcomeFromChain(3n)).toBe('broke');
    expect(() => outcomeFromChain(5n)).toThrow();
  });
});

describe('reading a court ruling back from a note', () => {
  it('returns what the head says, for each outcome', () => {
    expect(readCourtRuling(messageFor('kept').note)).toEqual({ outcome: 'kept', disputeId: 226n, ruling: 1n, chainId: 421614, contract: CONTRACT });
    expect(readCourtRuling(messageFor('broke').note)).toEqual({ outcome: 'broke', disputeId: 226n, ruling: 2n, chainId: 421614, contract: CONTRACT });
    expect(readCourtRuling(messageFor('refused').note)).toEqual({ outcome: 'refused', disputeId: 226n, ruling: 0n, chainId: 421614, contract: CONTRACT });
  });

  it('returns null for a note without a head, and for any head this module would not write', () => {
    const note = messageFor('broke').note;
    const head = note.slice(0, note.indexOf(' | '));
    expect(readCourtRuling(note)).not.toBeNull();
    for (const bad of [
      'the request stands',
      '',
      head, // a head and no words
      note.replace(RULING_TAG, 'kleros-ruling/v2'),
      note.replace('outcome=broke', 'outcome=kept'), // the outcome disagrees with the court's number
      note.replace('outcome=broke', 'outcome=guilty'),
      note.replace('ruling=2', 'ruling=0'),
      note.replace('dispute=226', 'dispute=0226'),
      note.replace('dispute=226', 'dispute=-1'),
      note.replace('dispute=226 ', ''),
      note.replace('dispute=226', 'dispute=226 dispute=227'),
      note.replace('chain=421614', 'chain=421614 extra=1'),
      note.replace('chain=421614', 'chain=0'),
      note.replace(CONTRACT, CONTRACT.toLowerCase()), // one spelling only
      note.replace(CONTRACT, '0x52908400098527886E0F7030069857D2E4169EE8'.replace('E', 'e')), // a wrong checksum
      note.replace(CONTRACT, '0x1234'),
      note.replace(' | ', ' |'),
      ` ${note}`,
    ]) {
      expect(readCourtRuling(bad), bad.slice(0, 90)).toBeNull();
    }
    for (const notText of [undefined, null, 7, {}]) expect(readCourtRuling(notText)).toBeNull();
  });
});

describe('court rulings on the governance topic', () => {
  const post = (topic: Topic, payer: string, message: unknown, atMs: number) => topic.post(payer, message, atMs);

  it("lists only the arbitrator's ruling messages that carry a court ruling", () => {
    const topic = topicWithRequest();
    bypass(topic, T0 + 5 * MINUTE);
    const kept = messageFor('kept');
    post(topic, STRANGER, kept, T0 + HOUR); // anyone can write on the topic
    post(topic, LOG.agent, kept, T0 + HOUR + 1);
    post(topic, LOG.arbitrator, { v: 1, type: 'ruling', proposalId: REQUEST_ID, upheld: true, note: 'by hand, no court', at: iso(T0) }, T0 + 2 * HOUR);
    post(topic, LOG.arbitrator, { ...messageFor('broke'), upheld: true }, T0 + 2 * HOUR + 1); // the word disagrees with the head
    const ref = post(topic, LOG.arbitrator, kept, T0 + 3 * HOUR);
    const refused = post(topic, LOG.arbitrator, messageFor('refused', { ...RECORDS.refused, disputeId: 231n }), T0 + 4 * HOUR);

    const found = courtRulingsOnLog(topic.entries, LOG.arbitrator);
    expect(found).toEqual([
      { outcome: 'kept', disputeId: 226n, ruling: 1n, chainId: 421614, contract: CONTRACT, proposalId: REQUEST_ID, upheld: true, note: kept.note, ref },
      expect.objectContaining({ outcome: 'refused', disputeId: 231n, proposalId: REQUEST_ID, upheld: true, ref: refused }),
    ]);
    expect(courtRulingsOnLog(topic.entries, LOG.arbitrator, CONTRACT.toLowerCase())).toHaveLength(2);
    expect(courtRulingsOnLog(topic.entries, LOG.arbitrator, '0x00000000000000000000000000000000000000AA')).toEqual([]);
    expect(courtRulingsOnLog(topic.entries, STRANGER)).toHaveLength(1); // only if the stranger were the arbitrator
  });
});

describe("what the log's own rules make of each court ruling", () => {
  // The request, either still disputed on Hedera or already in force there, then the arbitrator's message.
  const after = (start: 'challenged' | 'in-force', outcome: DecidedOutcome) => {
    const topic = topicWithRequest();
    if (start === 'challenged') challenge(topic, T0 + 10 * MINUTE);
    else bypass(topic, T0 + 10 * MINUTE);
    expect(topic.at(T0 + 5 * HOUR).proposals[0]!.state).toBe(start);
    const ref = topic.post(LOG.arbitrator, messageFor(outcome), T0 + 6 * HOUR);
    const state = topic.at(T0 + 7 * HOUR);
    return { status: state.proposals[0]!, leashVersion: state.leash?.leash.version, ignored: state.ignored.some((i) => i.ref.sequenceNumber === ref.sequenceNumber), topic };
  };

  it('acts on a ruling about a request that is challenged on Hedera', () => {
    expect(after('challenged', 'kept')).toMatchObject({ status: { state: 'in-force', how: 'upheld', decidedAt: iso(T0 + 6 * HOUR) }, leashVersion: 2, ignored: false });
    expect(after('challenged', 'broke')).toMatchObject({ status: { state: 'rejected', how: 'ruled-against' }, leashVersion: 1, ignored: false });
    // A refusal carries "upheld", so the rules would bring the request into force. scripts/court-post.ts
    // never publishes one against a challenged request (see post.test.ts).
    expect(after('challenged', 'refused')).toMatchObject({ status: { state: 'in-force', how: 'upheld' }, leashVersion: 2, ignored: false });
  });

  it('takes no step on a ruling about a request that is already in force, and lists the message as ignored', () => {
    for (const outcome of ['kept', 'broke', 'refused'] as const) {
      const result = after('in-force', outcome);
      expect(result, outcome).toMatchObject({ status: { state: 'in-force', how: 'bypass', decidedAt: iso(T0 + 10 * MINUTE) }, leashVersion: 2, ignored: true });
      // The agent still learns of it: the message is on the topic, and its head says what the court ruled.
      expect(courtRulingsOnLog(result.topic.entries, LOG.arbitrator).map((r) => r.outcome), outcome).toEqual([outcome]);
    }
  });
});
