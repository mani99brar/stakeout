// The rehearsal: the whole agent, on Hedera testnet, through one story from the first leash to the
// final exit. It drives the same code that runs live (src/app), with real transactions, real topics
// and the real model. Where the story needs something to react to, it loads a labelled drill: every
// message of such a round says it is a drill. It refuses to run on mainnet.
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_KEYRING_SERVICE=<service> \
//   STAKEOUT_AGENT_KEY=<entry> STAKEOUT_OWNER_KEY=<entry> STAKEOUT_MARKET_BETTOR_KEYS=<entry>,<entry> \
//   STAKEOUT_CLAUDE_LOGIN=own-login npx tsx scripts/rehearsal.ts [--plan]
//
//   --plan     reads the balances, prints what each step is expected to cost, and sends nothing.
//   --holding  the second story instead, reusing this one's topics and market: see rehearsal-holding.ts.
//
// Who is who. The agent's key runs the agent. The owner's key signs the leash, the bypasses and the
// final exit-only order, and is also the market's arbitrator. The two betting accounts bet in the
// market and buy from the shop; the second one is put on the team list, so its purchase is booked as
// a test and not as revenue. The first betting account also pays for deploying the market contract
// (paying gives no role).
//
// A run that stops can be started again: finished steps are kept in <data>/journal.json and skipped.
// Nothing is retried blindly: a step that failed is reported and the run stops there.
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Agent, describe, type RoundReport } from '../src/app/agent.js';
import { LiveProfiles, buildShop, serveShop } from '../src/app/shop.js';
import { wire } from '../src/app/wire.js';
import { NETWORKS, tinybarToWei, type Feature } from '../src/config.js';
import { signerFromKeyring, type Signer } from '../src/hedera.js';
import { BRAINS_DIR, loadActiveJudgement } from '../src/heir/active.js';
import { BrainStore } from '../src/heir/store.js';
import { KEY_NAMES } from '../src/keys.js';
import { HcsLog, sdkSubmitter } from '../src/log/hcs-log.js';
import { Mirror } from '../src/log/mirror.js';
import { readGovernance } from '../src/log/standing.js';
import { createTopics, readTopicRecord } from '../src/log/topics.js';
import { questionKey } from '../src/market/client.js';
import { marketReader, sendMarketCall } from '../src/market/evm.js';
import { bettorKeyNames } from '../src/market/rehearsal.js';
import type { Leash, LogMessage, Question } from '../src/types.js';

// The second story (a token held as a placement, the model's first entry, a restart): its own script.
if (process.argv.includes('--holding')) {
  await import('./rehearsal-holding.js');
  process.exit(0);
}

const network = process.env.STAKEOUT_NETWORK;
if (network !== 'testnet') throw new Error('the rehearsal signs transactions and runs on testnet only: set STAKEOUT_NETWORK=testnet');
const planOnly = process.argv.includes('--plan');

// ---------- the rehearsal's own settings (testnet only; the agent ignores the short waits on mainnet) ----------

const dataDir = resolve(process.env.STAKEOUT_DATA_DIR ?? 'data/rehearsal');
const setDefault = (name: string, value: string): void => {
  if (process.env[name] === undefined || process.env[name] === '') process.env[name] = value;
};
setDefault('STAKEOUT_DATA_DIR', dataDir);
setDefault('STAKEOUT_DRILL_FILE', join(dataDir, 'drill.json'));
setDefault('STAKEOUT_BRAINS_DIR', join(dataDir, 'brains'));
setDefault('STAKEOUT_FEATURES', 'market');
setDefault('STAKEOUT_FEE_RESERVE_HBAR', '2');
setDefault('STAKEOUT_MIN_MOVE_USD', '1.5');
setDefault('STAKEOUT_HOURLY_MS', String(20 * 60_000));
setDefault('STAKEOUT_MARKET_WINDOW_SEC', '600');
setDefault('STAKEOUT_MARKET_CHALLENGE_SEC', '3600');
setDefault('STAKEOUT_MARKET_COST_USD', '0.01');
setDefault('STAKEOUT_MAX_REWARD_USD', '0.05');
setDefault('STAKEOUT_MARKET_MIN_BET_HBAR', '0.05');
setDefault('STAKEOUT_MARKET_MAX_BET_HBAR', '1');
setDefault('STAKEOUT_GHOST_SETTLE_MS', '0');
setDefault('STAKEOUT_SHOP_PORT', '4410');

const HBAR = 100_000_000n;
const TOP_UP = { fromOwner: 3.5, fromSecondBettor: 1.5 }; // HBAR moved to the agent before it starts
const BET = { no: 20_000_000n, yes: 10_000_000n }; // 0.2 HBAR on NO, 0.1 HBAR on YES: YES closes at 33%, under the rule's 60%
const BUDGET_TINYBAR = 21n * HBAR; // the run stops before a step that could take the total past this
const MODEL_CALL_CAP = 24;
const cfg = NETWORKS.testnet;
const venueId = `hedera:saucerswap-v2:${cfg.saucer.pool}`;
const hbar = (tinybar: bigint): string => `${(Number(tinybar) / 1e8).toFixed(4)} HBAR`;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const say = (line: string): void => console.log(`${new Date().toISOString()} ${line}`);

// What each step is expected to cost, in HBAR, from costs measured on testnet. The plan is checked
// against the balances before anything is sent.
const EXPECTED: [string, 'agent' | 'owner' | 'bettor1' | 'bettor2', number][] = [
  ['three topics', 'agent', 0.7],
  ['about 60 log messages', 'agent', 1.2],
  ['collecting fees', 'agent', 0.6],
  ['opening the market, with its reward', 'agent', 0.6],
  ['half out', 'agent', 1.4],
  ['proposing the answer', 'agent', 0.3],
  ['leaving on the alarm', 'agent', 1.4],
  ['going back in', 'agent', 3.3],
  ['the final exit', 'agent', 1.4],
  ['deploying the market contract', 'bettor1', 2.9],
  ['a bet on NO and its claim', 'bettor1', 0.9],
  ['a read bought from the shop', 'bettor1', 0.45],
  ['a bet on YES', 'bettor2', 0.5],
  ['a read bought from the shop (team wallet)', 'bettor2', 0.45],
  ['leash, bypasses and the exit-only order on the log', 'owner', 0.2],
  ['ending the challenge period on the market contract', 'owner', 0.3],
];

// ---------- the journal ----------

interface Journal {
  startedAt: string;
  startBalances: Record<string, string>;
  done: Record<string, { at: string; out?: unknown }>;
  started: Record<string, string>; // a step that began and did not finish: looked at by hand before it runs again
  txs: { step: string; what: string; id: string; url: string }[];
  rounds: { step: string; at: string; said: string[]; moved: string[]; modelCalls: number; notes: string[] }[];
  modelCalls: number;
}
mkdirSync(dataDir, { recursive: true });
const journalFile = join(dataDir, 'journal.json');
const journal: Journal = existsSync(journalFile)
  ? (JSON.parse(readFileSync(journalFile, 'utf8')) as Journal)
  : { startedAt: new Date().toISOString(), startBalances: {}, done: {}, started: {}, txs: [], rounds: [], modelCalls: 0 };
const save = (): void => writeFileSync(journalFile, JSON.stringify(journal, null, 2) + '\n');
journal.started ??= {};
for (const [flag, finish] of [['--clear', false], ['--done', true]] as const) {
  const i = process.argv.indexOf(flag);
  const arg = i >= 0 ? process.argv[i + 1] : undefined;
  if (!arg) continue;
  const [name, value] = arg.split('=') as [string, string | undefined];
  if (finish) {
    // Later steps use what these three hand on. Topics and the question are found again by the step
    // itself, so they are cleared, not marked done; the market's contract id has to be given.
    if (name === 'topics' || name === 'unsure') throw new Error(`use --clear ${name}: the step looks first and takes up what is already there`);
    if (name === 'market' && !/^\d+\.\d+\.\d+$/.test(value ?? '')) throw new Error('name the contract that was deployed: --done market=0.0.N');
    journal.done[name] = { at: new Date().toISOString(), ...(value === undefined ? {} : { out: value }) };
  }
  delete journal.started[name];
  save();
}
const txUrl = (id: string): string => `${cfg.hashscan}/transaction/${id}`;
const noteTx = (step: string, what: string, id: string): void => {
  journal.txs.push({ step, what, id, url: txUrl(id) });
  save();
};

// ---------- accounts (ids and balances from the mirror node; keys stay in the keyring) ----------

const bettorKeys = bettorKeyNames(process.env, 2, KEY_NAMES.agent);
const mirrorGet = async (path: string): Promise<Record<string, unknown>> => {
  const res = await fetch(`${cfg.mirror}${path}`);
  if (!res.ok) throw new Error(`mirror node ${res.status} for ${path}`);
  return (await res.json()) as Record<string, unknown>;
};
const balanceOf = async (account: string): Promise<bigint> => BigInt(((await mirrorGet(`/api/v1/accounts/${account}`)).balance as { balance: number }).balance);

const signers: Record<'agent' | 'owner' | 'bettor1' | 'bettor2', Signer> = {
  agent: await signerFromKeyring('testnet', KEY_NAMES.agent),
  owner: await signerFromKeyring('testnet', KEY_NAMES.owner),
  bettor1: await signerFromKeyring('testnet', bettorKeys[0]!),
  bettor2: await signerFromKeyring('testnet', bettorKeys[1]!),
};
const ids = Object.fromEntries(Object.entries(signers).map(([role, s]) => [role, s.accountId])) as Record<keyof typeof signers, string>;
if (new Set(Object.values(ids)).size !== 4) throw new Error('the agent, the owner and the two betting accounts must be four different accounts');
const closeAll = (): void => {
  for (const s of Object.values(signers)) {
    s.native.close();
    s.evm.provider?.destroy();
  }
};

async function balances(): Promise<Record<keyof typeof signers, bigint>> {
  const out = {} as Record<keyof typeof signers, bigint>;
  for (const role of Object.keys(signers) as (keyof typeof signers)[]) out[role] = await balanceOf(ids[role]);
  return out;
}
async function spentSoFar(): Promise<bigint> {
  const now = await balances();
  let spent = 0n;
  for (const role of Object.keys(now) as (keyof typeof signers)[]) spent += BigInt(journal.startBalances[role] ?? now[role]) - now[role];
  return spent;
}

// ---------- the plan, checked before anything is sent ----------

const before = await balances();
if (Object.keys(journal.startBalances).length === 0) {
  for (const [role, b] of Object.entries(before)) journal.startBalances[role] = b.toString();
}
const need: Record<string, number> = { agent: 0, owner: 0, bettor1: 0, bettor2: 0 };
for (const [, who, cost] of EXPECTED) need[who]! += cost;
const total = Object.values(need).reduce((a, b) => a + b, 0);
console.log(`\nREHEARSAL PLAN on testnet (data in ${dataDir})`);
for (const [what, who, cost] of EXPECTED) console.log(`  ${cost.toFixed(2).padStart(5)} HBAR  ${who.padEnd(8)} ${what}`);
console.log(`  ${total.toFixed(2).padStart(5)} HBAR  in all, against a limit of ${hbar(BUDGET_TINYBAR)}`);
const tiny = (n: number): bigint => BigInt(Math.round(n * 1e8));
const after = { agent: before.agent + tiny(TOP_UP.fromOwner + TOP_UP.fromSecondBettor), owner: before.owner - tiny(TOP_UP.fromOwner), bettor1: before.bettor1, bettor2: before.bettor2 - tiny(TOP_UP.fromSecondBettor) };
const topUpDone = journal.done['fund-from-bettor'] !== undefined;
let fits = total * 1e8 <= Number(BUDGET_TINYBAR);
for (const role of Object.keys(signers) as (keyof typeof signers)[]) {
  const have = topUpDone ? before[role] : after[role];
  // Every account keeps 1.5 HBAR beyond its expected costs: the network refuses a transaction whose
  // highest possible fee the payer could not cover, even when the real fee is far smaller.
  const ok = Object.keys(journal.done).length > 2 || Number(have) / 1e8 >= need[role]! + 1.5;
  if (!ok) fits = false;
  console.log(`  ${role.padEnd(8)} ${ids[role]}  holds ${hbar(before[role])}${topUpDone ? '' : `, ${hbar(after[role])} after the top-up`}  needs about ${need[role]!.toFixed(2)}  ${ok ? 'ok' : 'SHORT'}`);
}
if (!fits) {
  closeAll();
  throw new Error('the balances do not cover the rehearsal; nothing was sent');
}
if (planOnly) {
  console.log('\n--plan: nothing was sent.');
  closeAll();
  process.exit(0);
}
save();

/**
 * Runs a step once. A finished step is skipped on a later run. A step that sends a transaction is marked
 * as started before it sends: if the run dies inside it, the next run refuses to send it again until a
 * person has looked at the chain and passed --clear <step> (it did not land) or --done <step> (it did).
 */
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

const tsx = (script: string, args: string[], env: Record<string, string> = {}): string =>
  execFileSync('npx', ['tsx', script, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });

// The same, without stopping this process: the shop served from here must keep answering while its buyer runs.
const tsxAsync = async (script: string, args: string[], env: Record<string, string> = {}): Promise<string> =>
  (await promisify(execFile)('npx', ['tsx', script, ...args], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 180_000 })).stdout;

// ---------- setting up: money, topics, the judgement, the market ----------

// HBAR for the agent's fees, moved with the funding script, one transfer a step. The names are keyring entry names.
await step('fund-from-owner', async () => void console.log(tsx('scripts/testnet-fund.ts', [KEY_NAMES.owner, `${KEY_NAMES.agent}=${TOP_UP.fromOwner}`])), { sends: true });
await step('fund-from-bettor', async () => void console.log(tsx('scripts/testnet-fund.ts', [bettorKeys[1]!, `${KEY_NAMES.agent}=${TOP_UP.fromSecondBettor}`])), { sends: true });

const topics = await step('topics', async () => {
  const record = readTopicRecord('testnet', dataDir) ?? (await createTopics(signers.agent, dataDir));
  if (record.createdBy !== ids.agent) throw new Error(`the topics in ${dataDir} were made by ${record.createdBy}, not by this agent`);
  for (const name of ['calls', 'books', 'approvals'] as const) noteTx('topics', `topic ${record[name]} (${name}) created`, record.transactions[name].replace('@', '-').replace(/\.(\d+)$/, '-$1'));
  return { calls: record.calls, books: record.books, approvals: record.approvals };
}, { sends: true });

await step('judgement', async () => {
  // The rehearsal's own store. Its one version is the live one with the wait before going back in set to
  // zero, so that LEAVE and RE-ENTER fit in one sitting. It is marked as a rehearsal version.
  const store = new BrainStore(process.env.STAKEOUT_BRAINS_DIR!);
  if (store.list().length > 0) return;
  const live = loadActiveJudgement(BRAINS_DIR).version;
  const first = store.putFirst(
    { model: live.model, promptTemplate: live.promptTemplate, thresholds: { ...live.thresholds, reenterAfterHours: 0 } },
    { createdAt: new Date().toISOString(), writtenBy: 'the owner', note: 'REHEARSAL on testnet: the live version with reenterAfterHours set to 0. Never for mainnet.' },
  );
  store.activate(first.hash);
});

const marketId = await step('market', async () => {
  const out = tsx('scripts/market-deploy.ts', [], {
    STAKEOUT_MARKET_AGENT: ids.agent,
    STAKEOUT_MARKET_ARBITRATOR: ids.owner,
    STAKEOUT_MARKET_OWNER: ids.owner,
    STAKEOUT_MARKET_DEPLOYER_KEY: bettorKeys[0]!,
  });
  console.log(out);
  const id = /STAKEOUT_MARKET_CONTRACT=(\d+\.\d+\.\d+)/.exec(out)?.[1];
  if (!id) throw new Error('the deployment printed no contract id');
  const tx = /deploy tx\s+(0x[0-9a-f]{64})/.exec(out)?.[1];
  if (tx) noteTx('market', `market contract ${id} deployed`, tx);
  return id;
}, { sends: true });
process.env.STAKEOUT_MARKET_CONTRACT = marketId;
process.env.STAKEOUT_OWNER_ACCOUNT = ids.owner;
process.env.STAKEOUT_ARBITRATOR_ACCOUNT = ids.owner;
process.env.STAKEOUT_AGENT_ACCOUNT = ids.agent;
process.env.STAKEOUT_TEAM_WALLETS = ids.bettor2;

// ---------- the agent, wired exactly as src/run.ts wires it ----------

const wired = await wire({ dryRun: false, say });
const { parts } = wired;
if (!parts.log || !parts.market || !parts.roles) throw new Error('the agent came up without its log or its market');
const features = parts.features as Set<Feature>;
const agent = new Agent(parts);
const marketAddress = ((await mirrorGet(`/api/v1/contracts/${marketId}`)).evm_address as string) ?? '';
const ownerLog = new HcsLog({ network: 'testnet', topics: parts.log.topics, mirror: new Mirror(cfg.mirror), submitter: sdkSubmitter(signers.owner) });
const ownerSays = async (stepName: string, msg: LogMessage, what: string): Promise<void> => {
  const ref = await ownerLog.publish(msg);
  await ownerLog.waitUntilReadable(ref, 60_000);
  journal.txs.push({ step: stepName, what, id: `${ref.topicId}#${ref.sequenceNumber}`, url: ref.url });
  save();
  say(`OWNER ${what}: ${ref.url}`);
};

const B_PROFILE = {
  venueId,
  grade: 'B',
  scores: { security: 80, price: 70, profit: 60, sentiment: 80 },
  // No test pool meets the pool-size floor; any other real blocking finding still acts.
  waive: ['depth'],
  summary: 'For this rehearsal the testnet pool is treated as grade B. On its real record it grades D: it is all but empty.',
  // The real findings would rightly send the agent out at once, so the rehearsal states its own.
  factors: [
    {
      key: 'contract-control',
      finding: 'DRILL (a rehearsal, not a real finding): for this rehearsal the pool is treated as having no blocking finding and nothing frozen or paused.',
      concern: 'low',
      evidence: [{ what: 'The pool contract on HashScan', url: `${cfg.hashscan}/contract/${cfg.saucer.pool}` }],
    },
    {
      key: 'token-admin-keys',
      finding: 'DRILL (a rehearsal, not a real finding): USDC has a freeze key held by its issuer. It has not been used on this pool account.',
      concern: 'medium',
      evidence: [{ what: 'The USDC token record on HashScan', url: `${cfg.hashscan}/token/${cfg.tokens.usdc}` }],
    },
  ],
};
const tokenLink = `${cfg.hashscan}/token/${cfg.tokens.usdc}`;
const poolLink = `${cfg.hashscan}/contract/${cfg.saucer.pool}`;
interface DrillSignal {
  id: string;
  severity: 'routine' | 'unusual' | 'alarm';
  summary: string;
  evidence: { what: string; url: string }[];
}
function drill(note: string, signals: DrillSignal[] = []): void {
  const at = new Date().toISOString();
  writeFileSync(process.env.STAKEOUT_DRILL_FILE!, JSON.stringify({ drill: true, note, profiles: [B_PROFILE], signals: signals.map((s) => ({ ...s, at, venueId })) }, null, 2));
}

/** One real round of the agent, written into the journal. */
async function round(stepName: string): Promise<RoundReport> {
  if (journal.modelCalls >= MODEL_CALL_CAP) throw new Error(`${journal.modelCalls} model calls made: stopping before "${stepName}" to stay inside the limit`);
  const report = await agent.round();
  journal.modelCalls += report.modelCalls;
  journal.rounds.push({ step: stepName, at: report.at, said: report.said.map(describe), moved: report.moved.map((r) => `${r.action} under call #${r.callSeq}: ${r.url}`), modelCalls: report.modelCalls, notes: report.notes });
  save();
  for (const m of report.said) console.log(`    said  ${describe(m).slice(0, 400)}`);
  for (const r of report.moved) console.log(`    moved ${r.action} under call #${r.callSeq}: ${r.url}`);
  for (const n of report.notes) console.log(`    note  ${n.slice(0, 300)}`);
  await sleep(6_000); // let the mirror node catch up with what was just written
  return report;
}
const saidCall = (report: RoundReport, word: string): boolean => report.said.some((m) => m.type === 'call' && m.call.word === word);

try {
  // ---------- 0. the owner's fingerprint of the policy: without it the agent enters nothing ----------
  await step('policy', async () => {
    const state = await readGovernance(parts.log!, parts.roles!, parts.challengePeriodMs);
    if (state.policy?.hash === parts.policy.hash) return;
    await ownerSays('policy', { v: 1, type: 'policy', hash: parts.policy.hash, at: new Date().toISOString() }, 'put the policy fingerprint on the log');
  }, { sends: true });

  // ---------- 1. the first leash, signed by the owner ----------
  await step('first-leash', async () => {
    const state = await readGovernance(parts.log!, parts.roles!, parts.challengePeriodMs);
    if (state.leash) return;
    const leash: Leash = {
      version: 1,
      network: 'testnet',
      allowedVenues: [venueId],
      maxTotalUsd: 2,
      maxUsdByGrade: { A: 2, B: 2, C: 1, D: 0 },
      maxMovingUsd: 2,
      securityFloor: 60,
      dataBudgetUsdPerDay: 0,
      paidSources: [],
      lossStopPct: 15,
      exitOnly: false,
    };
    await ownerSays('first-leash', { v: 1, type: 'leash', leash }, 'signed the first leash ($2 in all, testnet)');
  }, { sends: true });

  // ---------- 2. the agent adopts the position it already holds ----------
  await step('adopt', async () => {
    drill('rehearsal: the agent finds its open position and keeps it');
    parts.tune.collectMinUsd = 1e9;
    const report = await round('adopt');
    if (!report.leash) throw new Error('the agent saw no leash in force');
    if (report.moved.some((r) => r.action === 'exit' || r.action === 'enter')) throw new Error('the agent moved money in the adoption round; stopping to look');
  });

  // ---------- 3. an hourly check: STAY, and the fees are collected ----------
  await step('stay-and-collect', async () => {
    drill('rehearsal: an ordinary hourly check');
    parts.tune.collectMinUsd = 0.000001;
    agent.state.lastModelAt = undefined;
    await round('stay-and-collect');
    parts.tune.collectMinUsd = 1e9;
  });

  // ---------- 4. a quiet round: nothing changed, nothing is said, no model call ----------
  await step('quiet', async () => {
    drill('rehearsal: a quiet round');
    const report = await round('quiet');
    return { modelCalls: report.modelCalls, said: report.said.length };
  });

  // ---------- 5. the model cannot tell: question, market, half out ----------
  const question = await step('unsure', async (): Promise<Question | null> => {
    const claims: DrillSignal[] = [
      {
        id: 'claim-1',
        severity: 'unusual',
        summary: 'An unverified post claims the issuer will freeze USDC in this pool account within the hour. USDC does have a freeze key. No freeze transaction is on record so far, and nothing confirms or refutes the claim.',
        evidence: [{ what: 'The USDC token record on HashScan, which shows its freeze key', url: tokenLink }],
      },
      {
        id: 'claim-2',
        severity: 'unusual',
        summary: 'A second unverified post repeats that USDC in this pool account will be frozen within the hour. The pool account still shows USDC unfrozen. Whether the freeze happens will be visible on the token record within the hour.',
        evidence: [{ what: 'The pool account on HashScan', url: poolLink }],
      },
    ];
    // A run that stopped after the question went out picks it up from the log instead of asking again.
    await agent.start();
    const open = agent.market.openForBrain()[0];
    if (open) return open;
    const attempt = Date.now().toString(36);
    for (const base of claims) {
      const claim = { ...base, id: `${base.id}-${attempt}` };
      drill('rehearsal: an unconfirmed claim the model cannot settle from the record', [claim]);
      const report = await round('unsure');
      const asked = report.said.flatMap((m) => (m.type === 'question' ? [m.question] : []))[0];
      if (asked) {
        if (!saidCall(report, 'PARTIAL') || !report.moved.some((r) => r.action === 'exit')) throw new Error('a question was opened but half did not come out; stopping to look');
        return asked;
      }
      if (report.moved.length > 0) break; // the model acted another way; the story goes on without a market
    }
    return null;
  });

  if (question) {
    const key = questionKey(question);
    // ---------- 6. two bets, from two outside accounts ----------
    const reader = marketReader(signers.bettor1.evm.provider!, marketAddress);
    const stillOpen = async (): Promise<boolean> => {
      const head = await signers.bettor1.evm.provider!.getBlock('latest');
      const left = Date.parse(question.closesAt) / 1000 - (head?.timestamp ?? Date.now() / 1000);
      if (left < 30) say(`betting closes in ${Math.floor(left)} s: too late for a bet, so none is sent (with no bets the rule forces nothing)`);
      return left >= 30;
    };
    await step('bet-no', async () => {
      if (!(await stillOpen())) return 'not sent: too close to the close';
      const no = await sendMarketCall(signers.bettor1.evm, marketAddress, 'bet', [key, false], tinybarToWei(BET.no));
      noteTx('bet-no', `${ids.bettor1} bets ${hbar(BET.no)} on NO`, no.hash);
      return no.hash;
    }, { sends: true });
    await step('bet-yes', async () => {
      if (!(await stillOpen())) return 'not sent: too close to the close';
      const yes = await sendMarketCall(signers.bettor2.evm, marketAddress, 'bet', [key, true], tinybarToWei(BET.yes));
      noteTx('bet-yes', `${ids.bettor2} bets ${hbar(BET.yes)} on YES`, yes.hash);
      return yes.hash;
    }, { sends: true });

    // ---------- 7. the close: the stated rule, then the answer proposed from the record ----------
    await step('close', async () => {
      const wait = Date.parse(question.closesAt) + 20_000 - Date.now();
      if (wait > 0) {
        say(`waiting ${Math.ceil(wait / 1000)} s for betting to close at ${question.closesAt}`);
        await sleep(wait);
      }
      drill('rehearsal: the market closes');
      let report = await round('close');
      if (!report.said.some((m) => m.type === 'call' && m.call.decidedBy.by === 'rule' && m.call.decidedBy.rule === 'market')) {
        await sleep(15_000); // the chain's clock had not reached the close yet
        report = await round('close');
      }
      if (!report.said.some((m) => m.type === 'proposal')) await round('close');
    });

    // ---------- 8. the owner ends the challenge period on the contract; the agent settles; the bettors claim ----------
    await step('owner-ends-market-wait', async () => {
      const tx = await sendMarketCall(signers.owner.evm, marketAddress, 'bypass', [key]);
      noteTx('owner-ends-market-wait', 'the owner ends the challenge period of the answer on the market contract', tx.hash);
    }, { sends: true });
    // The same bypass as a labelled message on the public log, where the answer's proposal waits too.
    await step('owner-ends-answer-wait', async () => {
      await ownerSays('owner-ends-answer-wait', { v: 1, type: 'bypass', target: 'challenge-period', proposalId: `market-answer:${question.id}`, note: 'rehearsal: the owner ends the wait on the answer; the same was done on the market contract', at: new Date().toISOString() }, `ended the challenge period of the answer to ${question.id} on the log`);
    }, { sends: true });
    await step('settle', async () => {
      drill('rehearsal: the market is settled');
      await sleep(8_000);
      await round('settle');
    });
    for (const role of ['bettor1', 'bettor2'] as const) {
      await step(`claim-${role}`, async () => {
        // The contract counts in tinybars.
        const owed = (await reader.getFunction('claimable').staticCall(key, signers[role].evmAddress)) as bigint;
        if (owed === 0n) {
          say(`${ids[role]} has nothing to claim (it bet on the losing side, or did not bet)`);
          return 'nothing owed';
        }
        const tx = await sendMarketCall(signers[role].evm, marketAddress, 'claim', [key]);
        noteTx(`claim-${role}`, `${ids[role]} claims ${hbar(owed)}`, tx.hash);
        return tx.hash;
      }, { sends: true });
    }
  }

  // ---------- 9. an alarm: LEAVE ----------
  await step('alarm', async () => {
    drill('rehearsal: an alarm with a record behind it', [
      {
        id: 'freeze-1',
        severity: 'alarm',
        summary: 'The issuer key froze USDC in this pool account. While the freeze stands, USDC cannot leave the pool, so money in it can be locked.',
        evidence: [{ what: 'The USDC token record on HashScan', url: tokenLink }],
      },
    ]);
    const report = await round('alarm');
    const stillIn = report.moved.length === 0 && (await agent.venues.adapter(venueId)?.readPosition(ids.agent))?.open === true;
    if (!saidCall(report, 'LEAVE') && stillIn) throw new Error('the alarm did not lead to LEAVE while money was still in the pool; stopping to look');
    return { leave: saidCall(report, 'LEAVE') };
  });

  // ---------- 10. the cause is cleared on the record: RE-ENTER ----------
  await step('re-enter', async () => {
    drill('rehearsal: the cause of the alarm is cleared on the record', [
      {
        id: 'unfreeze-1',
        severity: 'unusual',
        summary: 'The issuer key lifted the freeze on USDC in this pool account. The pool account shows USDC unfrozen again, and withdrawals from the pool go through. The cause of the earlier alarm is resolved on the record.',
        evidence: [{ what: 'The pool account on HashScan', url: poolLink }],
      },
    ]);
    let report = await round('re-enter');
    if (!saidCall(report, 'RE-ENTER')) {
      // One more try, an "hour" later, and no more than one.
      say('the model did not send the money back in; asking once more at the next hourly check');
      agent.state.lastModelAt = undefined;
      drill('rehearsal: the cause of the alarm stays cleared on the record');
      report = await round('re-enter');
    }
    if (!saidCall(report, 'RE-ENTER')) say('the model did not send the money back in; the story goes on from where the money is');
    return { reentered: report.moved.some((r) => r.action === 'enter') };
  });

  // ---------- 11. the agent asks for a longer leash, with a promise; the owner lets it through ----------
  const requestId = await step('leash-request', async () => {
    features.add('leash-requests');
    drill('rehearsal: the agent holds more than its leash lets it place');
    const report = await round('leash-request');
    const proposal = report.said.flatMap((m) => (m.type === 'proposal' && m.proposal.kind === 'leash' ? [m.proposal] : []))[0];
    return proposal?.id ?? null;
  });
  if (requestId) {
    await step('owner-ends-leash-wait', async () => {
      await ownerSays('owner-ends-leash-wait', { v: 1, type: 'bypass', target: 'challenge-period', proposalId: requestId, note: 'rehearsal: the owner lets the request through early', at: new Date().toISOString() }, `ended the challenge period of leash request ${requestId}`);
    }, { sends: true });
    await step('leash-in-force', async () => {
      drill('rehearsal: the longer leash is in force');
      const report = await round('leash-in-force');
      return { version: report.leash?.version, via: report.leash?.via };
    });
  }

  // ---------- 12. the books ----------
  await step('books', async () => {
    drill('rehearsal: the books are published');
    agent.state.lastHourlyAt = undefined;
    await round('books');
  });

  // ---------- 13. two sales in the shop: an outsider and a team wallet ----------
  await step('shop', async () => {
    if (!wired.team) throw new Error('no team list');
    features.add('shop');
    const live = new LiveProfiles();
    drill('rehearsal: the shop sells what the agent graded');
    const report = await round('shop');
    live.update(report.profiles, agent.lastStates, agent.lastFloor, agent.forShop());
    const shop = await buildShop({ agent, team: wired.team, live });
    const port = Number(process.env.STAKEOUT_SHOP_PORT);
    const served = await serveShop(shop, port, '127.0.0.1');
    const sales: string[] = [];
    try {
      for (const [who, keyName] of [['an outside wallet', bettorKeys[0]!], ['a team wallet', bettorKeys[1]!]] as const) {
        const out = await tsxAsync('scripts/shop-buy.ts', ['--seller', ids.agent, '--shop', `http://127.0.0.1:${port}`, '--venue', venueId], { STAKEOUT_AGENT_KEY: keyName });
        console.log(out);
        sales.push(`${who}: ${out.split('\n').filter((l) => /hashscan|paid|tx/i.test(l)).join(' | ')}`);
      }
    } finally {
      await shop.idle();
      await served.stop();
    }
    const booked = parts.books!.all().filter((l) => l.counterparty === ids.bettor1 || l.counterparty === ids.bettor2);
    for (const l of booked) if (l.txId) noteTx('shop', `shop sale booked as ${l.side}/${l.source} from ${l.counterparty}`, l.txId.replace('@', '-').replace(/\.(\d+)$/, '-$1'));
    return { sales, booked: booked.map((l) => `${l.counterparty}: ${l.side}/${l.source}`) };
  }, { sends: true });

  // ---------- 14. an heir on a short ghost run, ended by the owner ----------
  const runId = await step('ghost-start', async () => {
    const store = new BrainStore(parts.brainsDir);
    const live = store.active()!;
    if (!store.list().some((h) => h !== live.hash)) {
      store.putCandidate(
        live.hash,
        { model: live.model, promptTemplate: live.promptTemplate, thresholds: { ...live.thresholds, unsureBand: live.thresholds.unsureBand + 1 } },
        { createdAt: new Date().toISOString(), writtenBy: 'the agent', note: 'REHEARSAL candidate, made by code and not by the heir writer: the live version with a wider unsure band.' },
      );
    }
    features.add('heir');
    drill('rehearsal: a candidate version starts its ghost run');
    agent.state.lastHourlyAt = undefined;
    const report = await round('ghost-start');
    return /ghost run (\S+) started/.exec(report.notes.join('\n'))?.[1] ?? null;
  });
  if (runId) {
    await step('ghost-decision', async () => {
      drill('rehearsal: the candidate is shown a live decision');
      agent.state.lastModelAt = undefined;
      await round('ghost-decision');
    });
    await step('owner-ends-ghost-run', async () => {
      await ownerSays('owner-ends-ghost-run', { v: 1, type: 'bypass', target: 'ghost-run', proposalId: runId, note: 'rehearsal: the owner ends the ghost run early', at: new Date().toISOString() }, `ended ghost run ${runId} early`);
    }, { sends: true });
    await step('ghost-end', async () => {
      drill('rehearsal: the ghost run is over and the comparison is made');
      const report = await round('ghost-end');
      return report.notes.filter((n) => n.startsWith('heir:'));
    });
  }

  // ---------- 15. the owner orders exit-only: the final full exit, and the last books ----------
  await step('owner-orders-exit', async () => {
    await ownerSays('owner-orders-exit', { v: 1, type: 'approval', what: 'exit-only', note: 'rehearsal over: everything comes out', at: new Date().toISOString() }, 'ordered exit-only');
  }, { sends: true });
  await step('final-exit', async () => {
    drill('rehearsal: the final exit on the owner\'s order');
    agent.state.lastHourlyAt = undefined;
    await round('final-exit');
  });
} finally {
  await agent.stop();
  wired.close();
  // ---------- what it cost ----------
  const now = await balances();
  console.log('\nREHEARSAL SUMMARY');
  console.log(`  topics: calls ${topics.calls}, books ${topics.books}, governance ${topics.approvals}; market contract ${marketId}`);
  let spent = 0n;
  for (const role of Object.keys(now) as (keyof typeof signers)[]) {
    const start = BigInt(journal.startBalances[role]!);
    spent += start - now[role];
    console.log(`  ${role.padEnd(8)} ${ids[role]}  started ${hbar(start)}  now ${hbar(now[role])}  change ${(Number(now[role] - start) / 1e8).toFixed(4)} HBAR`);
  }
  console.log(`  spent in all: ${hbar(spent)}; model calls: ${journal.modelCalls}`);
  console.log(`  steps done: ${Object.keys(journal.done).join(', ')}`);
  console.log(`  every transaction and round is in ${journalFile}`);
  closeAll();
}
process.exit(0);
