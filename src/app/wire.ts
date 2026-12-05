// Builds the running agent's parts from the environment: the real network readers, and, unless this
// is a dry run, the one signer. A dry run loads no key at all.
//
// Mainnet: every waiting period and limit keeps its policy value whatever the environment says, a
// drill file is refused, and nothing is signed unless the caller passes `confirmMainnet` and the
// environment carries STAKEOUT_CONFIRM_MAINNET=yes.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMITS, NETWORKS, featuresFromEnv, type Network } from '../config.js';
import { settingsFromEnv } from '../brain/settings.js';
import { signerFromKeyring, type Signer } from '../hedera.js';
import { BRAINS_DIR } from '../heir/active.js';
import { KEY_NAMES } from '../keys.js';
import { Books } from '../log/books.js';
import { DEFAULT_CHALLENGE_PERIOD_MS } from '../log/governance.js';
import { HcsLog, sdkSubmitter, type Submitter } from '../log/hcs-log.js';
import { Mirror } from '../log/mirror.js';
import { firstLeash } from '../log/samples.js';
import { LeashSchema } from '../log/schema.js';
import type { Roles } from '../log/standing.js';
import { mirrorAccountLookup, teamWalletsFromEnv, type TeamWallets } from '../log/team-wallets.js';
import { loadTopics, readTopicRecord } from '../log/topics.js';
import { createMarketClient } from '../market/client.js';
import { roleProblems } from '../market/roles.js';
import { ethersMarketPort } from '../market/evm.js';
import { makeReaders } from '../profile/profile.js';
import type { Leash } from '../types.js';
import { throughQueue } from '../venues/key-queue.js';
import { MirrorChain } from '../venues/mirror.js';
import { HederaSender } from '../venues/sender.js';
import { Http } from '../watch/http.js';
import { tierSettings } from '../leash/tiers.js';
import type { MarketPart, Parts, Tuning } from './parts.js';

type Env = Record<string, string | undefined>;

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const ID = /^\d+\.\d+\.\d+$/;
const HBAR = 100_000_000;

const number = (env: Env, name: string): number | undefined => {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a number of zero or more, got ${raw}`);
  return n;
};
const hbar = (n: number): bigint => BigInt(Math.round(n * HBAR));

/**
 * The numbers a round runs on. On mainnet the waits and the money thresholds are the policy's own; the
 * shorter ones below are for rehearsals on a test network, and are ignored on mainnet with a line saying so.
 */
export function tuningFromEnv(network: Network, env: Env, say: (line: string) => void = () => {}): Tuning {
  const policy: Tuning = {
    publishDeadlineMs: LIMITS.publishDeadlineMs,
    lateWaitMs: 60_000,
    hourlyMs: LIMITS.hourlyMs,
    feeReserveTinybar: LIMITS.feeReserveTinybar,
    minMoveUsd: 5,
    collectMinUsd: 1,
    marketWindowMs: LIMITS.marketWindowMs,
    marketChallengeSec: DEFAULT_CHALLENGE_PERIOD_MS / 1000,
    marketLeavePct: 60,
    minBetTinybar: hbar(1),
    maxBetTinybar: hbar(100),
    costlyFalseAlarmUsd: LIMITS.costlyFalseAlarmUsd,
    assumeCapitalUsd: 500,
    leashRaise: 1.5,
    callFreshMs: 15 * 60_000,
  };
  // Settings the owner may choose on either network.
  const reserve = number(env, 'STAKEOUT_FEE_RESERVE_HBAR');
  if (reserve !== undefined) policy.feeReserveTinybar = hbar(reserve);
  const minBet = number(env, 'STAKEOUT_MARKET_MIN_BET_HBAR');
  if (minBet !== undefined && minBet > 0) policy.minBetTinybar = hbar(minBet);
  const maxBet = number(env, 'STAKEOUT_MARKET_MAX_BET_HBAR');
  if (maxBet !== undefined && maxBet > 0) policy.maxBetTinybar = hbar(maxBet);
  const assume = number(env, 'STAKEOUT_ASSUME_CAPITAL_USD');
  if (assume !== undefined) policy.assumeCapitalUsd = assume;

  // Shorter waits and smaller thresholds: rehearsals only.
  const rehearsal: [string, (n: number) => void][] = [
    ['STAKEOUT_HOURLY_MS', (n) => (policy.hourlyMs = n)],
    ['STAKEOUT_PUBLISH_DEADLINE_MS', (n) => (policy.publishDeadlineMs = n)],
    ['STAKEOUT_MIN_MOVE_USD', (n) => (policy.minMoveUsd = n)],
    ['STAKEOUT_COLLECT_MIN_USD', (n) => (policy.collectMinUsd = n)],
    ['STAKEOUT_MARKET_WINDOW_SEC', (n) => (policy.marketWindowMs = n * 1000)],
    ['STAKEOUT_MARKET_CHALLENGE_SEC', (n) => (policy.marketChallengeSec = Math.round(n))],
    ['STAKEOUT_GHOST_SETTLE_MS', (n) => (policy.ghostSettleMs = n)],
  ];
  for (const [name, set] of rehearsal) {
    const value = number(env, name);
    if (value === undefined) continue;
    if (network === 'mainnet') say(`${name} is for rehearsals on a test network; mainnet keeps the policy's value`);
    else set(value);
  }
  return policy;
}

/** The books file the agent keeps when none is named. */
export const booksFileName = (network: Network): string => `books.${network}.jsonl`;

export function readPolicy(env: Env): { text: string; hash: string } {
  const named = env.STAKEOUT_POLICY_FILE;
  const file = named ? (isAbsolute(named) ? named : resolve(named)) : join(REPO_ROOT, 'POLICY.md');
  const text = readFileSync(file, 'utf8');
  return { text, hash: `sha256:${createHash('sha256').update(text).digest('hex')}` };
}

export interface WireOptions {
  dryRun: boolean;
  /** Mainnet only: the caller has checked that signing there was asked for on purpose. */
  confirmMainnet?: boolean;
  leashFile?: string; // a draft leash to try (dry runs only)
  env?: Env;
  say?: (line: string) => void;
}

export interface Wired {
  parts: Parts;
  signer: Signer | null;
  team: TeamWallets | null;
  close(): void;
}

/** A submitter that sends through the key's one queue and notes each transaction id, so its fee reaches the books. */
function trackedSubmitter(inner: Submitter, sent: string[]): Submitter {
  return {
    accountId: inner.accountId,
    async submit(topicId, payload) {
      const result = await inner.submit(topicId, payload);
      sent.push(...result.txIds);
      return result;
    },
  };
}

export async function wire(opts: WireOptions): Promise<Wired> {
  const env = opts.env ?? process.env;
  const say = opts.say ?? ((line: string) => console.log(`${new Date().toISOString()} ${line}`));
  const raw = env.STAKEOUT_NETWORK ?? 'testnet';
  if (raw !== 'testnet' && raw !== 'mainnet') throw new Error(`STAKEOUT_NETWORK must be testnet or mainnet, got ${raw}`);
  const network: Network = raw;
  const { dryRun } = opts;
  // Both must say so: the caller, and the confirming word in the environment this agent is built from.
  if (network === 'mainnet' && !dryRun && (opts.confirmMainnet !== true || env.STAKEOUT_CONFIRM_MAINNET !== 'yes')) {
    throw new Error('refusing to sign on mainnet: set STAKEOUT_CONFIRM_MAINNET=yes beside STAKEOUT_NETWORK=mainnet, or use --dry-run');
  }
  if (opts.leashFile && !dryRun) throw new Error('--leash tries a draft leash and works with --dry-run only');
  const drillFile = env.STAKEOUT_DRILL_FILE?.trim() || null;
  if (drillFile && network === 'mainnet') throw new Error('STAKEOUT_DRILL_FILE is set: drills load on a test network only, and mainnet refuses them');

  const dataDir = resolve(env.STAKEOUT_DATA_DIR ?? 'data');
  const features = featuresFromEnv(network, env as NodeJS.ProcessEnv);
  const chain = new MirrorChain(network);
  const mirror = new Mirror(NETWORKS[network].mirror);
  const http = new Http({ cacheDir: join(dataDir, 'cache', 'http') });
  const readers = makeReaders(network, { http });
  const logTxIds: string[] = [];

  // The one signer. A dry run never reaches this line's right-hand side.
  const signer = dryRun ? null : await signerFromKeyring(network, KEY_NAMES.agent);
  const sender = signer ? new HederaSender(signer, chain, { armMainnet: network === 'mainnet' && opts.confirmMainnet === true }) : null;
  const named = env.STAKEOUT_AGENT_ACCOUNT;
  if (named && !ID.test(named)) throw new Error('STAKEOUT_AGENT_ACCOUNT must be an account id, 0.0.N');
  if (signer && named && named !== signer.accountId) throw new Error(`the agent's key controls ${signer.accountId}, but STAKEOUT_AGENT_ACCOUNT says ${named}`);

  // The public log. A dry run may have none yet: it then tries a draft leash.
  let topics = null;
  try {
    topics = loadTopics(network, env as NodeJS.ProcessEnv, dataDir);
  } catch (err) {
    if (!dryRun) throw err;
  }
  const record = readTopicRecord(network, dataDir);
  const agentAccount = signer?.accountId ?? named ?? record?.createdBy ?? null;
  const owner = env.STAKEOUT_OWNER_ACCOUNT;
  const arbitrator = env.STAKEOUT_ARBITRATOR_ACCOUNT;
  let roles: Roles | null = null;
  if (owner && arbitrator && agentAccount) {
    for (const [name, id] of [['STAKEOUT_OWNER_ACCOUNT', owner], ['STAKEOUT_ARBITRATOR_ACCOUNT', arbitrator]] as const) {
      if (!ID.test(id)) throw new Error(`${name} must be an account id, 0.0.N`);
    }
    if (owner === agentAccount) throw new Error('the owner and the agent must be different accounts: the agent cannot sign its own leash');
    roles = { owner, arbitrator, agent: agentAccount };
  } else if (!dryRun) {
    throw new Error('set STAKEOUT_OWNER_ACCOUNT and STAKEOUT_ARBITRATOR_ACCOUNT: the agent must know whose leash and whose rulings count');
  }
  const log =
    topics && roles
      ? new HcsLog({
          network,
          topics,
          mirror,
          ...(signer && sender
            ? { submitter: throughQueue(sender.queue, trackedSubmitter(sdkSubmitter(signer, { allowMainnet: network === 'mainnet' && opts.confirmMainnet === true }), logTxIds), ['submit']) }
            : {}),
        })
      : null;

  let draftLeash: Leash | null = null;
  if (opts.leashFile) {
    draftLeash = LeashSchema.parse(JSON.parse(readFileSync(opts.leashFile, 'utf8')));
    if (draftLeash.network !== network) throw new Error(`the draft leash is for ${draftLeash.network}, not ${network}`);
  } else if (dryRun && !log) {
    draftLeash = firstLeash(network);
    say('no topics are set for this network: trying the starting leash from the design record as a draft');
  }

  const period = number(env, 'STAKEOUT_CHALLENGE_PERIOD_MS') ?? DEFAULT_CHALLENGE_PERIOD_MS;

  // The market the agent may open: the one configured contract and no other.
  let market: MarketPart | null = null;
  const contractId = env.STAKEOUT_MARKET_CONTRACT?.trim();
  if (contractId && features.has('market')) {
    if (!ID.test(contractId)) throw new Error('STAKEOUT_MARKET_CONTRACT must be a contract id, 0.0.N');
    if (signer && sender) {
      const entity = await chain.get<{ evm_address?: string }>(`/api/v1/contracts/${contractId}`);
      if (!entity.evm_address) throw new Error(`no contract ${contractId} on ${network}`);
      const port = throughQueue(sender.queue, ethersMarketPort(signer.evm, entity.evm_address), ['open', 'proposeAnswer', 'finalize', 'claim']);
      // The contract's roles must be this key, the configured owner and the configured arbitrator. If not,
      // the market is off for this run and the agent says so loudly; an unsure round then takes half out.
      const evmOf = async (account: string | undefined): Promise<string | null> => {
        if (!account) return null;
        try {
          return (await chain.get<{ evm_address?: string }>(`/api/v1/accounts/${account}`)).evm_address ?? null;
        } catch {
          return null;
        }
      };
      const problems = roleProblems(await port.roles(), { agent: signer.evmAddress, owner: await evmOf(roles?.owner), arbitrator: await evmOf(roles?.arbitrator) });
      if (problems.length === 0) {
        market = { client: createMarketClient(port, { contractId }), contractId };
      } else {
        say(`MARKET OFF: market ${contractId} is not used this run because ${problems.join('; ')}. An unsure round takes half out without asking anyone.`);
      }
    }
  } else if (features.has('market') && !dryRun) {
    say('the market is switched on but STAKEOUT_MARKET_CONTRACT is not set: an unsure round takes half out without asking anyone');
  }

  let team: TeamWallets | null = null;
  let books: Books | null = null;
  if (!dryRun) {
    team = teamWalletsFromEnv({ lookup: mirrorAccountLookup(mirror), env });
    // One books file per network, like every other file the agent keeps: a rehearsal's lines never reach mainnet's books.
    books = new Books({ file: env.STAKEOUT_SHOP_BOOK?.trim() || join(dataDir, booksFileName(network)), team });
    books.all(); // books with a line that cannot be read stop the agent here, before the first round
  }

  const brainsDir = env.STAKEOUT_BRAINS_DIR ? resolve(env.STAKEOUT_BRAINS_DIR) : BRAINS_DIR;
  if (!existsSync(join(brainsDir, 'ACTIVE'))) throw new Error(`no active version of the judgement under ${brainsDir}`);

  const parts: Parts = {
    network,
    dryRun,
    features,
    dataDir,
    agentAccount,
    roles,
    challengePeriodMs: period,
    policy: readPolicy(env),
    chain,
    sender,
    log,
    draftLeash,
    readers,
    http,
    brain: { settings: settingsFromEnv(env), parentEnv: env },
    brainsDir,
    market,
    books,
    feeMirror: mirror,
    logTxIds,
    drillFile,
    tune: tuningFromEnv(network, env, say),
    tiers: tierSettings(network, env),
    now: () => new Date(),
    say,
  };
  return { parts, signer, team, close: () => signer?.native.close() };
}
