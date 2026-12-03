// Where the three topic ids come from, and how the topics are made.
//
// Ids are read from the environment first (STAKEOUT_TOPIC_CALLS, STAKEOUT_TOPIC_BOOKS,
// STAKEOUT_TOPIC_GOVERNANCE), then from data/log-topics.<network>.json, which the create script
// writes. Nothing here guesses an id: a log pointed at the wrong topic is worse than no log.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TopicCreateTransaction } from '@hiero-ledger/sdk';
import type { Network } from '../config.js';
import type { Signer } from '../hedera.js';
import type { TopicIds } from './hcs-log.js';

const TOPIC_ID = /^\d+\.\d+\.\d+$/;

export interface TopicRecord extends TopicIds {
  network: Network;
  createdBy: string; // the account whose key guards calls and books
  createdAt: string;
  transactions: { calls: string; books: string; approvals: string };
}

export const topicsFile = (network: Network, dataDir = 'data'): string => join(dataDir, `log-topics.${network}.json`);

export function readTopicRecord(network: Network, dataDir = 'data'): TopicRecord | null {
  const file = topicsFile(network, dataDir);
  if (!existsSync(file)) return null;
  const record = JSON.parse(readFileSync(file, 'utf8')) as TopicRecord;
  if (record.network !== network) throw new Error(`${file} is for ${record.network}, not ${network}`);
  return record;
}

export function loadTopics(network: Network, env: NodeJS.ProcessEnv = process.env, dataDir = 'data'): TopicIds {
  const fromEnv = { calls: env.STAKEOUT_TOPIC_CALLS, books: env.STAKEOUT_TOPIC_BOOKS, approvals: env.STAKEOUT_TOPIC_GOVERNANCE };
  const record = readTopicRecord(network, dataDir);
  const topics = {
    calls: fromEnv.calls ?? record?.calls,
    books: fromEnv.books ?? record?.books,
    approvals: fromEnv.approvals ?? record?.approvals,
  };
  for (const [name, value] of Object.entries(topics)) {
    if (!value || !TOPIC_ID.test(value)) {
      throw new Error(
        `no topic id for ${name} on ${network}: set STAKEOUT_TOPIC_CALLS, STAKEOUT_TOPIC_BOOKS and STAKEOUT_TOPIC_GOVERNANCE, or run scripts/log-create-topics.ts`,
      );
    }
  }
  return topics as TopicIds;
}

/**
 * Creates the three topics, one transaction at a time. Calls and books get the signer's key as
 * submit key. No topic gets an admin key, so none can be deleted or have its submit key changed.
 */
export async function createTopics(
  signer: Pick<Signer, 'network' | 'accountId' | 'native'>,
  dataDir = 'data',
  opts: { allowMainnet?: boolean } = {},
): Promise<TopicRecord> {
  // Mainnet topics are the owner's step: only the owner's own command sets `allowMainnet`, after its confirming word.
  if (signer.network !== 'testnet' && opts.allowMainnet !== true) throw new Error('topics are created on testnet only unless the owner confirms mainnet');
  if (readTopicRecord(signer.network, dataDir)) {
    throw new Error(`${topicsFile(signer.network, dataDir)} already exists; creating topics again would split the log in two`);
  }
  const client = signer.native;
  const key = client.operatorPublicKey;
  if (!key) throw new Error('the signer has no operator key');

  const create = async (memo: string, agentOnly: boolean): Promise<{ id: string; tx: string }> => {
    const tx = new TopicCreateTransaction().setTopicMemo(memo);
    if (agentOnly) tx.setSubmitKey(key);
    const response = await tx.execute(client);
    const receipt = await response.getReceipt(client);
    if (!receipt.topicId) throw new Error(`creating the "${memo}" topic returned no topic id`);
    return { id: receipt.topicId.toString(), tx: response.transactionId.toString() };
  };

  const calls = await create('stakeout calls v1: the agent says each move before it makes it', true);
  const books = await create('stakeout books v1: hash and totals of each books snapshot', true);
  const approvals = await create('stakeout governance v1: leash, proposals, challenges, rulings', false);

  const record: TopicRecord = {
    network: signer.network,
    calls: calls.id,
    books: books.id,
    approvals: approvals.id,
    createdBy: signer.accountId,
    createdAt: new Date().toISOString(),
    transactions: { calls: calls.tx, books: books.tx, approvals: approvals.tx },
  };
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(topicsFile(signer.network, dataDir), JSON.stringify(record, null, 2) + '\n');
  return record;
}
