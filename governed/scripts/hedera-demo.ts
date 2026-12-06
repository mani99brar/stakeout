// The Hedera side of the governed-account demo, on Hedera TESTNET only: the accounts, a governance log of its
// own, the owner's first leash and the test agent's requests. Nothing here touches the live agent, its topics
// or its data, and nothing is sent on Arbitrum (the book is only read).
//
//   STAKEOUT_KEYRING_SERVICE=<service> GOVERNED_OWNER_KEY=<keyring entry> GOVERNED_AGENT_KEY=<keyring entry> \
//   npx tsx scripts/hedera-demo.ts <command> [--rehearsal]
//
//   accounts            the owner sends test HBAR to the agent's address and to the arbitrator's, so the network
//                       makes their accounts (skipped for an address that has one); the three ids are recorded
//   topics              the agent creates the log's three topics (once per log)
//   first-leash         the owner signs the first leash: what the leash book holds now, in dollars
//   propose --tier <n>  the agent asks for tier n of the ladder (full scale), as a test request
//
// --rehearsal works on the rehearsal log (its own topics and record) instead of the demo log.
import { readFileSync } from 'node:fs';
import { createPublicClient, http } from 'viem';
import { arbitrumSepolia } from 'viem/chains';
import { signerFromKeyring, type Signer } from '../../src/hedera.js';
import { proposalStanding } from '../../src/log/governance.js';
import { createTopics } from '../../src/log/topics.js';
import type { RunRecord } from './lib/flow.js';
import {
  DEMO_CHALLENGE_PERIOD_MS,
  accountUrl,
  dataDirOf,
  ensureAccount,
  governance,
  hederaTxUrl,
  openLog,
  publishFirstLeash,
  publishProposal,
  publisherOf,
  recordFileOf,
  testLeashRequest,
  topicUrl,
  type LogName,
} from './lib/hedera-side.js';
import { RECORD_FILE } from './lib/live-context.js';
import { leashFromBook, loadRecord, readBook, rolesOf, saveRecord } from './lib/relay.js';
import { VENUES } from './lib/values.js';

const args = process.argv.slice(2);
const command = args[0];
const name: LogName = args.includes('--rehearsal') ? 'rehearsal' : 'demo';
const file = recordFileOf(name);
const record = loadRecord(file);
const save = (): void => saveRecord(file, record);
// The wallets of the first run on Arbitrum Sepolia: the same keys hold the same addresses on Hedera.
const run = JSON.parse(readFileSync(RECORD_FILE, 'utf8')) as RunRecord;

/** The name of a keyring entry, from the environment. A key pasted here by mistake is refused. */
function entry(variable: string): string {
  const value = process.env[variable];
  if (!value) throw new Error(`set ${variable} to the name of a keyring entry`);
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(value)) throw new Error(`${variable} must be the name of a keyring entry, not a key`);
  return value;
}

async function withSigner<T>(variable: string, job: (signer: Signer) => Promise<T>): Promise<T> {
  const signer = await signerFromKeyring('testnet', entry(variable));
  try {
    return await job(signer);
  } finally {
    signer.native.close();
  }
}

const HBAR = 100_000_000n; // tinybars

switch (command) {
  case 'accounts': {
    await withSigner('GOVERNED_OWNER_KEY', async (owner) => {
      if (owner.evmAddress.toLowerCase() !== run.owner.toLowerCase()) throw new Error('the owner key is not the owner of the first run');
      // The agent pays for its topics and its requests. The arbitrator's seat must name an account: it goes to
      // the broadcaster's address, a demo wallet that holds no role on the topic otherwise and rules on nothing here.
      const agent = await ensureAccount(owner, run.agent, 20n * HBAR);
      const arbitrator = await ensureAccount(owner, run.broadcaster, 1n * HBAR);
      const agentId = await withSigner('GOVERNED_AGENT_KEY', async (signer) => signer.accountId);
      if (agentId !== agent.accountId) throw new Error(`the agent key pays as ${agentId}, but its address belongs to ${agent.accountId}`);
      record.hedera.accounts = { owner: owner.accountId, agent: agent.accountId, arbitrator: arbitrator.accountId };
      save();
      console.log(`owner       ${owner.accountId}  ${accountUrl(owner.accountId)}`);
      console.log(`agent       ${agent.accountId}  ${accountUrl(agent.accountId)}${agent.transfer ? `  created by ${hederaTxUrl(agent.transfer)}` : '  (already there)'}`);
      console.log(`arbitrator  ${arbitrator.accountId}  ${accountUrl(arbitrator.accountId)}${arbitrator.transfer ? `  created by ${hederaTxUrl(arbitrator.transfer)}` : '  (already there)'}`);
    });
    break;
  }

  case 'topics': {
    const roles = rolesOf(record);
    await withSigner('GOVERNED_AGENT_KEY', async (agent) => {
      if (agent.accountId !== roles.agent) throw new Error(`the agent key pays as ${agent.accountId}, but the agent is ${roles.agent}`);
      const topics = await createTopics(agent, dataDirOf(name));
      record.hedera.topics = { calls: topics.calls, books: topics.books, approvals: topics.approvals, createdBy: topics.createdBy, governanceUrl: topicUrl(topics.approvals) };
      save();
      console.log(`${name} log created by the agent ${topics.createdBy}`);
      console.log(`calls       ${topics.calls}  ${topicUrl(topics.calls)}`);
      console.log(`books       ${topics.books}  ${topicUrl(topics.books)}`);
      console.log(`governance  ${topics.approvals}  ${topicUrl(topics.approvals)}`);
    });
    break;
  }

  case 'first-leash': {
    const roles = rolesOf(record);
    // Read only: the leash the book on Arbitrum Sepolia holds now.
    const client = createPublicClient({ chain: arbitrumSepolia, transport: http(process.env.ARBITRUM_SEPOLIA_RPC_URL ?? 'https://sepolia-rollup.arbitrum.io/rpc') });
    if ((await client.getChainId()) !== arbitrumSepolia.id) throw new Error('this endpoint is not Arbitrum Sepolia');
    if (!run.book) throw new Error('the first run has no leash book');
    const leash = leashFromBook(await readBook(client, run.book), VENUES);
    await withSigner('GOVERNED_OWNER_KEY', async (owner) => {
      const log = openLog(name, owner);
      const ref = await publishFirstLeash(log, publisherOf(log), roles, leash);
      record.hedera.firstLeash = { sequenceNumber: ref.sequenceNumber, consensusAt: ref.consensusAt, url: ref.url, maxTotalUsd: leash.maxTotalUsd };
      save();
      console.log(`first leash signed by the owner ${owner.accountId}: message #${ref.sequenceNumber} at ${ref.consensusAt}`);
      console.log(ref.url);
      const l = (await governance(log, roles)).leash!.leash;
      console.log(`in force: version ${l.version}, total $${l.maxTotalUsd}, grade A/B/C $${l.maxUsdByGrade.A}/$${l.maxUsdByGrade.B}/$${l.maxUsdByGrade.C}, moving $${l.maxMovingUsd}, floor ${l.securityFloor}, loss stop ${l.lossStopPct === null ? 'off' : `${l.lossStopPct}%`}`);
    });
    break;
  }

  case 'propose': {
    const roles = rolesOf(record);
    const at = args.indexOf('--tier');
    const n = Number(at > 0 ? args[at + 1] : NaN);
    if (!Number.isInteger(n) || n < 1) throw new Error('usage: hedera-demo.ts propose --tier <n>');
    await withSigner('GOVERNED_AGENT_KEY', async (agent) => {
      const log = openLog(name, agent);
      const state = await governance(log, roles);
      if (!state.leash) throw new Error('no leash in force on this log yet: run first-leash');
      const proposal = testLeashRequest(state.leash.leash, n, new Date());
      const ref = await publishProposal(publisherOf(log), roles, proposal);
      record.hedera.proposals = [...(record.hedera.proposals ?? []), { proposalId: proposal.id, tier: n, sequenceNumber: ref.sequenceNumber, consensusAt: ref.consensusAt, url: ref.url }];
      save();
      const standing = proposalStanding(await governance(log, roles), proposal.id);
      console.log(`request ${proposal.id} for tier ${n} posted by the agent ${agent.accountId}: message #${ref.sequenceNumber} at ${ref.consensusAt}`);
      console.log(ref.url);
      console.log(`on the topic: ${standing?.state ?? 'not readable yet'}${standing?.state === 'waiting' ? `; read with a ${DEMO_CHALLENGE_PERIOD_MS / 86_400_000}-day challenge period, unchallenged it would come into force at ${standing.challengeEndsAt}` : ''}`);
    });
    break;
  }

  default:
    throw new Error('usage: hedera-demo.ts <accounts | topics | first-leash | propose --tier <n>> [--rehearsal]');
}
