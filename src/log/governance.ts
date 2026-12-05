// Governance: who may change what the agent is allowed to do, and when a change counts.
//
// This is one pure function. It takes every message on the governance topic in order, the three
// account ids that hold a role, and a time, and returns what is in force at that time: the leash,
// the state of each proposal, the market answers and the handovers. Anyone can run it over the same
// public messages and must get the same answer, so it reads nothing else: no clock, no network.
//
// What it trusts, and what it does not:
// - Who sent a message is the account that paid for it, as recorded by the network. A name written
//   inside a message is never read.
// - When a message was sent is its consensus time. Times written inside a message are never used to
//   shorten a waiting period: a proposal waits at least `challengePeriodMs` from the moment the
//   network recorded it, whatever its own `challengeEndsAt` says.
// - A message that is malformed, from the wrong account, or out of order is listed under `ignored`
//   with the reason. Nothing a stranger posts can stop the function or change the leash.
//
// The rules:
// 1. The first leash is a leash message paid by the owner.
// 2. A shorter leash (no limit raised) from the agent or the owner is a cut and counts at once.
// 3. A longer leash needs a proposal paid by the agent. It comes into force when its challenge
//    period ends unchallenged, when the arbitrator upholds it after a challenge, or when the owner
//    sends a bypass for it. A bypass counts while the proposal is waiting or challenged, never
//    after it was rejected.
// 4. A leash request is judged against the leash it was posted under. If the leash changes before
//    the request comes into force, the request lapses and has to be posted again. Without this, a
//    request posted before a cut could undo the cut an hour later.
// 5. Exit-only is a switch that only the owner's re-arm turns off. A leash that sets it and also
//    raises a limit turns the switch on and brings in nothing else. A request that comes into force
//    while the switch is on leaves it on.
// 6. A market answer or a handover counts only as a proposal that came into force. A bare `answer`
//    or `handover` message puts nothing in force.
import type { Network } from '../config.js';
import { longerOnTools } from '../leash/tools.js';
import type { Evidence, Handover, Leash, LogRef, Proposal, ProposalState, SignedLeash } from '../types.js';
import { hashOf } from './codec.js';
import { LogMessageSchema } from './schema.js';
import { isoToNanos, nanosToIso, toNanos } from './time.js';

/** The policy's challenge period. A shorter one is only for rehearsals, and is refused on mainnet. */
export const DEFAULT_CHALLENGE_PERIOD_MS = 4 * 60 * 60 * 1000;

/** One message as read from the topic. `msg` is unchecked: this module validates it itself. */
export interface GovernanceEntry {
  msg: unknown;
  ref: LogRef;
  payer: string;
}

export interface GovernanceConfig {
  owner: string; // 0.0.N, may sign leashes, bypass a waiting period and re-arm
  arbitrator: string; // 0.0.N, the only account whose rulings count
  agent: string; // 0.0.N, the only account whose proposals count
  network: Network; // a leash written for another network is ignored
  now: Date | number | string; // the state is computed as of this time; later messages are left out
  challengePeriodMs?: number; // shortest wait from a proposal's consensus time; default four hours, never less on mainnet
  topicId?: string; // when given, entries from any other topic are ignored
}

export interface LeashInForce extends SignedLeash {
  since: string; // the consensus time from which it counts
  via: 'first-leash' | 'cut' | 'exit-only' | 're-arm' | 'proposal';
  proposalId?: string;
  note?: string;
}

export interface ProposalStatus {
  proposal: Proposal;
  state: ProposalState;
  ref: LogRef; // where it was posted
  payer: string;
  digest: string; // proposalDigest() of the proposal exactly as it was published
  waitFrom: string; // the consensus time of the proposal message: its wait is counted from here, not from `proposal.at`
  challengeEndsAt: string; // the end that counts: never earlier than `waitFrom` + the period
  how?: 'unchallenged' | 'upheld' | 'bypass' | 'ruled-against' | 'lapsed' | 'refused';
  decidedAt?: string;
  why?: string;
  challenges: { ref: LogRef; payer: string; reason: string; evidence: Evidence[] }[];
  ruling?: { ref: LogRef; upheld: boolean; note: string };
  bypass?: { ref: LogRef; note: string };
}

export interface AnswerInForce {
  questionId: string;
  answer: 'yes' | 'no' | 'void';
  evidence: Evidence[];
  proposalId: string;
  since: string;
  ref: LogRef;
}

export interface HandoverInForce {
  handover: Handover;
  proposalId: string;
  since: string;
  ref: LogRef;
}

export interface IgnoredMessage {
  ref: LogRef;
  payer: string;
  type?: string;
  why: string;
}

export interface GovernanceState {
  asOf: string;
  leash: LeashInForce | null;
  leashHistory: LeashInForce[]; // every leash that was ever in force, oldest first
  proposals: ProposalStatus[]; // in the order they were posted
  answers: AnswerInForce[];
  handovers: HandoverInForce[]; // oldest first; the last one names the version in the seat
  policy: { hash: string; since: string; ref: LogRef } | null; // the owner's latest policy fingerprint
  ownerNotes: { what: 'step-up' | 'drill' | 'resolved' | 'draft-heir'; note: string; ref: LogRef }[]; // recorded, change nothing here
  ghostRunBypasses: { proposalId: string; note: string; ref: LogRef }[]; // recorded for the heir process
  ignored: IgnoredMessage[];
  nextChangeAt: string | null; // when the next waiting proposal comes into force if nobody objects
}

const GRADES = ['A', 'B', 'C', 'D'] as const;
const ACCOUNT_ID = /^\d+\.\d+\.\d+$/;

/**
 * The limits on which `next` allows more than `current`. An empty list means `next` is a cut (or
 * the same leash). Each limit has its own direction: a higher security floor is tighter, a higher
 * loss-stop percentage is looser, and switching the stop off is the loosest of all.
 */
export function longerOn(next: Leash, current: Leash): string[] {
  const longer: string[] = [];
  if (next.allowedVenues.some((venue) => !current.allowedVenues.includes(venue))) longer.push('allowedVenues');
  if (next.maxTotalUsd > current.maxTotalUsd) longer.push('maxTotalUsd');
  for (const grade of GRADES) {
    if (next.maxUsdByGrade[grade] > current.maxUsdByGrade[grade]) longer.push(`maxUsdByGrade.${grade}`);
  }
  if (next.maxMovingUsd > current.maxMovingUsd) longer.push('maxMovingUsd');
  if (next.securityFloor < current.securityFloor) longer.push('securityFloor');
  if (next.dataBudgetUsdPerDay > current.dataBudgetUsdPerDay) longer.push('dataBudgetUsdPerDay');
  if (next.paidSources.some((source) => !current.paidSources.includes(source))) longer.push('paidSources');
  // A tool the leash in force does not give, for either role. A leash without lists gives the fixed set.
  if (longerOnTools(next, current)) longer.push('tools');
  if (current.lossStopPct !== null && (next.lossStopPct === null || next.lossStopPct > current.lossStopPct)) {
    longer.push('lossStopPct');
  }
  if (current.exitOnly && !next.exitOnly) longer.push('exitOnly');
  return longer;
}

interface Tracked extends ProposalStatus {
  endNs: bigint;
  seq: number;
}

export function reduceGovernance(entries: readonly GovernanceEntry[], config: GovernanceConfig): GovernanceState {
  for (const role of ['owner', 'arbitrator', 'agent'] as const) {
    if (typeof config[role] !== 'string' || !ACCOUNT_ID.test(config[role])) {
      throw new Error(`governance config: ${role} must be an account id like 0.0.123`);
    }
  }
  const periodMs = config.challengePeriodMs ?? DEFAULT_CHALLENGE_PERIOD_MS;
  if (!Number.isSafeInteger(periodMs) || periodMs < 0) {
    throw new Error('governance config: challengePeriodMs must be a whole number of milliseconds, zero or more');
  }
  // Where real money runs, the policy's four hours is a floor that no local setting can lower:
  // otherwise two readers with different settings would disagree on whether a challenge was in
  // time, and one mistyped setting would let a request through with no time to object.
  if (config.network === 'mainnet' && periodMs < DEFAULT_CHALLENGE_PERIOD_MS) {
    throw new Error('governance config: on mainnet challengePeriodMs is at least four hours; a shorter period is for rehearsals on testnet');
  }
  const periodNs = BigInt(periodMs) * 1_000_000n;
  const nowNs = toNanos(config.now);

  let leash: LeashInForce | null = null;
  const leashHistory: LeashInForce[] = [];
  const proposals = new Map<string, Tracked>();
  const answers: AnswerInForce[] = [];
  const handovers: HandoverInForce[] = [];
  let policy: GovernanceState['policy'] = null;
  const ownerNotes: GovernanceState['ownerNotes'] = [];
  const ghostRunBypasses: GovernanceState['ghostRunBypasses'] = [];
  const ignored: IgnoredMessage[] = [];

  const ignore = (entry: GovernanceEntry, why: string, type?: string): void => {
    ignored.push({ ref: entry.ref, payer: String(entry.payer), ...(type ? { type } : {}), why });
  };

  // ----- leash changes -----

  /** Every change gets a higher version than the one before, whatever number the message carried. */
  const versionAfter = (posted: number): number => (leash && posted <= leash.leash.version ? leash.leash.version + 1 : posted);

  const lapsePendingLeashRequests = (atNs: bigint, except?: string): void => {
    for (const p of proposals.values()) {
      if (p.proposal.kind !== 'leash' || p.proposal.id === except) continue;
      if (p.state !== 'waiting' && p.state !== 'challenged') continue;
      p.state = 'rejected';
      p.how = 'lapsed';
      p.decidedAt = nanosToIso(atNs);
      p.why = 'the leash changed after this request was posted; post it again against the new leash';
    }
  };

  const setLeash = (next: LeashInForce, atNs: bigint, exceptProposal?: string): void => {
    leash = next;
    leashHistory.push(next);
    lapsePendingLeashRequests(atNs, exceptProposal);
  };

  // ----- proposals coming into force -----

  const enforce = (p: Tracked, atNs: bigint, how: 'unchallenged' | 'upheld' | 'bypass'): void => {
    const since = nanosToIso(atNs);
    const reject = (why: string): void => {
      p.state = 'rejected';
      p.how = 'refused';
      p.decidedAt = since;
      p.why = why;
    };
    const body = p.proposal.body;
    if (body.kind === 'leash') {
      // Requests lapse the moment the leash changes, so the leash here is the one the request was
      // posted under. The check is repeated because a wrong leash in force is the costliest mistake.
      if (!leash || body.leash.version !== leash.leash.version + 1) {
        reject('the leash changed after this request was posted');
        return;
      }
      const stayExitOnly = leash.leash.exitOnly && !body.leash.exitOnly;
      setLeash(
        {
          leash: { ...body.leash, exitOnly: leash.leash.exitOnly || body.leash.exitOnly },
          signedBy: p.payer,
          logRef: p.ref,
          since,
          via: 'proposal',
          proposalId: p.proposal.id,
          ...(stayExitOnly ? { note: 'exit-only stays on until the owner re-arms' } : {}),
        },
        atNs,
        p.proposal.id,
      );
    } else if (body.kind === 'market-answer') {
      if (answers.some((a) => a.questionId === body.questionId)) {
        reject('this question already has an answer in force');
        return;
      }
      answers.push({
        questionId: body.questionId,
        answer: body.answer,
        evidence: body.evidence,
        proposalId: p.proposal.id,
        since,
        ref: p.ref,
      });
    } else {
      handovers.push({ handover: body.handover, proposalId: p.proposal.id, since, ref: p.ref });
    }
    p.state = 'in-force';
    p.how = how;
    p.decidedAt = since;
  };

  /** Brings into force every waiting proposal whose period ended at or before `upToNs`, earliest first. */
  const matureUpTo = (upToNs: bigint): void => {
    for (;;) {
      let due: Tracked | undefined;
      for (const p of proposals.values()) {
        if (p.state !== 'waiting' || p.endNs > upToNs) continue;
        if (!due || p.endNs < due.endNs || (p.endNs === due.endNs && p.seq < due.seq)) due = p;
      }
      if (!due) return;
      enforce(due, due.endNs, 'unchallenged');
    }
  };

  // ----- one message -----

  const apply = (entry: GovernanceEntry, atNs: bigint): void => {
    const parsed = LogMessageSchema.safeParse(entry.msg);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      ignore(entry, `malformed: ${issue ? `${issue.path.join('.') || 'message'}: ${issue.message}` : 'not a log message'}`);
      return;
    }
    const msg = parsed.data;
    const payer = entry.payer;
    const at = nanosToIso(atNs);

    switch (msg.type) {
      case 'policy': {
        if (payer !== config.owner) return ignore(entry, 'only the owner sets the policy', msg.type);
        policy = { hash: msg.hash, since: at, ref: entry.ref };
        return;
      }

      case 'leash': {
        if (msg.leash.network !== config.network) return ignore(entry, `this leash is for ${msg.leash.network}`, msg.type);
        // A later leash message that names no tools keeps the lists in force. Without this, a cap cut written
        // from an old file would be refused as longer after a tool cut (no lists reads as the fixed set), or
        // would quietly take granted tools back. To change the tools, a message names its lists.
        const keptTools = leash !== null && msg.leash.tools === undefined && leash.leash.tools !== undefined;
        const posted = keptTools ? { ...msg.leash, tools: leash!.leash.tools } : msg.leash;
        if (!leash) {
          if (payer !== config.owner) return ignore(entry, 'the first leash must come from the owner', msg.type);
          setLeash({ leash: posted, signedBy: payer, logRef: entry.ref, since: at, via: 'first-leash' }, atNs);
          return;
        }
        const fromOwner = payer === config.owner;
        if (!fromOwner && payer !== config.agent) {
          return ignore(entry, 'only the owner or the agent may cut the leash', msg.type);
        }
        const version = versionAfter(posted.version);
        const longer = longerOn(posted, leash.leash);
        if (longer.length === 0) {
          setLeash(
            { leash: { ...posted, version }, signedBy: payer, logRef: entry.ref, since: at, via: 'cut', ...(keptTools ? { note: 'this message names no tools: the lists in force stay' } : {}) },
            atNs,
          );
          return;
        }
        // No account lengthens the leash with a leash message, the owner included: after the first
        // leash, more comes only through the agent's proposal, and the owner's way to hurry one is
        // the labelled bypass.
        if (posted.exitOnly && !leash.leash.exitOnly) {
          setLeash(
            {
              leash: { ...leash.leash, version: leash.leash.version + 1, exitOnly: true },
              signedBy: payer,
              logRef: entry.ref,
              since: at,
              via: 'exit-only',
              note: `only the exit-only switch was applied; this message also raised ${longer.join(', ')}, which needs a proposal`,
            },
            atNs,
          );
          return;
        }
        return ignore(entry, `longer than the leash in force on ${longer.join(', ')}; a longer leash needs a proposal`, msg.type);
      }

      case 'approval': {
        if (payer !== config.owner) return ignore(entry, 'only the owner sends orders', msg.type);
        // 'resolved' tells the agent that a send it could not account for was looked at; 'draft-heir' asks it to
        // draft the next version of its judgement now. Neither changes the leash.
        if (msg.what === 'step-up' || msg.what === 'drill' || msg.what === 'resolved' || msg.what === 'draft-heir') {
          ownerNotes.push({ what: msg.what, note: msg.note, ref: entry.ref });
          return;
        }
        if (!leash) return ignore(entry, 'there is no leash in force yet', msg.type);
        const wantExitOnly = msg.what === 'exit-only';
        if (leash.leash.exitOnly === wantExitOnly) {
          return ignore(entry, wantExitOnly ? 'exit-only is already on' : 'exit-only is not on, so there is nothing to re-arm', msg.type);
        }
        setLeash(
          {
            leash: { ...leash.leash, version: leash.leash.version + 1, exitOnly: wantExitOnly },
            signedBy: payer,
            logRef: entry.ref,
            since: at,
            via: wantExitOnly ? 'exit-only' : 're-arm',
            note: msg.note,
          },
          atNs,
        );
        return;
      }

      case 'proposal': {
        if (payer !== config.agent) return ignore(entry, 'only the agent may propose', msg.type);
        const proposal = msg.proposal;
        if (proposals.has(proposal.id)) return ignore(entry, `proposal id ${proposal.id} was already used`, msg.type);
        const statedEnd = isoToNanos(proposal.challengeEndsAt);
        if (statedEnd === null) return ignore(entry, 'challengeEndsAt is not a time', msg.type);
        const earliestEnd = atNs + periodNs;
        const endNs = statedEnd > earliestEnd ? statedEnd : earliestEnd;
        const tracked: Tracked = {
          proposal,
          state: 'waiting',
          ref: entry.ref,
          payer,
          digest: proposalDigest(proposal),
          waitFrom: at,
          challengeEndsAt: nanosToIso(endNs),
          challenges: [],
          endNs,
          seq: entry.ref.sequenceNumber,
        };
        proposals.set(proposal.id, tracked);
        const refuse = (why: string): void => {
          tracked.state = 'rejected';
          tracked.how = 'refused';
          tracked.decidedAt = at;
          tracked.why = why;
        };
        const body = proposal.body;
        if (body.kind === 'leash') {
          if (body.leash.network !== config.network) refuse(`the requested leash is for ${body.leash.network}`);
          else if (!leash) refuse('there is no leash in force yet; the owner signs the first one');
          else if (body.leash.version !== leash.leash.version + 1) {
            refuse(`the requested leash must carry version ${leash.leash.version + 1}, one above the leash in force`);
          }
        } else if (body.kind === 'market-answer') {
          if (answers.some((a) => a.questionId === body.questionId)) refuse('this question already has an answer in force');
        }
        return;
      }

      case 'challenge': {
        const p = proposals.get(msg.proposalId);
        if (!p) return ignore(entry, `there is no proposal ${msg.proposalId} to challenge`, msg.type);
        // Proposals whose period has ended were brought into force before this message was read,
        // so a proposal that is still waiting here is still inside its period.
        if (p.state !== 'waiting' && p.state !== 'challenged') {
          return ignore(entry, `too late: proposal ${msg.proposalId} is already ${p.state}`, msg.type);
        }
        // A proposal that was challenged in time stays open past its period, until the arbitrator
        // rules. That does not reopen the period: a challenge after its end adds nothing.
        if (atNs >= p.endNs) {
          return ignore(entry, `too late: the challenge period of proposal ${msg.proposalId} ended at ${p.challengeEndsAt}`, msg.type);
        }
        p.challenges.push({ ref: entry.ref, payer, reason: msg.reason, evidence: msg.evidence });
        p.state = 'challenged';
        return;
      }

      case 'ruling': {
        if (payer !== config.arbitrator) return ignore(entry, 'only the arbitrator rules', msg.type);
        const p = proposals.get(msg.proposalId);
        if (!p) return ignore(entry, `there is no proposal ${msg.proposalId} to rule on`, msg.type);
        if (p.state !== 'challenged') {
          return ignore(entry, `proposal ${msg.proposalId} is ${p.state}, not challenged, so there is nothing to rule on`, msg.type);
        }
        p.ruling = { ref: entry.ref, upheld: msg.upheld, note: msg.note };
        if (msg.upheld) enforce(p, atNs, 'upheld');
        else {
          p.state = 'rejected';
          p.how = 'ruled-against';
          p.decidedAt = at;
          p.why = msg.note;
        }
        return;
      }

      case 'bypass': {
        if (payer !== config.owner) return ignore(entry, 'only the owner may bypass a waiting period', msg.type);
        if (msg.target === 'ghost-run') {
          ghostRunBypasses.push({ proposalId: msg.proposalId, note: msg.note, ref: entry.ref });
          return;
        }
        const p = proposals.get(msg.proposalId);
        if (!p) return ignore(entry, `there is no proposal ${msg.proposalId} to bypass`, msg.type);
        // The owner's bypass ends the wait, and also a dispute that has not been ruled on yet. It is
        // the owner's leash and the owner's money; the bypass stays on the public record either way.
        if (p.state !== 'waiting' && p.state !== 'challenged') {
          return ignore(entry, `proposal ${msg.proposalId} is already ${p.state}`, msg.type);
        }
        p.bypass = { ref: entry.ref, note: msg.note };
        enforce(p, atNs, 'bypass');
        return;
      }

      default:
        return ignore(entry, 'not a governance message; nothing comes into force from it', msg.type);
    }
  };

  // ----- order, then replay -----

  const ordered: { entry: GovernanceEntry; atNs: bigint }[] = [];
  const seen = new Set<number>();
  for (const entry of entries) {
    const ref = entry?.ref;
    const atNs = ref ? isoToNanos(ref.consensusAt) : null;
    if (!ref || !Number.isSafeInteger(ref.sequenceNumber) || ref.sequenceNumber < 1 || atNs === null) continue;
    if (config.topicId !== undefined && ref.topicId !== config.topicId) continue;
    if (seen.has(ref.sequenceNumber)) continue;
    seen.add(ref.sequenceNumber);
    ordered.push({ entry, atNs });
  }
  ordered.sort((a, b) => a.entry.ref.sequenceNumber - b.entry.ref.sequenceNumber);

  let clockNs = 0n;
  for (const { entry, atNs } of ordered) {
    if (atNs > nowNs) continue; // not yet public at `now`
    if (atNs > clockNs) clockNs = atNs; // a topic's times never go backwards; hold the line if input does
    matureUpTo(clockNs);
    apply(entry, clockNs);
  }
  matureUpTo(nowNs);

  let nextNs: bigint | null = null;
  for (const p of proposals.values()) {
    if (p.state === 'waiting' && (nextNs === null || p.endNs < nextNs)) nextNs = p.endNs;
  }

  return {
    asOf: nanosToIso(nowNs),
    leash,
    leashHistory,
    proposals: [...proposals.values()].map(({ endNs: _endNs, seq: _seq, ...status }) => status),
    answers,
    handovers,
    policy,
    ownerNotes,
    ghostRunBypasses,
    ignored,
    nextChangeAt: nextNs === null ? null : nanosToIso(nextNs),
  };
}

/** The state of one proposal, or undefined when no valid proposal with that id was ever posted. */
export function proposalState(state: GovernanceState, proposalId: string): ProposalState | undefined {
  return state.proposals.find((p) => p.proposal.id === proposalId)?.state;
}

/**
 * The fingerprint of a proposal: sha-256 over its canonical JSON (keys sorted at every level, no
 * spaces, an absent optional field left out). Whoever holds a proposal can compute this and compare
 * it with the digest of the one on the log.
 */
export const proposalDigest = (proposal: Proposal): string => hashOf(proposal);

/** Where one proposal stands: what a part that posted it needs before it acts on it. */
export interface ProposalStanding {
  proposalId: string;
  kind: Proposal['kind'];
  state: ProposalState;
  /**
   * proposalDigest() of the proposal as it reads on the log. Ids are picked by the sender and a
   * second proposal under a used id is ignored, so the id alone does not prove that the proposal in
   * force is the one the caller holds. Equal digests do.
   */
  digest: string;
  /** The consensus time of the proposal message. The challenge period is counted from this moment. */
  waitFrom: string;
  /** When the wait ends if nobody objects: the later of the proposal's own end and `waitFrom` + the period. */
  challengeEndsAt: string;
  how?: ProposalStatus['how'];
  decidedAt?: string; // when it came into force or was rejected
  why?: string;
  ref: LogRef; // the proposal message itself
  asOf: string; // the time this answer holds for
}

/**
 * The standing of one proposal, or undefined when the state holds no valid proposal with that id.
 * Undefined is not "rejected": a proposal posted a moment ago may simply not be readable yet, so a
 * caller that gets undefined waits and asks again.
 */
export function proposalStanding(state: GovernanceState, proposalId: string): ProposalStanding | undefined {
  const p = state.proposals.find((status) => status.proposal.id === proposalId);
  if (!p) return undefined;
  return {
    proposalId,
    kind: p.proposal.kind,
    state: p.state,
    digest: p.digest,
    waitFrom: p.waitFrom,
    challengeEndsAt: p.challengeEndsAt,
    ...(p.how ? { how: p.how } : {}),
    ...(p.decidedAt ? { decidedAt: p.decidedAt } : {}),
    ...(p.why ? { why: p.why } : {}),
    ref: p.ref,
    asOf: state.asOf,
  };
}

/**
 * The owner's public bypass for one ghost run, or undefined when there is none. Only a `bypass`
 * message with target `ghost-run`, paid for by the owner, is ever listed, and `proposalId` on it
 * names the run (its run id), not the heir proposal that follows the run.
 */
export function ghostRunBypass(state: GovernanceState, runId: string): GovernanceState['ghostRunBypasses'][number] | undefined {
  return state.ghostRunBypasses.find((b) => b.proposalId === runId);
}

/** The leash that was in force at a past moment, for checking an old action against its limits. */
export function leashAt(state: GovernanceState, when: Date | number | string): LeashInForce | null {
  const atNs = toNanos(when);
  let found: LeashInForce | null = null;
  for (const entry of state.leashHistory) {
    const since = isoToNanos(entry.since);
    if (since !== null && since <= atNs) found = entry;
  }
  return found;
}
