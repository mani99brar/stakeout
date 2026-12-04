// Turns a leash request and a challenge, as they appear on Stakeout's public log, into what the court
// contract takes.
import { NETWORKS, type Network } from '../config.js';
import type { Evidence, LogMessage, Proposal } from '../types.js';
import { isoToNanos, nanosToIso } from '../log/time.js';
import { parsePromise, type PromiseCheck } from '../rules/promise.js';
import { nanosAfterHours } from '../rules/time.js';
import type { RequestOnLog } from './request.js';
import { FIELD_LIMITS, filingProblems, type CaseFields } from './template.js';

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

/**
 * The six fields of a case, checked. Throws, listing every problem, if the contract would refuse them, if
 * a time is not a real moment, or if the deadline is not the in-force time plus the hours of a promise in
 * the fixed form. The promise is quoted exactly as given: it is never trimmed or rewrapped.
 */
export function caseFields(fields: CaseFields): CaseFields {
  const problems = filingProblems(fields);
  const start = isoToNanos(fields.inForceAt);
  const end = isoToNanos(fields.deadline);
  if (problems.length === 0) {
    if (start === null) problems.push(`the in-force time is not a real moment: ${fields.inForceAt}`);
    if (end === null) problems.push(`the deadline is not a real moment: ${fields.deadline}`);
    const promise = parsePromise(fields.promise);
    if (promise && start !== null && end !== null) {
      const due = nanosToIso(nanosAfterHours(fields.inForceAt, promise.withinHours));
      if (due !== fields.deadline)
        problems.push(`the promise runs ${promise.withinHours} hours from ${fields.inForceAt}, so its deadline is ${due}, not ${fields.deadline}`);
    }
  }
  if (problems.length > 0) throw new Error(`this filing would be refused:\n- ${problems.join('\n- ')}`);
  return fields;
}

/**
 * The fields of a case about a request read from the log (see request.ts). A promise's window starts when
 * its request comes into force, so a request that is still waiting, disputed or rejected has no case to
 * answer yet. `deadline` is only needed for a promise that is not in the fixed form, whose hours code
 * cannot read.
 */
export function caseFieldsFromLog(request: RequestOnLog, deadline?: string): CaseFields {
  const id = request.proposal.id;
  if (request.state !== 'in-force' || !request.inForceAt)
    throw new Error(`leash request ${id} is ${request.state} on the log, not in force: its promise's window has not started, so there is nothing to file yet`);
  const end = request.deadline ?? deadline;
  if (!end) throw new Error(`the promise of ${id} is not in the fixed form, so its deadline cannot be worked out: give it with --deadline`);
  if (request.deadline && deadline && request.deadline !== deadline)
    throw new Error(`the log gives ${request.deadline} as the deadline of ${id}, not ${deadline}`);
  return caseFields({
    requestId: id,
    messageNumber: String(request.messageNumber),
    messageTime: request.messageTime,
    promise: request.proposal.promise!,
    inForceAt: request.inForceAt,
    deadline: end,
  });
}

/**
 * Builds the evidence string for a filing: the challenger's reason and a numbered list of public records.
 * A court case needs at least one record a juror can open, so evidence without an https link is refused.
 */
export function courtEvidence(requestId: string, reason: string, evidence: Evidence[]): string {
  if (reason.trim().length === 0) throw new Error('a challenge needs a reason');
  if (evidence.length === 0) throw new Error('a challenge needs at least one public record as evidence');
  const lines = evidence.map((e, i) => {
    if (!/^https:\/\/[^\s<>]+$/.test(e.url)) throw new Error(`evidence ${i + 1} has no https link: ${e.url}`);
    if (e.what.trim().length === 0) throw new Error(`evidence ${i + 1} does not say what its record shows`);
    // In angle brackets: the court's page shows evidence as Markdown, where a bare address is not a link.
    return `${i + 1}. ${e.what.trim()}${e.at ? ` (${e.at})` : ''}: <${e.url}>`;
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

/**
 * The reason for a filing that rests on the promise checker's reading of the record (checkPromise in
 * src/rules/promise.ts). Only a promise the checker reads as broken makes a case: "pending" and "kept"
 * give a challenger nothing to show, and the deposit would be lost. The records behind the reading go to
 * courtEvidence() beside this reason, as links a juror can open.
 */
export function reasonFromCheck(check: Pick<PromiseCheck, 'state' | 'why'>): string {
  if (check.state !== 'broken')
    throw new Error(`the promise checker reads this promise as ${check.state} (${check.why}), not broken: there is no breach to bring to court`);
  return `The public record shows the promise broken: ${check.why}.`;
}

/**
 * One public record a promise check rests on, in the shape the checker lists them: what the record is, its
 * time, and where to open it (a link, a place on a topic, a Hedera transaction id, or several of these).
 * Typed by shape only, so any list of records of this form can be turned into evidence.
 */
export interface CheckedRecord {
  at: string;
  what: string;
  url?: string;
  topicId?: string;
  sequenceNumber?: number;
  txId?: string; // "0.0.N@seconds.nanoseconds"
}

const HEDERA_TOPIC = /^0\.0\.[1-9]\d*$/;
const HEDERA_TX = /^(0\.0\.[1-9]\d*)@(\d+)\.(\d+)$/;

/**
 * The evidence list for a filing from the records a promise check rests on, oldest first, each with a link
 * a juror can open without a browser where there is one: a topic message goes to its mirror node record, a
 * transaction to the mirror node's record of it, and anything else to the link the record carries. A record
 * that cannot be opened is refused: a juror is told that a claim without a link counts for nothing.
 */
export function evidenceFromRecords(network: Network, records: readonly CheckedRecord[]): Evidence[] {
  const { mirror } = NETWORKS[network];
  return records.map((r, i) => {
    let url: string | undefined;
    if (r.topicId !== undefined && HEDERA_TOPIC.test(r.topicId) && Number.isSafeInteger(r.sequenceNumber) && r.sequenceNumber! > 0)
      url = `${mirror}/api/v1/topics/${r.topicId}/messages/${r.sequenceNumber}`;
    else if (r.txId !== undefined && HEDERA_TX.test(r.txId)) {
      const [, account, seconds, nanos] = HEDERA_TX.exec(r.txId)!;
      url = `${mirror}/api/v1/transactions/${account}-${seconds}-${nanos}`;
    } else if (r.url !== undefined && /^https:\/\/[^\s<>]+$/.test(r.url)) url = r.url;
    if (url === undefined) throw new Error(`record ${i + 1} (${r.what}) has no link, topic message or transaction a juror can open`);
    if (r.what.trim().length === 0) throw new Error(`record ${i + 1} does not say what it is`);
    return { what: r.what.trim(), url, at: r.at };
  });
}
