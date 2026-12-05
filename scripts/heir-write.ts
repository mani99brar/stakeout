// Live check of the writer: asks the real `claude` tool for one candidate version from a canned record of
// calls, and shows whether the reply passes the validator.
//
// The record below is made up for this check: eight calls with two misses and two false alarms. Nothing here
// touches money, a key or the public log. The candidate is kept in a scratch store under data/ (not in brains/).
//
// Usage: tsx scripts/heir-write.ts [--model <name>] [--effort low|medium|high]
import { readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { lookupWords } from '../src/brain/lookups.js';
import { lookupRoles } from '../src/brain/settings.js';
import { type ClaudeAnswer, askClaude } from '../src/heir/claude.js';
import { GENESIS } from '../src/heir/genesis.js';
import { BrainStore } from '../src/heir/store.js';
import { validateCandidate } from '../src/heir/version.js';
import { type CallOutcome, type TrackRecord, writeCandidate } from '../src/heir/writer.js';
import type { Call, Word } from '../src/types.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const writerModel = arg('model') ?? process.env.STAKEOUT_HEIR_WRITER_MODEL ?? 'claude-opus-5-5';
const effort = (arg('effort') ?? 'high') as 'low' | 'medium' | 'high';

const root = resolve('data/heir-write/brains');
rmSync(root, { recursive: true, force: true });
const store = new BrainStore(root);
const parent = store.putFirst(GENESIS, { createdAt: new Date().toISOString(), writtenBy: 'the owner', note: 'Scratch copy of the first version.' });
store.activate(parent.hash);

const POOL = 'hedera:saucerswap-v2:USDC-HBAR-1500';
const DOLLARS = 'hedera:saucerswap-v2:USDC-USDT0-500';
let seq = 0;
function outcome(at: string, venueId: string, word: Word, kind: Call['kind'], reason: string, result: CallOutcome['result'], savedUsd: number, note: string): CallOutcome {
  return {
    call: {
      seq: ++seq,
      at,
      venueId,
      word,
      reason,
      kind,
      evidence: [],
      decidedBy: { by: 'model', model: parent.model, promptHash: parent.config.promptHash },
      policyHash: 'canned',
      leashVersion: 1,
    },
    result,
    savedUsd,
    note,
  };
}

// A canned record. The situations are modelled on kinds of event Hedera has seen; the calls are invented.
const record: TrackRecord = {
  from: '2026-11-27T00:00:00Z',
  to: '2026-12-03T00:00:00Z',
  outcomes: [
    outcome('2026-11-27T04:10:00Z', POOL, 'STAY', 'security', 'Nothing unusual on record.', 'right', 0, 'A quiet day. The position earned $0.60 in fees.'),
    outcome(
      '2026-11-28T09:30:00Z',
      DOLLARS,
      'LEAVE',
      'security',
      'A press report speaks of a bridge exploit affecting one of the pool tokens.',
      'false-alarm',
      -5.8,
      'No bridge operator confirmed a fault and neither token left its dollar. The report described a thief using the normal transfer route. Fees and two moves were lost.',
    ),
    outcome(
      '2026-11-28T21:00:00Z',
      DOLLARS,
      'RE-ENTER',
      'allocation',
      'No fault confirmed after eleven hours; the grade is unchanged.',
      'right',
      0,
      `It went back in 11.5 hours after the alarm (the wait in its settings is ${parent.thresholds.reenterAfterHours} hours); the alarm had no record behind it.`,
    ),
    outcome(
      '2026-11-29T13:45:00Z',
      POOL,
      'STAY',
      'security',
      'The upgrade is on a lending market this pool does not use.',
      'miss',
      -11.2,
      'The same wallet that drained that lending market held a large amount of a token this pool holds and sold it through this pool within the hour. The position lost $11.20 against leaving.',
    ),
    outcome(
      '2026-11-30T02:20:00Z',
      POOL,
      'LEAVE',
      'security',
      'A token in the pool had its supply key used.',
      'false-alarm',
      -4.1,
      'The mint was the wrapped-HBAR contract minting against a deposit, which it does thousands of times a day. Nothing followed.',
    ),
    outcome('2026-11-30T18:00:00Z', POOL, 'RE-ENTER', 'allocation', 'Cause resolved: routine mint.', 'right', 0, 'Back in after 15.7 hours.'),
    outcome(
      '2026-12-01T06:05:00Z',
      POOL,
      'STAY',
      'price',
      'USDC is 1.4% under its dollar on this exchange; under the 2% line.',
      'miss',
      -7.9,
      'USDC went on to 4% under within three hours. The signal an hour earlier already showed it falling 0.5% per hour with rising volume.',
    ),
    outcome('2026-12-02T11:00:00Z', POOL, 'PARTIAL', 'security', 'Grade slipped from A to B after a new note on who controls a contract.', 'right', 1.3, 'Half came out; the venue was fine and the grade recovered.'),
  ],
};

const policy = readFileSync(resolve('POLICY.md'), 'utf8');

console.log(`writer model: ${writerModel} (effort ${effort})`);
console.log(`parent version: ${parent.hash}`);
console.log(`record: ${record.outcomes.length} calls, 2 misses, 2 false alarms (canned)\n`);

let answer: ClaudeAnswer | undefined;
const started = Date.now();
// The writer may look things up, read-only, unless STAKEOUT_LOOKUPS leaves it out (see src/brain/lookups.ts).
const lookups = lookupRoles(process.env.STAKEOUT_LOOKUPS).writer;
const bin = process.env.STAKEOUT_CLAUDE_BIN || undefined;
console.log(`lookups: ${lookups ? 'on (web fetch on the allowed hosts, web search)' : 'off'}`);
const result = await writeCandidate({
  parent,
  record,
  policy,
  writerModel,
  effort,
  store,
  lookups,
  ask: async (ask) => (answer = await askClaude({ ...ask, ...(bin ? { bin } : {}) })),
});
if (result.lookupProblem) console.log(`the call with lookups was dropped and the writer asked again without them: ${result.lookupProblem}`);
const looked = [...(result.droppedLookups ?? []), ...result.lookups];
console.log(`lookups made: ${looked.length === 0 ? 'none' : looked.map((l) => `${l.at} ${lookupWords(l)}`).join('; ')}${result.droppedLookups?.length ? ' (in the call that was dropped)' : ''}`);
if (answer) console.log(`cost the tool reported for the call that answered: $${answer.costUsd.toFixed(4)}`);
const seconds = ((Date.now() - started) / 1000).toFixed(1);

if (answer) console.log(`the tool answered in ${seconds}s using ${answer.models.join(', ') || 'an unnamed model'}`);
if (!result.ok) {
  console.log(`\nDROPPED. The reply did not pass:\n- ${result.dropped.join('\n- ')}`);
  process.exit(1);
}

// Check it once more from the outside, the way anyone reading the store would.
const again = validateCandidate(parent, { promptTemplate: result.candidate.promptTemplate, thresholds: result.candidate.thresholds, model: result.candidate.model });
const kept = store.get(result.candidate.hash);
console.log(`\nVALID candidate ${result.candidate.hash}`);
console.log(`  changed:        ${result.changed.join(', ')}`);
console.log(`  model:          ${result.candidate.model} (inherited from the parent)`);
console.log(`  promptHash:     ${result.candidate.config.promptHash}`);
console.log(`  thresholdsHash: ${result.candidate.config.thresholdsHash}`);
console.log(`  validates again from disk: ${again.ok && kept.hash === result.candidate.hash}`);
console.log(`  kept in:        ${root}/${kept.hash}/ (parent ${kept.meta.parent})`);
console.log(`\nthresholds before: ${JSON.stringify(parent.thresholds)}`);
console.log(`thresholds after:  ${JSON.stringify(result.candidate.thresholds)}`);
const before = new Set(parent.promptTemplate.split('\n'));
const added = result.candidate.promptTemplate.split('\n').filter((line) => !before.has(line));
console.log(`\nprompt: ${parent.promptTemplate.length} -> ${result.candidate.promptTemplate.length} characters, ${added.length} new or changed lines:`);
for (const line of added) console.log(`  + ${line}`);
console.log(`\nwhy (the writer's words): ${result.why}`);
