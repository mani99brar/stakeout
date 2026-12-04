// Reads the ruling of one case from Arbitrum Sepolia and prints the ruling message for the arbitrator to
// sign on Hedera. It only reads: it holds no key and sends nothing on either chain.
//
//   tsx scripts/court-relay.ts --dispute <court dispute id>
//   tsx scripts/court-relay.ts --request-id <leash request id>
//
// The contract is named by --contract or STAKEOUT_LEASH_DISPUTE, or read from the record court-deploy.ts
// wrote (data/court/arbitrum-sepolia.json, or --deployment <file>). Other options: --rpc <url>.
//
// Each of the court's three outcomes gives a message: kept, broke, and refused to arbitrate. Its note starts
// with a coded head that names the outcome and the court's dispute id (see src/court/ruling.ts).
//
// The message goes to standard output as one line of JSON, and everything else to standard error, so the
// output can be piped, for instance into scripts/court-post.ts. Exit code 0 means a message was printed;
// 2 means there is none to sign yet, or ever, and the reason is on standard error.
import { getAddress } from 'ethers';
import { one, parseArgs } from '../src/court/cli.js';
import { readDeploymentRecord } from '../src/court/deployment.js';
import { readRelay } from '../src/court/relay.js';
import { arbitrumSepoliaProvider } from '../src/court/sender.js';
import { LogMessageSchema } from '../src/log/schema.js';

const say = (line: string): void => void process.stderr.write(`${line}\n`);

const args = parseArgs(process.argv.slice(2), [], ['contract', 'deployment', 'dispute', 'request-id', 'rpc']);
const named = one(args, 'contract') ?? process.env.STAKEOUT_LEASH_DISPUTE;
const contractAddress = named ? getAddress(named) : readDeploymentRecord(one(args, 'deployment'))?.leashDispute;
if (!contractAddress) throw new Error('name the contract with --contract or STAKEOUT_LEASH_DISPUTE, or run where the deployment record is');

const disputeArg = one(args, 'dispute');
const requestArg = one(args, 'request-id');
if (disputeArg !== undefined && !/^\d+$/.test(disputeArg)) throw new Error('--dispute must be a number');
if (disputeArg === undefined && requestArg === undefined) throw new Error('give --dispute <id> or --request-id <id>');

const provider = await arbitrumSepoliaProvider(one(args, 'rpc'));
const { result, notes } = await readRelay(provider, contractAddress, {
  ...(disputeArg !== undefined ? { disputeId: BigInt(disputeArg) } : {}),
  ...(requestArg !== undefined ? { requestId: requestArg } : {}),
});
for (const note of notes) say(note);

if (!result.ok) {
  say(`No ruling message: ${result.why}`);
  process.exit(2);
}
// The public log refuses a message that does not fit its schema, so the same check runs here first.
const checked = LogMessageSchema.safeParse(result.message);
if (!checked.success) throw new Error(`the public log would refuse this message: ${checked.error.issues[0]?.message ?? 'unknown shape'}`);
say('Ruling message for the arbitrator to sign on Hedera (nothing was sent). To publish it: scripts/court-post.ts');
process.stdout.write(`${JSON.stringify(checked.data)}\n`);
