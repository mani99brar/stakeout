// Shared setup for the small command-line scripts under scripts/log-*.ts.
//
// Keys are named, never passed: each script reads the name of a keyring entry from the
// environment and hands it to the keyring loader. The key itself stays inside the signer.
import { NETWORKS, netFromEnv, type Network } from '../config.js';
import { signerFromKeyring, type Signer } from '../hedera.js';
import { KEY_NAMES } from '../keys.js';
import { DEFAULT_CHALLENGE_PERIOD_MS, reduceGovernance, type GovernanceState } from './governance.js';
import { HcsLog, sdkSubmitter } from './hcs-log.js';
import { Mirror } from './mirror.js';
import { loadTopics, readTopicRecord } from './topics.js';

export type Role = 'agent' | 'owner' | 'arbitrator';

const KEY_ENV: Record<Role, string> = {
  agent: 'STAKEOUT_AGENT_KEY',
  owner: 'STAKEOUT_OWNER_KEY',
  arbitrator: 'STAKEOUT_ARBITRATOR_KEY',
};
const ACCOUNT_ENV: Record<Role, string> = {
  agent: 'STAKEOUT_AGENT_ACCOUNT',
  owner: 'STAKEOUT_OWNER_ACCOUNT',
  arbitrator: 'STAKEOUT_ARBITRATOR_ACCOUNT',
};

/** Scripts that sign run on testnet only. */
export function testnetOnly(): Network {
  const network = netFromEnv();
  if (network !== 'testnet') throw new Error('this script signs transactions and runs on testnet only (set STAKEOUT_NETWORK=testnet)');
  return network;
}

/** The keyring entry name for a role, from the environment. The owner and the arbitrator have no default. */
export function keyNameFor(role: Role): string {
  if (role === 'agent') return KEY_NAMES.agent;
  const name = process.env[KEY_ENV[role]];
  if (!name) throw new Error(`set ${KEY_ENV[role]} to the keyring entry that holds the ${role}'s key`);
  return name;
}

export interface Roles {
  owner: string;
  arbitrator: string;
  agent: string;
}

/**
 * The three account ids the governance rules need. Each comes from its environment variable; the
 * agent falls back to the account that created the topics. Nothing falls back to "whoever is
 * signing": who holds a role must not depend on who runs the script.
 */
export function rolesFromEnv(network: Network, fallback: Partial<Roles> = {}): Roles {
  const record = readTopicRecord(network);
  const roles = {
    owner: process.env[ACCOUNT_ENV.owner] ?? fallback.owner,
    arbitrator: process.env[ACCOUNT_ENV.arbitrator] ?? fallback.arbitrator,
    agent: process.env[ACCOUNT_ENV.agent] ?? fallback.agent ?? record?.createdBy,
  };
  for (const role of ['owner', 'arbitrator', 'agent'] as const) {
    if (!roles[role] || !/^\d+\.\d+\.\d+$/.test(roles[role])) {
      throw new Error(`set ${ACCOUNT_ENV[role]} to the ${role}'s account id (0.0.N)`);
    }
  }
  return roles as Roles;
}

/** The challenge period in force, from STAKEOUT_CHALLENGE_PERIOD_MS; four hours when unset. */
export function challengePeriodFromEnv(fallbackMs = DEFAULT_CHALLENGE_PERIOD_MS): number {
  const raw = process.env.STAKEOUT_CHALLENGE_PERIOD_MS;
  if (raw === undefined || raw === '') return fallbackMs;
  const ms = Number(raw);
  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error('STAKEOUT_CHALLENGE_PERIOD_MS must be a whole number of milliseconds');
  return ms;
}

/** A read-only log: no key, works on either network. */
export function openReader(network: Network): HcsLog {
  return new HcsLog({ network, topics: loadTopics(network), mirror: new Mirror(NETWORKS[network].mirror) });
}

/** A log that publishes as the holder of `role`. Testnet only. */
export async function openWriter(role: Role): Promise<{ log: HcsLog; signer: Signer }> {
  const network = testnetOnly();
  const signer = await signerFromKeyring(network, keyNameFor(role));
  const log = new HcsLog({
    network,
    topics: loadTopics(network),
    mirror: new Mirror(NETWORKS[network].mirror),
    submitter: sdkSubmitter(signer),
  });
  return { log, signer };
}

/**
 * The governance state as the mirror node can prove it right now. "Now" is the time up to which
 * the mirror node has ingested the network, read before the messages are: every message older
 * than that is in the read, so a proposal is never called unchallenged while a challenge is still
 * on its way to the mirror node.
 */
export async function readGovernance(log: HcsLog, roles: Roles, challengePeriodMs: number): Promise<GovernanceState> {
  const now = await log.horizon();
  const entries = await log.read('approvals');
  return reduceGovernance(entries, { ...roles, network: log.network, topicId: log.topics.approvals, challengePeriodMs, now });
}

export const topicUrl = (network: Network, topicId: string): string => `${NETWORKS[network].hashscan}/topic/${topicId}`;
export const txUrl = (network: Network, txId: string): string => {
  // "0.0.1@1796330000.000000001" -> HashScan's "0.0.1-1796330000-000000001"
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(txId);
  return `${NETWORKS[network].hashscan}/transaction/${m ? `${m[1]}-${m[2]}-${m[3]}` : txId}`;
};

/** One line per proposal, for the scripts that print the state. */
export function describeState(state: GovernanceState): string[] {
  const lines: string[] = [`as of ${state.asOf}`];
  if (state.leash) {
    const l = state.leash.leash;
    lines.push(
      `leash in force: version ${l.version} (${state.leash.via}, signed by ${state.leash.signedBy}, since ${state.leash.since}) ` +
        `total $${l.maxTotalUsd}, by grade A/B/C $${l.maxUsdByGrade.A}/$${l.maxUsdByGrade.B}/$${l.maxUsdByGrade.C}, moving $${l.maxMovingUsd}, ` +
        `floor ${l.securityFloor}, loss stop ${l.lossStopPct === null ? 'off' : `${l.lossStopPct}%`}, exit-only ${l.exitOnly ? 'ON' : 'off'}`,
    );
  } else lines.push('leash in force: none (the owner has not signed one)');
  for (const p of state.proposals) {
    lines.push(
      `proposal ${p.proposal.id} (${p.proposal.kind}): ${p.state}` +
        (p.how ? ` [${p.how}]` : '') +
        (p.state === 'waiting' ? `, unchallenged it comes into force at ${p.challengeEndsAt}` : '') +
        (p.decidedAt ? ` at ${p.decidedAt}` : '') +
        (p.why ? `: ${p.why}` : ''),
    );
  }
  lines.push(`answers in force: ${state.answers.length}, handovers in force: ${state.handovers.length}, ignored messages: ${state.ignored.length}`);
  return lines;
}
