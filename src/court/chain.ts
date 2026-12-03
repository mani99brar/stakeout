// Reads from Arbitrum Sepolia for the court scripts. Nothing in this file signs or sends.
import { AbiCoder, Contract, type JsonRpcProvider } from 'ethers';
import { KLEROS_CORE_ABI, LEASH_DISPUTE_ABI } from './abi.js';
import { ARBITRUM_SEPOLIA, COURT } from './config.js';
import { outcomeFromChain, type CaseRecord } from './ruling.js';

/**
 * The court reads this as three 32-byte words: court, jurors, dispute kit. It must be this 96-byte form:
 * anything under 64 bytes is silently treated as "general court, three jurors".
 */
export function courtExtraData(): string {
  return AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256', 'uint256'], [COURT.id, COURT.jurors, COURT.disputeKit]);
}

/** Refuses any chain but Arbitrum Sepolia, by asking the node itself. */
export async function assertArbitrumSepolia(provider: JsonRpcProvider): Promise<void> {
  const answer = (await provider.send('eth_chainId', [])) as string;
  const chainId = Number(BigInt(answer));
  if (chainId !== ARBITRUM_SEPOLIA.chainId)
    throw new Error(`this RPC is chain ${chainId}; the court scripts only talk to Arbitrum Sepolia (${ARBITRUM_SEPOLIA.chainId})`);
}

export interface CourtFacts {
  version: string;
  paused: boolean;
  feeForJuror: bigint;
  disabled: boolean;
  kitSupported: boolean;
  arbitrationCost: bigint; // for our extra data
}

export async function readCourt(provider: JsonRpcProvider): Promise<CourtFacts> {
  const core = new Contract(ARBITRUM_SEPOLIA.klerosCore, KLEROS_CORE_ABI, provider);
  const [version, paused, court, kitSupported, arbitrationCost] = await Promise.all([
    core.getFunction('version')() as Promise<string>,
    core.getFunction('paused')() as Promise<boolean>,
    core.getFunction('courts')(COURT.id) as Promise<{ feeForJuror: bigint; disabled: boolean }>,
    core.getFunction('isSupported')(COURT.id, COURT.disputeKit) as Promise<boolean>,
    core.getFunction('arbitrationCost')(courtExtraData()) as Promise<bigint>,
  ]);
  return { version, paused, feeForJuror: court.feeForJuror, disabled: court.disabled, kitSupported, arbitrationCost };
}

/** Reasons not to file in this court right now. Empty means it looks as expected. */
export function courtProblems(facts: CourtFacts): string[] {
  const problems: string[] = [];
  if (facts.paused) problems.push('the court is paused');
  if (facts.disabled) problems.push(`court ${COURT.id} is disabled`);
  if (!facts.kitSupported) problems.push(`court ${COURT.id} does not support dispute kit ${COURT.disputeKit}`);
  // The fee is the one check that proves the extra data reaches court 8: a misread falls back to the
  // general court, whose fee per juror is different.
  const expected = facts.feeForJuror * COURT.jurors;
  if (facts.arbitrationCost !== expected)
    problems.push(
      `the fee for our extra data is ${facts.arbitrationCost} wei, but court ${COURT.id} with ${COURT.jurors} jurors should cost ${expected} wei: the case would go to another court`,
    );
  return problems;
}

/** Reads one case from the LeashDispute contract. */
export async function readCase(provider: JsonRpcProvider, arbitrable: string, disputeId: bigint): Promise<CaseRecord> {
  const contract = new Contract(arbitrable, LEASH_DISPUTE_ABI, provider);
  const c = (await contract.getFunction('cases')(disputeId)) as {
    outcome: bigint;
    ruledAt: bigint;
    ruling: bigint;
    requestId: string;
  };
  return {
    arbitrable,
    disputeId,
    requestId: c.requestId,
    outcome: outcomeFromChain(c.outcome),
    ruling: c.ruling,
    ruledAt: Number(c.ruledAt),
  };
}

export const PERIODS = ['evidence', 'commit', 'vote', 'appeal', 'execution'] as const;
