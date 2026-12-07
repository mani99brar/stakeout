// The rehearsal of an addition to an open pool position, on Hedera testnet. It drives the whole agent (src/app)
// with real transactions, real topics and the real model through one story: the model's first entry into the
// USDC/HBAR pool under a small leash; the agent's request for more room, let through at once by the owner; a
// round in which the model is asked again, and where it says RE-ENTER the money goes into the same position;
// the checks of what the chain, the calls topic and the books now hold; then the owner's exit-only order and
// the final exit. It refuses to run on any network but testnet.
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
// The model's word is never forced. Where it does not say RE-ENTER, at the first entry or at the addition, the
// story prints what was said and stops. Like the other stories it keeps a journal (<data>/top-up-journal.json)
// and skips finished steps when run again: --clear <step> runs a step again (for an entry: a new round, the
// model asked anew), --done <step> marks one done by hand. A step that sends and did not finish is left for a
// person to look at.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Agent, describe, type RoundReport } from '../src/app/agent.js';
import { stagedDrill } from '../src/app/staged.js';
import { wire } from '../src/app/wire.js';
import { NETWORKS, longZero } from '../src/config.js';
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
import { SaucerV2Adapter, type PoolActionReceipt, type PoolPosition } from '../src/venues/index.js';

if (process.env.STAKEOUT_NETWORK !== 'testnet') throw new Error('the rehearsal signs transactions and runs on testnet only: set STAKEOUT_NETWORK=testnet');
for (const name of ['STAKEOUT_TOPIC_CALLS', 'STAKEOUT_TOPIC_BOOKS', 'STAKEOUT_TOPIC_GOVERNANCE']) {
  if (process.env[name]) {
    throw new Error(`${name} is set: this story makes and uses topics of its own, and the agent would take the named ones instead. Unset it. Nothing was read or sent.`);
  }
}
const planOnly = process.argv.includes('--plan');
// This story has no dry run: a flag it does not know (--dry-run among them) stops it before any key is read.
{
  const known = new Set(['--plan', '--clear', '--done']);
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

const HBAR = 100_000_000n;
const BUDGET_TINYBAR = 18n * HBAR; // spent here counts HBAR placed in a venue as well as fees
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
// Both entries are made from test USDC: a new data folder's book holds no HBAR of its own to give.
const USDC_NEEDED = 4_500_000n; // 4.5 test USDC: the two entries' $4 and a margin
// Measured on testnet on 4 Dec 2026: an allowance costs about 1.02 HBAR there, a pool call 1.3 to 1.7, and the
// venue's fee about 1.03 HBAR on a mint and on an addition alike.
const EXPECTED: [string, 'agent' | 'owner', number][] = [
  ['three topics of this story\'s own', 'agent', 0.7],
  ['about 30 log messages and paid record queries', 'agent', 0.5],
  ['the first entry, on the model\'s word (allowances, a swap and a new position with the venue\'s fee)', 'agent', 6.0],
  ['the addition, on the model\'s word (allowances, a swap and the addition with the venue\'s fee)', 'agent', 6.0],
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
];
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
const hbar = (t: bigint): string => `${(Number(t) / 1e8).toFixed(4)} HBAR`;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const say = (line: string): void => console.log(`${new Date().toISOString()} ${line}`);
/** One spelling of a transaction id, whichever of the two forms it came in. */
const sameTx = (id: string): string => id.replace('@', '-').replace(/\.(\d+)$/, '-$1');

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
// Reads only: the story's own look at the agent's positions, through the same adapter code the agent runs.
const reader = await SaucerV2Adapter.open({ chain: parts.chain, poolId: cfg.saucer.pool, venueId: poolVenue });
const ownOpen = async (): Promise<PoolPosition[]> => (await reader.readPositions(agentId)).filter((p) => p.open);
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
const reEnterOf = (report: RoundReport, seq: number): boolean =>
  report.said.some((m) => m.type === 'call' && m.call.seq === seq && m.call.word === 'RE-ENTER' && m.call.venueId === poolVenue && m.call.decidedBy.by === 'model');

interface FirstEntry {
  entered: boolean;
  said: string[];
  serial?: number;
  tickLower?: number;
  tickUpper?: number;
  liquidity?: string;
}
interface Addition {
  added: boolean;
  said: string[];
  notes: string[];
  callSeq?: number;
  txId?: string;
  consensusAt?: string;
  url?: string;
  steps?: { txId: string; feeTinybar: string }[];
  networkFee?: string;
  venueFee?: string;
  serial?: number;
  liquidityAfter?: string;
  swaps?: number;
}

/** Ends the story here, saying why and how to go on; nothing more is sent. */
function stopHere(lines: string[]): void {
  console.log('');
  for (const line of lines) console.log(`STOPPED: ${line}`);
  process.exitCode = 1;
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
  const entry = await step('first-entry', async (): Promise<FirstEntry> => {
    drill('rehearsal: the USDC/HBAR pool graded B; nothing unusual');
    agent.state.lastModelPrint = undefined; // the model is asked this round; what it says is its own
    const report = await round('first-entry');
    const open = await ownOpen();
    const said = saidAbout(report);
    if (open.length !== 1) return { entered: false, said: [...said, `${open.length} open positions of the agent's own in the pool after the round`] };
    const { tokenSerial, tickLower, tickUpper, liquidity } = open[0]!.range;
    say(`the first entry opened position NFT #${tokenSerial}, ticks ${tickLower}..${tickUpper}, liquidity ${liquidity}`);
    return { entered: true, said, serial: tokenSerial, tickLower, tickUpper, liquidity: liquidity.toString() };
  }, { sends: true });
  if (!entry.entered) {
    stopHere([
      'the first entry put no single position into the pool, so there is nothing to add to.',
      ...(entry.said.length ? entry.said.map((s) => `said ${s}`) : ['the agent said nothing about the pool this round.']),
      'The model\'s word is not forced. Run again with --clear first-entry to ask it in a new round.',
    ]);
    return;
  }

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

  // ---------- 4. a round with the model asked again: an addition, where it says RE-ENTER ----------
  const addition = await step('add', async (): Promise<Addition> => {
    const leash = (await governance()).leash?.leash;
    if (!leash || leash.maxTotalUsd < WISH.maxTotalUsd || leash.maxUsdByGrade.B < WISH.maxUsdByGrade.B || leash.maxMovingUsd < WISH.maxMovingUsd) {
      throw new Error(`the leash in force is not the longer one yet ($${leash?.maxTotalUsd ?? 0} in all); the request may still be on its way to the mirror node. Nothing was sent: run again in a minute.`);
    }
    drill('rehearsal: the leash has room beside the open position; nothing unusual');
    agent.state.lastModelPrint = undefined; // the model is asked this round; what it says is its own
    const report = await round('add');
    const said = saidAbout(report);
    const enter = report.moved.find((r) => r.venueId === poolVenue && r.action === 'enter') as PoolActionReceipt | undefined;
    if (!enter || !reEnterOf(report, enter.callSeq)) return { added: false, said, notes: report.notes };
    const swaps = report.moved.filter((r) => r.venueId === poolVenue && r.action === 'swap' && r.callSeq === enter.callSeq).length;
    say(`the addition went out under call #${enter.callSeq}: ${enter.url}`);
    return {
      added: true,
      said,
      notes: report.notes,
      callSeq: enter.callSeq,
      txId: enter.txId,
      consensusAt: enter.consensusAt,
      url: enter.url,
      steps: (enter.steps ?? []).map((s) => ({ txId: s.txId, feeTinybar: s.feeTinybar.toString() })),
      networkFee: enter.networkFee.amount.toString(),
      ...(enter.venueFee ? { venueFee: enter.venueFee.amount.toString() } : {}),
      ...(enter.position ? { serial: enter.position.tokenSerial, liquidityAfter: enter.position.liquidity.toString() } : {}),
      swaps,
    };
  }, { sends: true });
  if (!addition.added) {
    if (!journal.done.checks) {
      stopHere([
        'the round added nothing to the open position.',
        ...(addition.said.length ? addition.said.map((s) => `said ${s}`) : ['the agent said nothing about the pool this round.']),
        ...addition.notes.slice(0, 8).map((n) => `note ${n.slice(0, 300)}`),
        `The model's word is not forced. The position NFT #${entry.serial} stays open.`,
        'Run again with --clear add to ask the model in a new round, or with --done checks to go on to the exit-only order without an addition.',
      ]);
      return;
    }
    say('nothing was added, and the checks were marked done by hand: going on to the exit-only order');
  }

  // ---------- 5. the books published after the addition ----------
  await step('books', async () => {
    drill('rehearsal: the books are published');
    agent.state.lastHourlyAt = undefined;
    await round('books');
  });

  // ---------- 6. the checks ----------
  await step('checks', async () => {
    const failed: string[] = [];
    const check = (ok: boolean, what: string): void => {
      console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`);
      if (!ok) failed.push(what);
    };
    const serial = entry.serial!;
    const firstLiquidity = BigInt(entry.liquidity!);

    // The position, as the position manager records it.
    const open = await ownOpen();
    check(open.length === 1, `one position NFT of the agent's own is open in the pool (${open.map((p) => `#${p.range.tokenSerial}`).join(', ') || 'none'})`);
    const now = open.find((p) => p.range.tokenSerial === serial);
    check(now !== undefined, `it is NFT #${serial}, the one the first entry opened`);
    check(now?.range.tickLower === entry.tickLower && now?.range.tickUpper === entry.tickUpper, `in the first entry's range, ticks ${entry.tickLower}..${entry.tickUpper}`);
    check(now !== undefined && now.range.liquidity > firstLiquidity, `its liquidity rose from ${firstLiquidity} to ${now?.range.liquidity ?? 'nothing'}`);
    check(addition.serial === serial, `the addition's receipt names NFT #${addition.serial ?? 'none'}`);
    check(addition.liquidityAfter !== undefined && now?.range.liquidity === BigInt(addition.liquidityAfter), `it holds the ${addition.liquidityAfter ?? '?'} the addition's receipt says it holds after`);

    // The calls topic: the model's RE-ENTER and the receipts under it.
    const calls = (await log.read('calls')).filter((e) => e.payer === agentId);
    const call = calls.find((e) => e.msg.type === 'call' && e.msg.call.seq === addition.callSeq);
    check(
      call?.msg.type === 'call' && call.msg.call.word === 'RE-ENTER' && call.msg.call.venueId === poolVenue && call.msg.call.decidedBy.by === 'model',
      `call #${addition.callSeq} on the calls topic is the model's RE-ENTER for the pool${call ? `: ${call.ref.url}` : ''}`,
    );
    const under = calls.flatMap((e) => (e.msg.type === 'receipt' && e.msg.callSeq === addition.callSeq ? [e.msg] : []));
    const entersUnder = under.filter((r) => r.action === 'enter');
    check(entersUnder.length === 1 && sameTx(entersUnder[0]!.txId) === sameTx(addition.txId!), `one enter receipt under call #${addition.callSeq}, the addition's ${addition.txId}`);
    check(under.every((r) => r.action === 'enter' || r.action === 'swap') && under.filter((r) => r.action === 'swap').length <= 1, `beside it, at most one swap receipt under that call (${under.map((r) => r.action).join(', ')})`);
    const enters = calls.filter((e) => e.msg.type === 'receipt' && e.msg.action === 'enter' && e.msg.venueId === poolVenue);
    check(enters.length === 2, `two enter receipts for the pool on the calls topic, the first entry's and the addition's (${enters.length})`);

    // The books: the addition's fee lines, and a books message published after it.
    const lines = parts.books!.all();
    const ids = new Set([addition.txId!, ...(addition.steps ?? []).map((s) => s.txId)].map(sameTx));
    const venueFees = lines.filter((l) => l.source === 'venue-fee' && l.txId !== undefined && sameTx(l.txId) === sameTx(addition.txId!));
    check(venueFees.length === 1 && addition.venueFee !== undefined && venueFees[0]!.amount === BigInt(addition.venueFee), `the books carry the venue's fee for the addition (${addition.venueFee ?? '?'} tinybar)`);
    const networkFees = lines.filter((l) => l.source === 'network-fee' && l.txId !== undefined && ids.has(sameTx(l.txId)));
    const booked = networkFees.reduce((sum, l) => sum + l.amount, 0n);
    check(networkFees.length > 0 && booked === BigInt(addition.networkFee ?? -1), `the books carry the addition's network fees, ${booked} of the ${addition.networkFee ?? '?'} tinybar its receipt states`);
    const books = (await log.read('books')).filter((e) => e.payer === agentId && e.msg.type === 'books' && Date.parse(e.ref.consensusAt) > Date.parse(addition.consensusAt!));
    check(books.length > 0, `the agent published its books on the books topic after the addition${books.length ? `: ${books.at(-1)!.ref.url}` : ''} (the topic carries the books' hash and totals; the lines are the ones checked above)`);

    // The account: no wrapped HBAR, no allowance left, and the HBAR kept for fees.
    check((await tokenOf(agentId, cfg.tokens.whbar)) === 0n, 'the agent holds no wrapped HBAR');
    for (const [token, tokenId] of [['USDC', cfg.tokens.usdc], ['wrapped HBAR', cfg.tokens.whbar]] as const) {
      for (const [name, spender] of [['the position manager', cfg.saucer.positionManager], ['the swap router', cfg.saucer.swapRouter]] as const) {
        const raw = await parts.chain.call({ to: longZero(tokenId), data: erc20Abi.encodeFunctionData('allowance', [signers.agent.evmAddress, longZero(spender)]) });
        const left = BigInt(erc20Abi.decodeFunctionResult('allowance', raw)[0]);
        check(left === 0n, `no ${token} allowance to ${name} is left (${left})`);
      }
    }
    const held = await balanceOf(agentId);
    check(held >= parts.tune.feeReserveTinybar, `the agent holds ${hbar(held)}, at least the ${hbar(parts.tune.feeReserveTinybar)} kept for fees`);

    if (failed.length > 0) {
      throw new Error(`${failed.length} check(s) failed; stopping before the exit-only order so the state can be looked at. Run again with --done checks to go on to it.`);
    }
    return { at: new Date().toISOString(), serial, liquidityBefore: firstLiquidity.toString(), liquidityAfter: now!.range.liquidity.toString() };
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
  say(`done: ${hbar(await spentSoFar())} spent, ${journal.modelCalls} model calls; the addition ${addition.url ?? 'was not made'}; the journal is ${journalFile}`);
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
