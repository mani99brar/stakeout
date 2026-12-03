// What other parts ask the governance topic: what is in force right now, and where one proposal
// stands. Each answer is one read of the public topic followed by the pure reducer in
// governance.ts, so anyone can check it. Nothing here signs or needs a key.
//
//   import { readProposalStanding, readGovernance } from '../log/standing.js';
import type { HcsLog } from './hcs-log.js';
import { reduceGovernance, proposalStanding, type GovernanceState, type ProposalStanding } from './governance.js';

/** The three accounts that hold a role, as 0.0.N ids. */
export interface Roles {
  owner: string;
  arbitrator: string;
  agent: string;
}

/** The part of the log these reads use. An HcsLog opened without a signer is enough. */
export type GovernanceSource = Pick<HcsLog, 'horizon' | 'read' | 'network' | 'topics'>;

/**
 * The governance state as the mirror node can prove it right now. "Now" is the time up to which
 * the mirror node has ingested the network, read before the messages are: every message older
 * than that is in the read, so a proposal is never called unchallenged while a challenge is still
 * on its way to the mirror node.
 *
 * A read that fails throws (a MirrorError). That means "unknown", never "no leash" or "no such
 * proposal": the caller keeps what it knew and asks again.
 */
export async function readGovernance(log: GovernanceSource, roles: Roles, challengePeriodMs: number): Promise<GovernanceState> {
  const now = await log.horizon();
  const entries = await log.read('approvals');
  return reduceGovernance(entries, { ...roles, network: log.network, topicId: log.topics.approvals, challengePeriodMs, now });
}

/**
 * Where one proposal stands: its state, the digest of the proposal as published, and the consensus
 * time its wait is counted from. Undefined when no valid proposal with that id is readable yet,
 * which is not a rejection: a proposal takes a few seconds to reach the mirror node.
 */
export async function readProposalStanding(
  log: GovernanceSource,
  roles: Roles,
  challengePeriodMs: number,
  proposalId: string,
): Promise<ProposalStanding | undefined> {
  return proposalStanding(await readGovernance(log, roles, challengePeriodMs), proposalId);
}
