// A keyless try of the agent drafting its own heir, on a data folder a run left behind.
//
// It reads the live version's calls from the public calls topic (the mirror node, no key), the books the agent
// kept and the price series from the data folder, builds the record the agent would draft from, and prints it.
// With --ask it makes one real call to the writer (the `claude` tool, on its own login) and keeps a valid
// candidate in a new scratch store under data/heir-try/ (never brains/). Nothing is signed or published.
//
// When the folder holds too few scored calls to draft from, --sample adds the smallest labelled sample on top:
// each exit the agent kept a book for whose call the record left out, scored over the stretch of the price
// series the folder does hold, and marked SAMPLE in what the writer is shown.
//
// Usage: STAKEOUT_NETWORK=testnet npx tsx scripts/heir-try.ts <data folder> --agent 0.0.N [--brains <folder>] [--sample] [--ask] [--out <file>]
//   --brains: the store whose active version made the calls, when it is not <data folder>/brains
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fromBigJson, readState } from '../src/app/local.js';
import { NETWORKS, netFromEnv } from '../src/config.js';
import { askClaude, type ClaudeAnswer } from '../src/heir/claude.js';
import { buildTrackRecord, isLiveVersionCall, type KeptBook } from '../src/heir/record.js';
import { BrainStore } from '../src/heir/store.js';
import { type CallOutcome, writeCandidate, writerPrompt } from '../src/heir/writer.js';
import { HcsLog } from '../src/log/hcs-log.js';
import { Mirror } from '../src/log/mirror.js';
import { loadTopics } from '../src/log/topics.js';
import { type Book, scoreMove, type SeriesPoint, type TokenTable } from '../src/score/index.js';
import type { PublishedCall } from '../src/types.js';

const args = process.argv.slice(2);
const flag = (name: string): boolean => args.includes(`--${name}`);
const value = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const folder = args[0];
const agent = value('agent');
if (!folder || folder.startsWith('--') || !agent || !/^\d+\.\d+\.\d+$/.test(agent)) {
  throw new Error('usage: heir-try.ts <data folder> --agent 0.0.N [--sample] [--ask] [--out <file>]');
}
const network = netFromEnv();
const dir = resolve(folder);

// ----- the material -----
const state = readState(join(dir, `agent-state.${network}.json`));
const seriesFile = join(dir, `series.${network}.jsonl`);
const series: SeriesPoint[] = existsSync(seriesFile)
  ? readFileSync(seriesFile, 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => fromBigJson<SeriesPoint>(l))
  : [];
// The books the agent keeps for the heir; a run from before they were kept has its exits' books only.
const books: KeptBook[] = state.heirBooks
  ? state.heirBooks.map((b) => ({ seq: b.seq, at: b.at, venueId: b.venueId, kind: b.kind, costUsd: b.costUsd, before: fromBigJson<Book>(b.before), ...(b.after ? { after: fromBigJson<Book>(b.after) } : {}) }))
  : state.exits.map((e) => ({ seq: e.seq, at: e.at, venueId: '', kind: 'exit' as const, before: fromBigJson<Book>(e.before), after: fromBigJson<Book>(e.after), costUsd: e.costUsd }));

const material = new BrainStore(resolve(value('brains') ?? join(dir, 'brains')));
const live = material.active();

const log = new HcsLog({ network, topics: loadTopics(network, process.env, dir), mirror: new Mirror(NETWORKS[network].mirror) });
const calls: PublishedCall[] = (await log.read('calls')).flatMap((e) => (e.msg.type === 'call' && e.payer === agent ? [{ call: e.msg.call, ref: e.ref }] : []));
// An exit kept before the venue was written beside it: its venue is the call's.
for (const b of books) if (b.venueId === '') b.venueId = calls.find((c) => c.call.seq === b.seq)?.call.venueId ?? '';

// Decimals of every token the series prices, from the mirror node.
const { usdc } = NETWORKS[network].tokens;
const tokens: TokenTable = { HBAR: { decimals: 8 } };
for (const id of new Set(series.flatMap((p) => Object.keys(p.priceUsd)))) {
  if (id === 'HBAR') continue;
  const body = (await (await fetch(`${NETWORKS[network].mirror}/api/v1/tokens/${id}`)).json()) as { decimals?: string };
  if (body.decimals === undefined) throw new Error(`no decimals for ${id}`);
  tokens[id] = { decimals: Number(body.decimals) };
}

const now = new Date().toISOString();
const built = buildTrackRecord({ live: live.config, calls, books, series, tokens, dollarToken: usdc, now, scoreDrills: network !== 'mainnet' });
const mine = calls.filter((c) => isLiveVersionCall(c.call, live.config));
console.log(`live version ${live.hash} (model ${live.model})`);
console.log(`calls on the log by ${agent}: ${calls.length}; of the live version: ${mine.length}; books kept: ${books.length}; price points: ${series.length}`);
console.log(`scored: ${built.record.outcomes.length}; waiting for their time: ${built.pending.length}; left out: ${built.leftOut.length}`);
for (const l of built.leftOut) console.log(`  left out #${l.seq}: ${l.why}`);
for (const o of built.record.outcomes) console.log(`  scored #${o.call.seq} ${o.call.word}: ${o.result}, ${o.savedUsd.toFixed(4)} USD. ${o.note}`);

// ----- the sample -----
const sample: CallOutcome[] = [];
if (flag('sample')) {
  for (const left of built.leftOut) {
    const published = mine.find((c) => c.call.seq === left.seq);
    const book = books.find((b) => b.seq === left.seq && b.kind === 'exit');
    if (!published || !book?.after) continue;
    const stretch = series.filter((p) => Date.parse(p.at) >= Date.parse(book.at));
    if (stretch.length < 2) continue;
    const m = scoreMove({ before: book.before, after: book.after, series: stretch, tokens, costUsd: book.costUsd });
    const minutes = Math.round(m.hours * 60);
    sample.push({
      call: published.call,
      result: m.savedUsd > 0 ? 'right' : 'false-alarm',
      savedUsd: Math.round(m.savedUsd * 1e4) / 1e4,
      note:
        `SAMPLE, not a scored call: it was left out (${left.why}) and is scored here over the ${minutes} minutes the record holds after it, not the hour. ` +
        `The book as the exit left it was worth $${m.actualUsd.toFixed(4)} and left alone $${m.ghostUsd.toFixed(4)}; after $${m.costUsd.toFixed(4)} in fees the exit ${m.savedUsd > 0 ? 'saved' : 'cost'} $${Math.abs(m.savedUsd).toFixed(4)}.`,
    });
  }
  console.log(`sample added on top: ${sample.length} outcome(s)`);
  for (const o of sample) console.log(`  SAMPLE #${o.call.seq} ${o.call.word}: ${o.result}, ${o.savedUsd.toFixed(4)} USD`);
}
const record = { ...built.record, outcomes: [...built.record.outcomes, ...sample] };
const policy = readFileSync(resolve('POLICY.md'), 'utf8');

const out = resolve(value('out') ?? 'data/heir-try/result.json');
mkdirSync(join(out, '..'), { recursive: true });
const result: Record<string, unknown> = {
  at: now,
  network,
  liveVersion: live.config,
  material: { calls: calls.length, liveVersionCalls: mine.length, books: books.length, pricePoints: series.length },
  scored: built.record.outcomes.length,
  pending: built.pending,
  leftOut: built.leftOut,
  sample: sample.map((o) => ({ seq: o.call.seq, word: o.call.word, result: o.result, savedUsd: o.savedUsd, note: o.note })),
  prompt: writerPrompt({ parent: live, record, policy }),
};

if (flag('ask')) {
  // A fresh scratch store of its own with a copy of the live version, so a candidate is kept the way the agent
  // keeps one. A new folder each time: nothing an agent uses is ever cleared or activated here.
  mkdirSync(resolve('data/heir-try'), { recursive: true });
  const root = mkdtempSync(resolve('data/heir-try/brains-'));
  const store = new BrainStore(root);
  const parent = store.putFirst({ promptTemplate: live.promptTemplate, thresholds: live.thresholds, model: live.model }, { createdAt: now, writtenBy: 'the owner', note: 'Scratch copy of the live version, for a try.' });
  store.activate(parent.hash);
  let answer: ClaudeAnswer | undefined;
  const started = Date.now();
  const written = await writeCandidate({
    parent,
    record,
    policy,
    writerModel: live.model,
    store,
    timeoutMs: 300_000,
    ask: async (a) => (answer = await askClaude(a)),
  });
  result.writer = {
    asked: answer !== undefined,
    seconds: Math.round((Date.now() - started) / 1000),
    models: answer?.models ?? [],
    costUsd: answer?.costUsd ?? null,
    reply: answer?.output ?? null,
    passedValidator: written.ok,
    ...(written.ok
      ? { candidate: written.candidate.config, hash: written.candidate.hash, changed: written.changed, why: written.why, keptIn: written.stored ? join(root, written.stored.hash) : null }
      : { dropped: written.dropped }),
  };
  console.log(written.ok ? `\nVALID candidate ${written.candidate.hash} (${written.changed.join(', ')} changed)\nwhy: ${written.why}` : `\nDROPPED:\n- ${written.dropped.join('\n- ')}`);
  if (answer) console.log(`the writer answered in ${String(result.writer && (result.writer as { seconds: number }).seconds)} s on ${answer.models.join(', ')}, estimated $${answer.costUsd.toFixed(4)}`);
}
writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
console.log(`\nsaved: ${out}`);
