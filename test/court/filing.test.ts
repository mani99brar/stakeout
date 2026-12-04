import { describe, expect, it } from 'vitest';
import type { Evidence, LogMessage, Proposal } from '../../src/types.js';
import { caseFields, caseFieldsFromLog, challengeFrom, courtEvidence, evidenceFromRecords, leashRequestFrom, reasonFromCheck } from '../../src/court/filing.js';
import { REHEARSAL_CASE, SAMPLE_CASE } from '../../src/court/fixture.js';
import { requestFromState } from '../../src/court/request.js';
import { isoToConsensus } from '../../src/log/time.js';
import { bypass, challenge, HOUR, iso, MINUTE, PROMISE, REQUEST_ID, T0, topicWithRequest } from './helpers.js';

const proposal = {
  id: 'leash-7',
  kind: 'leash',
  at: '2026-12-05T08:00:00Z',
  challengeEndsAt: '2026-12-05T12:00:00Z',
  promise: 'I will hold no more than $100 in any venue graded C.',
  body: { kind: 'leash', leash: {} as never, why: 'more room' },
} as Proposal;

const evidence: Evidence[] = [
  { what: 'Its deposit of 180 USDC', url: 'https://hashscan.io/mainnet/transaction/1', at: '2026-12-05T09:14:00Z' },
  { what: 'The profile grading the venue C', url: 'https://hashscan.io/mainnet/transaction/2' },
];

describe('reading a leash request', () => {
  it('takes a proposal bare or inside its log message', () => {
    const wrapped: LogMessage = { v: 1, type: 'proposal', proposal };
    expect(leashRequestFrom(proposal).id).toBe('leash-7');
    expect(leashRequestFrom(wrapped).promise).toBe(proposal.promise);
  });

  it('refuses a proposal that is not a leash request or has no promise', () => {
    expect(() => leashRequestFrom({ ...proposal, kind: 'heir' })).toThrow(/not a leash request/);
    expect(() => leashRequestFrom({ ...proposal, promise: undefined })).toThrow(/no promise/);
    expect(() => leashRequestFrom({ ...proposal, promise: '   ' })).toThrow(/no promise/);
    expect(() => leashRequestFrom({ kind: 'leash' })).toThrow(/no id/);
  });
});

describe('reading a challenge', () => {
  it('takes a challenge message and refuses anything else', () => {
    const msg: LogMessage = { v: 1, type: 'challenge', proposalId: 'leash-7', reason: 'r', evidence, at: '2026-12-05T09:30:00Z' };
    expect(challengeFrom(msg).reason).toBe('r');
    expect(() => challengeFrom({ v: 1, type: 'ruling' })).toThrow(/not a challenge/);
    expect(() => challengeFrom({ v: 1, type: 'challenge', proposalId: 'x' })).toThrow(/needs/);
  });
});

describe('the case fields', () => {
  it('passes a whole filing through unchanged, the promise word for word', () => {
    expect(caseFields(REHEARSAL_CASE)).toEqual(REHEARSAL_CASE);
    expect(caseFields(SAMPLE_CASE)).toEqual(SAMPLE_CASE);
  });

  it('throws with every reason the contract would refuse', () => {
    expect(() => caseFields({ ...REHEARSAL_CASE, requestId: 'leash 7', messageNumber: '0', promise: 'say "cheese"' })).toThrow(/request id[\s\S]*promise[\s\S]*message number/);
    expect(() => caseFields({ ...REHEARSAL_CASE, promise: 'line one\nline two' })).toThrow(/on one line/);
  });

  it('refuses a time that is in the right form but is no real moment', () => {
    expect(() => caseFields({ ...SAMPLE_CASE, inForceAt: '2026-02-30T12:00:00.000000001Z' })).toThrow(/in-force time is not a real moment/);
    expect(() => caseFields({ ...SAMPLE_CASE, deadline: '2026-12-06T25:00:00.000000001Z' })).toThrow(/deadline is not a real moment/);
  });

  it('refuses a deadline that is not the in-force time plus the hours of the promise', () => {
    expect(() => caseFields({ ...REHEARSAL_CASE, deadline: '2026-12-05T23:58:11.036870747Z' })).toThrow(
      /runs 24 hours from 2026-12-03T23:58:11.036870747Z, so its deadline is 2026-12-04T23:58:11.036870747Z, not 2026-12-05/,
    );
    expect(() => caseFields({ ...REHEARSAL_CASE, deadline: '2026-12-04T23:58:11.036870748Z' })).toThrow(/its deadline is/);
    // A promise code cannot read has no hours to check against: any later deadline passes.
    expect(caseFields({ ...SAMPLE_CASE, deadline: '2027-01-01T00:00:00.000000000Z' }).deadline).toBe('2027-01-01T00:00:00.000000000Z');
  });
});

describe('the case fields of a request read from the log', () => {
  it('takes every field from the log once the request is in force', () => {
    const topic = topicWithRequest();
    bypass(topic, T0 + 5 * MINUTE, 42);
    const fields = caseFieldsFromLog(requestFromState(topic.at(T0 + HOUR), REQUEST_ID));
    expect(fields).toEqual({
      requestId: REQUEST_ID,
      messageNumber: '2',
      messageTime: isoToConsensus(iso(T0 + MINUTE, 789)),
      promise: PROMISE,
      inForceAt: iso(T0 + 5 * MINUTE, 42),
      deadline: iso(T0 + 5 * MINUTE + 24 * HOUR, 42),
    });
    expect(() => caseFieldsFromLog(requestFromState(topic.at(T0 + HOUR), REQUEST_ID), iso(T0 + 9 * HOUR))).toThrow(/the log gives .* as the deadline/);
  });

  it('refuses a request whose window has not started', () => {
    const waiting = topicWithRequest();
    expect(() => caseFieldsFromLog(requestFromState(waiting.at(T0 + HOUR), REQUEST_ID))).toThrow(/is waiting on the log, not in force/);
    const disputed = topicWithRequest();
    challenge(disputed, T0 + 10 * MINUTE);
    expect(() => caseFieldsFromLog(requestFromState(disputed.at(T0 + 9 * HOUR), REQUEST_ID))).toThrow(/is challenged on the log, not in force/);
  });

  it('needs a deadline from the filer only for a promise that is not in the fixed form', () => {
    const topic = topicWithRequest('I will be careful for a day.');
    bypass(topic, T0 + 5 * MINUTE);
    const request = requestFromState(topic.at(T0 + HOUR), REQUEST_ID);
    expect(() => caseFieldsFromLog(request)).toThrow(/not in the fixed form[\s\S]*--deadline/);
    expect(caseFieldsFromLog(request, iso(T0 + 5 * MINUTE + 24 * HOUR)).deadline).toBe(iso(T0 + 5 * MINUTE + 24 * HOUR));
    expect(() => caseFieldsFromLog(request, iso(T0 + 5 * MINUTE))).toThrow(/later than the in-force time/);
  });
});

describe("a filing that rests on the promise checker's reading", () => {
  it('makes a reason only from a promise the checker reads as broken', () => {
    expect(reasonFromCheck({ state: 'broken', why: 'the loss stop fired at 2026-12-04T03:00:00Z' })).toBe(
      'The public record shows the promise broken: the loss stop fired at 2026-12-04T03:00:00Z.',
    );
    expect(() => reasonFromCheck({ state: 'kept', why: 'no loss stop fired' })).toThrow(/reads this promise as kept/);
    expect(() => reasonFromCheck({ state: 'pending', why: 'the window is open' })).toThrow(/no breach to bring to court/);
  });
});

describe('evidence from the records a check rests on', () => {
  const records = [
    { record: 'call', at: '2026-12-04T00:01:57.499653972Z', what: "the loss-stop rule's LEAVE call #9", topicId: '0.0.11720549', sequenceNumber: 24, url: 'https://hashscan.io/testnet/transaction/1796342517.499653972' },
    { record: 'receipt', at: '2026-12-04T00:02:00.000000001Z', what: 'the exit under call #9', txId: '0.0.11717768@1796342518.000000001' },
    { record: 'incident', at: '2026-12-04T00:03:00Z', what: 'a notice', url: 'https://status.example.org/notice/1' },
  ];

  it('links each record where a juror can open it without a browser, and keeps its time', () => {
    expect(evidenceFromRecords('testnet', records)).toEqual([
      { what: "the loss-stop rule's LEAVE call #9", url: 'https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11720549/messages/24', at: '2026-12-04T00:01:57.499653972Z' },
      { what: 'the exit under call #9', url: 'https://testnet.mirrornode.hedera.com/api/v1/transactions/0.0.11717768-1796342518-000000001', at: '2026-12-04T00:02:00.000000001Z' },
      { what: 'a notice', url: 'https://status.example.org/notice/1', at: '2026-12-04T00:03:00Z' },
    ]);
    expect(evidenceFromRecords('mainnet', records.slice(0, 1))[0]!.url).toBe('https://mainnet-public.mirrornode.hedera.com/api/v1/topics/0.0.11720549/messages/24');
  });

  it('gives evidence the filing takes, beside a reason from a broken reading', () => {
    const text = courtEvidence('leash-7', reasonFromCheck({ state: 'broken', why: 'the loss stop fired' }), evidenceFromRecords('testnet', records));
    expect(JSON.parse(text).description).toContain('1. the loss-stop rule');
  });

  it('refuses a record nobody can open', () => {
    expect(() => evidenceFromRecords('testnet', [{ at: '2026-12-04T00:00:00Z', what: 'a claim', url: 'http://plain.example' }])).toThrow(/no link/);
    expect(() => evidenceFromRecords('testnet', [{ at: '2026-12-04T00:00:00Z', what: 'a claim', topicId: '0.0.5' }])).toThrow(/no link/);
  });
});

describe('the evidence string', () => {
  it('is the JSON the court indexes: a name and a description with every link', () => {
    const parsed = JSON.parse(courtEvidence('leash-7', ' It held $180. ', evidence)) as { name: string; description: string };
    expect(parsed.name).toBe('Challenge to leash request leash-7');
    expect(parsed.description.startsWith('It held $180.\n\nPublic records:\n\n')).toBe(true);
    expect(parsed.description).toContain('1. Its deposit of 180 USDC (2026-12-05T09:14:00Z): <https://hashscan.io/mainnet/transaction/1>');
    expect(parsed.description).toContain('2. The profile grading the venue C: <https://hashscan.io/mainnet/transaction/2>');
  });

  it('keeps awkward text intact through JSON', () => {
    const parsed = JSON.parse(courtEvidence('leash-7', 'He said "no"\\ {{x}} é', evidence)) as { description: string };
    expect(parsed.description).toContain('He said "no"\\ {{x}} é');
  });

  it('refuses evidence a juror cannot open', () => {
    expect(() => courtEvidence('leash-7', 'r', [])).toThrow(/at least one/);
    expect(() => courtEvidence('leash-7', '', evidence)).toThrow(/reason/);
    expect(() => courtEvidence('leash-7', 'r', [{ what: 'a screenshot', url: 'file:///tmp/a.png' }])).toThrow(/https/);
    expect(() => courtEvidence('leash-7', 'r', [{ what: 'plain http', url: 'http://example.org' }])).toThrow(/https/);
    expect(() => courtEvidence('leash-7', 'r', [{ what: 'two links in one', url: 'https://example.org/a> <https://example.org/b' }])).toThrow(/https/);
    expect(() => courtEvidence('leash-7', 'r', [{ what: ' ', url: 'https://example.org' }])).toThrow(/what its record shows/);
  });

  it('refuses evidence larger than the contract takes', () => {
    expect(() => courtEvidence('leash-7', 'x'.repeat(8200), evidence)).toThrow(/at most 8192/);
  });
});
