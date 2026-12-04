// Reads one case's ruling from Arbitrum Sepolia and builds the ruling message for Hedera. It only reads.
//
// Shared by scripts/court-relay.ts, which prints the message, and scripts/court-post.ts, which checks the
// chain again before it publishes one: a message is only as good as the ruling it was read from.
import { Contract, getAddress, id, toBeHex, zeroPadValue, type JsonRpcProvider } from 'ethers';
import { KLEROS_CORE_ABI, LEASH_DISPUTE_ABI } from './abi.js';
import { courtExtraData, PERIODS, readCase } from './chain.js';
import { ARBITRUM_SEPOLIA, caseUrl, COURT } from './config.js';
import { rulingMessage, type CaseRecord, type RelayResult } from './ruling.js';

export interface RelayRead {
  disputeId?: bigint; // absent only when the request never had a case
  result: RelayResult;
  notes: string[]; // what was found on the way, for the person running the script
}

/**
 * Reads the case named by a dispute id or by a request id (then the request's latest case) and returns
 * the ruling message, or the reason there is none. Throws when the contract is not what it should be:
 * no code, another arbitrator, another court, or a record that disagrees with the court's own.
 */
export async function readRelay(provider: JsonRpcProvider, contractAddress: string, which: { disputeId?: bigint; requestId?: string }): Promise<RelayRead> {
  const address = getAddress(contractAddress);
  const notes: string[] = [];
  if ((await provider.getCode(address)) === '0x') throw new Error(`there is no contract at ${address}`);
  const contract = new Contract(address, LEASH_DISPUTE_ABI, provider);
  const core = new Contract(ARBITRUM_SEPOLIA.klerosCore, KLEROS_CORE_ABI, provider);

  // A ruling only counts if it came from the Kleros court. Anyone can deploy a look-alike contract that
  // answers to an arbitrator of their own.
  const arbitrator = (await contract.getFunction('arbitrator')()) as string;
  if (getAddress(arbitrator) !== getAddress(ARBITRUM_SEPOLIA.klerosCore))
    throw new Error(`${address} answers to ${arbitrator}, not to the Kleros court at ${ARBITRUM_SEPOLIA.klerosCore}`);
  // The message names the court the case was filed in, so the contract must file there and nowhere else.
  if (((await contract.getFunction('arbitratorExtraData')()) as string) !== courtExtraData())
    throw new Error(`${address} does not send its cases to court ${COURT.id} with ${COURT.jurors} jurors`);

  let disputeId: bigint;
  if (which.disputeId !== undefined) disputeId = which.disputeId;
  else if (which.requestId !== undefined) {
    const status = (await contract.getFunction('requestStatus')(which.requestId)) as { hasCase: boolean; disputeId: bigint };
    if (!status.hasCase) return { result: { ok: false, why: `no case was ever filed about request ${which.requestId}` }, notes };
    disputeId = status.disputeId;
  } else throw new Error('name the case by its dispute id or by its request id');

  const record: CaseRecord = await readCase(provider, address, disputeId).catch(() => {
    throw new Error(`${address} does not answer like a LeashDispute contract`);
  });
  if (which.requestId !== undefined && record.outcome !== 'none' && record.requestId !== which.requestId)
    throw new Error(`dispute ${disputeId} is about ${record.requestId}, not ${which.requestId}`);
  notes.push(`Case ${disputeId} (${caseUrl(disputeId)}), request ${record.requestId || '(none)'}: ${record.outcome}`);
  if (record.outcome === 'none') return { disputeId, result: rulingMessage(record, record), notes };

  // The court's own view, for the reader and as a cross-check.
  const d = (await core.getFunction('disputes')(disputeId)) as { arbitrated: string; period: bigint; ruled: boolean };
  if (getAddress(d.arbitrated) !== address) throw new Error(`the court's dispute ${disputeId} belongs to ${d.arbitrated}, not to ${address}`);
  notes.push(`Court: period "${PERIODS[Number(d.period)] ?? d.period}", ruling ${d.ruled ? 'delivered' : 'not delivered'}`);
  if (record.outcome === 'pending') {
    const current = (await core.getFunction('currentRuling')(disputeId)) as { ruling: bigint; tied: boolean };
    notes.push(`The vote stands at ${current.ruling}${current.tied ? ' (tied)' : ''}, which is not final while an appeal is possible.`);
    if (Number(d.period) === 4)
      notes.push('The court is ready to deliver: anyone may call executeRuling on the court for this dispute, and its keeper usually does within minutes.');
    return { disputeId, result: rulingMessage(record, record), notes };
  }

  // The contract's record must agree with the court's own final ruling before anything is relayed.
  if (!d.ruled) throw new Error('the contract holds a ruling the court says it has not delivered; not relaying it');
  const final = (await core.getFunction('currentRuling')(disputeId)) as { ruling: bigint };
  if (final.ruling !== record.ruling)
    throw new Error(`the contract recorded ruling ${record.ruling} but the court's final ruling is ${final.ruling}; not relaying it`);

  // The transaction that delivered the ruling, for the note. Best effort: public RPCs limit how far back logs go.
  try {
    const head = await provider.getBlockNumber();
    const logs = await provider.getLogs({
      address,
      topics: [id('Ruling(address,uint256,uint256)'), zeroPadValue(getAddress(arbitrator), 32), toBeHex(disputeId, 32)],
      fromBlock: Math.max(0, head - 9_000_000),
      toBlock: head,
    });
    record.rulingTx = logs[0]?.transactionHash;
  } catch {
    notes.push('(could not look up the ruling transaction; the message is built without its link)');
  }

  // A request can have several cases over time. Only the latest one may speak for it.
  const status = (await contract.getFunction('requestStatus')(record.requestId)) as { hasCase: boolean; disputeId: bigint };
  if (!status.hasCase) throw new Error(`the contract holds dispute ${disputeId} but no case for its request ${record.requestId}; not relaying it`);
  const latest = status.disputeId === disputeId ? record : await readCase(provider, address, status.disputeId);
  return { disputeId, result: rulingMessage(record, latest), notes };
}
