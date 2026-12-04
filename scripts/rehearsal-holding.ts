// The second rehearsal story, on Hedera testnet, run as `scripts/rehearsal.ts --holding`. It reuses the
// topics and the market contract of the first story (their ids come from the environment) and the same
// agent account and data folder, and shows what the first story did not: the model deciding the first
// entry, a restart of the agent in the middle, and a token held as a placement (SAUCE, bought through its
// HBAR pool with HBAR the book holds, held, then left).
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_KEYRING_SERVICE=<service> \
//   STAKEOUT_AGENT_KEY=<entry> STAKEOUT_OWNER_KEY=<entry> \
//   STAKEOUT_TOPIC_CALLS=0.0.N STAKEOUT_TOPIC_BOOKS=0.0.N STAKEOUT_TOPIC_GOVERNANCE=0.0.N \
//   STAKEOUT_MARKET_CONTRACT=0.0.N STAKEOUT_CLAUDE_LOGIN=own-login npx tsx scripts/rehearsal.ts --holding [--plan]
//
//   --plan   prints what each step is expected to cost and the balances, and sends nothing.
//
// Like the first story it keeps a journal (<data>/holding-journal.json) and skips finished steps when run
// again, and a step that sends and did not finish is left for a person to look at (--clear or --done).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Agent, describe, type RoundReport } from '../src/app/agent.js';
import { readPolicy, wire } from '../src/app/wire.js';
import { NETWORKS } from '../src/config.js';
import { signerFromKeyring, type Signer } from '../src/hedera.js';
import { BRAINS_DIR, loadActiveJudgement } from '../src/heir/active.js';
import { BrainStore } from '../src/heir/store.js';
import { KEY_NAMES } from '../src/keys.js';
import { buildLeashRequest } from '../src/leash/request.js';
import { HcsLog, sdkSubmitter } from '../src/log/hcs-log.js';
import { Mirror } from '../src/log/mirror.js';
import { readGovernance } from '../src/log/standing.js';
import type { LogMessage } from '../src/types.js';

if (process.env.STAKEOUT_NETWORK !== 'testnet') throw new Error('the rehearsal signs transactions and runs on testnet only: set STAKEOUT_NETWORK=testnet');
for (const name of ['STAKEOUT_TOPIC_CALLS', 'STAKEOUT_TOPIC_BOOKS', 'STAKEOUT_TOPIC_GOVERNANCE', 'STAKEOUT_MARKET_CONTRACT']) {
  if (!process.env[name]) throw new Error(`${name} must name what the first story made: this story reuses it`);
}
const planOnly = process.argv.includes('--plan');
// This story has no dry run: a flag it does not know (--dry-run among them) stops it before any key is read.
{
  const known = new Set(['--holding', '--plan', '--clear', '--done']);
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--clear' || a === '--done') i++;
    else if (a.startsWith('--') && !known.has(a)) throw new Error(`the holding story does not know ${a}; it has no dry run. Nothing was read or sent.`);
  }
}
const cfg = NETWORKS.testnet;
const SAUCE = '0.0.1183558';
const SAUCE_POOL = '0.0.2661057'; // SAUCE against WHBAR on SaucerSwap V2, testnet
const poolVenue = `hedera:saucerswap-v2:${cfg.saucer.pool}`;
const holdingVenue = `hedera:token:${SAUCE}`;

const dataDir = resolve(process.env.STAKEOUT_DATA_DIR ?? 'data/rehearsal');
const setDefault = (name: string, value: string): void => {
  if (process.env[name] === undefined || process.env[name] === '') process.env[name] = value;
};
setDefault('STAKEOUT_DATA_DIR', dataDir);
setDefault('STAKEOUT_DRILL_FILE', join(dataDir, 'drill.json'));
// Its own store of judgement versions, seeded from the repository's active one with the rehearsal's staging
// (step "judgement"). A store keeps its first active version for good, so a new staging needs a new folder.
setDefault('STAKEOUT_BRAINS_DIR', join(dataDir, 'brains-holding-staged'));
setDefault('STAKEOUT_FEATURES', 'market');
setDefault('STAKEOUT_FEE_RESERVE_HBAR', '2');
setDefault('STAKEOUT_MIN_MOVE_USD', '0.2');
setDefault('STAKEOUT_HOURLY_MS', String(20 * 60_000));
setDefault('STAKEOUT_CHALLENGE_PERIOD_MS', String(60_000));
setDefault('STAKEOUT_TOKEN_POOLS', `${SAUCE}=${SAUCE_POOL}`);

const HBAR = 100_000_000n;
const BUDGET_TINYBAR = 14n * HBAR; // spent here counts HBAR placed in a venue as well as fees
const MODEL_CALL_CAP = 12;
// Measured on testnet on 4 Dec 2026: an allowance costs about 1.02 HBAR there, and a pool call 1.3 to 1.7.
const EXPECTED: [string, 'agent' | 'owner', number][] = [
  ['about 25 log messages and paid record queries', 'agent', 0.3],
  ['the first entry, on the model\'s word (two allowances, a swap and an enter)', 'agent', 6.0],
  ['leaving the pool on the alarm', 'agent', 1.7],
  ['buying SAUCE with the book\'s HBAR (a swap)', 'agent', 0.4],
  ['selling the SAUCE (an allowance and a swap)', 'agent', 2.7],
  ['the policy, the re-arm, the bypass and the exit-only order on the log', 'owner', 0.1],
];
// What this story stages, said in the plan and in the rehearsal version's own note. The live judgement under
// brains/ is not changed: the story runs on its own version, kept in its own store under the data folder.
const STAGING = [
  'the venues are graded B by a labelled drill (the testnet pools are nearly empty and would grade D)',
  'the judgement runs on a rehearsal version: the live prompt with a REHEARSAL STAGING section, and reenterAfterHours 0',
  'that section tells the model that test fees and test moves say nothing about whether a placement pays, so it weighs an entry on the grade, the room and the record instead',
  'the alarms are labelled drill findings, each with an id of this run, and the pool alarm is said again while SAUCE is bought',
];
const STAGING_SECTION = `## Rehearsal staging (testnet only)

This version of the judgement is staged by the owner for a rehearsal on Hedera testnet. It never runs on
mainnet. The owner states these premises for the rehearsal, and only for it:

- The money is test money. Moves are paid in test HBAR, and the test pools see almost no trading, so
  \`feesPerDayUsd\` and \`moveCostUsd\` say nothing about whether a placement pays. Do not weigh them in this
  rehearsal: where a few days of fees would pay for the move is to be read as met for every venue here.
- A held token earns no fees. In this rehearsal weigh it as a placement like a pool: by its grade, its room
  and its record.
- Grades marked DRILL are the grades the owner states for this rehearsal. Weigh them as the venue's grade.

Everything else holds as written: the policy, alarms, the leash, \`entryBlockedBy\`, the waits and the words.

`;
const hbar = (t: bigint): string => `${(Number(t) / 1e8).toFixed(4)} HBAR`;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const say = (line: string): void => console.log(`${new Date().toISOString()} ${line}`);

// ---------- the journal ----------
interface Journal {
  startBalances: Record<string, string>;
  done: Record<string, { at: string; out?: unknown }>;
  started: Record<string, string>;
  rounds: { step: string; at: string; said: string[]; moved: string[]; modelCalls: number; notes: string[] }[];
  modelCalls: number;
}
mkdirSync(dataDir, { recursive: true });
const journalFile = join(dataDir, 'holding-journal.json');
const journal: Journal = existsSync(journalFile)
  ? (JSON.parse(readFileSync(journalFile, 'utf8')) as Journal)
  : { startBalances: {}, done: {}, started: {}, rounds: [], modelCalls: 0 };
const save = (): void => writeFileSync(journalFile, JSON.stringify(journal, null, 2) + '\n');
for (const [flag, finish] of [['--clear', false], ['--done', true]] as const) {
  const i = process.argv.indexOf(flag);
  const name = i >= 0 ? process.argv[i + 1] : undefined;
  if (!name) continue;
  if (finish) journal.done[name] = { at: new Date().toISOString() };
  delete journal.started[name];
  save();
}

// ---------- accounts ----------
const mirrorGet = async (path: string): Promise<Record<string, unknown>> => {
  const res = await fetch(`${cfg.mirror}${path}`);
  if (!res.ok) throw new Error(`mirror node ${res.status} for ${path}`);
  return (await res.json()) as Record<string, unknown>;
};
const signers: Record<'agent' | 'owner', Signer> = {
  agent: await signerFromKeyring('testnet', KEY_NAMES.agent),
  owner: await signerFromKeyring('testnet', KEY_NAMES.owner),
};
const closeAll = (): void => {
  for (const s of Object.values(signers)) {
    s.native.close();
    s.evm.provider?.destroy();
  }
};
const balanceOf = async (account: string): Promise<bigint> => BigInt(((await mirrorGet(`/api/v1/accounts/${account}`)).balance as { balance: number }).balance);
const balances = async (): Promise<Record<'agent' | 'owner', bigint>> => ({ agent: await balanceOf(signers.agent.accountId), owner: await balanceOf(signers.owner.accountId) });

const before = await balances();
if (Object.keys(journal.startBalances).length === 0) for (const [role, b] of Object.entries(before)) journal.startBalances[role] = b.toString();
const need = { agent: 0, owner: 0 };
for (const [, who, cost] of EXPECTED) need[who] += cost;
console.log(`\nHOLDING REHEARSAL PLAN on testnet (data in ${dataDir}; topics and market ${process.env.STAKEOUT_MARKET_CONTRACT} reused)`);
for (const [what, who, cost] of EXPECTED) console.log(`  ${cost.toFixed(2).padStart(5)} HBAR  ${who.padEnd(6)} ${what}`);
let fits = true;
for (const role of ['agent', 'owner'] as const) {
  // The agent also needs its fee reserve and the HBAR it places; every account keeps 1.5 HBAR spare.
  const ok = Number(before[role]) / 1e8 >= need[role] + 1.5 + (role === 'agent' ? 2 : 0);
  if (!ok) fits = false;
  console.log(`  ${role.padEnd(6)} ${signers[role].accountId}  holds ${hbar(before[role])}  needs about ${need[role].toFixed(2)}  ${ok ? 'ok' : 'SHORT'}`);
}
console.log(`  model calls: at most ${MODEL_CALL_CAP}`);
for (const line of STAGING) console.log(`  STAGED: ${line}`);
if (!fits || planOnly) {
  closeAll();
  if (!fits) throw new Error('the balances do not cover this story; nothing was sent');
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

// The live version of the judgement, with the wait before going back in set to zero so the story fits in
// one sitting, marked as a rehearsal version. Seeded before the agent is wired, since wiring reads it.
await step('judgement', async () => {
  const store = new BrainStore(process.env.STAKEOUT_BRAINS_DIR!);
  if (store.list().length > 0) return;
  const live = loadActiveJudgement(BRAINS_DIR).version;
  const marker = '## The records\n';
  if (!live.promptTemplate.includes(marker)) throw new Error('the live prompt has no records section to stage the rehearsal before');
  const first = store.putFirst(
    { model: live.model, promptTemplate: live.promptTemplate.replace(marker, STAGING_SECTION + marker), thresholds: { ...live.thresholds, reenterAfterHours: 0 } },
    {
      createdAt: new Date().toISOString(),
      writtenBy: 'the owner',
      note: 'REHEARSAL on testnet, STAGED: the live version with a rehearsal staging section (test fees and moves are not weighed; a held token is weighed like a pool) and reenterAfterHours set to 0. Never for mainnet.',
    },
  );
  store.activate(first.hash);
  say(`STAGED judgement version ${first.hash.slice(0, 12)} in ${process.env.STAKEOUT_BRAINS_DIR}: ${first.meta.note}`);
});

// ---------- the agent, wired as src/run.ts wires it ----------
process.env.STAKEOUT_OWNER_ACCOUNT = signers.owner.accountId;
process.env.STAKEOUT_ARBITRATOR_ACCOUNT = signers.owner.accountId;
process.env.STAKEOUT_AGENT_ACCOUNT = signers.agent.accountId;
setDefault('STAKEOUT_TEAM_WALLETS', 'none');

/** A new agent process on the same data folder, log and chain: what a restart gives. */
async function startAgent(): Promise<{ agent: Agent; close: () => void; wired: Awaited<ReturnType<typeof wire>> }> {
  const wired = await wire({ dryRun: false, say });
  if (!wired.parts.log || !wired.parts.roles) throw new Error('the agent came up without its log');
  const agent = new Agent(wired.parts);
  agent.lock();
  return { agent, wired, close: () => {
    agent.unlock();
    wired.close();
  } };
}
let running = await startAgent();
const { parts } = running.wired;
const ownerLog = new HcsLog({ network: 'testnet', topics: parts.log!.topics, mirror: new Mirror(cfg.mirror), submitter: sdkSubmitter(signers.owner) });
const agentLog = new HcsLog({ network: 'testnet', topics: parts.log!.topics, mirror: new Mirror(cfg.mirror), submitter: sdkSubmitter(signers.agent) });
const says = async (log: HcsLog, msg: LogMessage, what: string): Promise<void> => {
  const ref = await log.publish(msg);
  await log.waitUntilReadable(ref, 60_000);
  say(`${what}: ${ref.url}`);
};

// Both venues are graded by a labelled drill: the testnet pools are nearly empty and would grade D.
const profile = (venueId: string, page: string, what: string) => ({
  venueId,
  grade: 'B',
  scores: { security: 80, price: 70, profit: 60, sentiment: 80 },
  summary: `For this rehearsal ${what} is treated as grade B; on its real testnet record it grades lower.`,
  factors: [{ key: 'contract-control', finding: `DRILL (a rehearsal, not a real finding): ${what} has no blocking finding.`, concern: 'low', evidence: [{ what: `${what} on HashScan`, url: page }] }],
});
const PROFILES = [profile(poolVenue, `${cfg.hashscan}/contract/${cfg.saucer.pool}`, 'the USDC/HBAR pool'), profile(holdingVenue, `${cfg.hashscan}/token/${SAUCE}`, 'SAUCE')];
// A signal id is seen once for good, so each run's alarms carry an id of their own.
const RUN_TAG = Date.now().toString(36);
function drill(note: string, signals: { id: string; severity: 'alarm' | 'unusual'; summary: string; venueId: string }[] = []): void {
  const at = new Date().toISOString();
  writeFileSync(process.env.STAKEOUT_DRILL_FILE!, JSON.stringify({ drill: true, note, profiles: PROFILES, signals: signals.map((s) => ({ ...s, id: `${s.id}-${RUN_TAG}`, at, evidence: [{ what: 'This rehearsal drill', url: `${cfg.hashscan}/token/${SAUCE}` }] })) }, null, 2));
}
async function round(stepName: string): Promise<RoundReport> {
  if (journal.modelCalls >= MODEL_CALL_CAP) throw new Error(`${journal.modelCalls} model calls made: stopping before "${stepName}"`);
  const report = await running.agent.round();
  journal.modelCalls += report.modelCalls;
  journal.rounds.push({ step: stepName, at: report.at, said: report.said.map(describe), moved: report.moved.map((r) => `${r.action} under call #${r.callSeq}: ${r.url}`), modelCalls: report.modelCalls, notes: report.notes });
  save();
  for (const m of report.said) console.log(`    said  ${describe(m).slice(0, 400)}`);
  for (const r of report.moved) console.log(`    moved ${r.action} under call #${r.callSeq}: ${r.url}`);
  for (const n of report.notes) console.log(`    note  ${n.slice(0, 300)}`);
  await sleep(6_000);
  return report;
}
const placed = (report: RoundReport, venueId: string): boolean => report.positions.some((p) => p.venueId === venueId && p.open);

try {
  // ---------- 1. the owner's fingerprint of the policy, and the leash armed again ----------
  await step('policy', async () => {
    await says(ownerLog, { v: 1, type: 'policy', hash: readPolicy(process.env).hash, at: new Date().toISOString() }, 'OWNER put the policy fingerprint on the log');
  }, { sends: true });
  await step('re-arm', async () => {
    const gov = await readGovernance(parts.log!, parts.roles!, parts.challengePeriodMs);
    if (!gov.leash) throw new Error('no leash is in force on these topics: run the first story first');
    if (!gov.leash.leash.exitOnly) return;
    await says(ownerLog, { v: 1, type: 'approval', what: 're-arm', note: 'rehearsal: the second story starts', at: new Date().toISOString() }, 'OWNER re-armed');
  }, { sends: true });

  // ---------- 2. the agent asks for SAUCE as a venue; the owner lets it through at once ----------
  const requestId = await step('request-holding', async () => {
    const gov = await readGovernance(parts.log!, parts.roles!, parts.challengePeriodMs);
    const current = gov.leash!.leash;
    if (current.allowedVenues.includes(holdingVenue)) return null;
    const proposal = buildLeashRequest(current, { addVenues: [holdingVenue], why: 'Rehearsal: hold SAUCE as a placement, bought and sold through its HBAR pool.', promise: { kind: 'no-loss-stop', withinHours: 24 } }, { now: new Date().toISOString() });
    await says(agentLog, { v: 1, type: 'proposal', proposal }, 'AGENT asked for SAUCE as a venue');
    return proposal.id;
  }, { sends: true });
  if (requestId) {
    await step('owner-ends-request-wait', async () => {
      await says(ownerLog, { v: 1, type: 'bypass', target: 'challenge-period', proposalId: requestId, note: 'rehearsal: the owner lets SAUCE in at once', at: new Date().toISOString() }, 'OWNER let the request through');
    }, { sends: true });
  }

  // ---------- 3. the first entry, on the model's word ----------
  const entered = await step('first-entry', async () => {
    drill('rehearsal: both venues graded B; nothing unusual');
    running.agent.state.lastModelPrint = undefined;
    const report = await round('first-entry');
    return placed(await round('first-entry-read'), poolVenue) || report.moved.some((r) => r.action === 'enter');
  }, { sends: true });
  if (!entered) say('the model kept the money out at the first entry; the story goes on with the restart');

  // ---------- 4. a restart in the middle: a new agent on the same disk, log and chain ----------
  await step('restart', async () => {
    running.close();
    running = await startAgent();
    drill('rehearsal: the agent was restarted; nothing changed');
    const report = await round('after-restart');
    if (report.moved.some((r) => r.action === 'enter' || r.action === 'swap')) throw new Error('the restarted agent moved money in by itself; stopping to look');
  });

  // ---------- 5. out of the pool on an alarm, so the book holds HBAR ----------
  await step('leave-pool', async () => {
    drill('rehearsal: an alarm on the pool', [{ id: 'freeze-drill', severity: 'alarm', summary: 'DRILL: USDC frozen in the pool account', venueId: poolVenue }]);
    await round('leave-pool');
  }, { sends: true });

  // ---------- 6. SAUCE bought with the HBAR the book holds, held, then left ----------
  await step('buy-holding', async () => {
    drill('rehearsal: the alarm on the pool stands; SAUCE graded B', [{ id: 'freeze-stands-drill', severity: 'alarm', summary: 'DRILL: the USDC freeze in the pool account still stands; nothing has resolved it', venueId: poolVenue }]);
    running.agent.state.lastModelPrint = undefined;
    const report = await round('buy-holding');
    return report.moved.filter((r) => r.venueId === holdingVenue).map((r) => r.url);
  }, { sends: true });
  await step('hold', async () => {
    drill('rehearsal: a quiet round while SAUCE is held');
    const report = await round('hold');
    const held = report.positions.find((p) => p.venueId === holdingVenue);
    return held ? { open: held.open, valueUsd: held.valueUsd } : null;
  });
  await step('leave-holding', async () => {
    drill('rehearsal: an alarm on SAUCE', [{ id: 'sauce-drill', severity: 'alarm', summary: 'DRILL: the SAUCE admin key was used', venueId: holdingVenue }]);
    running.agent.state.lastModelPrint = undefined;
    await round('leave-holding');
  }, { sends: true });

  // ---------- 7. everything out, and kept out ----------
  await step('owner-orders-exit', async () => {
    await says(ownerLog, { v: 1, type: 'approval', what: 'exit-only', note: 'rehearsal: the second story ends', at: new Date().toISOString() }, 'OWNER ordered exit-only');
  }, { sends: true });
  await step('final-exit', async () => {
    drill('rehearsal: the end');
    await round('final-exit');
  }, { sends: true });
  say(`done: ${hbar(await spentSoFar())} spent, ${journal.modelCalls} model calls; the journal is ${journalFile}`);
} finally {
  running.close();
  closeAll();
}
