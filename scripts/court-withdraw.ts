// Collects what the LeashDispute contract owes one address after a ruling: a challenger's winnings or
// returned deposit, or the deposits the agent's side won. The bond itself is not paid out here: bond that
// a ruling unlocked stays in the contract as free bond for the next case.
//
// It is a dry run unless --send is given: it reads what is owed and prints the one transaction it would send.
//
//   Dry run:  tsx scripts/court-withdraw.ts --from 0xAddress
//   Send, as the challenger:    STAKEOUT_CHALLENGER_KEY=<keyring entry name> tsx scripts/court-withdraw.ts --send
//   Send, as the agent's side:  STAKEOUT_COURT_KEY=<keyring entry name> tsx scripts/court-withdraw.ts --send --agent-side
//
// The contract is named by --contract or STAKEOUT_LEASH_DISPUTE, or read from the record court-deploy.ts
// wrote (data/court/arbitrum-sepolia.json, or --deployment <file>). Other options: --rpc <url>.
import { Contract, getAddress, Interface } from 'ethers';
import { LEASH_DISPUTE_ABI } from '../src/court/abi.js';
import { describePlan, one, parseArgs, showEth } from '../src/court/cli.js';
import { ARBITRUM_SEPOLIA, txUrl } from '../src/court/config.js';
import { readDeploymentRecord } from '../src/court/deployment.js';
import { arbitrumSepoliaProvider, senderFor } from '../src/court/sender.js';

const args = parseArgs(process.argv.slice(2), ['send', 'agent-side'], ['from', 'contract', 'deployment', 'rpc']);
const send = args.flags.has('send');
const named = one(args, 'contract') ?? process.env.STAKEOUT_LEASH_DISPUTE;
const contractAddress = named ? getAddress(named) : readDeploymentRecord(one(args, 'deployment'))?.leashDispute;
if (!contractAddress) throw new Error('name the contract with --contract or STAKEOUT_LEASH_DISPUTE, or run where the deployment record is');

const provider = await arbitrumSepoliaProvider(one(args, 'rpc'));
const sender = senderFor(provider, { send, from: one(args, 'from'), keyEnv: args.flags.has('agent-side') ? 'STAKEOUT_COURT_KEY' : 'STAKEOUT_CHALLENGER_KEY' });
if ((await provider.getCode(contractAddress)) === '0x') throw new Error(`there is no contract at ${contractAddress}`);
const contract = new Contract(contractAddress, LEASH_DISPUTE_ABI, sender.wallet ?? provider);
const arbitrator = (await contract.getFunction('arbitrator')()) as string;
if (getAddress(arbitrator) !== getAddress(ARBITRUM_SEPOLIA.klerosCore)) throw new Error(`${contractAddress} answers to ${arbitrator}, not to the Kleros court`);

const [owed, freeBond, lockedBond] = await Promise.all([
  contract.getFunction('owed')(sender.address) as Promise<bigint>,
  contract.getFunction('freeBond')() as Promise<bigint>,
  contract.getFunction('lockedBond')() as Promise<bigint>,
]);
console.log(`LeashDispute ${contractAddress}: free bond ${showEth(freeBond)}, bond locked in open cases ${showEth(lockedBond)}`);
console.log(`Owed to ${sender.address}: ${showEth(owed)}`);
if (owed === 0n) {
  console.log('Nothing to collect.');
  process.exit(0);
}

const data = new Interface(LEASH_DISPUTE_ABI).encodeFunctionData('withdraw', []);
const [gasPrice, gas] = await Promise.all([
  provider.getFeeData().then((f) => f.gasPrice ?? 0n),
  provider.estimateGas({ from: sender.address, to: contractAddress, data }),
]);
console.log('');
console.log(describePlan(sender.address, [{ what: 'Collect what the contract owes this address', to: contractAddress, call: 'withdraw()', valueWei: 0n, gas, note: `${showEth(owed)} comes back to the sender` }], gasPrice));

if (!send) {
  console.log('\nDry run: nothing was sent. Run again with --send to collect.');
  process.exit(0);
}
console.log('\nSending: withdraw');
const tx = (await contract.getFunction('withdraw')()) as { hash: string; wait(): Promise<{ status: number | null } | null> };
console.log(`  ${txUrl(tx.hash)}`);
const receipt = await tx.wait();
if (!receipt || receipt.status !== 1) throw new Error('the withdrawal failed');
console.log(`Collected ${showEth(owed)}.`);
