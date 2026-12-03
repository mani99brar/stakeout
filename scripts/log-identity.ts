// Gives the agent's account an on-chain identity: an HCS-11 profile, stored as an HCS-1 file on
// its own topic, naming the agent by an HCS-14 universal agent id. See src/log/identity.ts.
//
//   quote <account id>    read-only: what this identity costs, next to an ERC-8004 registration
//   create [--name ..] [--model ..] [--replace]
//                         testnet: create the profile topic, write the profile, point the account memo at it
//   show <account id>     read-only: follow the memo to the profile and check every link
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_AGENT_KEY=<keyring entry> npx tsx scripts/log-identity.ts create
import { AccountUpdateTransaction, TopicCreateTransaction, TopicMessageSubmitTransaction } from '@hiero-ledger/sdk';
import { Interface, JsonRpcProvider } from 'ethers';
import { NETWORKS, netFromEnv, weiToTinybar, type Network } from '../src/config.js';
import { signerFromKeyring } from '../src/hedera.js';
import { KEY_NAMES } from '../src/keys.js';
import { testnetOnly, topicUrl, txUrl } from '../src/log/cli.js';
import { agentUaid, buildProfile, hcs1Encode, profileMemo, profileTopicFromMemo, readIdentity, type AgentProfile } from '../src/log/identity.js';
import { Mirror } from '../src/log/mirror.js';
import { readTopicRecord } from '../src/log/topics.js';

// The ERC-8004 identity registry: one address on every test network, including Hedera testnet.
const ERC8004_TESTNET_REGISTRY = '0x8004A818BFB912233c491871b3d84c89A494BD9e';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const [command, target] = args;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface AccountInfo {
  memo: string;
  evm_address: string;
  key: { _type: string; key: string };
}

async function accountInfo(mirror: Mirror, accountId: string): Promise<AccountInfo> {
  const info = (await mirror.get(`/api/v1/accounts/${accountId}`)) as AccountInfo;
  if (info.key?._type !== 'ECDSA_SECP256K1') throw new Error(`account ${accountId} does not have a single secp256k1 key`);
  return info;
}

function profileFor(network: Network, accountId: string, info: AccountInfo): AgentProfile {
  const topics = readTopicRecord(network);
  return buildProfile({
    displayName: flag('name') ?? 'Stakeout',
    uaid: agentUaid(network, accountId, info.key.key),
    bio: 'An AI security agent that grades venues for risk, places its own money by those grades inside its owner’s signed limits, and says each move on a public log before it makes it.',
    model: flag('model') ?? process.env.STAKEOUT_MODEL ?? 'claude',
    properties: {
      network,
      evmAddress: info.evm_address,
      ...(topics && topics.createdBy === accountId ? { publicLog: { calls: topics.calls, books: topics.books, governance: topics.approvals } } : {}),
    },
  });
}

async function quote(network: Network, accountId: string): Promise<void> {
  const mirror = new Mirror(NETWORKS[network].mirror);
  const info = await accountInfo(mirror, accountId);
  const profile = profileFor(network, accountId, info);
  const file = Buffer.from(JSON.stringify(profile));
  const { messages } = hcs1Encode(file, 'application/json');
  const rate = (await mirror.get('/api/v1/network/exchangerate')) as { current_rate: { cent_equivalent: number; hbar_equivalent: number } };
  const usdPerHbar = rate.current_rate.cent_equivalent / rate.current_rate.hbar_equivalent / 100;

  // Hedera's published fee schedule, in dollars: a topic with one key, a message, an account update.
  const hcsUsd = 0.02 + 0.0008 * messages.length + 0.00022;
  console.log(`profile: ${file.length} bytes of JSON, ${messages.length} HCS-1 message(s)`);
  console.log(`HCS-11 + HCS-1 + HCS-14: 1 topic + ${messages.length} message(s) + 1 account update = about $${hcsUsd.toFixed(4)} = ${(hcsUsd / usdPerHbar).toFixed(3)} HBAR; works on testnet and mainnet`);

  if (network !== 'testnet') {
    console.log('ERC-8004: the registry is not deployed on Hedera mainnet');
    return;
  }
  const registration = {
    type: 'https://eips.ethereum.org/EIPS/eip-8004#registration-v1',
    name: profile.display_name,
    description: profile.bio,
    image: '',
    services: [],
    x402Support: true,
    active: true,
    registrations: [],
  };
  const uri = `data:application/json;base64,${Buffer.from(JSON.stringify(registration)).toString('base64')}`;
  const cfg = NETWORKS[network];
  const provider = new JsonRpcProvider(cfg.jsonRpc[0], cfg.chainId, { staticNetwork: true });
  const data = new Interface(['function register(string agentURI) returns (uint256)']).encodeFunctionData('register', [uri]);
  const gas = await provider.estimateGas({ from: info.evm_address, to: ERC8004_TESTNET_REGISTRY, data });
  const gasPriceWei = BigInt((await provider.send('eth_gasPrice', [])) as string);
  const tinybar = gas * weiToTinybar(gasPriceWei);
  const hbar = Number(tinybar) / 1e8;
  console.log(
    `ERC-8004 register(agentURI) with the file inline: ${gas} gas x ${weiToTinybar(gasPriceWei)} tinybar = ${hbar.toFixed(3)} HBAR = about $${(hbar * usdPerHbar).toFixed(4)}; ` +
      'a second transaction is needed to write the agent id back into the file; the registry is on Hedera testnet only, not mainnet',
  );
}

async function create(): Promise<void> {
  const network = testnetOnly();
  const mirror = new Mirror(NETWORKS[network].mirror);
  const signer = await signerFromKeyring(network, KEY_NAMES.agent);
  try {
    const accountId = signer.accountId;
    const info = await accountInfo(mirror, accountId);
    const existing = profileTopicFromMemo(info.memo);
    if (existing && !args.includes('--replace')) throw new Error(`account ${accountId} already points at profile topic ${existing}; pass --replace to write a new one`);
    if (info.memo && !existing && !args.includes('--replace')) throw new Error(`account ${accountId} has another memo ("${info.memo}"); pass --replace to overwrite it`);

    const profile = profileFor(network, accountId, info);
    const { memo, messages } = hcs1Encode(Buffer.from(JSON.stringify(profile)), 'application/json');
    const client = signer.native;
    const key = client.operatorPublicKey;
    if (!key) throw new Error('the signer has no operator key');

    // An HCS-1 topic: the account's key as submit key, no admin key, the file's hash in the memo.
    const created = await new TopicCreateTransaction().setTopicMemo(memo).setSubmitKey(key).execute(client);
    const topicId = (await created.getReceipt(client)).topicId?.toString();
    if (!topicId) throw new Error('creating the profile topic returned no topic id');
    console.log(`profile topic ${topicId}  ${topicUrl(network, topicId)}  tx ${txUrl(network, created.transactionId.toString())}`);

    for (const message of messages) {
      const sent = await new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(message).execute(client);
      await sent.getReceipt(client);
      console.log(`profile chunk written  tx ${txUrl(network, sent.transactionId.toString())}`);
    }

    const updated = await new AccountUpdateTransaction().setAccountId(accountId).setAccountMemo(profileMemo(topicId)).execute(client);
    await updated.getReceipt(client);
    console.log(`account memo set to "${profileMemo(topicId)}"  tx ${txUrl(network, updated.transactionId.toString())}`);

    for (let attempt = 0; ; attempt++) {
      await sleep(3000);
      try {
        await show(network, accountId);
        return;
      } catch (err) {
        if (attempt >= 10) throw err; // the mirror node needs a few seconds to show the new memo and messages
      }
    }
  } finally {
    signer.native.close();
  }
}

async function show(network: Network, accountId: string): Promise<void> {
  const identity = await readIdentity(new Mirror(NETWORKS[network].mirror), network, accountId);
  console.log(`account ${accountId}  ${NETWORKS[network].hashscan}/account/${accountId}`);
  console.log(`memo    ${identity.memo}`);
  console.log(`topic   ${identity.topicId}  ${topicUrl(network, identity.topicId)}`);
  console.log(`uaid    ${identity.profile.uaid}`);
  console.log(`profile ${JSON.stringify(identity.profile)}`);
  for (const check of identity.checks) console.log(`${check.ok ? 'ok  ' : 'FAIL'} ${check.name} (${check.detail})`);
  if (!identity.ok) throw new Error('the identity does not check out');
}

if (command === 'quote' && target) await quote(netFromEnv(), target);
else if (command === 'create') await create();
else if (command === 'show' && target) await show(netFromEnv(), target);
else throw new Error('usage: log-identity.ts quote <account id> | create [--name ..] [--model ..] [--replace] | show <account id>');
