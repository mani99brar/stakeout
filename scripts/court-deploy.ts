// Deploys the LeashDispute contract to Arbitrum Sepolia and posts the agent's side's first bond.
//
// It is a dry run unless --send is given: it reads the court's live settings, simulates the deployment,
// and prints every transaction it would send, with values and gas. With --send it prints the same and
// then sends them, one at a time.
//
//   Dry run:  tsx scripts/court-deploy.ts --from 0xYourAddress <the agent's log>
//   Send:     STAKEOUT_COURT_KEY=<keyring entry name> tsx scripts/court-deploy.ts --send <the agent's log>
//
// The agent's log, written into every case page so jurors can tell a real leash request from a look-alike
// posted somewhere else (all three are needed, and none can be changed after deployment):
//   --hedera-network mainnet|testnet  the Hedera network the agent's public log is on
//   --log-topic 0.0.N                 the topic the agent posts its leash requests on
//   --agent-account 0.0.N             the account the agent posts them from
//
// Options (amounts in ETH):
//   --agent-side 0x..     who receives lost deposits and may withdraw the bond (default: the sender)
//   --bond-per-case 0.002 what one case locks, and what a winning challenger takes
//   --deposit 0.0005      what a challenger risks on top of the court's fee
//   --delay-hours 24      wait between announcing a bond withdrawal and making it
//   --post-bond 0.002     bond to pay in right after deployment (default: one case's worth; 0 to skip)
//   --policy-uri /ipfs/.. policy the case page links to (default: the court's own policy)
//   --rpc <url>           another Arbitrum Sepolia RPC (or ARBITRUM_SEPOLIA_RPC)
//
// Build the contract first: (cd contracts && forge build).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Contract, ContractFactory, getAddress, Interface } from 'ethers';
import { LEASH_DISPUTE_ABI } from '../src/court/abi.js';
import { courtExtraData, courtProblems, readCourt } from '../src/court/chain.js';
import { describePlan, ethToWei, one, parseArgs, showEth, type PlannedTx } from '../src/court/cli.js';
import { addressUrl, ARBITRUM_SEPOLIA, COURT, DEPLOY_DEFAULTS, TEMPLATE_DATA_MAPPINGS, txUrl } from '../src/court/config.js';
import { SAMPLE_CASE } from '../src/court/fixture.js';
import { arbitrumSepoliaProvider, senderFor } from '../src/court/sender.js';
import { checkComposedTemplate, composeTemplate, loadTemplateText, publicLogText, splitTemplate } from '../src/court/template.js';

const args = parseArgs(process.argv.slice(2), ['send'], [
  ...['from', 'agent-side', 'bond-per-case', 'deposit', 'delay-hours', 'post-bond', 'policy-uri', 'rpc'],
  ...['hedera-network', 'log-topic', 'agent-account'],
]);
const send = args.flags.has('send');

const hederaNetwork = one(args, 'hedera-network');
const logTopic = one(args, 'log-topic');
const agentAccount = one(args, 'agent-account');
if (hederaNetwork === undefined || logTopic === undefined || agentAccount === undefined)
  throw new Error("name the agent's public log: --hedera-network mainnet|testnet --log-topic 0.0.N --agent-account 0.0.N");
const publicLog = publicLogText(hederaNetwork, logTopic, agentAccount);
const MAX_DELAY_HOURS = 720n;

const provider = await arbitrumSepoliaProvider(one(args, 'rpc'));
const sender = senderFor(provider, { send, from: one(args, 'from'), keyEnv: 'STAKEOUT_COURT_KEY' });

const agentSide = getAddress(one(args, 'agent-side') ?? sender.address);
// A default applies only when its option is absent. An option given with an empty or malformed value is an error.
const amount = (name: string, otherwise: bigint): bigint => {
  const text = one(args, name);
  return text === undefined ? otherwise : ethToWei(text, name);
};
const bondPerCase = amount('bond-per-case', DEPLOY_DEFAULTS.bondPerCaseWei);
const deposit = amount('deposit', DEPLOY_DEFAULTS.challengerDepositWei);
const delayHours = one(args, 'delay-hours');
if (delayHours !== undefined && !/^\d+$/.test(delayHours)) throw new Error('--delay-hours must be a whole number');
// The wait cannot be changed after deployment, and the contract accepts any number: a mistyped one would
// leave the bond out of the agent's side's reach for good.
if (delayHours !== undefined && BigInt(delayHours) > MAX_DELAY_HOURS)
  throw new Error(`--delay-hours must be at most ${MAX_DELAY_HOURS} (30 days)`);
const delaySeconds = delayHours !== undefined ? BigInt(delayHours) * 3600n : DEPLOY_DEFAULTS.bondWithdrawalDelaySeconds;
const firstBond = amount('post-bond', bondPerCase);
const policyUri = one(args, 'policy-uri') ?? COURT.policyUri;
if (bondPerCase === 0n || deposit === 0n) throw new Error('the bond per case and the deposit must be above zero');

// The court, as it is right now.
const court = await readCourt(provider);
console.log(`Kleros court ${COURT.id} on Arbitrum Sepolia: core ${ARBITRUM_SEPOLIA.klerosCore} version ${court.version}`);
console.log(`  fee per juror ${showEth(court.feeForJuror)}; fee for ${COURT.jurors} jurors ${showEth(court.arbitrationCost)}`);
const problems = courtProblems(court);
if (problems.length > 0) throw new Error(`not deploying:\n- ${problems.join('\n- ')}`);
if (court.version !== '0.10.0')
  console.log(`  WARNING: this code was written against court version 0.10.0; the court now reports ${court.version}. Re-check the interfaces before sending.`);
if (bondPerCase <= court.arbitrationCost)
  console.log('  WARNING: the bond per case does not exceed the court fee, so a winning challenger would not be made whole.');
if (firstBond !== 0n && firstBond < bondPerCase)
  console.log('  WARNING: the first bond is less than one case locks, so no case can be filed until more is posted.');

// The template, cut into the parts the contract stores, and checked the way the court's page will read it.
const parts = splitTemplate(loadTemplateText(), policyUri, publicLog);
checkComposedTemplate(composeTemplate(parts, SAMPLE_CASE), { chainId: ARBITRUM_SEPOLIA.chainId, arbitrator: ARBITRUM_SEPOLIA.klerosCore });

const artifactUrl = new URL('../contracts/out/LeashDispute.sol/LeashDispute.json', import.meta.url);
let artifact: { abi: unknown[]; bytecode: { object: string } };
try {
  artifact = JSON.parse(readFileSync(artifactUrl, 'utf8')) as typeof artifact;
} catch {
  throw new Error('compiled contract not found: run `forge build` inside contracts/ first');
}

const constructorArgs = [
  ARBITRUM_SEPOLIA.klerosCore,
  ARBITRUM_SEPOLIA.disputeTemplateRegistry,
  ARBITRUM_SEPOLIA.evidenceModule,
  courtExtraData(),
  agentSide,
  bondPerCase,
  deposit,
  delaySeconds,
  parts,
  TEMPLATE_DATA_MAPPINGS,
] as const;
const factory = new ContractFactory(new Interface(artifact.abi as string[]), artifact.bytecode.object);
const deployTx = await factory.getDeployTransaction(...constructorArgs);

const [gasPrice, balance, deployGas] = await Promise.all([
  provider.getFeeData().then((f) => f.gasPrice ?? 0n),
  provider.getBalance(sender.address),
  provider.estimateGas({ from: sender.address, data: deployTx.data }),
]);

const plan: PlannedTx[] = [
  {
    what: 'Deploy LeashDispute',
    to: '(new contract)',
    call:
      `constructor(arbitrator ${ARBITRUM_SEPOLIA.klerosCore}, templateRegistry ${ARBITRUM_SEPOLIA.disputeTemplateRegistry}, ` +
      `evidenceModule ${ARBITRUM_SEPOLIA.evidenceModule}, extraData court ${COURT.id} / ${COURT.jurors} jurors / kit ${COURT.disputeKit}, ` +
      `agentSide ${agentSide}, bondPerCase ${showEth(bondPerCase)}, challengerDeposit ${showEth(deposit)}, ` +
      `bondWithdrawalDelay ${delaySeconds} s, template of ${parts.join('').length} characters with policy ${policyUri}, naming the agent's log as ${publicLog})`,
    valueWei: 0n,
    gas: deployGas,
  },
];
if (firstBond !== 0n)
  plan.push({
    what: "Post the agent's side's bond",
    to: '(the new contract)',
    call: 'postBond()',
    valueWei: firstBond,
    note: 'gas cannot be estimated before the contract exists; it is a small call',
  });

console.log('');
console.log(describePlan(sender.address, plan, gasPrice));
console.log(`  Balance of ${sender.address}: ${showEth(balance)}`);

if (!send) {
  console.log('\nDry run: nothing was sent. Run again with --send to send these transactions.');
  process.exit(0);
}

const wallet = sender.wallet!;
const needed = deployGas * gasPrice * 2n + firstBond;
if (balance < needed) throw new Error(`balance too low: have ${showEth(balance)}, want at least ${showEth(needed)} (twice the estimated gas, plus the bond)`);

console.log('\nSending 1: deploy');
const deployed = await wallet.sendTransaction({ data: deployTx.data });
console.log(`  ${txUrl(deployed.hash)}`);
const deployReceipt = await deployed.wait();
if (!deployReceipt || deployReceipt.status !== 1 || !deployReceipt.contractAddress) throw new Error('deployment failed');
const address = deployReceipt.contractAddress;
console.log(`  LeashDispute at ${address} (${addressUrl(address)})`);

// Read back what the chain stored before putting any money in.
const contract = new Contract(address, LEASH_DISPUTE_ABI, wallet);
const stored = await Promise.all([0, 1, 2, 3].map((i) => contract.getFunction('templatePart')(i) as Promise<string>));
const storedExtra = (await contract.getFunction('arbitratorExtraData')()) as string;
const storedAgent = (await contract.getFunction('agentSide')()) as string;
if (stored.some((p, i) => p !== parts[i]) || storedExtra !== courtExtraData() || storedAgent !== agentSide)
  throw new Error(`the deployed contract at ${address} does not hold what was sent; not posting a bond to it`);

let bondTx: string | undefined;
if (firstBond !== 0n) {
  console.log('Sending 2: postBond');
  const posted = await contract.getFunction('postBond')({ value: firstBond });
  bondTx = (posted as { hash: string }).hash;
  console.log(`  ${txUrl(bondTx)}`);
  const receipt = await (posted as { wait(): Promise<{ status: number | null } | null> }).wait();
  if (!receipt || receipt.status !== 1) throw new Error('posting the bond failed');
}

const record = {
  chainId: ARBITRUM_SEPOLIA.chainId,
  leashDispute: address,
  deployTx: deployed.hash,
  bondTx,
  agentSide,
  bondPerCaseWei: bondPerCase.toString(),
  challengerDepositWei: deposit.toString(),
  bondWithdrawalDelaySeconds: delaySeconds.toString(),
  policyUri,
  publicLog,
  deployedAt: new Date().toISOString(),
};
mkdirSync(new URL('../data/court/', import.meta.url), { recursive: true });
writeFileSync(new URL('../data/court/arbitrum-sepolia.json', import.meta.url), JSON.stringify(record, null, 2) + '\n');
console.log('\nDone. Saved to data/court/arbitrum-sepolia.json. For the other court scripts:');
console.log(`  export STAKEOUT_LEASH_DISPUTE=${address}`);
