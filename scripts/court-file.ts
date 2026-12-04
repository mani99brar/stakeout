// Files a case with the LeashDispute contract on Arbitrum Sepolia: "did the agent keep the promise it made
// in this leash request?" The filing names the request, carries the evidence links, pays the court's fee
// and puts up the challenger's deposit.
//
// It is a dry run unless --send is given: it reads the request from the agent's public log on Hedera (a
// read, on either network), checks every field against the contract's rules, builds the page the jurors
// will see, simulates the call, and prints the one transaction it would send.
//
//   Dry run:  tsx scripts/court-file.ts --from 0xYourAddress --request-id <id> <the challenge>
//   Send:     STAKEOUT_CHALLENGER_KEY=<keyring entry name> tsx scripts/court-file.ts --send --request-id <id> <the challenge>
//
// The request is found on the log by its id. Its message number, its consensus timestamp, its promise, the
// time it came into force and the promise's deadline are all read from the log, never typed.
//
// The challenge, either from a file:
//   --challenge <file.json>  a challenge message: its reason and its evidence list
// or spelled out:
//   --reason "<why the promise was broken>"
//   --evidence "<what the record shows>|<https link>[|<when>]"   (repeatable)
//
// Where things are:
//   The agent's public log and the contract come from data/court/arbitrum-sepolia.json, which court-deploy.ts
//   wrote (or --deployment <file>). The contract can also be named by --contract or STAKEOUT_LEASH_DISPUTE,
//   and the log by the same seven options court-deploy.ts takes. Without a contract the script only shows
//   what the jurors would read.
//
// Other options:
//   --deadline <UTC time to the nanosecond>  only for a promise that is not in the fixed form, whose hours cannot be read
//   --rpc <url>                              another Arbitrum Sepolia RPC (or ARBITRUM_SEPOLIA_RPC)
// STAKEOUT_CHALLENGE_PERIOD_MS: the challenge period the log runs with, when it is not four hours (test networks only).
import { readFileSync } from 'node:fs';
import { Contract, Interface } from 'ethers';
import type { Evidence } from '../src/types.js';
import { challengePeriodFromEnv } from '../src/log/cli.js';
import { LEASH_DISPUTE_ABI } from '../src/court/abi.js';
import { courtExtraData, courtProblems, readCourt } from '../src/court/chain.js';
import { describePlan, many, one, parseArgs, showEth, valueWithinShown } from '../src/court/cli.js';
import { ARBITRUM_SEPOLIA, caseUrl, COURT, txUrl } from '../src/court/config.js';
import { LOG_OPTIONS, logNamingProblems, resolveDeployment } from '../src/court/deployment.js';
import { caseFieldsFromLog, challengeFrom, courtEvidence } from '../src/court/filing.js';
import { openPublicLog, readRequest } from '../src/court/request.js';
import { arbitrumSepoliaProvider, senderFor } from '../src/court/sender.js';
import { checkComposedTemplate, composeTemplate, loadTemplateText, splitTemplate, type TemplateParts } from '../src/court/template.js';

const args = parseArgs(process.argv.slice(2), ['send'], ['from', 'request-id', 'challenge', 'reason', 'evidence', 'deadline', 'contract', 'deployment', 'rpc', ...LOG_OPTIONS]);
const send = args.flags.has('send');

// ---------- the case, checked before anything touches Arbitrum ----------

const requestId = one(args, 'request-id');
if (!requestId) throw new Error('name the leash request: --request-id <id>');

let reason = one(args, 'reason');
let evidence: Evidence[] = many(args, 'evidence').map((text) => {
  const [what, url, at] = text.split('|').map((s) => s.trim());
  if (!what || !url) throw new Error(`--evidence must look like "what it shows|https://link", got: ${text}`);
  return at ? { what, url, at } : { what, url };
});
const challengeFile = one(args, 'challenge');
if (challengeFile) {
  const challenge = challengeFrom(JSON.parse(readFileSync(challengeFile, 'utf8')));
  if (challenge.proposalId !== requestId) throw new Error(`the challenge is about ${challenge.proposalId}, not ${requestId}`);
  if (reason !== undefined || evidence.length > 0) throw new Error('give the reason and evidence either in --challenge or in options, not both');
  reason = challenge.reason;
  evidence = challenge.evidence;
}
if (!reason) throw new Error('a case needs a reason: --reason or --challenge');

const { log, contract: address } = resolveDeployment(args);
if (send && !address) throw new Error('to send, name the contract with --contract or STAKEOUT_LEASH_DISPUTE, or run where the deployment record is');

console.log(`Reading request ${requestId} from governance topic ${log.governanceTopic} on Hedera ${log.network} (a read; no key)`);
const request = await readRequest(openPublicLog(log), log, requestId, challengePeriodFromEnv());
console.log(`  message ${request.messageNumber} at ${request.messageTime}: ${request.state}${request.how ? ` (${request.how})` : ''}, log read up to ${request.asOf}`);
const fields = caseFieldsFromLog(request, one(args, 'deadline'));
console.log(`  in force at ${fields.inForceAt}; the promise's window ends at ${fields.deadline}`);
if (fields.deadline > request.asOf)
  console.log(
    `  NOTE: the window is still open. Jurors look only at records up to the moment the case is created, so a promise to reach something by the deadline cannot be found broken yet, ` +
      'and a breach after today needs a new case.',
  );
const evidenceText = courtEvidence(fields.requestId, reason, evidence);

// ---------- the court and the contract, as they are right now ----------

const provider = await arbitrumSepoliaProvider(one(args, 'rpc'));
const court = await readCourt(provider);
const problems = courtProblems(court);
if (problems.length > 0) throw new Error(`not filing:\n- ${problems.join('\n- ')}`);

const courtRef = { chainId: ARBITRUM_SEPOLIA.chainId, arbitrator: ARBITRUM_SEPOLIA.klerosCore };

const show = (title: string, details: { title: string; question: string; description: string; answers: { title: string }[] }): void => {
  console.log(`\n${title}`);
  console.log(`  Title:    ${details.title}`);
  console.log(`  Question: ${details.question}`);
  console.log(`  Answers:  ${details.answers.map((a) => a.title).join(' / ')} (plus the court's own "Refuse to arbitrate")`);
  console.log('  Description:');
  console.log(details.description.split('\n').map((line) => `    ${line}`).join('\n'));
  console.log('\nEvidence sent with the filing:');
  console.log(`  ${evidenceText}`);
};

if (!address) {
  const parts = splitTemplate(loadTemplateText(), COURT.policyUri, log);
  show('What the jurors would read (from the template in this repository):', checkComposedTemplate(composeTemplate(parts, fields), courtRef));
  console.log(`\nThe court's fee right now: ${showEth(court.arbitrationCost)}. The deposit is set by the contract.`);
  console.log('No contract was named, so nothing was simulated and nothing was sent.');
  process.exit(0);
}

const sender = senderFor(provider, { send, from: one(args, 'from'), keyEnv: 'STAKEOUT_CHALLENGER_KEY' });
const contract = new Contract(address, LEASH_DISPUTE_ABI, sender.wallet ?? provider);
const read = <T>(name: string, ...a: unknown[]): Promise<T> => contract.getFunction(name)(...a) as Promise<T>;

if ((await provider.getCode(address)) === '0x') throw new Error(`there is no contract at ${address}`);
const [arbitrator, extraData, freeBond, bondPerCase, status, ...storedParts] = await Promise.all([
  read<string>('arbitrator'),
  read<string>('arbitratorExtraData'),
  read<bigint>('freeBond'),
  read<bigint>('bondPerCase'),
  read<{ state: bigint; hasCase: boolean; disputeId: bigint }>('requestStatus', fields.requestId),
  ...[0, 1, 2, 3, 4, 5, 6].map((i) => read<string>('templatePart', i)),
]);
if (arbitrator.toLowerCase() !== ARBITRUM_SEPOLIA.klerosCore.toLowerCase()) throw new Error(`${address} answers to ${arbitrator}, not to the Kleros court`);
if (extraData !== courtExtraData()) throw new Error(`${address} would not send the case to court ${COURT.id}`);
// The contract's page must point jurors at the log this request was read from.
const naming = logNamingProblems(storedParts as TemplateParts, log);
if (naming.length > 0) throw new Error(`${address} was deployed for another public log:\n- ${naming.join('\n- ')}`);
if (status.state === 1n) throw new Error(`request ${fields.requestId} is already in court: ${caseUrl(status.disputeId)}`);
if (status.state === 2n) throw new Error(`the court already found the promise in request ${fields.requestId} broken: ${caseUrl(status.disputeId)}`);
if (freeBond < bondPerCase)
  throw new Error(`the agent's side has ${showEth(freeBond)} of free bond; a case needs ${showEth(bondPerCase)}. There is nothing to win, so the contract refuses the filing.`);

// The template exactly as this contract will register it.
show('What the jurors will read:', checkComposedTemplate(composeTemplate(storedParts as TemplateParts, fields), courtRef));

const filing = [fields.requestId, fields.messageNumber, fields.messageTime, fields.promise, fields.inForceAt, fields.deadline, evidenceText] as const;
const cost = await read<{ total: bigint; arbitrationFee: bigint; deposit: bigint }>('filingCost');
const callData = new Interface(LEASH_DISPUTE_ABI).encodeFunctionData('challenge', [filing]);
const [gasPrice, balance] = await Promise.all([provider.getFeeData().then((f) => f.gasPrice ?? 0n), provider.getBalance(sender.address)]);
let gas: bigint | undefined;
let simulation = '';
try {
  gas = await provider.estimateGas({ from: sender.address, to: address, data: callData, value: cost.total });
} catch (e) {
  simulation = `the simulation failed: ${(e as Error).message.split('\n')[0]}`;
  if (send) throw new Error(`not sending: ${simulation}`);
}

console.log('');
console.log(
  describePlan(
    sender.address,
    [
      {
        what: `File the case about leash request ${fields.requestId}`,
        to: address,
        call: 'challenge(filing): the request id, message number, message time, promise, in-force time, deadline and evidence shown above',
        valueWei: cost.total,
        gas,
        note:
          `${showEth(cost.arbitrationFee)} is the court's fee and does not come back; ${showEth(cost.deposit)} is the deposit, ` +
          `lost if the jurors find the promise was kept and returned if they refuse to arbitrate. If the promise was broken the challenger collects ${showEth(bondPerCase + cost.deposit)}.` +
          (simulation ? ` NOTE: ${simulation}` : ''),
      },
    ],
    gasPrice,
  ),
);
console.log(`  Balance of ${sender.address}: ${showEth(balance)}`);

if (!send) {
  console.log('\nDry run: nothing was sent. Run again with --send to file the case.');
  process.exit(0);
}

// The cost is read again at the last moment. The total shown above is the most this run may send: if the
// court's fee rose in between, the run stops here. If it fell, the lower cost is sent. The contract forwards
// exactly the court's fee and refuses the filing if the fee rises again before it is mined.
const latest = await read<{ total: bigint }>('filingCost');
const value = valueWithinShown(cost.total, latest.total, 'the filing cost');
if (value !== cost.total) console.log(`The filing cost fell to ${showEth(value)}; sending that.`);
if (balance < value + (gas ?? 0n) * gasPrice * 2n) throw new Error(`balance too low to file: have ${showEth(balance)}`);

console.log('\nSending: challenge');
const tx = (await contract.getFunction('challenge')(filing, { value })) as {
  hash: string;
  wait(): Promise<{ status: number | null; logs: { address: string; topics: readonly string[]; data: string }[] } | null>;
};
console.log(`  ${txUrl(tx.hash)}`);
const receipt = await tx.wait();
if (!receipt || receipt.status !== 1) throw new Error('the filing failed');

const iface = new Interface(LEASH_DISPUTE_ABI);
let disputeId: bigint | undefined;
for (const entry of receipt.logs) {
  if (entry.address.toLowerCase() !== address.toLowerCase()) continue;
  const parsed = iface.parseLog({ topics: [...entry.topics], data: entry.data });
  if (parsed?.name === 'DisputeRequest') disputeId = parsed.args[1] as bigint;
}
if (disputeId === undefined) throw new Error(`the filing was mined but no dispute id was found in ${tx.hash}`);

console.log(`\nFiled. Dispute ${disputeId}: ${caseUrl(disputeId)}`);
console.log(`More evidence can be added by anyone during the evidence period, under group ${await read<bigint>('externalDisputeId', fields.requestId)} at the court's evidence module ${ARBITRUM_SEPOLIA.evidenceModule}.`);
console.log(`When the court has ruled: tsx scripts/court-relay.ts --dispute ${disputeId} --contract ${address}`);
