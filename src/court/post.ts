// Decides whether a court's ruling message may go on the governance topic, and says what it will do there.
//
// The message is the one line scripts/court-relay.ts prints. Publishing it is the arbitrator's act, so
// before anything is signed this file checks that the line is such a message, that the topic holds the
// request it names, that the same ruling is not there already, and what the log's own rules will make of
// it. It decides only; scripts/court-post.ts does the reading and the signing.
import type { GovernanceState } from '../log/governance.js';
import { LogMessageSchema } from '../log/schema.js';
import { readCourtRuling, type CourtRuling, type CourtRulingOnLog, type RulingMessage } from './ruling.js';

export type PostDecision =
  | { post: true; message: RulingMessage; ruling: CourtRuling; effect: string }
  | { post: false; why: string };

/** Parses the relay's line. Throws when it is not a ruling message the log would take, or carries no court ruling. */
export function relayedRuling(line: string): { message: RulingMessage; ruling: CourtRuling } {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error('not JSON: give the one line that court-relay.ts printed on standard output');
  }
  const parsed = LogMessageSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`the public log would refuse this message: ${issue ? `${issue.path.join('.') || 'message'}: ${issue.message}` : 'unknown shape'}`);
  }
  if (parsed.data.type !== 'ruling') throw new Error(`this is a ${parsed.data.type} message, not a ruling`);
  const ruling = readCourtRuling(parsed.data.note);
  if (!ruling) throw new Error('the note does not start with a court ruling head: only a message printed by court-relay.ts is posted here');
  if (parsed.data.upheld !== (ruling.outcome !== 'broke')) throw new Error(`the message says upheld=${parsed.data.upheld} beside outcome ${ruling.outcome}; the two do not agree`);
  return { message: parsed.data, ruling };
}

/**
 * Whether to publish, given the governance topic as it stands and the court rulings already on it.
 *
 * - A request the log's rules hold as challenged is waiting for exactly this: "kept" brings it into
 *   force and "broke" rejects it, which also sends the agent to exit-only.
 * - A refusal is never published against a challenged request. It decided nothing, yet the word "upheld"
 *   on it would bring the request into force. That choice belongs to the owner, who can let the request
 *   through with a bypass or leave it disputed.
 * - For a request in any other state the log's rules take no step on a ruling. The message is still
 *   published: it is the public record of what the court ruled, and the agent reads it by its coded head.
 */
export function postDecision(line: string, state: GovernanceState, already: readonly CourtRulingOnLog[]): PostDecision {
  const { message, ruling } = relayedRuling(line);
  const status = state.proposals.find((p) => p.proposal.id === message.proposalId);
  if (!status) return { post: false, why: `the governance topic holds no request ${message.proposalId} from the agent's account` };
  if (status.proposal.kind !== 'leash') return { post: false, why: `${message.proposalId} is a ${status.proposal.kind} proposal, not a leash request` };
  const twin = already.find((r) => r.proposalId === message.proposalId && r.disputeId === ruling.disputeId && r.contract === ruling.contract);
  if (twin) return { post: false, why: `the ruling of dispute ${ruling.disputeId} is already on the topic as message ${twin.ref.sequenceNumber}: ${twin.ref.url}` };

  // A refusal written as "upheld" while the request is still waiting could meet a challenge that lands
  // before it on the topic, and bring the request into force. It is posted only once the request is settled.
  if (ruling.outcome === 'refused' && status.state === 'waiting')
    return {
      post: false,
      why: `request ${message.proposalId} is still inside its challenge period on Hedera; a refusal is posted only once the request is in force or rejected, so that it can never decide a challenge.`,
    };
  if (status.state === 'challenged') {
    if (ruling.outcome === 'refused')
      return {
        post: false,
        why:
          `request ${message.proposalId} is challenged on Hedera and the court refused to arbitrate. A refusal decides nothing, but posting it would bring the request into force, ` +
          'because a ruling message can only say upheld or not. The owner decides instead: let the request through with a bypass, or leave it disputed and file a new case.',
      };
    const effect =
      ruling.outcome === 'kept'
        ? 'the request is challenged on Hedera, so this ruling brings it into force'
        : 'the request is challenged on Hedera, so this ruling rejects it, and the agent goes to exit-only until the owner re-arms it';
    return { post: true, message, ruling, effect };
  }
  return {
    post: true,
    message,
    ruling,
    effect:
      `the request is ${status.state} on Hedera, not challenged, so the log's own rules take no step on this ruling. ` +
      "It goes on the topic as the public record of the court's ruling, and the agent reads it by its coded head.",
  };
}

/**
 * Whether two ruling messages carry the same ruling: the same request, the same word, the same time and
 * the same coded head. The plain words after the head may differ, since the link to the ruling's
 * transaction is only added when it could be looked up.
 */
export function sameRuling(a: RulingMessage, b: RulingMessage): boolean {
  const head = (note: string): string => note.slice(0, Math.max(0, note.indexOf(' | ')));
  return a.proposalId === b.proposalId && a.upheld === b.upheld && a.at === b.at && head(a.note) !== '' && head(a.note) === head(b.note);
}
