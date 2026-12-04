// Arbitrator command: publishes a court's ruling message on the agent's governance topic on Hedera.
//
// The message is the one line scripts/court-relay.ts prints. This script is a dry run unless --send is given:
// it checks the line, reads the ruling again from Arbitrum Sepolia, reads the governance topic, and says
// what publishing would do. With --send it then signs one topic message as the arbitrator.
//
//   Dry run:  tsx scripts/court-relay.ts --dispute <id> | tsx scripts/court-post.ts
//   Send:     tsx scripts/court-relay.ts --dispute <id> | STAKEOUT_NETWORK=<network> \
//               STAKEOUT_ARBITRATOR_KEY=<keyring entry name> tsx scripts/court-post.ts --send
//
// The line can also come from a file: --message-file <file>. The agent's public log and the contract come
// from data/court/arbitrum-sepolia.json (or --deployment <file>, or the options court-file.ts takes).
//
// What it refuses:
//   - a line that is not a court ruling message the public log would accept;
//   - a ruling the court contract does not hold, or holds differently;
//   - a ruling that is already on the topic;
//   - a refusal to arbitrate about a request that is still challenged on Hedera (the owner decides that);
//   - with --send: a network other than the log's, mainnet without the owner's confirming word
//     (STAKEOUT_CONFIRM_MAINNET=yes), and a key that is not the arbitrator's. All three are checked in that
//     order, and the first two before the keyring is touched.
//
// Exit code 0: published, or a dry run that would publish. 2: nothing to publish, with the reason.
import { readFileSync } from 'node:fs';
import { NETWORKS, netFromEnv } from '../src/config.js';
import { signerFromKeyring } from '../src/hedera.js';
import { challengePeriodFromEnv, keyNameFor } from '../src/log/cli.js';
import { HcsLog, sdkSubmitter } from '../src/log/hcs-log.js';
import { Mirror } from '../src/log/mirror.js';
import { one, parseArgs } from '../src/court/cli.js';
import { LOG_OPTIONS, resolveDeployment } from '../src/court/deployment.js';
import { postDecision, relayedRuling, sameRuling } from '../src/court/post.js';
import { readRelay } from '../src/court/relay.js';
import { openPublicLog, readGovernanceTopic } from '../src/court/request.js';
import { courtRulingsOnLog } from '../src/court/ruling.js';
import { arbitrumSepoliaProvider } from '../src/court/sender.js';
import { networkConfirmed } from './owner-lib.js';

const args = parseArgs(process.argv.slice(2), ['send'], ['message-file', 'contract', 'deployment', 'rpc', ...LOG_OPTIONS]);
const send = args.flags.has('send');

// ---------- the line, checked before anything is read from a network ----------

const file = one(args, 'message-file');
const text = readFileSync(file ?? 0, 'utf8').trim();
if (text === '') throw new Error('no message: pipe in the line court-relay.ts printed, or give --message-file <file>');
if (text.includes('\n')) throw new Error('more than one line: give exactly the one line court-relay.ts printed on standard output');
const { message, ruling } = relayedRuling(text);

const { log, contract } = resolveDeployment(args);
if (!contract) throw new Error('name the court contract with --contract or STAKEOUT_LEASH_DISPUTE, or run where the deployment record is');
if (ruling.contract !== contract) throw new Error(`the message is about a ruling for ${ruling.contract}, not for the contract ${contract}`);

// Who may sign is settled before any key is looked at.
let mainnet = false;
if (send) {
  if (netFromEnv() !== log.network) throw new Error(`the agent's public log is on Hedera ${log.network}: set STAKEOUT_NETWORK=${log.network} to sign there`);
  ({ mainnet } = networkConfirmed());
}

// ---------- the ruling, read again from the court's chain ----------

const provider = await arbitrumSepoliaProvider(one(args, 'rpc'));
const onChain = await readRelay(provider, contract, { disputeId: ruling.disputeId });
for (const note of onChain.notes) console.log(note);
if (!onChain.result.ok) throw new Error(`the court contract gives no such ruling: ${onChain.result.why}`);
if (!sameRuling(message, onChain.result.message)) throw new Error('the message does not match the ruling the court contract holds now; run court-relay.ts again');

// ---------- the governance topic, and what publishing would do ----------

const reader = openPublicLog(log);
const period = challengePeriodFromEnv();
const { entries, state } = await readGovernanceTopic(reader, log, period);
const decision = postDecision(text, state, courtRulingsOnLog(entries, log.arbitrator));
console.log(`\nGovernance topic ${log.governanceTopic} on Hedera ${log.network}, read up to ${state.asOf}`);
console.log(`Ruling: dispute ${ruling.disputeId}, ${ruling.outcome} (court ruling ${ruling.ruling}), about request ${message.proposalId}`);
if (!decision.post) {
  console.log(`Not publishing: ${decision.why}`);
  process.exit(2);
}
console.log(`Publishing it: ${decision.effect}.`);
console.log(`Message (${Buffer.byteLength(text, 'utf8')} bytes, one topic message paid for by the arbitrator ${log.arbitrator}, a fraction of a cent in HBAR):`);
console.log(`  ${JSON.stringify(decision.message)}`);

if (!send) {
  console.log('\nDry run: nothing was sent. Run again with --send, as the arbitrator, to publish it.');
  process.exit(0);
}

const signer = await signerFromKeyring(log.network, keyNameFor('arbitrator'));
try {
  if (signer.accountId !== log.arbitrator) throw new Error(`this key controls ${signer.accountId}, but the arbitrator is ${log.arbitrator}`);
  const writer = new HcsLog({
    network: log.network,
    topics: { calls: log.callsTopic, books: log.booksTopic, approvals: log.governanceTopic },
    mirror: new Mirror(NETWORKS[log.network].mirror),
    submitter: sdkSubmitter(signer, { allowMainnet: mainnet }),
  });
  const ref = await writer.publish(decision.message);
  await writer.waitUntilReadable(ref);
  console.log(`\nPublished as message ${ref.sequenceNumber} at ${ref.consensusAt}: ${ref.url}`);
  const after = await readGovernanceTopic(writer, log, period);
  const status = after.state.proposals.find((p) => p.proposal.id === decision.message.proposalId);
  console.log(`Request ${decision.message.proposalId} is now ${status?.state ?? 'unknown'}${status?.how ? ` (${status.how})` : ''} on Hedera.`);
} finally {
  signer.native.close();
}
