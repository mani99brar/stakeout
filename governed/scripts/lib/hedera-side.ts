// The Hedera half of the relay, as plain functions. The log is passed in (a reader, and a publisher that
// signs as one account), so a rehearsal can hand in a fake and every rule here runs the same on both.
//
// Everything is fixed to Hedera testnet. The topics are read from a data folder under governed/deployments/,
// never from the environment and never from the repository's own data/ folder: a variable left set in a
// shell must not point this at the live agent's topics.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountId, Hbar, Status, TransferTransaction } from '@hiero-ledger/sdk';
import { NETWORKS } from '../../../src/config.js';
import { accountIdFor, type Signer } from '../../../src/hedera.js';
import { tier, tierSettings, tierWish, type TierSettings } from '../../../src/leash/tiers.js';
import { HcsLog, sdkSubmitter } from '../../../src/log/hcs-log.js';
import { Mirror } from '../../../src/log/mirror.js';
import { ProposalSchema } from '../../../src/log/schema.js';
import { readGovernance, type GovernanceSource, type Roles } from '../../../src/log/standing.js';
import { readTopicRecord, type TopicRecord } from '../../../src/log/topics.js';
import { sha256Hex } from '../../../src/log/codec.js';
import type { GovernanceState } from '../../../src/log/governance.js';
import type { Evidence, Leash, LogMessage, LogRef, Proposal } from '../../../src/types.js';

export const NETWORK = 'testnet' as const;
export const HASHSCAN = NETWORKS.testnet.hashscan;

/**
 * The challenge period the demo log is read with. On Hedera a request comes into force by itself when its
 * period ends unchallenged; on the governed account silence never approves, and the owner may approve any
 * time after a hold of one day. So the period here is far longer than that hold: 30 days. Within the demo,
 * only the owner's approval on the account (carried back as a bypass) brings a request into force. Every
 * reader of the demo log must use this value to see the same state; the test agent also writes the same
 * end into each request it posts, so a reader with the default four hours agrees.
 */
export const DEMO_CHALLENGE_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The tier ladder at full scale. A test network's default scale is 0.01 (tier 1 is $5 there), but the leash
 * book holds the policy's own dollar amounts, so the demo uses the ladder as it stands on mainnet.
 */
export const DEMO_TIERS: TierSettings = tierSettings(NETWORK, { STAKEOUT_TIER_SCALE: '1' });

/** The two logs: the demo log the owner runs, and a rehearsal log of its own. */
export type LogName = 'demo' | 'rehearsal';

const DEPLOYMENTS = fileURLToPath(new URL('../../deployments/', import.meta.url));
export const dataDirOf = (name: LogName): string => join(DEPLOYMENTS, name === 'demo' ? 'hedera-testnet' : 'hedera-testnet-rehearsal');
export const recordFileOf = (name: LogName): string => join(DEPLOYMENTS, name === 'demo' ? 'hedera-testnet.json' : 'hedera-testnet-rehearsal.json');

export const topicUrl = (topicId: string): string => `${HASHSCAN}/topic/${topicId}`;
export const accountUrl = (accountId: string): string => `${HASHSCAN}/account/${accountId}`;

/** The topics of one log, as `createTopics` recorded them in its data folder. */
export function topicsOf(name: LogName): TopicRecord {
  const record = readTopicRecord(NETWORK, dataDirOf(name));
  if (!record) throw new Error(`the ${name} log has no topics yet: run hedera-demo.ts topics${name === 'rehearsal' ? ' --rehearsal' : ''}`);
  return record;
}

/** A log on the testnet mirror node; with a signer it also publishes as that account. */
export function openLog(name: LogName, signer?: Signer): HcsLog {
  if (signer && signer.network !== NETWORK) throw new Error('the demo signs on Hedera testnet only');
  const { calls, books, approvals } = topicsOf(name);
  return new HcsLog({
    network: NETWORK,
    topics: { calls, books, approvals },
    mirror: new Mirror(NETWORKS[NETWORK].mirror),
    ...(signer ? { submitter: sdkSubmitter(signer) } : {}),
  });
}

/** What publishes for one account: the log refuses a message that does not fit its schema. */
export interface Publisher {
  readonly accountId: string;
  publish(msg: LogMessage): Promise<LogRef>;
}

/** A publisher over a log opened with a signer. It returns once the mirror node serves the message. */
export function publisherOf(log: HcsLog): Publisher {
  const accountId = log.sender;
  if (!accountId) throw new Error('this log was opened without a signer');
  return {
    accountId,
    publish: async (msg) => {
      const ref = await log.publish(msg);
      await log.waitUntilReadable(ref, 60_000);
      return ref;
    },
  };
}

/** What is in force on the governance topic now, read with the demo's challenge period. */
export async function governance(log: GovernanceSource, roles: Roles, periodMs = DEMO_CHALLENGE_PERIOD_MS): Promise<GovernanceState> {
  if (log.network !== NETWORK) throw new Error('the demo reads Hedera testnet only');
  return readGovernance(log, roles, periodMs);
}

function mustBe(publisher: Publisher, accountId: string, role: string): void {
  if (publisher.accountId !== accountId) throw new Error(`this key pays as ${publisher.accountId}, but the ${role} is ${accountId}`);
}

// ---------- the owner's messages ----------

/** The owner signs the first leash. Refused when a leash is already in force. */
export async function publishFirstLeash(log: GovernanceSource, owner: Publisher, roles: Roles, leash: Leash, periodMs?: number): Promise<LogRef> {
  mustBe(owner, roles.owner, 'owner');
  if (leash.network !== NETWORK) throw new Error(`this leash is for ${leash.network}`);
  const before = await governance(log, roles, periodMs);
  if (before.leash) throw new Error(`a leash is already in force on this log (version ${before.leash.leash.version})`);
  return owner.publish({ v: 1, type: 'leash', leash });
}

/** The owner ends a request's waiting period: the governed account approved it. */
export async function publishBypass(owner: Publisher, roles: Roles, proposalId: string, note: string): Promise<LogRef> {
  mustBe(owner, roles.owner, 'owner');
  return owner.publish({ v: 1, type: 'bypass', target: 'challenge-period', proposalId, note, at: new Date().toISOString() });
}

/** The owner challenges a request: the governed account cancelled it, or ran it and the book refused it. */
export async function publishChallenge(owner: Publisher, roles: Roles, proposalId: string, reason: string, evidence: Evidence[]): Promise<LogRef> {
  mustBe(owner, roles.owner, 'owner');
  return owner.publish({ v: 1, type: 'challenge', proposalId, reason, evidence, at: new Date().toISOString() });
}

// ---------- the test agent's request ----------

const TEST_WORDS = 'Test request for the governed-account demo, posted by a test agent that holds no money.';

/**
 * A leash request for tier `n`, with the caps the agent's own code asks for (`tierWish`: no cap lower than the
 * leash in force gives). Everything else is the leash in force, with the version one above it. The reason and
 * the promise say plainly that this is a test, and the request states the demo's long challenge period.
 */
export function testLeashRequest(current: Leash, n: number, now: Date, periodMs = DEMO_CHALLENGE_PERIOD_MS): Proposal {
  const to = tier(n, DEMO_TIERS);
  const wish = tierWish(current, to);
  const leash: Leash = {
    ...current,
    version: current.version + 1,
    maxTotalUsd: wish.maxTotalUsd,
    maxUsdByGrade: { ...wish.maxUsdByGrade, D: 0 },
    maxMovingUsd: wish.maxMovingUsd,
  };
  const at = now.toISOString();
  const challengeEndsAt = new Date(now.getTime() + periodMs).toISOString();
  const why = `${TEST_WORDS} It asks for tier ${n} ($${to.maxTotalUsd} in all) so the relay can carry it to the governed account on Arbitrum Sepolia.`;
  const promise = `${TEST_WORDS} It places nothing under this leash, so its loss stop cannot fire: anyone can check its account on HashScan.`;
  const body = { kind: 'leash' as const, leash, why };
  const id = `demo-leash-v${leash.version}-${sha256Hex(JSON.stringify({ at, body, challengeEndsAt, promise })).slice(0, 12)}`;
  return ProposalSchema.parse({ id, kind: 'leash', at, challengeEndsAt, promise, body });
}

/** The agent posts a request. */
export async function publishProposal(agent: Publisher, roles: Roles, proposal: Proposal): Promise<LogRef> {
  mustBe(agent, roles.agent, 'agent');
  return agent.publish({ v: 1, type: 'proposal', proposal });
}

// ---------- accounts ----------

/** The account id behind an EVM address, or null while the mirror node knows none. */
export async function accountOf(evmAddress: string): Promise<string | null> {
  try {
    return await accountIdFor(NETWORK, evmAddress);
  } catch (err) {
    if (err instanceof Error && /\(404\)/.test(err.message)) return null;
    throw err;
  }
}

/**
 * Makes sure an EVM address has an account on testnet: when it has none, the payer sends it `tinybars`, and
 * the network creates the account on that transfer. Returns the account id, and the transfer when one was sent.
 */
export async function ensureAccount(payer: Signer, evmAddress: string, tinybars: bigint): Promise<{ accountId: string; transfer?: string }> {
  if (payer.network !== NETWORK) throw new Error('the demo pays on Hedera testnet only');
  const existing = await accountOf(evmAddress);
  if (existing) return { accountId: existing };
  const response = await new TransferTransaction()
    .addHbarTransfer(AccountId.fromString(payer.accountId), Hbar.fromTinybars((-tinybars).toString()))
    .addHbarTransfer(AccountId.fromEvmAddress(0, 0, evmAddress), Hbar.fromTinybars(tinybars.toString()))
    .execute(payer.native);
  const receipt = await response.getReceipt(payer.native);
  if (receipt.status !== Status.Success) throw new Error(`the transfer to ${evmAddress} failed: ${receipt.status.toString()}`);
  const transfer = response.transactionId.toString();
  for (let attempt = 0; attempt < 30; attempt++) {
    const id = await accountOf(evmAddress);
    if (id) return { accountId: id, transfer };
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`the transfer ${transfer} went through, but the mirror node shows no account for ${evmAddress} yet; run this again in a minute`);
}

/** HashScan's link for a transaction id ("0.0.1@1796330000.000000001"). */
export function hederaTxUrl(txId: string): string {
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(txId);
  return `${HASHSCAN}/transaction/${m ? `${m[1]}-${m[2]}-${m[3]}` : txId}`;
}
