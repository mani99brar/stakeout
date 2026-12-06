// The court gate in the real run on Arbitrum Sepolia (a test network). One sub-command per step; each step
// that sends is written to the run record (deployments/arbitrum-sepolia.json) and skipped if it is there.
//
//   npx tsx scripts/gate.ts court [--cases 1|2] [--send]
//       The court instance for held requests: LeashDispute with the case page in court/held-request-template.json,
//       naming the demo log on Hedera testnet (from deployments/hedera-testnet.json). The agent's wallet is the
//       agent's side: it deploys and posts a bond for --cases cases (default 1). A dry run unless --send: it
//       checks the court and the page, prices both, and sends nothing. The instance is written to
//       deployments/held-court.arbitrum-sepolia.json.
//   npx tsx scripts/gate.ts deploy [--court 0x...]
//       Deploys the gate for the account in the record and the court instance in
//       deployments/held-court.arbitrum-sepolia.json, or the one given by --court. It refuses a court whose
//       stored page is not the held-request page for this account. The owner pays. Prints the gate's address.
//   npx tsx scripts/gate.ts role
//       The role batch: a new role holding the gate alone, allowed to approve or cancel a held raise or
//       handover and nothing else. The owner signs, the broadcaster submits. Reads the role back.
//   npx tsx scripts/gate.ts request --raise tier1|tier2      (or --handover first|heir)
//       The agent asks for a raise to a tier, or a handover to one of the two judgement versions. The
//       request goes on hold for the account's hold period. Prints its request number.
//   npx tsx scripts/gate.ts status --request <n>
//       Reads only: the request on the account, its id at the court, the court's state for it, and what
//       settle would do now.
//   npx tsx scripts/gate.ts settle --request <n> [--as owner] [--send-refusal]
//       Asks the gate to settle the request. Anyone may; this sends from the broadcaster, or the owner with
//       --as owner. Tried first without sending; if the gate or the account would refuse, nothing is sent.
//       With --send-refusal a settle that would be refused is sent all the same, so that the refusal is a
//       transaction anyone can look up (while a case runs: InCourt; before the hold ends: BeforeReleaseTime).
//   GATE_CHALLENGER_KEY=<keyring entry> npx tsx scripts/gate.ts challenge --request <n> --reason "<why>" \
//       [--evidence "<what the record shows>|<https link>"]... [--send]
//       Files a case about a held request with the court contract the gate asks, paying the court's fee and
//       the deposit from the challenger's wallet. For a request the relay carried (deployments/hedera-testnet.json),
//       the message number, its consensus time and the promise come from the agent's message on the demo
//       governance topic, read through the relay's functions and checked against the relay's digest. A dry run
//       unless --send: it prints the filing and the cost and tries the call without sending.
//   npx tsx scripts/gate.ts undo
//       The owner takes the gate out of its role (the owner signs, the broadcaster submits). The role and its
//       grants stay; every settle is refused from then on. Reads the role back.
//   npx tsx scripts/gate.ts reseat
//       A second batch: the gate back into its role. Reads the role back.
//
// Every sub-command needs the variables of lib/live-context.ts (the three keyring entries and the recovery
// address), as scripts/live.ts does. Build first: `forge build` here and in contracts/ at the repository root.
import { existsSync } from 'node:fs';
import { createWalletClient, custom, formatEther, getAddress, isAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { loadKey } from '../../src/keys.js';
import { handoverParams, raiseParams } from './lib/book.js';
import { account, request, type Ctx, type Party } from './lib/flow.js';
import {
  COURT_ABI,
  GATE_ABI,
  checkGateRole,
  configureGateRole,
  court,
  deployGate,
  errorName,
  fileHeldCase,
  gate,
  gateStatus,
  heldFiling,
  refusedSettle,
  settleHeld,
  settleRefusal,
  FILING_GAS,
  filingArgs,
  reseatGate,
  undoGateRole,
  type EvidenceLink,
  type HederaSide,
} from './lib/gate.js';
import { checkHeldCourt, deployHeldCourt, HELD_COURT_FILE, readHeldCourtRecord } from './lib/held-court.js';
import { openLog, recordFileOf } from './lib/hedera-side.js';
import { loadRecord } from './lib/relay.js';
import { RECORD_FILE, keyringEntry, liveContext } from './lib/live-context.js';
import { JUDGEMENT_FIRST, JUDGEMENT_HEIR, TIER_1, TIER_2 } from './lib/values.js';

const [command] = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const options = (name: string): string[] => process.argv.flatMap((arg, i) => (arg === `--${name}` && process.argv[i + 1] ? [process.argv[i + 1]!] : []));
const requestNumber = (): bigint => {
  const text = option('request');
  if (!text || !/^[1-9]\d*$/.test(text)) throw new Error('name the request: --request <request number on the account>');
  return BigInt(text);
};

const USAGE =
  'usage: gate.ts court [--cases 1|2] [--send] | deploy [--court 0x..] | role | request --raise tier1|tier2 | request --handover first|heir | status --request <n> | settle --request <n> [--as owner] | challenge --request <n> --reason "<why>" [--evidence "<what>|<https link>"]... [--send] | undo | reseat';
if (!command || !['court', 'deploy', 'role', 'request', 'status', 'settle', 'challenge', 'undo', 'reseat'].includes(command)) throw new Error(USAGE);

const ctx = await liveContext();
const link = (hash: Hex): string => `${ctx.record.explorer}/tx/${hash}`;

/** The relay's record of the demo log, and the demo log itself, read from the testnet mirror node (no key). */
const hederaSide = (): HederaSide => ({ record: loadRecord(recordFileOf('demo')), log: openLog('demo') });

/** The court to deploy the gate for: --court, or the court instance for held requests this script deployed. */
function courtToUse(): Address {
  const named = option('court');
  if (named) {
    if (!isAddress(named)) throw new Error(`not an address: ${named}`);
    return getAddress(named);
  }
  if (!existsSync(HELD_COURT_FILE)) throw new Error('no court for held requests yet: run `gate.ts court --send` first, or name one with --court 0x..');
  const recorded = readHeldCourtRecord(HELD_COURT_FILE);
  if (getAddress(recorded.account) !== getAddress(account(ctx))) throw new Error(`the recorded court was made for account ${recorded.account}, not ${account(ctx)}`);
  return getAddress(recorded.court);
}

/** The challenger's wallet, from the keyring entry named by GATE_CHALLENGER_KEY. It must not be one of the run's own wallets. */
function challengerParty(c: Ctx): Party {
  const key = privateKeyToAccount(`0x${loadKey(keyringEntry('GATE_CHALLENGER_KEY'))}` as Hex);
  if ([c.owner.address, c.agent.address, c.broadcaster.address].includes(key.address))
    throw new Error('the challenger must be a wallet of its own, not the owner, the agent or the broadcaster');
  return { address: key.address, wallet: createWalletClient({ account: key, chain: c.chain, transport: custom(c.publicClient) }) };
}

const show = (name: string): void => {
  const s = ctx.record.steps[name];
  if (s) console.log(`  ${s.note}\n  ${link(s.tx)} (gas ${s.gasUsed})`);
};

switch (command) {
  case 'court': {
    const cases = option('cases') ?? '1';
    if (!/^[1-9]$/.test(cases)) throw new Error('--cases takes a number of cases from 1 to 9');
    const { court: address } = await deployHeldCourt(ctx, { send: process.argv.includes('--send'), cases: BigInt(cases), relay: loadRecord(recordFileOf('demo')), recordFile: HELD_COURT_FILE });
    if (!address) {
      console.log('Dry run: nothing was sent. Run again with --send to deploy and post the bond.');
      break;
    }
    show('heldCourtDeploy');
    show('heldCourtBond');
    console.log(`court for held requests ${address}; written to ${HELD_COURT_FILE}`);
    break;
  }
  case 'deploy': {
    const target = courtToUse();
    if (!ctx.record.steps.gateDeploy) await checkHeldCourt(ctx, target, loadRecord(recordFileOf('demo')));
    await deployGate(ctx, target);
    show('gateDeploy');
    console.log(`gate ${gate(ctx)} for account ${account(ctx)}, court ${court(ctx)}`);
    break;
  }
  case 'role': {
    await configureGateRole(ctx);
    show('gateRole');
    for (const line of await checkGateRole(ctx)) console.log(`  grant: ${line}`);
    console.log(`the gate ${gate(ctx)} alone holds the role, with these four grants`);
    break;
  }
  case 'request': {
    const tiers = { tier1: TIER_1, tier2: TIER_2 } as const;
    const versions = { first: JUDGEMENT_FIRST, heir: JUDGEMENT_HEIR } as const;
    const tier = option('raise');
    const version = option('handover');
    if ((tier === undefined) === (version === undefined)) throw new Error('give one of --raise tier1|tier2 or --handover first|heir');
    let name = 'gateRequest1';
    for (let n = 2; ctx.record.steps[name]; n++) name = `gateRequest${n}`;
    if (tier !== undefined) {
      if (tier !== 'tier1' && tier !== 'tier2') throw new Error('--raise takes tier1 or tier2');
      const values = tiers[tier];
      await request(ctx, name, 'raise', raiseParams(values), `The agent asked for ${tier} (${Number(values.maxTotalCents) / 100} dollars). The request went on hold.`);
    } else {
      if (version !== 'first' && version !== 'heir') throw new Error('--handover takes first or heir');
      await request(ctx, name, 'handover', handoverParams(versions[version]), `The agent proposed judgement version ${version} (${versions[version]}). The proposal went on hold.`);
    }
    show(name);
    const txId = BigInt(ctx.record.steps[name]!.txId!);
    console.log(`request number ${txId}`);
    // The request is sent and recorded; reading where it stands is a courtesy and may not stop the run.
    try {
      for (const line of await gateStatus(ctx, txId)) console.log(line);
    } catch (caught) {
      console.log(`(could not read its status: ${errorName(caught)})`);
    }
    break;
  }
  case 'status': {
    for (const line of await gateStatus(ctx, requestNumber())) console.log(line);
    break;
  }
  case 'settle': {
    const txId = requestNumber();
    const who = option('as') === 'owner' ? ctx.owner : ctx.broadcaster;
    const refused = await settleRefusal(ctx, who.address, txId);
    if (refused !== undefined) {
      for (const line of await gateStatus(ctx, txId)) console.log(line);
      if (!process.argv.includes('--send-refusal')) {
        console.log(`not sent: the call would be refused with ${refused}`);
        process.exit(2);
      }
      let name = `gateRefused${txId}`;
      for (let n = 2; ctx.record.steps[name]; n++) name = `gateRefused${txId}-${n}`;
      const why = refused === 'InCourt' ? 'a case about it is running in the court' : refused === 'BeforeReleaseTime' ? 'its hold has not ended' : `the call is refused with ${refused}`;
      await refusedSettle(ctx, name, who, txId, refused, `The ${who === ctx.owner ? 'owner' : 'broadcaster'} asked the gate to settle request ${txId}; refused, because ${why}.`);
      show(name);
      break;
    }
    const [next] = await ctx.publicClient.readContract({ address: gate(ctx), abi: GATE_ABI, functionName: 'preview', args: [txId] });
    console.log(`settling request ${txId}: the gate will ${next === 4 ? 'cancel' : 'approve'} it`);
    // An approval the leash book refuses is recorded by the account as FAILED: that is a result, not an error.
    await settleHeld(ctx, `gateSettle${txId}`, who, txId, undefined, `The ${who === ctx.owner ? 'owner' : 'broadcaster'} asked the gate to settle request ${txId}.`);
    show(`gateSettle${txId}`);
    console.log(`the account recorded ${ctx.record.steps[`gateSettle${txId}`]?.inner}`);
    break;
  }
  case 'challenge': {
    const txId = requestNumber();
    const reason = option('reason');
    if (!reason) throw new Error('a case needs a reason: --reason "<why the request should not go through>"');
    const links: EvidenceLink[] = options('evidence').map((text) => {
      const [what, url] = text.split('|').map((s) => s.trim());
      if (!what || !url) throw new Error(`--evidence must look like "what it shows|https://link", got: ${text}`);
      return { what, url };
    });
    const challenger = challengerParty(ctx);
    const hedera = hederaSide();
    const shown = await heldFiling(ctx, txId, reason, links, hedera);
    const filing = filingArgs(shown);
    console.log(shown.carried ? `Request ${txId} was carried by the relay from ${shown.carried}: the Hedera fields are the topic's, checked against the relay's digest.` : `Request ${txId} is not in the relay's record for this account: the filing says no message stands behind it.`);
    const [total, fee, deposit] = await ctx.publicClient.readContract({ address: court(ctx), abi: COURT_ABI, functionName: 'filingCost' });
    const [freeBond, bondPerCase] = await Promise.all([
      ctx.publicClient.readContract({ address: court(ctx), abi: COURT_ABI, functionName: 'freeBond' }),
      ctx.publicClient.readContract({ address: court(ctx), abi: COURT_ABI, functionName: 'bondPerCase' }),
    ]);
    console.log(`Filing about request ${txId} with the court contract ${court(ctx)}:`);
    for (const [k, v] of Object.entries(filing)) console.log(`  ${k}: ${v}`);
    console.log(`Cost: ${formatEther(total)} ETH with the call (court fee ${formatEther(fee)}, which does not come back; deposit ${formatEther(deposit)}), plus gas.`);
    console.log(`Bond free at the court: ${formatEther(freeBond)} ETH; a case locks ${formatEther(bondPerCase)}.`);
    const balance = await ctx.publicClient.getBalance({ address: challenger.address });
    console.log(`Challenger ${challenger.address} holds ${formatEther(balance)} ETH.`);
    try {
      await ctx.publicClient.simulateContract({ address: court(ctx), abi: COURT_ABI, functionName: 'challenge', args: [filing], value: total, account: challenger.address, gas: FILING_GAS });
      console.log('The call was tried without sending: it would go through.');
    } catch (caught) {
      console.log(`The call was tried without sending: it would be refused with ${errorName(caught)}.`);
      process.exit(2);
    }
    if (!process.argv.includes('--send')) {
      console.log('Dry run: nothing was sent. Run again with --send to file the case.');
      break;
    }
    let name = `gateCase${txId}`;
    for (let n = 2; ctx.record.steps[name]; n++) name = `gateCase${txId}-${n}`;
    await fileHeldCase(ctx, name, challenger, txId, reason, links, hedera);
    show(name);
    for (const line of await gateStatus(ctx, txId)) console.log(line);
    break;
  }
  case 'undo': {
    const done = await undoGateRole(ctx);
    if (done) console.log(`  ${done.note}\n  ${link(done.tx)} (gas ${done.gasUsed})`);
    for (const line of await checkGateRole(ctx, false)) console.log(`  grant kept: ${line}`);
    console.log(`the role holds no wallet: the gate ${gate(ctx)} can settle nothing (status shows it)`);
    break;
  }
  case 'reseat': {
    const done = await reseatGate(ctx);
    if (done) console.log(`  ${done.note}\n  ${link(done.tx)} (gas ${done.gasUsed})`);
    for (const line of await checkGateRole(ctx)) console.log(`  grant: ${line}`);
    console.log(`the gate ${gate(ctx)} alone holds the role again`);
    break;
  }
}
console.log(`record: ${RECORD_FILE}`);
