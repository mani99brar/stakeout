// Reads the ruling of one case from Arbitrum Sepolia and prints the ruling message for the arbitrator to
// sign on Hedera. It only reads: it holds no key and sends nothing on either chain.
//
//   tsx scripts/court-relay.ts --dispute <court dispute id>
//   tsx scripts/court-relay.ts --request-id <leash request id>
//
// The contract is named by --contract or STAKEOUT_LEASH_DISPUTE. Other options: --rpc <url>.
//
// The message goes to standard output as one line of JSON, and everything else to standard error, so the
// output can be piped. Exit code 0 means a message was printed; 2 means there is none to sign yet, or ever,
// and the reason is on standard error.
import { Contract, getAddress, id, toBeHex, zeroPadValue } from 'ethers';
import { KLEROS_CORE_ABI, LEASH_DISPUTE_ABI } from '../src/court/abi.js';
import { courtExtraData, PERIODS, readCase } from '../src/court/chain.js';
import { one, parseArgs } from '../src/court/cli.js';
import { ARBITRUM_SEPOLIA, caseUrl, COURT } from '../src/court/config.js';
import { rulingMessage } from '../src/court/ruling.js';
import { arbitrumSepoliaProvider } from '../src/court/sender.js';

const say = (line: string): void => void process.stderr.write(`${line}\n`);
const stop = (why: string): never => {
  say(`No ruling message: ${why}`);
  process.exit(2);
};

const args = parseArgs(process.argv.slice(2), [], ['contract', 'dispute', 'request-id', 'rpc']);
const contractAddress = one(args, 'contract') ?? process.env.STAKEOUT_LEASH_DISPUTE;
if (!contractAddress) throw new Error('name the contract with --contract or STAKEOUT_LEASH_DISPUTE');
const address = getAddress(contractAddress);

const provider = await arbitrumSepoliaProvider(one(args, 'rpc'));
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
const disputeArg = one(args, 'dispute');
const requestArg = one(args, 'request-id');
if (disputeArg !== undefined) {
  if (!/^\d+$/.test(disputeArg)) throw new Error('--dispute must be a number');
  disputeId = BigInt(disputeArg);
} else if (requestArg !== undefined) {
  const status = (await contract.getFunction('requestStatus')(requestArg)) as { hasCase: boolean; disputeId: bigint };
  if (!status.hasCase) stop(`no case was ever filed about request ${requestArg}`);
  disputeId = status.disputeId;
} else {
  throw new Error('give --dispute <id> or --request-id <id>');
}

const record = await readCase(provider, address, disputeId).catch(() => {
  throw new Error(`${address} does not answer like a LeashDispute contract`);
});
if (requestArg !== undefined && record.outcome !== 'none' && record.requestId !== requestArg)
  throw new Error(`dispute ${disputeId} is about ${record.requestId}, not ${requestArg}`);
say(`Case ${disputeId} (${caseUrl(disputeId)}), request ${record.requestId || '(none)'}: ${record.outcome}`);

if (record.outcome !== 'none') {
  // The court's own view, for the reader and as a cross-check.
  const d = (await core.getFunction('disputes')(disputeId)) as { arbitrated: string; period: bigint; ruled: boolean };
  if (getAddress(d.arbitrated) !== address) throw new Error(`the court's dispute ${disputeId} belongs to ${d.arbitrated}, not to ${address}`);
  say(`Court: period "${PERIODS[Number(d.period)] ?? d.period}", ruling ${d.ruled ? 'delivered' : 'not delivered'}`);
  if (record.outcome === 'pending') {
    const current = (await core.getFunction('currentRuling')(disputeId)) as { ruling: bigint; tied: boolean };
    say(`The vote stands at ${current.ruling}${current.tied ? ' (tied)' : ''}, which is not final while an appeal is possible.`);
    if (Number(d.period) === 4)
      say('The court is ready to deliver: anyone may call executeRuling on the court for this dispute, and its keeper usually does within minutes.');
  } else {
    // The contract's record must agree with the court's own final ruling before anything is relayed.
    if (!d.ruled) throw new Error('the contract holds a ruling the court says it has not delivered; not relaying it');
    const final = (await core.getFunction('currentRuling')(disputeId)) as { ruling: bigint };
    if (final.ruling !== record.ruling)
      throw new Error(`the contract recorded ruling ${record.ruling} but the court's final ruling is ${final.ruling}; not relaying it`);
  }
}

// The transaction that delivered the ruling, for the note. Best effort: public RPCs limit how far back logs go.
if (record.outcome === 'kept' || record.outcome === 'broke') {
  try {
    const latest = await provider.getBlockNumber();
    const logs = await provider.getLogs({
      address,
      topics: [id('Ruling(address,uint256,uint256)'), zeroPadValue(getAddress(arbitrator), 32), toBeHex(disputeId, 32)],
      fromBlock: Math.max(0, latest - 9_000_000),
      toBlock: latest,
    });
    record.rulingTx = logs[0]?.transactionHash;
  } catch {
    say('(could not look up the ruling transaction; the message is printed without its link)');
  }
}

// A request can have several cases over time. Only the latest one may speak for it.
let latest = record;
if (record.outcome === 'kept' || record.outcome === 'broke') {
  const status = (await contract.getFunction('requestStatus')(record.requestId)) as { hasCase: boolean; disputeId: bigint };
  if (!status.hasCase) throw new Error(`the contract holds dispute ${disputeId} but no case for its request ${record.requestId}; not relaying it`);
  if (status.disputeId !== disputeId) latest = await readCase(provider, address, status.disputeId);
}

const result = rulingMessage(record, latest);
if (!result.ok) stop(result.why);
else {
  say('Ruling message for the arbitrator to sign on Hedera (nothing was sent):');
  process.stdout.write(`${JSON.stringify(result.message)}\n`);
}
