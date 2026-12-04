// Finds one leash request on the agent's public log and works out what a filing says about it: which
// message it is, when it came into force, and when its promise's window ends.
//
// Nothing here is typed by a person. The message number and its consensus timestamp come from the mirror
// node's record. The in-force time comes from the log's own rules (src/log/governance.ts), read over the
// same public messages a juror reads: the owner's bypass, the challenge period ending with no challenge,
// or the arbitrator upholding the request. The deadline is that time plus the hours in the promise line.
// It only reads: no key, either network.
import { NETWORKS } from '../config.js';
import type { Proposal, ProposalState } from '../types.js';
import { DEFAULT_CHALLENGE_PERIOD_MS, reduceGovernance, type GovernanceState, type ProposalStatus } from '../log/governance.js';
import { HcsLog, type ReadEntry } from '../log/hcs-log.js';
import { Mirror } from '../log/mirror.js';
import { isoToConsensus, isoToNanos, nanosToIso } from '../log/time.js';
import { parsePromise, type LeashPromise } from '../rules/promise.js';
import { nanosAfterHours } from '../rules/time.js';
import { checkPublicLog, type PublicLog } from './template.js';

export interface RequestOnLog {
  proposal: Proposal;
  messageNumber: number; // the sequence number of the request's message on the governance topic
  messageTime: string; // its consensus timestamp, "seconds.nanoseconds"
  state: ProposalState;
  how?: ProposalStatus['how']; // how it came into force or was rejected
  inForceAt?: string; // "YYYY-MM-DDTHH:MM:SS.nnnnnnnnnZ"; absent unless the request is in force
  promise: LeashPromise | null; // the promise as code reads it; null for a line that is not in the fixed form
  deadline?: string; // the in-force time plus the promise's hours; absent when either is unknown
  asOf: string; // the time up to which the log was read
}

/** What these reads need of a log. An HcsLog opened without a signer is enough. */
export type LogReader = Pick<HcsLog, 'horizon' | 'read'>;

/** The public log a deployment names, opened read-only: no key, either network. */
export function openPublicLog(log: PublicLog, mirror?: Mirror): HcsLog {
  checkPublicLog(log);
  return new HcsLog({
    network: log.network,
    topics: { calls: log.callsTopic, books: log.booksTopic, approvals: log.governanceTopic },
    mirror: mirror ?? new Mirror(NETWORKS[log.network].mirror),
  });
}

/**
 * The governance topic as the mirror node can prove it right now: every message on it, and the state the
 * log's rules make of them under the roles the deployment names. "Now" is how far the mirror node has
 * caught up, read before the messages, so every message older than it is in the read.
 */
export async function readGovernanceTopic(
  reader: LogReader,
  log: PublicLog,
  challengePeriodMs: number = DEFAULT_CHALLENGE_PERIOD_MS,
): Promise<{ entries: ReadEntry[]; state: GovernanceState }> {
  const now = await reader.horizon();
  const entries = await reader.read('approvals');
  const state = reduceGovernance(entries, {
    owner: log.owner,
    arbitrator: log.arbitrator,
    agent: log.agent,
    network: log.network,
    topicId: log.governanceTopic,
    challengePeriodMs,
    now,
  });
  return { entries, state };
}

/** One leash request as the governance state holds it. Throws when the log has no such request from the agent. */
export function requestFromState(state: GovernanceState, requestId: string): RequestOnLog {
  const status = state.proposals.find((p) => p.proposal.id === requestId);
  if (!status) throw new Error(`the governance topic holds no request ${requestId} from the agent's account`);
  if (status.proposal.kind !== 'leash') throw new Error(`${requestId} is a ${status.proposal.kind} proposal, not a leash request`);
  if (typeof status.proposal.promise !== 'string' || status.proposal.promise.trim() === '')
    throw new Error(`leash request ${requestId} carries no promise, so there is nothing for a court to check`);
  const promise = parsePromise(status.proposal.promise);
  const request: RequestOnLog = {
    proposal: status.proposal,
    messageNumber: status.ref.sequenceNumber,
    messageTime: isoToConsensus(status.ref.consensusAt),
    state: status.state,
    ...(status.how ? { how: status.how } : {}),
    promise,
    asOf: state.asOf,
  };
  if (status.state !== 'in-force' || !status.decidedAt) return request;
  const start = isoToNanos(status.decidedAt);
  if (start === null) throw new Error(`the log gives an in-force time that cannot be read: ${status.decidedAt}`);
  request.inForceAt = nanosToIso(start);
  if (promise) request.deadline = nanosToIso(nanosAfterHours(request.inForceAt, promise.withinHours));
  return request;
}

/** Reads the governance topic once and returns the request with everything a filing needs. */
export async function readRequest(reader: LogReader, log: PublicLog, requestId: string, challengePeriodMs?: number): Promise<RequestOnLog> {
  return requestFromState((await readGovernanceTopic(reader, log, challengePeriodMs)).state, requestId);
}
