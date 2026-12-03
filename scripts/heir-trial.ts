// A whole heir cycle on replays, with real model calls and no network, money or keys:
//   1. take the active version and a candidate from a scratch store (run scripts/heir-write.ts first);
//   2. run a short ghost run made only of the labelled replays of past incidents;
//   3. score both versions and draft the handover proposal;
//   4. with --assume-in-force, pretend the challenge period passed and switch the scratch store's pointer.
//
// The log here is a list in memory that prints each message; nothing reaches Hedera. The Brain below is a
// minimal stand-in that asks the `claude` tool with a version's own template, so that the two versions being
// compared are really the two sets of words and numbers on disk.
//
// Usage: tsx scripts/heir-trial.ts [--store data/heir-write/brains] [--effort low|medium|high] [--assume-in-force]
// --assume-in-force is refused for any store outside data/heir-write/.
import { readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { askClaude } from '../src/heir/claude.js';
import { compareVersions, publishProposal } from '../src/heir/compare.js';
import { GhostRun } from '../src/heir/ghost.js';
import { ANSWER_SCHEMA, promptFor } from '../src/heir/render.js';
import { REPLAYS, replayInputs, withReplayOutcomes } from '../src/heir/replays.js';
import { BrainStore } from '../src/heir/store.js';
import { takeOver } from '../src/heir/takeover.js';
import type { BrainVersion } from '../src/heir/version.js';
import type { Brain, Decision, DecisionInput, LogMessage, LogRef, PublicLog } from '../src/types.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const effort = (arg('effort') ?? 'medium') as 'low' | 'medium' | 'high';
const storeRoot = resolve(arg('store') ?? 'data/heir-write/brains');
const assumeInForce = process.argv.includes('--assume-in-force');
// Skipping the challenge period is for the scratch store that scripts/heir-write.ts makes, and for nothing
// else: a store the agent runs on may itself live under data/, and it changes only through the real process.
// Links are followed first, so a link from the scratch folder to another store does not pass.
const scratch = resolve('data/heir-write');
if (assumeInForce && !realpathSync(storeRoot).startsWith(realpathSync(scratch) + sep)) {
  throw new Error('--assume-in-force works only on the scratch store under data/heir-write/');
}
const store = new BrainStore(storeRoot);

const live = store.active();
const candidates = store
  .list()
  .map((hash) => store.get(hash))
  .filter((v) => v.meta.parent === live.hash)
  .sort((a, b) => b.meta.createdAt.localeCompare(a.meta.createdAt));
const candidate = candidates[0];
if (!candidate) throw new Error('no candidate written from the active version; run scripts/heir-write.ts first');

/** A Brain that reads one stored version's template and asks its model. */
function brainFrom(version: BrainVersion): Brain {
  const decide = async (input: DecisionInput, how: 'low' | 'medium' | 'high'): Promise<Decision> => {
    const reply = await askClaude({ prompt: promptFor(version, input), schema: ANSWER_SCHEMA, model: version.model, effort: how, timeoutMs: 5 * 60_000 });
    return { ...(reply.output as unknown as Decision), decidedBy: { by: 'model', model: version.model, promptHash: version.config.promptHash } };
  };
  return { screen: (input) => decide(input, 'low'), review: (input) => decide(input, effort) };
}

/** A log that lives in memory and prints what it is given. */
class PrintingLog implements PublicLog {
  readonly messages: { msg: LogMessage; ref: LogRef; payer: string }[] = [];
  async publish(msg: LogMessage): Promise<LogRef> {
    const n = this.messages.length + 1;
    const ref: LogRef = { topicId: 'memory', sequenceNumber: n, consensusAt: new Date().toISOString(), url: `memory://log/${n}` };
    this.messages.push({ msg, ref, payer: 'memory' });
    if (msg.type === 'ghost-call') {
      const who = msg.version.promptHash === live.config.promptHash ? 'live     ' : 'candidate';
      const frac = msg.call.fractionBps === undefined ? '' : ` ${msg.call.fractionBps / 100}%`;
      console.log(`  #${n} ghost-call ${who} ${msg.call.word}${frac} (${msg.call.kind}, drill=${String(msg.call.drill)}) ${msg.call.reason}`);
    } else console.log(`  #${n} ${msg.type}`);
    return ref;
  }
  async read(): Promise<{ msg: LogMessage; ref: LogRef; payer: string }[]> {
    return this.messages;
  }
}

const policy = readFileSync(resolve('POLICY.md'), 'utf8');
const log = new PrintingLog();
const runId = `replays-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '')}`;
// A run of replays needs no six-hour wait: its cases do not come from the clock. This script keeps its own
// clock and moves it past the end of the run once every replay has been answered.
const RUN_MS = 60 * 60_000;
let clock = Date.now();
const run = new GhostRun({ runId, live: live.config, candidate, candidateBrain: brainFrom(candidate), log, durationMs: RUN_MS, now: () => new Date(clock) });

console.log(`live      ${live.hash} (${live.model})`);
console.log(`candidate ${candidate.hash} (${candidate.model}), written by ${candidate.meta.writtenBy}`);
console.log(`ghost run ${runId}: ${REPLAYS.length} replays, both versions asked, effort ${effort}\n`);

const started = Date.now();
const cases = await run.replay(replayInputs(policy), brainFrom(live));
clock += RUN_MS;
console.log(`\n${cases.length} cases in ${((Date.now() - started) / 1000).toFixed(0)}s`);
for (const c of cases) {
  const r = REPLAYS.find((x) => `replay:${x.id}` === c.id);
  console.log(`  ${c.id}: live ${c.live?.word ?? `none (${c.liveFault})`}, candidate ${c.candidate?.word ?? `none (${c.candidateFault})`}; looking back: ${r?.hindsight}`);
}

const comparison = await compareVersions({ run, outcomes: withReplayOutcomes(async () => null), now: () => new Date(clock) });
console.log(`\nscore, dollars saved against the ghost less false alarms: live ${comparison.scoreFrom}, candidate ${comparison.scoreTo}`);
console.log(`cases scored: ${comparison.scored.length}; left out: ${comparison.leftOut.length}`);
console.log(`trial fingerprint: ${comparison.handover.trial.casesHash}`);
if (!comparison.proposal) {
  console.log('\nThe candidate did not score strictly better. No proposal; the live version keeps the seat.');
} else {
  console.log(`\nThe candidate scored better. Proposal ${comparison.proposal.id}, challenge period ends ${comparison.proposal.challengeEndsAt}:`);
  await publishProposal(comparison, log);
  const result = await takeOver({ proposal: comparison.proposal, stateOf: async () => (assumeInForce ? 'in-force' : 'waiting'), store, log });
  console.log(result.switched ? `switched: the scratch store now points at ${result.active.hash}` : `not switched: ${result.why}`);
}
