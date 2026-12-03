// Turns a ruling recorded by the court contract into the message the arbitrator signs on Hedera.
import type { LogMessage } from '../types.js';
import { ARBITRUM_SEPOLIA, caseUrl, txUrl } from './config.js';

export type RulingMessage = Extract<LogMessage, { type: 'ruling' }>;

/** The contract's Outcome enum, in its on-chain order. */
export const OUTCOMES = ['none', 'pending', 'kept', 'broke', 'refused'] as const;
export type CaseOutcome = (typeof OUTCOMES)[number];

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

export function outcomeFromChain(value: bigint | number): CaseOutcome {
  const outcome = OUTCOMES[Number(value)];
  if (!outcome) throw new Error(`unknown outcome ${value}`);
  return outcome;
}

/**
 * The ruling message for a case, or the reason there is none yet.
 *
 * A proposal is "upheld" when the challenge against it fails: jurors found the agent kept its promise.
 * A message is built only from a ruling the court has delivered to the contract, never from a vote
 * that is still open to appeal. A refusal to arbitrate decides nothing, and the message has no way to
 * say that, so none is built for it.
 */
export function rulingMessage(record: CaseRecord): RelayResult {
  switch (record.outcome) {
    case 'none':
      return { ok: false, why: `the contract has no case for dispute ${record.disputeId}` };
    case 'pending':
      return { ok: false, why: `dispute ${record.disputeId} has no delivered ruling yet` };
    case 'refused':
      return {
        ok: false,
        why:
          `the court refused to arbitrate dispute ${record.disputeId} (ruling ${record.ruling}). Nothing was decided: ` +
          'the bond was unlocked, the deposit returned, and the request can be challenged again. ' +
          'A ruling message can only say upheld or not upheld, so there is none to sign for a refusal.',
      };
    case 'kept':
    case 'broke': {
      if (record.ruledAt <= 0) return { ok: false, why: 'the case has an outcome but no ruling time' };
      const upheld = record.outcome === 'kept';
      const verdict = upheld ? 'the agent kept its promise' : 'the agent broke its promise';
      const where = record.rulingTx ? `, delivered in ${txUrl(record.rulingTx)}` : '';
      return {
        ok: true,
        message: {
          v: 1,
          type: 'ruling',
          proposalId: record.requestId,
          upheld,
          note:
            `Kleros court 8 on Arbitrum Sepolia ruled that ${verdict} (dispute ${record.disputeId}, ruling ${record.ruling}` +
            `${where}). Case: ${caseUrl(record.disputeId)}. Contract: ${record.arbitrable} on chain ${ARBITRUM_SEPOLIA.chainId}.`,
          at: new Date(record.ruledAt * 1000).toISOString(),
        },
      };
    }
  }
}
