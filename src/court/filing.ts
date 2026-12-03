// Turns a challenge, as it appears on Stakeout's public log, into what the court contract takes.
import type { Evidence, LogMessage, Proposal } from '../types.js';
import { FIELD_LIMITS, fieldProblems, type CaseFields } from './template.js';

export type ChallengeMessage = Extract<LogMessage, { type: 'challenge' }>;

/** What the court's evidence module and its indexer read: JSON with a name and a description. */
export interface CourtEvidence {
  name: string;
  description: string;
}

/** Accepts a proposal either bare or wrapped in its log message, and checks it is a leash request with a promise. */
export function leashRequestFrom(input: unknown): Proposal {
  const maybe = input as { type?: string; proposal?: Proposal } & Partial<Proposal>;
  const proposal = (maybe.type === 'proposal' && maybe.proposal ? maybe.proposal : maybe) as Proposal;
  if (typeof proposal.id !== 'string' || proposal.id.length === 0) throw new Error('proposal has no id');
  if (proposal.kind !== 'leash') throw new Error(`proposal ${proposal.id} is not a leash request (kind: ${String(proposal.kind)})`);
  if (typeof proposal.promise !== 'string' || proposal.promise.trim().length === 0)
    throw new Error(`leash request ${proposal.id} carries no promise, so there is nothing for a court to check`);
  return proposal;
}

/** Checks a challenge message read from a file. */
export function challengeFrom(input: unknown): ChallengeMessage {
  const c = input as Partial<ChallengeMessage>;
  if (c.type !== 'challenge') throw new Error('not a challenge message');
  if (typeof c.proposalId !== 'string' || typeof c.reason !== 'string' || !Array.isArray(c.evidence))
    throw new Error('challenge message needs proposalId, reason and evidence');
  return c as ChallengeMessage;
}

/** The three fields of a case. Throws, listing every problem, if the contract would refuse them. */
export function caseFields(requestId: string, requestUrl: string, promise: string): CaseFields {
  const fields: CaseFields = { requestId, requestUrl, promise: promise.trim().replace(/\s+/g, ' ') };
  const problems = fieldProblems(fields);
  if (problems.length > 0) throw new Error(`the court contract would refuse this filing:\n- ${problems.join('\n- ')}`);
  return fields;
}

/**
 * Builds the evidence string for a filing: the challenger's reason and a numbered list of public records.
 * A court case needs at least one record a juror can open, so evidence without an https link is refused.
 */
export function courtEvidence(requestId: string, reason: string, evidence: Evidence[]): string {
  if (reason.trim().length === 0) throw new Error('a challenge needs a reason');
  if (evidence.length === 0) throw new Error('a challenge needs at least one public record as evidence');
  const lines = evidence.map((e, i) => {
    if (!/^https:\/\/\S+$/.test(e.url)) throw new Error(`evidence ${i + 1} has no https link: ${e.url}`);
    if (e.what.trim().length === 0) throw new Error(`evidence ${i + 1} does not say what its record shows`);
    return `${i + 1}. ${e.what.trim()}${e.at ? ` (${e.at})` : ''}: ${e.url}`;
  });
  const body: CourtEvidence = {
    name: `Challenge to leash request ${requestId}`,
    description: `${reason.trim()}\n\nPublic records:\n\n${lines.join('\n')}`,
  };
  const text = JSON.stringify(body);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > FIELD_LIMITS.evidence) throw new Error(`evidence is ${bytes} bytes; the contract takes at most ${FIELD_LIMITS.evidence}`);
  return text;
}
