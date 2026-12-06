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
  // Who decided it, once it is decided. The page still reads the request's state live; this only names the hand.
  decided?: { by: 'owner' | 'court'; link: string; caseLink?: string };
}

const usd = (dollars: number): string => `$${dollars.toLocaleString('en-US')}`;
const caseLink = (dispute: string): string => `https://v2-testnet.kleros.builders/#/cases/${dispute}/overview`;
/** A Hedera consensus time ("2026-12-06T06:55:41.022961444Z") as a time JavaScript reads. */
const iso = (consensusAt: string): string => consensusAt.replace(/\.(\d{3})\d*Z$/, '.$1Z');

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};

const run = JSON.parse(readFileSync(RECORD_FILE, 'utf8')) as RunRecord;

/** The court's latest case about a request, from the recorded filings ("... filed dispute 248 about request 9 ..."). */
function caseAbout(request: number): string | undefined {
  let latest: string | undefined;
  for (const [name, step] of Object.entries(run.steps)) {
    if (new RegExp(`^gateCase${request}(-\\d+)?$`).test(name)) latest = /dispute (\d+)/.exec(step.note)?.[1] ?? latest;
  }
  return latest;
}
// The run record's own notes on unsettled sends and on the gate do not go to the page as they are: the page's
// `court` part is written below, and only while the gate holds its role.
const { sent: _unsettled, gate: _gate, court: _court, heldCourt: _heldCourt, ...first } = run as RunRecord & { gate?: string; court?: string; heldCourt?: string };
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
        leash: `Request ${number} asked for ${usd(total)}; it went on hold.`,
        live: true,
      });
      continue;
    }

    // Who decided: the court gate, when the deciding transaction is its recorded settle; else the owner.
    const byGate = run.steps[`gateSettle${number}`]?.tx === c.decision.tx;
    const dispute = byGate ? caseAbout(number) : undefined;
    entry.decided = { by: byGate ? 'court' : 'owner', link: c.decision.url, ...(dispute ? { caseLink: caseLink(dispute) } : {}) };
    decided.push(entry);
    const decision = { words: c.decision.status === 'COMPLETED' ? 'the approval' : c.decision.status === 'CANCELLED' ? 'the cancel' : 'the refused call', link: c.decision.url };
    const told = c.published && c.published.type !== 'none' ? { words: 'the decision on Hedera', link: c.published.url, at: iso(c.published.consensusAt), message: c.published.sequenceNumber } : null;
    const refs = [decision, ...(dispute ? [{ words: 'the case', link: caseLink(dispute) }] : []), onAccount, onHedera, ...(told ? [{ words: told.words, link: told.link }] : [])];
    if (c.decision.status === 'COMPLETED') {
      const early = Date.parse(c.decision.at) < Date.parse(c.account.at) + run.holdSeconds * 1000;
      const who = byGate ? 'Nobody stopped it: when its hold ended, the court gate approved it' : `The owner approved it${early ? ' early' : ''}`;
      entries.push({ at: c.decision.at, where: 'Arbitrum Sepolia', note: `Request ${number} was approved by ${byGate ? 'the court gate after its hold' : 'the owner'}; the leash book went from ${usd(inBook)} to ${usd(total)}.`, link: c.decision.url });
      if (told) entries.push({ at: told.at, where: 'Hedera testnet', note: `The relay posted the decision on the topic (message ${told.message}). By the topic's own rules, ${usd(total)} is now in force there too.`, link: told.link });
      // Dated by the approval, the moment the leash changed, so the leash's history reads in order.
      story.push({ at: c.decision.at, group: 'held', text: `${opening} ${who}, and the leash rose from ${usd(inBook)} to ${usd(total)}. The relay then told the topic.`, refs, leash: `Request ${number}, from Hedera, raised it to ${usd(total)}.` });
      inBook = total;
    } else {
      const how = c.decision.status === 'CANCELLED' ? (byGate ? 'was stopped by the court, and the court gate cancelled it' : 'was cancelled by the owner') : 'was approved, but the leash book refused it';
      entries.push({ at: c.decision.at, where: 'Arbitrum Sepolia', note: `Request ${number} ${how}; the leash stayed at ${usd(inBook)}.`, link: c.decision.url });
      if (told) entries.push({ at: told.at, where: 'Hedera testnet', note: `The relay posted that on the topic (message ${told.message}), so the request cannot come into force there by silence.`, link: told.link });
      story.push({ at: c.decision.at, group: 'held', text: `${opening} It ${how}. The relay then told the topic.`, refs, leash: `Request ${number} asked for ${usd(total)}; it ${how}.` });
    }
  }

  if (topic) page.bridge = { network: 'Hedera testnet', topicId: topic, topicLink: topicUrl(topic), entries };
  if (story.length > 0) page.story = story;
  // The requests the page reads live: the ones on hold first, then the decided ones, newest first.
  const watch = [...held, ...decided.reverse()];
  if (watch.length > 0) page.watch = watch;
}

// ---------- the court ----------

// The court part is written only while the gate sits in its role: before that, and after an undo, the owner
// alone reviews held requests and the page must not say otherwise.
const withGate = run as RunRecord & { gate?: string; court?: string };
const names = Object.keys(run.steps);
const count = (prefix: string): number => names.filter((n) => n === prefix || n.startsWith(`${prefix}-`)).length;
const seated = run.steps.gateRole !== undefined && count('gateUndo') <= count('gateReseat');
if (withGate.gate && withGate.court && seated) {
  const tx = (hash: string): string => `${run.explorer}/tx/${hash}`;
  const entries: Entry[] = [];
  const add = (name: string, note: string, link?: string): void => {
    const step = run.steps[name];
    if (step) entries.push({ at: step.at, where: 'Arbitrum Sepolia', note, link: link ?? tx(step.tx) });
  };
  add('heldCourtDeploy', "A court contract for held requests was deployed on Kleros's test court. Its case page asks the jurors one question: should this request be stopped before it takes effect?");
  add('gateDeploy', 'The court gate was deployed. It can ask that court about a held request and carry the answer to the account, and nothing else.');
  add('gateRole', 'The owner gave the court gate its role on the account: it may approve or cancel a held raise or handover.');
  for (const name of names) {
    const step = run.steps[name]!;
    const filed = /^gateCase(\d+)(-\d+)?$/.exec(name);
    const refused = /^gateRefused(\d+)(-\d+)?$/.exec(name);
    const settled = /^gateSettle(\d+)$/.exec(name);
    if (filed) {
      const dispute = /dispute (\d+)/.exec(step.note)?.[1];
      add(name, `Request ${filed[1]} was challenged${dispute ? `: case ${dispute} opened in the court` : ''}. Until the court rules, the gate will not settle the request.`, dispute ? caseLink(dispute) : undefined);
    } else if (refused) {
      const why = step.error === 'InCourt' ? 'a case about it was running' : step.error === 'BeforeReleaseTime' ? 'its hold had not ended' : `the answer was ${step.error ?? 'a refusal'}`;
      add(name, `A settle of request ${refused[1]} was sent on purpose, to show the refusal. The gate refused it: ${why}.`);
    } else if (settled) {
      const n = settled[1];
      if (step.inner === 'CANCELLED') add(name, `The court ruled to stop request ${n}. The gate cancelled it on the account at once.`);
      else if (step.inner === 'COMPLETED') add(name, `Request ${n} passed: its hold was over and the court had not stopped it. The gate approved it and the leash book took the new leash.`);
      else add(name, `The gate approved request ${n}, but the leash book refused the call.`);
    }
  }
  entries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  page.court = {
    gate: withGate.gate,
    court: withGate.court,
    intro:
      "A held request passes when its hold ends, unless somebody challenges it. A challenge opens a case in Kleros's test court (court 8 on Arbitrum Sepolia), and the court's ruling decides. A small contract, the court gate, carries the ruling to the account. The owner can still cancel a request or approve it early.",
    entries,
  };
}

const text = `${JSON.stringify(page, null, 2)}\n`;
const out = flag('--out');
if (out) writeFileSync(out, text);
else process.stdout.write(text);
