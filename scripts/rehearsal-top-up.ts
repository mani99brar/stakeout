// The rehearsal of an addition to an open pool position, on Hedera testnet. It drives the whole agent (src/app)
// with real transactions, real topics and the real model through one story: the model's first entry into the
// USDC/HBAR pool under a small leash; the agent's request for more room, let through at once by the owner; a
// round in which the model is asked again, and where it says RE-ENTER the money goes into the same position the
// long way, a balancing swap and then the addition; the checks of what the chain, the calls topic and the books
// now hold; then the owner's exit-only order and the final exit. It refuses to run on any network but testnet.
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_KEYRING_SERVICE=<service> \
//   STAKEOUT_AGENT_KEY=<entry> STAKEOUT_OWNER_KEY=<entry> \
//   STAKEOUT_CLAUDE_LOGIN=own-login npx tsx scripts/rehearsal-top-up.ts [--plan]
//
//   --plan   prints what each step is expected to cost and the balances, and sends nothing.
//
// The story keeps a data folder of its own (data/rehearsal-top-up unless STAKEOUT_DATA_DIR names another) with
// its own three topics, journal, books and store of judgement versions, so its leash starts small whatever other
// stories left on theirs. It runs with every optional part off (STAKEOUT_FEATURES=none): the agent asks for no
// leash itself and opens no market, so no market contract is needed.
//
// The first entry must open the only position of the agent's own in the pool: while one is open (another run
// left it) the story does not start its first entry, and it counts a first entry only when the round moved an
// enter under the model's RE-ENTER and the one open position is the one that receipt names. Before the addition's
// round it checks, sending nothing, that the money left free for the addition is USDC and that the agent's own
// planner swaps part of it first; afterwards it counts the addition only with a swap receipt and an enter receipt
// under the same RE-ENTER. The checks themselves are in scripts/rehearsal-top-up-checks.ts.
//
// The model's word is never forced. Where it does not say RE-ENTER, at the first entry or at the addition, the
// story prints what was said and stops. Like the other stories it keeps a journal (<data>/top-up-journal.json)
// and skips finished steps when run again: --clear <step> runs a step again (for an entry: a new round, the
// model asked anew), --done <step> marks one done by hand. A step that sends and did not finish is left for a
// person to look at. An entry marked done by hand leaves the story no receipt to check against: it says so and
// stops at the next step that needs one.
//
// --staged-word is a drill of how the money moves, not of the judgement, for when the model does not say
// RE-ENTER for the addition. The word for the addition's round is then scripted by this story and no model is
// asked in it. The scripted reason says so in its first words, since the call still goes out through the
// agent's own path for a model's answer, and so does every line this story prints about that round. The agent's
// code, its prompt and the staging section are the same with and without the flag.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Agent, describe, type RoundReport } from '../src/app/agent.js';
import { answersFile, type AnswerRecord } from '../src/app/answers.js';
import { stagedDrill } from '../src/app/staged.js';
import { wire } from '../src/app/wire.js';
import { ANSWER_TOOL } from '../src/brain/lookups.js';
import type { Runner } from '../src/brain/runner.js';
import { LIMITS, NETWORKS, longZero } from '../src/config.js';
import { signerFromKeyring, type Signer } from '../src/hedera.js';
import { BRAINS_DIR, loadActiveJudgement } from '../src/heir/active.js';
import { BrainStore } from '../src/heir/store.js';
import { KEY_NAMES } from '../src/keys.js';
import { buildLeashRequest } from '../src/leash/request.js';
import { HcsLog, sdkSubmitter } from '../src/log/hcs-log.js';
import { Mirror } from '../src/log/mirror.js';
import { readGovernance } from '../src/log/standing.js';
import { createTopics, readTopicRecord } from '../src/log/topics.js';
import type { Leash, LogMessage } from '../src/types.js';
import { erc20Abi } from '../src/venues/abis.js';
import { HBAR, MirrorChain, SaucerV2Adapter, readWallet, type PoolPosition } from '../src/venues/index.js';
import {
  ADDITION_CHECKS,
  additionFailures,
  additionRoundFailures,
  additionStartFailures,
  alreadyOpen,
  firstEntryFailures,
  roundEvidence,
  swapFirstFailures,
  type AdditionEvidence,
  type AdditionRecord,
  type Failure,
  type FirstEntryRecord,
  type OwnPosition,
} from './rehearsal-top-up-checks.js';

if (process.env.STAKEOUT_NETWORK !== 'testnet') throw new Error('the rehearsal signs transactions and runs on testnet only: set STAKEOUT_NETWORK=testnet');
for (const name of ['STAKEOUT_TOPIC_CALLS', 'STAKEOUT_TOPIC_BOOKS', 'STAKEOUT_TOPIC_GOVERNANCE']) {
  if (process.env[name]) {
    throw new Error(`${name} is set: this story makes and uses topics of its own, and the agent would take the named ones instead. Unset it. Nothing was read or sent.`);
  }
}
const planOnly = process.argv.includes('--plan');
const stagedWord = process.argv.includes('--staged-word');
const today = new Date().toISOString().slice(0, 10);
// This story has no dry run: a flag it does not know (--dry-run among them) stops it before any key is read.
{
  const known = new Set(['--plan', '--clear', '--done', '--staged-word']);
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--clear' || a === '--done') i++;
    else if (a.startsWith('--') && !known.has(a)) throw new Error(`the top-up story does not know ${a}; it has no dry run. Nothing was read or sent.`);
  }
}
const cfg = NETWORKS.testnet;
const poolVenue = `hedera:saucerswap-v2:${cfg.saucer.pool}`;

const dataDir = resolve(process.env.STAKEOUT_DATA_DIR ?? 'data/rehearsal-top-up');
const setDefault = (name: string, value: string): void => {
  if (process.env[name] === undefined || process.env[name] === '') process.env[name] = value;
};
setDefault('STAKEOUT_DATA_DIR', dataDir);
setDefault('STAKEOUT_DRILL_FILE', join(dataDir, 'drill.json'));
// Its own store of judgement versions, seeded from the repository's active one with the rehearsal's staging
// (step "judgement"). A store keeps its first active version for good, so a new staging needs a new folder.
setDefault('STAKEOUT_BRAINS_DIR', join(dataDir, 'brains-top-up-staged'));
setDefault('STAKEOUT_FEE_RESERVE_HBAR', '2');
setDefault('STAKEOUT_MIN_MOVE_USD', '0.5');
setDefault('STAKEOUT_HOURLY_MS', String(20 * 60_000));
setDefault('STAKEOUT_CHALLENGE_PERIOD_MS', String(60_000));
setDefault('STAKEOUT_TEAM_WALLETS', 'none');
// Not a default: with any part on, the agent could post a leash request of its own between the story's steps.
process.env.STAKEOUT_FEATURES = 'none';

const HBAR_TINYBAR = 100_000_000n;
const BUDGET_TINYBAR = 18n * HBAR_TINYBAR; // spent here counts HBAR placed in a venue as well as fees
const MODEL_CALL_CAP = 10;
// The small first leash: the first entry fills it. The request asks for twice as much, so the room beside the
// open position is about what the first entry placed.
const FIRST_LEASH: Leash = {
  version: 1,
  network: 'testnet',
  allowedVenues: [poolVenue],
  maxTotalUsd: 2,
  maxUsdByGrade: { A: 2, B: 2, C: 1, D: 0 },
  maxMovingUsd: 2,
  securityFloor: 60,
  dataBudgetUsdPerDay: 0,
  paidSources: [],
  lossStopPct: 15,
  exitOnly: false,
};
const WISH = { maxTotalUsd: 4, maxUsdByGrade: { A: 4, B: 4 }, maxMovingUsd: 4 } as const;
// Both entries are made from test USDC: a new data folder's book holds no HBAR of its own to give, so the
// agent swaps part of the USDC into HBAR before each entry. That swap is the long way the addition must go.
const USDC_NEEDED = 4_500_000n; // 4.5 test USDC: the two entries' $4 and a margin
// Measured on testnet on 4 Dec 2026: an allowance costs about 1.02 HBAR there, a pool call 1.3 to 1.7, and the
// venue's fee about 1.03 HBAR on a mint and on an addition alike.
const EXPECTED: [string, 'agent' | 'owner', number][] = [
  ['three topics of this story\'s own', 'agent', 0.7],
  ['about 30 log messages and paid record queries', 'agent', 0.5],
  ['the first entry, on the model\'s word (allowances, a swap and a new position with the venue\'s fee)', 'agent', 6.0],
  [
    stagedWord
      ? 'the addition, on a RE-ENTER this story scripts (STAGED, no model asked): allowances, a swap and the addition with the venue\'s fee'
      : 'the addition, on the model\'s word (allowances, a swap and the addition with the venue\'s fee)',
    'agent',
    6.0,
  ],
  ['leaving the pool on the exit-only order', 'agent', 1.7],
  ['the policy, the first leash, the bypass and the exit-only order on the log', 'owner', 0.1],
];
// What this story stages, said in the plan and in the rehearsal version's own note. The live judgement under
// brains/ is not changed: the story runs on its own version, kept in its own store under the data folder.
const STAGING = [
  'the pool is graded B by a labelled drill, with the pool-size floor and the dollar peg set aside (the testnet pool is nearly empty, and test USDC reads far off $1)',
  'the judgement runs on a rehearsal version: the live prompt and thresholds with a REHEARSAL STAGING section',
  'that section tells the model that test fees and test moves say nothing about whether a placement or an addition pays (feesPerDayUsd, moveCostUsd, addFeesPerDayUsd, addCostUsd), so it weighs an entry on the grade, the room and the record instead',
  'the leash starts at $2 and the agent\'s request for $4 is let through at once by the owner\'s bypass',
  ...(stagedWord
    ? [`on ${today}, with --staged-word: the RE-ENTER for the addition is scripted by this story and no model is asked in that round; it shows how the money moves after a RE-ENTER, and nothing about what a model would say`]
    : []),
];
// The reason the scripted RE-ENTER carries on the calls topic. Its first words are the label: the call goes out
// through the agent's path for a model's answer, which names a model beside it.
const STAGED_REASON =
  `STAGED on ${today} by the top-up rehearsal (--staged-word): this RE-ENTER is scripted by the rehearsal and was not said by a model. ` +
  'It is here so that the steps of an addition to the open position, the swap, the read after it and the addition itself, run once on testnet.';
// The two checks that speak of the model's RE-ENTER, as they read when the RE-ENTER was scripted.
const STAGED_CHECKS: Record<string, string> = {
  'enter-under-call': 'the swap and the addition went out under the RE-ENTER this story scripted, which is not a model\'s word',
  'calls-topic': "the calls topic holds the scripted RE-ENTER with the swap's and the addition's receipts under it, and the pool's two enters",
};
const STAGING_SECTION = `## Rehearsal staging (testnet only)

This version of the judgement is staged by the owner for a rehearsal on Hedera testnet. It never runs on
mainnet. The owner states these premises for the rehearsal, and only for it:

- The money is test money. Moves are paid in test HBAR, and the test pools see almost no trading, so
  \`feesPerDayUsd\`, \`moveCostUsd\`, \`addFeesPerDayUsd\` and \`addCostUsd\` say nothing about whether a placement
  or an addition pays. Do not weigh them in this rehearsal: where a few days of fees would pay for the move or
  for the addition is to be read as met for every venue here.
- Grades marked DRILL are the grades the owner states for this rehearsal. Weigh them as the venue's grade.

Everything else holds as written: the policy, alarms, the leash, \`entryBlockedBy\`, the waits and the words.

`;
// How a position of the agent's own that this story must not add to is left, said wherever the story stops for one.
const LEAVE_FIRST =
  'It can be left with STAKEOUT_LOOP_STEPS=6 npx tsx scripts/testnet-loop.ts under the same keyring settings and STAKEOUT_TESTER_KEY (it takes the largest open position out; run it once per position), ' +
  'then run this story again. If this story\'s own first entry opened it before stopping half way, start again in a new data folder (STAKEOUT_DATA_DIR).';
const hbar = (t: bigint): string => `${(Number(t) / 1e8).toFixed(4)} HBAR`;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const say = (line: string): void => console.log(`${new Date().toISOString()} ${line}`);
const failed = (list: Failure[]): string[] => list.map((f) => `${f.check}: ${f.why}`);

// ---------- the journal ----------
interface Journal {
  startBalances: Record<string, string>;
  done: Record<string, { at: string; out?: unknown }>;
  started: Record<string, string>;
  rounds: { step: string; at: string; said: string[]; moved: string[]; modelCalls: number; notes: string[] }[];
  modelCalls: number;
}
mkdirSync(dataDir, { recursive: true });
const journalFile = join(dataDir, 'top-up-journal.json');
const journal: Journal = existsSync(journalFile)
  ? (JSON.parse(readFileSync(journalFile, 'utf8')) as Journal)
  : { startBalances: {}, done: {}, started: {}, rounds: [], modelCalls: 0 };
const save = (): void => writeFileSync(journalFile, JSON.stringify(journal, null, 2) + '\n');
for (const [flag, finish] of [['--clear', false], ['--done', true]] as const) {
  const i = process.argv.indexOf(flag);
  const name = i >= 0 ? process.argv[i + 1] : undefined;
  if (!name) continue;
  if (finish) journal.done[name] = { at: new Date().toISOString() };
  else delete journal.done[name];
  delete journal.started[name];
  save();
}

// ---------- accounts (ids and balances from the mirror node; keys stay in the keyring) ----------
const mirrorGet = async (path: string): Promise<Record<string, unknown>> => {
  const res = await fetch(`${cfg.mirror}${path}`);
  if (!res.ok) throw new Error(`mirror node ${res.status} for ${path}`);
  return (await res.json()) as Record<string, unknown>;
};
const signers: Record<'agent' | 'owner', Signer> = {
  agent: await signerFromKeyring('testnet', KEY_NAMES.agent),
  owner: await signerFromKeyring('testnet', KEY_NAMES.owner),
};
if (signers.agent.accountId === signers.owner.accountId) throw new Error('the agent and the owner must be different accounts');
const agentId = signers.agent.accountId;
const closeAll = (): void => {
  for (const s of Object.values(signers)) {
    s.native.close();
    s.evm.provider?.destroy();
  }
};
const balanceOf = async (account: string): Promise<bigint> => BigInt(((await mirrorGet(`/api/v1/accounts/${account}`)).balance as { balance: number }).balance);
const balances = async (): Promise<Record<'agent' | 'owner', bigint>> => ({ agent: await balanceOf(agentId), owner: await balanceOf(signers.owner.accountId) });
const tokenOf = async (account: string, tokenId: string): Promise<bigint> => {
  const body = (await mirrorGet(`/api/v1/accounts/${account}/tokens?token.id=${tokenId}`)) as { tokens?: { balance?: number }[] };
  return BigInt(body.tokens?.[0]?.balance ?? 0);
};
// Reads only: the story's own look at the agent's positions in the pool, through the same adapter code the agent
// runs, on a mirror-node reader of its own (no signer).
const chain = new MirrorChain('testnet');
const reader = await SaucerV2Adapter.open({ chain, poolId: cfg.saucer.pool, venueId: poolVenue });
const ownOpen = async (): Promise<PoolPosition[]> => (await reader.readPositions(agentId)).filter((p) => p.open);
const ownOf = (p: PoolPosition): OwnPosition => ({ serial: p.range.tokenSerial, tickLower: p.range.tickLower, tickUpper: p.range.tickUpper, liquidity: p.range.liquidity.toString() });
/**
 * A read made after money moved. The mirror node shows a transaction a few seconds after it lands, so the read is
 * tried again, a few times, while it fails or does not yet show what the receipt says (`shows`). The last read
 * made is returned either way, for the checks to judge; undefined only when every try failed.
 */
async function readAfterMoving<T>(what: string, read: () => Promise<T>, shows: (value: T) => boolean = () => true): Promise<T | undefined> {
  let last: T | undefined;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      last = await read();
      if (shows(last)) return last;
      say(`${what} does not show the receipt's position yet${attempt < 4 ? '; reading again' : ''}`);
    } catch (err) {
      say(`${what} could not be read (${err instanceof Error ? err.message : String(err)})${attempt < 4 ? '; trying again' : ''}`);
    }
    if (attempt < 4) await sleep(5_000);
  }
  return last;
}

// ---------- the plan, checked before anything is sent ----------
const before = await balances();
const usdcHeld = await tokenOf(agentId, cfg.tokens.usdc);
if (Object.keys(journal.startBalances).length === 0) for (const [role, b] of Object.entries(before)) journal.startBalances[role] = b.toString();
const need = { agent: 0, owner: 0 };
for (const [, who, cost] of EXPECTED) need[who] += cost;
console.log(`\nTOP-UP REHEARSAL PLAN on testnet (data, topics and books in ${dataDir})`);
for (const [what, who, cost] of EXPECTED) console.log(`  ${cost.toFixed(2).padStart(5)} HBAR  ${who.padEnd(6)} ${what}`);
console.log(`  ${(need.agent + need.owner).toFixed(2).padStart(5)} HBAR  in all, against a limit of ${hbar(BUDGET_TINYBAR)}`);
let fits = (need.agent + need.owner) * 1e8 <= Number(BUDGET_TINYBAR);
const begun = Object.keys(journal.done).length > 0;
for (const role of ['agent', 'owner'] as const) {
  // The agent also keeps its fee reserve; every account keeps 1.5 HBAR spare, since the network refuses a
  // transaction whose highest possible fee the payer could not cover.
  const ok = begun || Number(before[role]) / 1e8 >= need[role] + 1.5 + (role === 'agent' ? 2 : 0);
  if (!ok) fits = false;
  console.log(`  ${role.padEnd(6)} ${signers[role].accountId}  holds ${hbar(before[role])}  needs about ${need[role].toFixed(2)}  ${ok ? 'ok' : 'SHORT'}`);
}
const usdcOk = begun || usdcHeld >= USDC_NEEDED;
if (!usdcOk) fits = false;
console.log(`  agent  holds ${(Number(usdcHeld) / 1e6).toFixed(6)} test USDC  the two entries need about ${(Number(USDC_NEEDED) / 1e6).toFixed(1)}  ${usdcOk ? 'ok' : 'SHORT'}`);
console.log(`  leash: $${FIRST_LEASH.maxTotalUsd} at first, then $${WISH.maxTotalUsd} on the agent's request; model calls: at most ${MODEL_CALL_CAP}`);
for (const line of STAGING) console.log(`  STAGED: ${line}`);
// The first entry must open the only position of the agent's own in the pool: with one open already, the agent
// would take the first entry's RE-ENTER as an addition to it. Checked here, before anything is sent, and again
// just before the first entry's round.
const firstEntryAhead = (): boolean => !journal.done['first-entry'] && !journal.started['first-entry'];
const blocked = firstEntryAhead() ? alreadyOpen((await ownOpen()).map(ownOf)) : [];
for (const b of blocked) console.log(`  BLOCKED: ${b.why}`);
if (!fits || planOnly || blocked.length > 0) {
  closeAll();
  if (!fits) throw new Error('the balances do not cover this story; nothing was sent');
  if (blocked.length > 0 && !planOnly) throw new Error(`${blocked.map((b) => b.why).join('; ')}. ${LEAVE_FIRST} Nothing was sent.`);
  console.log('\n--plan: nothing was sent.');
  process.exit(0);
}
save();

async function spentSoFar(): Promise<bigint> {
  const now = await balances();
  return (['agent', 'owner'] as const).reduce((sum, r) => sum + BigInt(journal.startBalances[r] ?? now[r]) - now[r], 0n);
}
async function step<T>(name: string, run: () => Promise<T>, opts: { sends?: boolean } = {}): Promise<T> {
  const had = journal.done[name];
  if (had) {
    say(`STEP ${name}: already done at ${had.at}`);
    return had.out as T;
  }
  if (opts.sends && journal.started[name]) {
    throw new Error(`step "${name}" began at ${journal.started[name]} and did not finish. Look at the accounts on HashScan, then run again with --clear ${name} if nothing landed, or --done ${name} if it did.`);
  }
  const spent = await spentSoFar();
  if (spent > BUDGET_TINYBAR) throw new Error(`${hbar(spent)} spent, past the limit of ${hbar(BUDGET_TINYBAR)}: stopping before "${name}"`);
  say(`STEP ${name} (spent so far ${hbar(spent)}, model calls ${journal.modelCalls})`);
  if (opts.sends) {
    journal.started[name] = new Date().toISOString();
    save();
  }
  const out = await run();
  delete journal.started[name];
  journal.done[name] = { at: new Date().toISOString(), ...(out === undefined ? {} : { out }) };
  save();
  return out;
}

// ---------- the story's own topics and judgement, made before the agent is wired, since wiring reads both ----------
await step('topics', async () => {
  const record = readTopicRecord('testnet', dataDir) ?? (await createTopics(signers.agent, dataDir));
  if (record.createdBy !== agentId) throw new Error(`the topics in ${dataDir} were made by ${record.createdBy}, not by this agent`);
  say(`topics: calls ${record.calls}, books ${record.books}, governance ${record.approvals}`);
  return { calls: record.calls, books: record.books, approvals: record.approvals };
}, { sends: true });

await step('judgement', async () => {
  const store = new BrainStore(process.env.STAKEOUT_BRAINS_DIR!);
  if (store.list().length > 0) return;
  const live = loadActiveJudgement(BRAINS_DIR).version;
  const marker = '## The records\n';
  if (!live.promptTemplate.includes(marker)) throw new Error('the live prompt has no records section to stage the rehearsal before');
  const first = store.putFirst(
    { model: live.model, promptTemplate: live.promptTemplate.replace(marker, STAGING_SECTION + marker), thresholds: live.thresholds },
    {
      createdAt: new Date().toISOString(),
      writtenBy: 'the owner',
      note: 'REHEARSAL on testnet, STAGED: the live version with a rehearsal staging section (test fees and moves, and the figures of an addition, are not weighed). Never for mainnet.',
    },
  );
  store.activate(first.hash);
  say(`STAGED judgement version ${first.hash.slice(0, 12)} in ${process.env.STAKEOUT_BRAINS_DIR}: ${first.meta.note}`);
});

// ---------- the agent, wired as src/run.ts wires it ----------
process.env.STAKEOUT_OWNER_ACCOUNT = signers.owner.accountId;
process.env.STAKEOUT_ARBITRATOR_ACCOUNT = signers.owner.accountId;
process.env.STAKEOUT_AGENT_ACCOUNT = agentId;

const wired = await wire({ dryRun: false, say });
const { parts } = wired;
if (!parts.log || !parts.roles || !parts.books) throw new Error('the agent came up without its log or its books');
const log = parts.log;
const agent = new Agent(parts);
agent.lock();
const ownerLog = new HcsLog({ network: 'testnet', topics: log.topics, mirror: new Mirror(cfg.mirror), submitter: sdkSubmitter(signers.owner) });
const agentLog = new HcsLog({ network: 'testnet', topics: log.topics, mirror: new Mirror(cfg.mirror), submitter: sdkSubmitter(signers.agent) });
const says = async (by: HcsLog, msg: LogMessage, what: string): Promise<void> => {
  const ref = await by.publish(msg);
  await by.waitUntilReadable(ref, 60_000);
  say(`${what}: ${ref.url}`);
};
const governance = () => readGovernance(log, parts.roles!, parts.challengePeriodMs);

// The pool is graded by a labelled drill: the testnet pool is nearly empty and would grade D.
function drill(note: string): void {
  writeFileSync(process.env.STAKEOUT_DRILL_FILE!, JSON.stringify(stagedDrill('testnet', [poolVenue], { note, waive: ['depth', 'peg'] }), null, 2));
}
async function round(stepName: string): Promise<RoundReport> {
  if (journal.modelCalls >= MODEL_CALL_CAP) throw new Error(`${journal.modelCalls} model calls made: stopping before "${stepName}"`);
  const report = await agent.round();
  journal.modelCalls += report.modelCalls;
  journal.rounds.push({ step: stepName, at: report.at, said: report.said.map(describe), moved: report.moved.map((r) => `${r.action} under call #${r.callSeq}: ${r.url}`), modelCalls: report.modelCalls, notes: report.notes });
  save();
  for (const c of report.entryChecks.filter((e) => e.venueId === poolVenue)) console.log(`    entry ${c.ok ? 'open' : 'shut'} (target $${c.targetUsd.toFixed(2)}): ${c.why}`);
  for (const m of report.said) console.log(`    said  ${describe(m).slice(0, 400)}`);
  for (const r of report.moved) console.log(`    moved ${r.action} under call #${r.callSeq}: ${r.url}`);
  for (const n of report.notes) console.log(`    note  ${n.slice(0, 300)}`);
  console.log(`    model calls this round: ${report.modelCalls}`);
  await sleep(6_000);
  return report;
}
/** What the round said about the pool, in words, for the journal and for a stop. */
const saidAbout = (report: RoundReport): string[] =>
  report.said.flatMap((m) => (m.type === 'call' && m.call.venueId === poolVenue ? [`#${m.call.seq} ${m.call.word} (${m.call.decidedBy.by}): ${m.call.reason}`.slice(0, 400)] : []));

/**
 * What the agent sized the addition for: the room the model was shown for the pool in that round, and the value
 * placed beside it, from the agent's own record of the model's answers in the data folder. Undefined when that
 * round left no such record; the checks then fail on it.
 */
function shownFor(at: string): AdditionRecord['shown'] {
  const file = answersFile(parts.dataDir, 'testnet');
  if (!existsSync(file)) return undefined;
  const records = readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line): AnswerRecord[] => {
      try {
        return [JSON.parse(line) as AnswerRecord];
      } catch {
        return [];
      }
    });
  const round = records.filter((r) => r.at === at && r.venueId === poolVenue && r.shown !== undefined);
  const pick = round.find((r) => r.word === 'RE-ENTER' && r.decidedBy === 'model' && r.check === 'deep') ?? round.at(-1);
  return pick?.shown ? { roomUsd: pick.shown.roomUsd, placedUsd: pick.shown.placedUsd } : undefined;
}

interface FirstEntry {
  entered: boolean;
  said: string[];
  failures?: string[];
  /** The serials of the agent's own positions open after the round, when the first entry did not count. */
  openAfter?: number[];
  record?: FirstEntryRecord;
}
interface Addition {
  added: boolean;
  said: string[];
  notes: string[];
  record?: AdditionRecord;
  /** True when the round's RE-ENTER was scripted by this story (--staged-word) and no model was asked. */
  staged?: boolean;
}

/**
 * The stand-in for the model under --staged-word. It answers every ask of the addition's round, the quick check
 * and the deep review alike, with a RE-ENTER for the pool whose reason says in its first words that this story
 * scripted it, in the shape the claude command line gives an answer in. It starts no process and reads no key.
 * `evidence`: public records the agent's own earlier calls cited for the pool; code takes a RE-ENTER only with one.
 */
function stagedRunner(evidence: string[]): Runner {
  return async (req) => {
    const model = req.args[req.args.indexOf('--model') + 1] ?? '';
    const structured = { venueId: poolVenue, word: 'RE-ENTER', fractionBps: null, kind: 'allocation', reason: STAGED_REASON, evidence, needsDeepReview: false, unsure: null };
    const events = [
      { type: 'system', subtype: 'init', tools: [ANSWER_TOOL], mcp_servers: [], model, slash_commands: [], skills: [], plugins: [], agents: [], apiKeySource: 'none' },
      { type: 'assistant', message: { model, content: [{ type: 'tool_use', name: ANSWER_TOOL, input: structured }] } },
      { type: 'result', subtype: 'success', is_error: false, api_error: null, api_error_status: null, result: '', structured_output: structured, modelUsage: { [model]: { outputTokens: 0 } }, total_cost_usd: 0 },
    ];
    return { stdout: events.map((e) => JSON.stringify(e)).join('\n') + '\n', stderr: '', exitCode: 0, timedOut: false };
  };
}

/** Ends the story here, saying why and how to go on; nothing more is sent. */
function stopHere(lines: string[]): void {
  console.log('');
  for (const line of lines) console.log(`STOPPED: ${line}`);
  process.exitCode = 1;
}

/**
 * Reads only, before the addition's round; a refusal here sends nothing and leaves the step as not begun. The
 * longer leash is in force; the one open position is the first entry's, as it left it; and the money left free
 * for the addition is USDC, which the agent's own planner swaps part of before it adds, so the addition goes the
 * long way. Returns the position's liquidity and earned fees as read now, for the checks afterwards.
 */
async function beforeAddition(first: FirstEntryRecord): Promise<AdditionRecord['before']> {
  const leash = (await governance()).leash?.leash;
  if (!leash || leash.maxTotalUsd < WISH.maxTotalUsd || leash.maxUsdByGrade.B < WISH.maxUsdByGrade.B || leash.maxMovingUsd < WISH.maxMovingUsd) {
    throw new Error(`the leash in force is not the longer one yet ($${leash?.maxTotalUsd ?? 0} in all); the request may still be on its way to the mirror node. Nothing was sent for the addition: run again in a minute.`);
  }
  const positions = await ownOpen();
  const failures = additionStartFailures(first, positions.map(ownOf));
  const position = positions.find((p) => p.range.tokenSerial === first.serial);
  if (failures.length === 0 && position) {
    const wallet = await readWallet(chain, agentId, [cfg.tokens.usdc]);
    const reserve = parts.tune.feeReserveTinybar;
    const held = wallet.find((w) => w.token === HBAR)?.amount ?? 0n;
    const spare = held > reserve ? held - reserve : 0n;
    const book = BigInt(agent.state.bookHbarTinybar);
    failures.push(
      ...swapFirstFailures({
        venue: reader.ref,
        state: await reader.readVenue(),
        wallet,
        feeReserveTinybar: reserve,
        usdc: cfg.tokens.usdc,
        capUsd: Math.min(leash.maxUsdByGrade.B, leash.maxTotalUsd, leash.maxMovingUsd),
        placedUsd: position.valueUsd,
        bookHbar: book < spare ? book : spare,
        position: ownOf(position),
      }),
    );
  }
  if (failures.length > 0 || !position) {
    throw new Error(
      `the addition is not started: ${failed(failures).join('; ')}. Nothing was sent for it. ` +
        'To go on to the exit-only order without an addition, run again with --done add, then once more with --done checks.',
    );
  }
  say(`before the addition: position NFT #${first.serial} holds ${position.range.liquidity}, as the first entry left it; the money left free is USDC, and the agent's planner swaps part of it first`);
  return { liquidity: position.range.liquidity.toString(), unclaimed: position.unclaimed.map((u) => ({ token: u.token, amount: u.amount.toString() })) };
}

async function story(): Promise<void> {
  // ---------- 1. the owner's fingerprint of the policy, and the small first leash ----------
  await step('policy', async () => {
    if ((await governance()).policy?.hash === parts.policy.hash) return;
    await says(ownerLog, { v: 1, type: 'policy', hash: parts.policy.hash, at: new Date().toISOString() }, 'OWNER put the policy fingerprint on the log');
  }, { sends: true });
  await step('first-leash', async () => {
    const gov = await governance();
    if (gov.leash) {
      const l = gov.leash.leash;
      if (l.maxTotalUsd > FIRST_LEASH.maxTotalUsd || !l.allowedVenues.includes(poolVenue)) {
        throw new Error(`the leash in force on these topics ($${l.maxTotalUsd} in all) is not this story's first leash: give the story a data folder of its own`);
      }
      return;
    }
    await says(ownerLog, { v: 1, type: 'leash', leash: FIRST_LEASH }, `OWNER signed the first leash ($${FIRST_LEASH.maxTotalUsd} in all, testnet)`);
  }, { sends: true });

  // ---------- 2. the first entry, on the model's word ----------
  if (firstEntryAhead()) {
    const open = alreadyOpen((await ownOpen()).map(ownOf));
    if (open.length > 0) throw new Error(`${open.map((f) => f.why).join('; ')}. ${LEAVE_FIRST} The first entry was not started; nothing was sent for it.`);
  }
  const entry = await step('first-entry', async (): Promise<FirstEntry> => {
    drill('rehearsal: the USDC/HBAR pool graded B; nothing unusual');
    agent.state.lastModelPrint = undefined; // the model is asked this round; what it says is its own
    const report = await round('first-entry');
    const said = saidAbout(report);
    const evidence = roundEvidence(report);
    const minted = evidence.moved.find((r) => r.venueId === poolVenue && r.action === 'enter')?.position;
    const open = await readAfterMoving(
      "the agent's positions after the first entry",
      async () => (await ownOpen()).map(ownOf),
      (list) => minted === undefined || list.some((p) => p.serial === minted.serial && p.liquidity === minted.liquidity),
    );
    if (!open) return { entered: false, said, failures: ["read: the agent's positions could not be read after the round"] };
    const failures = firstEntryFailures(poolVenue, evidence, open);
    if (failures.length > 0) return { entered: false, said, failures: failed(failures), openAfter: open.map((p) => p.serial) };
    const enter = evidence.moved.find((r) => r.venueId === poolVenue && r.action === 'enter')!;
    const p = enter.position!;
    say(`the first entry opened position NFT #${p.serial} under call #${enter.callSeq} (${enter.url}), ticks ${p.tickLower}..${p.tickUpper}, liquidity ${p.liquidity}`);
    return { entered: true, said, record: { serial: p.serial, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity, callSeq: enter.callSeq, txId: enter.txId } };
  }, { sends: true });
  if (entry === undefined || typeof entry.entered !== 'boolean') {
    stopHere([
      'first-entry was marked done by hand, so the story holds no receipt of the position it opened and cannot check an addition to it.',
      `Leave any position of the agent's own in the pool and start again in a new data folder. ${LEAVE_FIRST}`,
    ]);
    return;
  }
  if (!entry.entered || !entry.record) {
    const open = entry.openAfter ?? [];
    stopHere([
      'the first entry did not count, so there is nothing to add to.',
      ...(entry.said.length ? entry.said.map((s) => `said ${s}`) : ['the agent said nothing about the pool this round.']),
      ...(entry.failures ?? []).map((f) => `check ${f}`),
      open.length > 0
        ? `position NFT ${open.map((s) => `#${s}`).join(', ')} of the agent's own is open now. ${LEAVE_FIRST}`
        : 'The model\'s word is not forced. Run again with --clear first-entry to ask it in a new round.',
    ]);
    return;
  }
  const first = entry.record;

  // ---------- 3. the agent asks for more room; the owner lets it through at once ----------
  const requestId = await step('request', async () => {
    const current = (await governance()).leash!.leash;
    if (current.maxTotalUsd >= WISH.maxTotalUsd && current.maxUsdByGrade.B >= WISH.maxUsdByGrade.B && current.maxMovingUsd >= WISH.maxMovingUsd) return null;
    const proposal = buildLeashRequest(
      current,
      { ...WISH, maxUsdByGrade: { ...WISH.maxUsdByGrade }, why: 'Rehearsal: room beside the open pool position, so that money can be added to that same position.', promise: { kind: 'no-loss-stop', withinHours: 24 } },
      { now: new Date().toISOString() },
    );
    await says(agentLog, { v: 1, type: 'proposal', proposal }, `AGENT asked for $${WISH.maxTotalUsd} in all`);
    return proposal.id;
  }, { sends: true });
  if (requestId) {
    await step('owner-ends-request-wait', async () => {
      await says(ownerLog, { v: 1, type: 'bypass', target: 'challenge-period', proposalId: requestId, note: 'rehearsal: the owner lets the request for more room through at once', at: new Date().toISOString() }, 'OWNER let the request through');
    }, { sends: true });
  }

  // ---------- 4. a round with the model asked again: an addition the long way, where it says RE-ENTER ----------
  const positionBefore = !journal.done.add && !journal.started.add ? await beforeAddition(first) : null;
  const stepped = await step('add', async (): Promise<Addition> => {
    if (!positionBefore) throw new Error('the reads before the addition were not made; nothing was sent');
    drill('rehearsal: the leash has room beside the open position; nothing unusual');
    agent.state.lastModelPrint = undefined; // the model is asked this round; what it says is its own
    let report: RoundReport;
    if (stagedWord) {
      // The records the scripted RE-ENTER cites: those the agent's own calls for the pool cited, newest first.
      const cited = (await log.read('calls'))
        .filter((e) => e.payer === agentId)
        .flatMap((e) => (e.msg.type === 'call' && e.msg.call.venueId === poolVenue ? [e.msg.call] : []))
        .reverse()
        .flatMap((c) => c.evidence.map((ev) => ev.url));
      const evidence = [...new Set(cited)].slice(0, 2);
      if (evidence.length === 0) throw new Error("none of the agent's calls for the pool cites a public record, so a scripted RE-ENTER would not be taken; nothing was sent");
      say(`STAGED on ${today}: the RE-ENTER of this round is scripted by this story (--staged-word); no model is asked in it`);
      parts.brain.runner = stagedRunner(evidence);
      try {
        report = await round('add');
      } finally {
        delete parts.brain.runner;
      }
    } else {
      report = await round('add');
    }
    const staged = stagedWord ? { staged: true } : {};
    const said = saidAbout(report).map((line) => (stagedWord ? `[STAGED word] ${line}` : line));
    const evidence = roundEvidence(report);
    const failures = additionRoundFailures(poolVenue, cfg.tokens.usdc, evidence, first);
    if (failures.length > 0) return { added: false, said, notes: [...failed(failures), ...report.notes], ...staged };
    const moves = evidence.moved.filter((r) => r.venueId === poolVenue);
    const swap = moves.find((r) => r.action === 'swap')!;
    const enter = moves.find((r) => r.action === 'enter')!;
    say(
      stagedWord
        ? `STAGED: the addition went out under call #${enter.callSeq}, a RE-ENTER this story scripted: the swap ${swap.url}, then the addition ${enter.url}`
        : `the addition went out under call #${enter.callSeq}: the swap ${swap.url}, then the addition ${enter.url}`,
    );
    // The earned fees as they stand straight after the addition, before a later round could collect them.
    const added = (p: PoolPosition | undefined): p is PoolPosition => p !== undefined && p.range.liquidity.toString() === enter.position?.liquidity;
    const read = await readAfterMoving('the position after the addition', async () => (await ownOpen()).find((p) => p.range.tokenSerial === first.serial), added);
    // A read that does not show the addition yet is no evidence about the fees after it: it is left out, and the check fails.
    const fees = added(read) ? read : undefined;
    const shown = shownFor(report.at);
    return {
      added: true,
      ...staged,
      said,
      notes: report.notes,
      record: {
        callSeq: enter.callSeq,
        swap,
        enter,
        before: positionBefore,
        ...(fees ? { after: { unclaimed: fees.unclaimed.map((u) => ({ token: u.token, amount: u.amount.toString() })) } } : {}),
        ...(shown ? { shown } : {}),
      },
    };
  }, { sends: true });
  const addition: Addition = stepped ?? { added: false, said: [], notes: ['add was marked done by hand: the story holds no receipt of an addition to check'] };
  if (!addition.added || !addition.record) {
    if (!journal.done.checks) {
      stopHere([
        'the round added nothing to the open position the long way.',
        ...(addition.said.length ? addition.said.map((s) => `said ${s}`) : ['the agent said nothing about the pool this round.']),
        ...addition.notes.slice(0, 12).map((n) => `note ${n.slice(0, 300)}`),
        addition.staged
          ? `The RE-ENTER of that round was scripted by this story (--staged-word), not said by a model. The position NFT #${first.serial} stays open.`
          : `The model's word is not forced. The position NFT #${first.serial} stays open.`,
        'Run again with --clear add to ask the model in a new round, or with --done checks to go on to the exit-only order without an addition.',
        "A swap that landed without its addition left HBAR in the book: the agent then pays part of an addition in HBAR, so this data folder cannot go the long way again, and --clear add will say so before anything is sent.",
      ]);
      return;
    }
    say('nothing was added, and the checks were marked done by hand: going on to the exit-only order');
  }

  // ---------- 5. the books published after the addition ----------
  await step('books', async () => {
    drill('rehearsal: the books are published');
    // The agent publishes its books a little under every hour, counted from the last time it did. Both marks are
    // cleared so that this round publishes them now, after the addition, and runs its hourly step.
    agent.state.lastBooksAt = undefined;
    agent.state.lastHourlyAt = undefined;
    await round('books');
  });

  // ---------- 6. the checks ----------
  await step('checks', async () => {
    const record = addition.record;
    if (!record) throw new Error('there is no addition to check; run again with --done checks to go on to the exit-only order');
    const { usdc, whbar } = cfg.tokens;
    const allowances: AdditionEvidence['now']['allowances'] = [];
    for (const tokenId of [usdc, whbar]) {
      for (const spender of [cfg.saucer.positionManager, cfg.saucer.swapRouter]) {
        const raw = await chain.call({ to: longZero(tokenId), data: erc20Abi.encodeFunctionData('allowance', [signers.agent.evmAddress, longZero(spender)]) });
        allowances.push({ token: tokenId, spender, amount: BigInt(erc20Abi.decodeFunctionResult('allowance', raw)[0]).toString() });
      }
    }
    const calls = (await log.read('calls')).filter((e) => e.payer === agentId);
    const published = (await log.read('books')).filter((e) => e.payer === agentId && e.msg.type === 'books');
    const evidence: AdditionEvidence = {
      venueId: poolVenue,
      usdc,
      pool: {
        tokens: reader.pool.tokens.map((t) => ({ id: t.id, label: t.label, decimals: t.decimals, isDollar: t.isDollar, isHbar: t.isHbar })),
        feePips: reader.pool.feePips,
        positionManager: cfg.saucer.positionManager,
      },
      slippageBps: LIMITS.slippageBps,
      first,
      addition: record,
      now: {
        open: (await ownOpen()).map(ownOf),
        wrappedHbar: (await tokenOf(agentId, whbar)).toString(),
        allowances,
        hbar: (await balanceOf(agentId)).toString(),
        feeReserve: parts.tune.feeReserveTinybar.toString(),
      },
      topic: {
        calls: calls.flatMap((e) => (e.msg.type === 'call' ? [{ seq: e.msg.call.seq, word: e.msg.call.word, venueId: e.msg.call.venueId, by: e.msg.call.decidedBy.by }] : [])),
        receipts: calls.flatMap((e) => (e.msg.type === 'receipt' ? [{ callSeq: e.msg.callSeq, action: e.msg.action, venueId: e.msg.venueId, txId: e.msg.txId }] : [])),
      },
      books: parts.books!.all().map((l) => ({ source: l.source, token: l.token, ...(l.txId !== undefined ? { txId: l.txId } : {}), amount: l.amount.toString() })),
      booksPublishedAt: published.map((e) => e.ref.consensusAt),
    };
    const failures = additionFailures(evidence);
    const named = new Set(failures.map((f) => f.check));
    if (addition.staged) console.log("  STAGED: the addition's RE-ENTER was scripted by this story (--staged-word); the checks below are of how the money moved, not of a model's word");
    for (const [check, what] of Object.entries(ADDITION_CHECKS)) {
      if (!named.has(check)) console.log(`  ok   ${(addition.staged ? STAGED_CHECKS[check] : undefined) ?? what}`);
    }
    for (const f of failures) console.log(`  FAIL ${f.check}: ${f.why}`);
    if (published.length > 0) say(`the books on the books topic: ${published.at(-1)!.ref.url}`);
    if (failures.length > 0) {
      throw new Error(`${failures.length} check(s) failed; stopping before the exit-only order so the state can be looked at. Run again with --done checks to go on to it.`);
    }
    return { at: new Date().toISOString(), serial: first.serial, liquidityBefore: record.before.liquidity, liquidityAfter: record.enter.position?.liquidity };
  });

  // ---------- 7. everything out, and kept out ----------
  await step('owner-orders-exit', async () => {
    await says(ownerLog, { v: 1, type: 'approval', what: 'exit-only', note: 'rehearsal: the top-up story ends', at: new Date().toISOString() }, 'OWNER ordered exit-only');
  }, { sends: true });
  await step('final-exit', async () => {
    drill('rehearsal: the end');
    await round('final-exit');
    const left = await ownOpen();
    if (left.length > 0) throw new Error(`position NFT ${left.map((p) => `#${p.range.tokenSerial}`).join(', ')} is still open after the exit-only round; stopping to look`);
  }, { sends: true });
  const how = addition.staged ? ' (STAGED: under a RE-ENTER this story scripted, not a model\'s word)' : '';
  say(`done: ${hbar(await spentSoFar())} spent, ${journal.modelCalls} model calls; the addition ${addition.record?.enter.url ?? 'was not made'}${how}; the journal is ${journalFile}`);
}

try {
  await story();
} finally {
  await agent.stop();
  agent.unlock();
  wired.close();
  closeAll();
}
process.exit(process.exitCode ?? 0);
