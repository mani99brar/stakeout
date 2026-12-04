// What a deployment is about: the agent's public log it names, and where the court contract is.
//
// The deploy script takes the log's names as options and writes them, with the contract's address, to
// data/court/arbitrum-sepolia.json. The later scripts read that record, so the same seven names are never
// typed twice; each can also be given the names again as options, which then win over the record.
import { existsSync, readFileSync } from 'node:fs';
import { getAddress } from 'ethers';
import type { Network } from '../config.js';
import { one, type Args } from './cli.js';
import { checkPublicLog, logLinks, type PublicLog, type TemplateParts } from './template.js';

export const DEPLOYMENT_FILE = 'data/court/arbitrum-sepolia.json';

/** The options that name a public log, in the order the scripts list them. */
export const LOG_OPTIONS = ['hedera-network', 'governance-topic', 'calls-topic', 'books-topic', 'agent-account', 'owner-account', 'arbitrator-account'] as const;

export const LOG_OPTIONS_HELP =
  '--hedera-network mainnet|testnet --governance-topic 0.0.N --calls-topic 0.0.N --books-topic 0.0.N ' +
  '--agent-account 0.0.N --owner-account 0.0.N --arbitrator-account 0.0.N';

/** The public log named by options. Undefined when none of them is given; an error when only some are. */
export function publicLogFromArgs(args: Args): PublicLog | undefined {
  const given = LOG_OPTIONS.filter((name) => one(args, name) !== undefined);
  if (given.length === 0) return undefined;
  const missing = LOG_OPTIONS.filter((name) => !given.includes(name));
  if (missing.length > 0) throw new Error(`the agent's public log needs all seven names; missing: ${missing.map((m) => `--${m}`).join(' ')}`);
  return checkPublicLog({
    network: one(args, 'hedera-network') as Network,
    governanceTopic: one(args, 'governance-topic')!,
    callsTopic: one(args, 'calls-topic')!,
    booksTopic: one(args, 'books-topic')!,
    agent: one(args, 'agent-account')!,
    owner: one(args, 'owner-account')!,
    arbitrator: one(args, 'arbitrator-account')!,
  });
}

export interface DeploymentRecord {
  leashDispute: string; // the contract's address, checksummed
  publicLog: PublicLog;
}

/** Reads a deployment record. Undefined when the file does not exist; an error when it cannot be used. */
export function readDeploymentRecord(path: string = DEPLOYMENT_FILE): DeploymentRecord | undefined {
  if (!existsSync(path)) return undefined;
  let record: { leashDispute?: unknown; publicLog?: unknown };
  try {
    record = JSON.parse(readFileSync(path, 'utf8')) as typeof record;
  } catch {
    throw new Error(`${path} is not JSON`);
  }
  if (typeof record.leashDispute !== 'string' || record.publicLog === null || typeof record.publicLog !== 'object')
    throw new Error(`${path} does not name a contract and a public log: it was not written by this version of court-deploy.ts`);
  return { leashDispute: getAddress(record.leashDispute), publicLog: checkPublicLog(record.publicLog as PublicLog) };
}

/**
 * The public log and the contract a script works with. Options win over the environment, and both win over
 * the record that court-deploy.ts wrote. The contract may be absent (a preview needs none); the log may not.
 */
export function resolveDeployment(args: Args, env: NodeJS.ProcessEnv = process.env): { log: PublicLog; contract?: string } {
  const recordPath = one(args, 'deployment');
  const record = readDeploymentRecord(recordPath ?? DEPLOYMENT_FILE);
  if (recordPath !== undefined && !record) throw new Error(`there is no deployment record at ${recordPath}`);
  const log = publicLogFromArgs(args) ?? record?.publicLog;
  if (!log) throw new Error(`name the agent's public log (${LOG_OPTIONS_HELP}), or run where ${DEPLOYMENT_FILE} is`);
  const named = one(args, 'contract') ?? env.STAKEOUT_LEASH_DISPUTE;
  const contract = named !== undefined && named !== '' ? getAddress(named) : record?.leashDispute;
  return contract === undefined ? { log } : { log, contract };
}

/**
 * Reasons to doubt that a contract's stored template names this public log. Empty means every case page
 * of the contract points jurors at this log's account and topics. A filing about one log, made through a
 * contract that names another, would show jurors links to the wrong records.
 */
export function logNamingProblems(parts: TemplateParts, log: PublicLog): string[] {
  const links = logLinks(log);
  const problems: string[] = [];
  if (!parts[1].endsWith(links.requestRecord(''))) problems.push(`its link to the request's record is not on governance topic ${log.governanceTopic} of Hedera ${log.network}`);
  if (!parts[2].endsWith(links.requestPage(''))) problems.push(`its link to the request's page is not on HashScan for Hedera ${log.network}`);
  const fixed = parts[0];
  const wanted: [string, string][] = [
    [`<${links.account}>`, `agent account ${log.agent}`],
    [`owner is account ${log.owner},`, `owner account ${log.owner}`],
    [`arbitrator on Hedera is account ${log.arbitrator}.`, `arbitrator account ${log.arbitrator}`],
    [`<${links.topicPage(log.callsTopic)}>`, `calls topic ${log.callsTopic}`],
    [`<${links.topicPage(log.booksTopic)}>`, `books topic ${log.booksTopic}`],
  ];
  for (const [text, what] of wanted) if (!fixed.includes(text)) problems.push(`it does not name ${what}`);
  return problems;
}
