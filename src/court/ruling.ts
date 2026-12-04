// Turns a ruling recorded by the court contract into the message the arbitrator signs on Hedera, and
// reads such a message back.
//
// A ruling message on the log says only "upheld" or "not upheld". A court has three answers, so the note
// of a court's ruling starts with a coded head that names the outcome and the court's dispute:
//
//   kleros-ruling/v1 outcome=kept dispute=226 ruling=1 chain=421614 contract=0x... | Kleros court 8 on ...
//
// Code reads the head; people read the words after the bar. readCourtRuling() is the only reader.
import { getAddress } from 'ethers';
import type { LogMessage, LogRef } from '../types.js';
import { ARBITRUM_SEPOLIA, caseUrl, COURT, txUrl } from './config.js';

export type RulingMessage = Extract<LogMessage, { type: 'ruling' }>;

/** The contract's Outcome enum, in its on-chain order. */
export const OUTCOMES = ['none', 'pending', 'kept', 'broke', 'refused'] as const;
export type CaseOutcome = (typeof OUTCOMES)[number];
export type DecidedOutcome = 'kept' | 'broke' | 'refused';

export const RULING_TAG = 'kleros-ruling/v1';

export interface CaseRecord {
  arbitrable: string; // the LeashDispute contract
  disputeId: bigint;
  requestId: string; // the proposal's id on Stakeout's log
  outcome: CaseOutcome;
  ruling: bigint; // the court's number as delivered
  ruledAt: number; // block time of the ruling, seconds since 1970; 0 while pending
  rulingTx?: string; // the transaction that delivered it, when found
}

export type RelayResult = { ok: true; message: RulingMessage } | { ok: false; why: string };

/** The court's number that each decided outcome must have beside it. Any other number is a refusal. */
const RULING_FOR = { kept: 1n, broke: 2n } as const;

/**
 * What `upheld` says for each outcome. A request is upheld when the challenge against it fails. A refusal
 * decides nothing, and a ruling message has no way to say "nothing": it is written as upheld because
 * nothing was found against the request, and the coded head says plainly that the court refused.
 * scripts/court-post.ts will not publish a refusal where the word "upheld" would change anything.
 */
const UPHELD_FOR: Record<DecidedOutcome, boolean> = { kept: true, broke: false, refused: true };

export function outcomeFromChain(value: bigint | number): CaseOutcome {
  const outcome = OUTCOMES[Number(value)];
  if (!outcome) throw new Error(`unknown outcome ${value}`);
  return outcome;
}

// ---------- the coded head ----------

/** A court's ruling as the head of a ruling note carries it. */
export interface CourtRuling {
  outcome: DecidedOutcome;
  disputeId: bigint; // the court's own id for the dispute
  ruling: bigint; // the court's number: 1 kept, 2 broke, anything else a refusal
  chainId: number; // the chain the court is on
  contract: string; // the arbitrable contract the court ruled for, checksummed
}

const agrees = (outcome: DecidedOutcome, ruling: bigint): boolean =>
  outcome === 'refused' ? ruling !== RULING_FOR.kept && ruling !== RULING_FOR.broke : ruling === RULING_FOR[outcome];

function rulingHead(r: CourtRuling): string {
  return `${RULING_TAG} outcome=${r.outcome} dispute=${r.disputeId} ruling=${r.ruling} chain=${r.chainId} contract=${r.contract}`;
}

const NUMBER = /^(0|[1-9]\d{0,77})$/;
const HEAD_KEYS = ['outcome', 'dispute', 'ruling', 'chain', 'contract'] as const;

/**
 * Reads the coded head of a ruling note. Returns null for anything that is not exactly a head this module
 * writes: a note with no head, a missing, repeated or unknown field, or an outcome that disagrees with the
 * court's number. It says nothing about who posted the note: only a message paid for by the arbitrator counts.
 */
export function readCourtRuling(note: unknown): CourtRuling | null {
  if (typeof note !== 'string') return null;
  const bar = note.indexOf(' | ');
  if (bar === -1) return null;
  const words = note.slice(0, bar).split(' ');
  if (words[0] !== RULING_TAG || words.length !== HEAD_KEYS.length + 1) return null;
  const fields = new Map<string, string>();
  for (const word of words.slice(1)) {
    const eq = word.indexOf('=');
    if (eq < 1 || fields.has(word.slice(0, eq))) return null;
    fields.set(word.slice(0, eq), word.slice(eq + 1));
  }
  const [outcome, dispute, ruling, chain, contract] = HEAD_KEYS.map((key) => fields.get(key));
  if (outcome !== 'kept' && outcome !== 'broke' && outcome !== 'refused') return null;
  if (!dispute || !ruling || !chain || !NUMBER.test(dispute) || !NUMBER.test(ruling) || !/^[1-9]\d{0,14}$/.test(chain)) return null;
  if (!contract || !/^0x[0-9a-fA-F]{40}$/.test(contract)) return null;
  let address: string;
  try {
    address = getAddress(contract);
  } catch {
    return null; // mixed case with a wrong checksum
  }
  const read: CourtRuling = { outcome, disputeId: BigInt(dispute), ruling: BigInt(ruling), chainId: Number(chain), contract: address };
  if (!agrees(read.outcome, read.ruling)) return null;
  // One spelling only: the head must be the one this module writes for these values.
  return rulingHead(read) === note.slice(0, bar) ? read : null;
}

/** A court's ruling as found on the governance topic. */
export interface CourtRulingOnLog extends CourtRuling {
  proposalId: string;
  upheld: boolean;
  note: string;
  ref: LogRef; // the ruling message; its consensus time is when the ruling became public on Hedera
}

/**
 * Every court ruling on the governance topic, oldest first: the ruling messages paid for by the arbitrator
 * whose note carries a coded head, and whose "upheld" agrees with that head. Pass `contract` to keep only
 * rulings of one court contract.
 *
 * This is how the agent learns of a court's ruling about a request that is already in force. The log's own
 * rules act on a ruling only while a request is challenged and list any other ruling as ignored, without
 * its text, so the messages have to be read here.
 */
export function courtRulingsOnLog(
  entries: readonly { msg: unknown; ref: LogRef; payer: string }[],
  arbitrator: string,
  contract?: string,
): CourtRulingOnLog[] {
  const only = contract === undefined ? undefined : getAddress(contract);
  const found: CourtRulingOnLog[] = [];
  for (const entry of entries) {
    const msg = entry.msg as Partial<RulingMessage> | null;
    if (entry.payer !== arbitrator || !msg || msg.type !== 'ruling' || typeof msg.proposalId !== 'string' || typeof msg.upheld !== 'boolean') continue;
    const ruling = readCourtRuling(msg.note);
    if (!ruling || msg.upheld !== UPHELD_FOR[ruling.outcome]) continue;
    if (only !== undefined && ruling.contract !== only) continue;
    found.push({ ...ruling, proposalId: msg.proposalId, upheld: msg.upheld, note: msg.note!, ref: entry.ref });
  }
  return found;
}

// ---------- from the contract's record to the message ----------

const SAID: Record<DecidedOutcome, string> = {
  kept: 'ruled that the agent kept its promise',
  broke: 'ruled that the agent broke its promise',
  refused: 'refused to arbitrate, so nothing was decided: the bond was unlocked, the deposit returned, and the request can be taken to court again',
};

/**
 * The ruling message for a case, or the reason there is none yet.
 *
 * A message is built only from a ruling the court has delivered to the contract, never from a vote that
 * is still open to appeal. Each of the three outcomes gives a message, and each names the court's dispute
 * id in its coded head and again in its plain words. "Upheld" is true when the challenge failed (kept),
 * false when it succeeded (broke), and true for a refusal, as explained at UPHELD_FOR above.
 *
 * `latest` is the newest case the contract holds about the same request. A "kept" ruling and a refusal
 * both leave the request open to a later case, so an older case must not be signed as the word on a
 * request once a newer case is in court or has been decided. A newer case the court refused decided
 * nothing and leaves an older "kept" standing: one case runs at a time and "broke" closes the request, so
 * every case in between was itself either kept or refused.
 */
export function rulingMessage(record: CaseRecord, latest: Pick<CaseRecord, 'disputeId' | 'requestId' | 'outcome'>): RelayResult {
  switch (record.outcome) {
    case 'none':
      return { ok: false, why: `the contract has no case for dispute ${record.disputeId}` };
    case 'pending':
      return { ok: false, why: `dispute ${record.disputeId} has no delivered ruling yet` };
    case 'kept':
    case 'broke':
    case 'refused': {
      const outcome = record.outcome;
      if (record.ruledAt <= 0) return { ok: false, why: 'the case has an outcome but no ruling time' };
      if (!agrees(outcome, record.ruling))
        return { ok: false, why: `the contract records "${outcome}" beside ruling ${record.ruling}, and the two do not agree` };
      if (latest.disputeId !== record.disputeId) {
        if (latest.requestId !== record.requestId)
          return { ok: false, why: `the contract's latest case for request ${record.requestId} is about another request (${latest.requestId || 'none'})` };
        if (outcome === 'refused' || latest.outcome !== 'refused')
          return {
            ok: false,
            why:
              `dispute ${record.disputeId} is not the latest case about request ${record.requestId}: dispute ${latest.disputeId} ` +
              `was filed later (${latest.outcome}). Only the latest case speaks for the request; look at --dispute ${latest.disputeId}`,
          };
      }
      const head = rulingHead({ outcome, disputeId: record.disputeId, ruling: record.ruling, chainId: ARBITRUM_SEPOLIA.chainId, contract: getAddress(record.arbitrable) });
      const where = record.rulingTx ? `, delivered in ${txUrl(record.rulingTx)}` : '';
      const caveat = outcome === 'refused' ? ' This message is marked upheld only because a ruling message has no third word; it does not say the promise was kept.' : '';
      return {
        ok: true,
        message: {
          v: 1,
          type: 'ruling',
          proposalId: record.requestId,
          upheld: UPHELD_FOR[outcome],
          note:
            `${head} | Kleros court ${COURT.id} on Arbitrum Sepolia ${SAID[outcome]} (dispute ${record.disputeId}, ruling ${record.ruling}${where}). ` +
            `Case: ${caseUrl(record.disputeId)}. Contract: ${getAddress(record.arbitrable)} on chain ${ARBITRUM_SEPOLIA.chainId}.${caveat}`,
          at: new Date(record.ruledAt * 1000).toISOString(),
        },
      };
    }
  }
}
