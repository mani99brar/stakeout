// Writes the data file the demo's web page reads, from the records of the real runs. It sends nothing and
// needs no key: everything comes from the files under deployments/.
//
//   npx tsx scripts/page-record.ts [--out record.json]
//
// The page reads the account and the leash book live. This file only tells it where they are, what each
// recorded step was, and which requests came over the relay.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { RunRecord } from './lib/flow.js';
import { recordFileOf, topicUrl } from './lib/hedera-side.js';
import { RECORD_FILE } from './lib/live-context.js';
import { loadRecord, type CarriedRequest } from './lib/relay.js';

const RPC = 'https://sepolia-rollup.arbitrum.io/rpc';

interface Entry {
  at: string;
  where: string;
  note: string;
  link: string;
}
interface StoryItem {
  at: string;
  group: 'allowed' | 'held' | 'refused';
  text: string;
  refs: { words: string; link: string }[];
  leash?: string;
  live?: boolean;
}
interface Watch {
  txId: number;
  asks: string;
  requestedAt: string;
  tx: string;
  from: string;
  fromLink: string;
}

const usd = (dollars: number): string => `$${dollars.toLocaleString('en-US')}`;
/** A Hedera consensus time ("2026-12-06T06:55:41.022961444Z") as a time JavaScript reads. */
const iso = (consensusAt: string): string => consensusAt.replace(/\.(\d{3})\d*Z$/, '.$1Z');

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

const run = JSON.parse(readFileSync(RECORD_FILE, 'utf8')) as RunRecord;
const { sent: _unsettled, ...first } = run;
const page: Record<string, unknown> = { ...first, rpc: RPC };

const relayFile = recordFileOf('demo');
if (existsSync(relayFile)) {
  const relay = loadRecord(relayFile);
  const topic = relay.hedera.topics?.approvals;
  const entries: Entry[] = [];
  const story: StoryItem[] = [];
  const held: Watch[] = [];
  const decided: Watch[] = [];
  let inBook = relay.hedera.firstLeash?.maxTotalUsd ?? 0;

  if (relay.hedera.firstLeash) {
    const f = relay.hedera.firstLeash;
    entries.push({ at: iso(f.consensusAt), where: 'Hedera testnet', note: `The owner signed the first leash on the demo's topic: ${usd(f.maxTotalUsd)} in all, the same as the leash book held.`, link: f.url });
  }

  const carried = (c: CarriedRequest): c is CarriedRequest & { account: NonNullable<CarriedRequest['account']> } => c.account !== undefined;
  for (const c of relay.carried.filter(carried)) {
    const asked = relay.hedera.proposals?.find((p) => p.proposalId === c.proposalId);
    const number = Number(c.account.txId);
    const message = c.hedera.sequenceNumber;
    const from = `Asked on the agent's Hedera test topic (message ${message}) and carried here by the relay.`;
    const onHedera = { words: 'the request on Hedera', link: c.hedera.url };
    const onAccount = { words: 'the request on the account', link: c.account.url };

    if (c.kind === 'handover') {
      const what = 'a new version of its judgement (its heir)';
      entries.push({ at: iso(c.hedera.consensusAt), where: 'Hedera testnet', note: `The test agent proposed ${what} (topic message ${message}).`, link: c.hedera.url });
      entries.push({ at: c.account.at, where: 'Arbitrum Sepolia', note: `The relay opened it on the governed account with the agent's wallet: request ${number}, on hold.`, link: c.account.url });
      const entry: Watch = { txId: number, asks: what, requestedAt: c.account.at, tx: c.account.tx, from, fromLink: c.hedera.url };
      (c.decision ? decided : held).push(entry);
      continue;
    }

    const total = Number(c.args.maxTotalCents) / 100;
    const tier = asked ? ` (tier ${asked.tier})` : '';
    const asks = `a leash of ${usd(total)} in all${tier}, up from ${usd(inBook)}`;
    entries.push({ at: iso(c.hedera.consensusAt), where: 'Hedera testnet', note: `The test agent asked for ${asked ? `tier ${asked.tier}, ` : ''}${usd(total)} in all (topic message ${message}).`, link: c.hedera.url });
    entries.push({ at: c.account.at, where: 'Arbitrum Sepolia', note: `The relay opened it on the governed account with the agent's wallet: request ${number}, on hold.`, link: c.account.url });
    const entry: Watch = { txId: number, asks, requestedAt: c.account.at, tx: c.account.tx, from, fromLink: c.hedera.url };
    const opening = `The agent asked on its Hedera test topic for ${usd(total)} in all${tier}. A relay carried the request to the account, where it went on hold.`;

    if (!c.decision) {
      held.push(entry);
      story.push({
        at: c.account.at,
        group: 'held',
        text: `${opening} Its state is read live at the top of this page.`,
        refs: [onAccount, onHedera],
        leash: `The agent asked for ${usd(total)}; that request is on hold.`,
        live: true,
      });
      continue;
    }

    decided.push(entry);
    const decision = { words: c.decision.status === 'COMPLETED' ? 'the approval' : c.decision.status === 'CANCELLED' ? 'the cancel' : 'the refused call', link: c.decision.url };
    const told = c.published && c.published.type !== 'none' ? { words: 'the decision on Hedera', link: c.published.url, at: iso(c.published.consensusAt), message: c.published.sequenceNumber } : null;
    const refs = [decision, onAccount, onHedera, ...(told ? [{ words: told.words, link: told.link }] : [])];
    if (c.decision.status === 'COMPLETED') {
      entries.push({ at: c.decision.at, where: 'Arbitrum Sepolia', note: `Request ${number} was approved; the leash book went from ${usd(inBook)} to ${usd(total)}.`, link: c.decision.url });
      if (told) entries.push({ at: told.at, where: 'Hedera testnet', note: `The relay posted the decision on the topic (message ${told.message}). By the topic's own rules, ${usd(total)} is now in force there too.`, link: told.link });
      story.push({ at: c.account.at, group: 'held', text: `${opening} It was approved, and the leash rose from ${usd(inBook)} to ${usd(total)}. The relay then told the topic.`, refs, leash: `A request from Hedera raised it to ${usd(total)}.` });
      inBook = total;
    } else {
      const how = c.decision.status === 'CANCELLED' ? 'was cancelled' : 'was approved, but the leash book refused it';
      entries.push({ at: c.decision.at, where: 'Arbitrum Sepolia', note: `Request ${number} ${how}; the leash stayed at ${usd(inBook)}.`, link: c.decision.url });
      if (told) entries.push({ at: told.at, where: 'Hedera testnet', note: `The relay posted that on the topic (message ${told.message}), so the request cannot come into force there by silence.`, link: told.link });
      story.push({ at: c.account.at, group: 'held', text: `${opening} It ${how}. The relay then told the topic.`, refs });
    }
  }

  if (topic) page.bridge = { network: 'Hedera testnet', topicId: topic, topicLink: topicUrl(topic), entries };
  if (story.length > 0) page.story = story;
  // The requests the page reads live: the ones on hold first, then the decided ones, newest first.
  const watch = [...held, ...decided.reverse()];
  if (watch.length > 0) page.watch = watch;
}

const text = `${JSON.stringify(page, null, 2)}\n`;
const out = flag('--out');
if (out) writeFileSync(out, text);
else process.stdout.write(text);
