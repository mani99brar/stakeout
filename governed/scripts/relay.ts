// The relay between the demo's governance topic on Hedera testnet and the governed account on Arbitrum
// Sepolia. A command, not a daemon: each run does one pass and stops.
//
//   STAKEOUT_KEYRING_SERVICE=<service> GOVERNED_OWNER_KEY=<keyring entry> GOVERNED_AGENT_KEY=<keyring entry> \
//   GOVERNED_BROADCASTER_KEY=<keyring entry> GOVERNED_RECOVERY_ADDRESS=<address> \
//   npx tsx scripts/relay.ts <command>
//
//   requests            carry each waiting request of the agent's onto the account (the agent's wallet signs)
//   approve <request>   the owner's early approval of a carried request on the account (the owner signs, the
//                       broadcaster submits): the owner's own step, kept here so the demo needs no other tool
//   cancel <request>    the owner's cancel of a carried request on the account
//   decisions           carry the account's decisions back to the topic (the owner's Hedera key signs)
//   state [--rehearsal] read both sides and print them; needs no key
//
// <request> is the id of the agent's request on the topic. Hedera testnet only, Arbitrum Sepolia (421614) only:
// the account side runs through liveContext(), which refuses any other chain and any local node. The
// rehearsal log is rehearsed on a local copy by rehearse-relay.ts --hedera-testnet, never here.
import { readFileSync } from 'node:fs';
import { createPublicClient, http } from 'viem';
import { arbitrumSepolia } from 'viem/chains';
import { signerFromKeyring } from '../../src/hedera.js';
import { approveEarly, cancelHeld, type Ctx, type RunRecord } from './lib/flow.js';
import { openLog, publisherOf, recordFileOf, type LogName } from './lib/hedera-side.js';
import { RECORD_FILE, liveContext } from './lib/live-context.js';
import { decisionsPass, loadRecord, relayCtx, requestsPass, saveRecord, stateLines, type RelayRecord } from './lib/relay.js';

const args = process.argv.slice(2);
const command = args[0];
const name: LogName = args.includes('--rehearsal') ? 'rehearsal' : 'demo';
if (name === 'rehearsal' && command !== 'state') throw new Error('the rehearsal log is carried only on a local copy: use rehearse-relay.ts --hedera-testnet');
const file = recordFileOf(name);
const record = loadRecord(file);
const save = (): void => saveRecord(file, record);

/** The real account, through the real wallets; the relay's record is checked against it. */
async function account(): Promise<Ctx> {
  const ctx = await liveContext();
  if (ctx.record.chainId !== arbitrumSepolia.id) throw new Error('the account is not on Arbitrum Sepolia');
  const side = { chainId: ctx.record.chainId, account: ctx.record.account!, book: ctx.record.book!, explorer: ctx.record.explorer, local: false };
  if (!side.account || !side.book) throw new Error('the first run has no account and leash book');
  if (record.arbitrum && (record.arbitrum.account !== side.account || record.arbitrum.book !== side.book)) throw new Error(`${file} belongs to another account`);
  record.arbitrum = side;
  save();
  return ctx;
}

function carriedFor(id: string | undefined): RelayRecord['carried'][number] & { account: NonNullable<RelayRecord['carried'][number]['account']> } {
  const c = record.carried.find((x) => x.proposalId === id);
  if (!c || !c.account) throw new Error(`no carried request ${id ?? ''}; the carried ones are: ${record.carried.map((x) => x.proposalId).join(', ') || 'none'}`);
  return c as never;
}

switch (command) {
  case 'requests': {
    const ctx = await account();
    const opened = await requestsPass(ctx, openLog('demo'), { record, save });
    console.log(opened.length === 0 ? 'nothing new to carry' : `carried ${opened.length}; record: ${file}`);
    break;
  }

  case 'approve':
  case 'cancel': {
    const c = carriedFor(args[1]);
    const ctx = relayCtx(await account(), record, save);
    const txId = BigInt(c.account.txId);
    const done =
      command === 'approve'
        ? await approveEarly(ctx, `approve-${c.proposalId}`, txId, `The owner approved the carried request ${c.proposalId} early; the broadcaster submitted the signature.`)
        : await cancelHeld(ctx, `cancel-${c.proposalId}`, txId, `The owner cancelled the carried request ${c.proposalId}.`);
    console.log(`${command === 'approve' ? 'approved' : 'cancelled'} request ${c.account.txId}: ${ctx.record.explorer}/tx/${done.tx}`);
    console.log('next: relay.ts decisions');
    break;
  }

  case 'decisions': {
    const ctx = await account();
    const ownerKey = process.env.GOVERNED_OWNER_KEY;
    if (!ownerKey) throw new Error('set GOVERNED_OWNER_KEY');
    const owner = await signerFromKeyring('testnet', ownerKey);
    try {
      const published = await decisionsPass(ctx, openLog('demo'), publisherOf(openLog('demo', owner)), { record, save });
      console.log(published.length === 0 ? 'nothing to publish' : `published ${published.length}; record: ${file}`);
    } finally {
      owner.native.close();
    }
    break;
  }

  case 'state': {
    // Read only, no key: the topic from the mirror node, the book and the account from a public endpoint.
    const client = createPublicClient({ chain: arbitrumSepolia, transport: http(process.env.ARBITRUM_SEPOLIA_RPC_URL ?? 'https://sepolia-rollup.arbitrum.io/rpc') });
    if ((await client.getChainId()) !== arbitrumSepolia.id) throw new Error('this endpoint is not Arbitrum Sepolia');
    const run = JSON.parse(readFileSync(RECORD_FILE, 'utf8')) as RunRecord;
    for (const line of await stateLines(client, arbitrumSepolia, run, openLog(name), record)) console.log(line);
    break;
  }

  default:
    throw new Error('usage: relay.ts <requests | approve <request> | cancel <request> | decisions | state [--rehearsal]>');
}
