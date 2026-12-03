import { describe, expect, it } from 'vitest';
import type { Evidence, LogMessage, Proposal } from '../../src/types.js';
import { caseFields, challengeFrom, courtEvidence, leashRequestFrom } from '../../src/court/filing.js';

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
  it('puts a promise on one line', () => {
    const fields = caseFields('leash-7', 'https://example.org/r', '  line one\n  line two  ');
    expect(fields.promise).toBe('line one line two');
  });

  it('throws with every reason the contract would refuse', () => {
    expect(() => caseFields('leash 7', 'ftp://x', 'say "cheese"')).toThrow(/request id[\s\S]*https[\s\S]*promise/);
  });
});

describe('the evidence string', () => {
  it('is the JSON the court indexes: a name and a description with every link', () => {
    const parsed = JSON.parse(courtEvidence('leash-7', ' It held $180. ', evidence)) as { name: string; description: string };
    expect(parsed.name).toBe('Challenge to leash request leash-7');
    expect(parsed.description.startsWith('It held $180.\n\nPublic records:\n\n')).toBe(true);
    expect(parsed.description).toContain('1. Its deposit of 180 USDC (2026-12-05T09:14:00Z): https://hashscan.io/mainnet/transaction/1');
    expect(parsed.description).toContain('2. The profile grading the venue C: https://hashscan.io/mainnet/transaction/2');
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
    expect(() => courtEvidence('leash-7', 'r', [{ what: ' ', url: 'https://example.org' }])).toThrow(/what its record shows/);
  });

  it('refuses evidence larger than the contract takes', () => {
    expect(() => courtEvidence('leash-7', 'x'.repeat(8200), evidence)).toThrow(/at most 8192/);
  });
});
