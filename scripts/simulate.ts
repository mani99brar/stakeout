// Replays a past period of real Hedera mainnet data through Stakeout's own code, round by round, and lays
// the agent's book beside holding and the plain rules. Reads only sim/; nothing is signed on any network,
// no key is loaded, and nothing reaches a public topic: the log is a stand-in in memory.
//   npx tsx scripts/simulate.ts --from 2026-11-26 --to 2026-12-03 --model replay|record|off [--max-model-usd 25]
// Every output row carries the label "simulation <from> to <to>".
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execSync } from 'node:child_process';
import { featuresFromEnv, LIMITS, NETWORKS } from '../src/config.js';
import { Agent, type RoundReport } from '../src/app/agent.js';
import { answersFile, type AnswerRecord } from '../src/app/answers.js';
import type { Parts, Tuning } from '../src/app/parts.js';
import { readPolicy, tuningFromEnv } from '../src/app/wire.js';
import type { Runner } from '../src/brain/runner.js';
import { settingsFromEnv } from '../src/brain/settings.js';
import { BRAINS_DIR } from '../src/heir/active.js';
import { Books } from '../src/log/books.js';
import { DEFAULT_CHALLENGE_PERIOD_MS } from '../src/log/governance.js';
import { HcsLog } from '../src/log/hcs-log.js';
import { Mirror } from '../src/log/mirror.js';
import { firstLeash } from '../src/log/samples.js';
import { teamWallets } from '../src/log/team-wallets.js';
import { makeReaders } from '../src/profile/profile.js';
import { bookValueUsd, ghostLine, holdLine, positionAmounts, twinLine, type Book, type PoolPlacement, type SeriesPoint, type TokenTable } from '../src/score/index.js';
import { rangeAroundTick } from '../src/venues/v3-math.js';
import type { Call } from '../src/types.js';
import { Http } from '../src/watch/http.js';
import { FakeHedera } from '../test/log/fake-hedera.js';
import { FakeWorld } from '../test/venues/fakes.js';
import { AnswerBook, modelCostUsd, shownOf, type ModelMode } from './sim/answers.js';
import { writeChart } from './sim/chart.js';
import { History, POOLS, USDT0 } from './sim/history.js';
import { creditFees, PoolBalances, type StandInPool, type StandInPosition } from './sim/stand-in.js';

const arg = (name: string): string | undefined => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const from = arg('--from') ?? '2026-11-26';
const to = arg('--to') ?? '2026-12-03';
const mode = (arg('--model') ?? 'replay') as ModelMode;
if (!['record', 'replay', 'off'].includes(mode)) throw new Error('--model must be record, replay or off');
const maxModelUsd = Number(arg('--max-model-usd') ?? 25);
const maxRounds = arg('--rounds') ? Number(arg('--rounds')) : Infinity; // a short smoke run; its label says so
const FROM = Date.parse(`${from}T00:00:00Z`) / 1000;
const TO = Date.parse(`${to}T00:00:00Z`) / 1000;
const STEP = 300;
const HOUR = 3600;

const cfg = NETWORKS.mainnet;
const { usdc, whbar } = cfg.tokens;
const HBAR_TINY = 100_000_000n;
const tokens: TokenTable = { [usdc]: { decimals: 6 }, [whbar]: { decimals: 8 }, [USDT0]: { decimals: 6 } };
const venueOf = (pool: string): string => `hedera:saucerswap-v2:${pool}`;
const POOL_META: Record<string, { address: string; token0: string; token1: string; fee: number; spacing: number }> = {
  [cfg.saucer.pool]: { address: '0xc5b707348da504e9be1bd4e21525459830e7b11d', token0: usdc, token1: whbar, fee: 1500, spacing: 30 },
  [cfg.saucer.stablePool!]: { address: '0x017ee56b8a9098f5a9bde20075deb0c5a6906ef1', token0: usdc, token1: USDT0, fee: 500, spacing: 10 },
};

const history = new History(join('sim', 'history', `${from}_${to}`));
const answers = new AnswerBook(join('sim', 'answers.jsonl'), mode);
const label = `simulation ${from} to ${to}${mode === 'off' ? ' (model off: plain rules only)' : ''}${Number.isFinite(maxRounds) ? ` (smoke run: first ${maxRounds} rounds only)` : ''}`;
const outDir = join('sim', 'out', `${from}_${to}${mode === 'off' ? '_model-off' : ''}${Number.isFinite(maxRounds) ? '_smoke' : ''}`);

// ----- the clock every stand-in shares -----
let clockMs = FROM * 1000;
// shortcut: some adapters stamp positions with new Date() (src/venues/saucer-v2-adapter.ts, pool.ts, token-holding-adapter.ts)
// rather than the agent's clock, so every Date in this process reads the simulated clock; upgrade by passing parts.now to them.
const RealDate = Date;
class SimDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(clockMs);
    else super(...(args as [string]));
  }
  static override now(): number {
    return clockMs;
  }
}
globalThis.Date = SimDate as DateConstructor;
const now = (): Date => new Date(clockMs);

// ----- the chain: a stand-in that follows the pools' recorded prices and balances -----
const world = new FakeWorld('mainnet');
world.addToken(USDT0, 'USDT0', 6);
const poolBalances = new PoolBalances(world);
const standInPool = (pool: string): StandInPool => ({ id: pool, ...POOL_META[pool]! });
for (const pool of POOLS) {
  const m = POOL_META[pool]!;
  const s = history.poolAt(pool, FROM);
  world.addPool({ id: pool, address: m.address, token0: m.token0, token1: m.token1, fee: m.fee, spacing: m.spacing, tick: s.tick, liquidity: s.liquidity }, [0n, 0n]);
  poolBalances.follow(standInPool(pool), history.poolBalancesAt(pool, FROM, [m.token0, m.token1]));
}
const FEE_HBAR = 30n; // HBAR for network fees, beside the $500
const account = world.addAccount('0.0.5001', '0x' + 'a1'.repeat(20), FEE_HBAR * HBAR_TINY);
world.give(account, usdc, 500_000_000n);
// Network fees measured on testnet, per transaction, by what the call does.
const CALL_FEES: [string, bigint][] = [
  ['88316456', 250_000_000n], // mint: an entry with its two allowances comes to about 3.5 HBAR
  ['219f5d17', 250_000_000n], // increaseLiquidity
  ['0c49ccbe', 165_000_000n], // decreaseLiquidity: leaving, 1.6 to 1.7 HBAR
  ['fc6f7865', 150_000_000n], // collect alone: about 1.5 HBAR
  ['c04b8d59', 33_000_000n], // a swap: 0.33 HBAR
];
world.fees = { call: 33_000_000n, approve: 50_000_000n, associate: 50_000_000n };
const execute = world.execute.bind(world);
world.execute = (acct, req) => {
  world.fees.call = CALL_FEES.find(([sel]) => req.data.toLowerCase().includes(sel))?.[1] ?? 33_000_000n;
  return execute(acct, req);
};
// Pool fee and price impact: 30 basis points per sale or swap, charged once, in place of the stand-in's own pool fee.
const SALE_BPS = BigInt(LIMITS.twinSaleCostBps);
(world as unknown as { swapOut: (pool: { sqrtPriceX96: bigint }, zeroForOne: boolean, amountIn: bigint) => bigint }).swapOut = (pool, zeroForOne, amountIn) => {
  const afterCost = (amountIn * (10_000n - SALE_BPS)) / 10_000n;
  const priceX192 = pool.sqrtPriceX96 * pool.sqrtPriceX96;
  return zeroForOne ? (afterCost * priceX192) >> 192n : (afterCost << 192n) / priceX192;
};

function followHistory(t: number): void {
  for (const pool of POOLS) {
    const s = history.poolAt(pool, t);
    const p = world.poolOf(pool);
    p.sqrtPriceX96 = s.sqrtPriceX96;
    p.liquidity = s.liquidity;
    const m = POOL_META[pool]!;
    poolBalances.follow(standInPool(pool), history.poolBalancesAt(pool, t, [m.token0, m.token1]));
  }
  world.rate = history.rateAt(t);
  world.nowSeconds = t;
}

// ----- the public log: a stand-in in memory -----
const OWNER = '0.0.1001';
const ARBITRATOR = '0.0.1002';
const TOPICS = { calls: '0.0.9001', books: '0.0.9002', approvals: '0.0.9003' };
const hedera = new FakeHedera();
hedera.createTopic(TOPICS.calls, account.id);
hedera.createTopic(TOPICS.books, account.id);
hedera.createTopic(TOPICS.approvals);
const hederaMs = (): number => Number(BigInt(hedera.now.replace('.', '')) / 1_000_000n);
hedera.advance(clockMs - hederaMs());
const logMirror = new Mirror(cfg.mirror, { fetch: hedera.fetch });
const logFor = (payer: string): HcsLog => new HcsLog({ network: 'mainnet', topics: TOPICS, mirror: logMirror, submitter: hedera.submitter(payer) });
const log = logFor(account.id);
const ownerLog = logFor(OWNER);

// ----- the readers: history at the clock -----
const http = new Http({ fetch: history.fetchAt(() => clockMs), now: () => clockMs, sleep: async () => {}, cacheDir: null });
const readers = makeReaders('mainnet', { http, now: () => clockMs });

// ----- the agent -----
const work = mkdtempSync(join(tmpdir(), 'stakeout-sim-'));
const brainsDir = join(work, 'brains');
cpSync(BRAINS_DIR, brainsDir, { recursive: true });
// The policy, the waits and the money thresholds come from the same place the live wiring takes them for mainnet
// (src/app/wire.ts), read with an empty environment: a replay of mainnet runs on mainnet's own numbers.
const policy = readPolicy({});
const tune: Tuning = tuningFromEnv('mainnet', {});
// A replay of past dates never looks anything up: a lookup would read today's web, not the day being replayed.
// Both modes read the same settings from the environment and differ only in the login, which is not part of a
// question. A recorded answer is found again by the arguments of its call, and those name the model, so the
// replay must ask on the same models the recording did.
const fromEnv = settingsFromEnv({ ...process.env, STAKEOUT_LOOKUPS: 'none' });
const settings = mode === 'record' ? fromEnv : { ...fromEnv, login: 'own-login' as const };
// What the model is shown, call by call: the records each prompt carries, read back from the prompt itself.
// With the model off the prompt is still written and handed over, so a free run shows the same input.
const shownLines: string[] = [];
function showing(runner: Runner): Runner {
  return async (req) => {
    const shown = shownOf(req.stdin);
    if (shown) shownLines.push(JSON.stringify({ label, at: now().toISOString(), check: shown.check, records: shown.records }));
    return runner(req);
  };
}

const parts: Parts = {
  network: 'mainnet',
  dryRun: false,
  features: featuresFromEnv('mainnet', {}), // mainnet's default: market, heir, shop and leash requests off
  dataDir: join(work, 'data'),
  agentAccount: account.id,
  roles: { owner: OWNER, arbitrator: ARBITRATOR, agent: account.id },
  challengePeriodMs: DEFAULT_CHALLENGE_PERIOD_MS,
  policy,
  chain: world,
  sender: world.sender(account),
  log,
  draftLeash: null,
  readers,
  http,
  brain: { settings, runner: showing(answers.runner()), parentEnv: mode === 'record' ? (process.env as Record<string, string>) : {} },
  brainsDir,
  market: null,
  books: new Books({ file: join(work, 'data', 'books.jsonl'), team: teamWallets({ list: [] }) }),
  feeMirror: logMirror,
  logTxIds: [],
  drillFile: null,
  tune,
  heirAsk: async () => {
    throw new Error('the heir is off in the simulation');
  },
  now,
  say: () => {},
};

function setClock(t: number): void {
  clockMs = t * 1000;
  const behind = clockMs - hederaMs();
  if (behind > 0) hedera.advance(behind);
  followHistory(t);
}

// The owner puts the policy and the starting leash (docs/runbook.md, step 5) on the stand-in log.
setClock(FROM);
await ownerLog.publish({ v: 1, type: 'policy', hash: policy.hash, at: now().toISOString() });
await ownerLog.publish({ v: 1, type: 'leash', leash: firstLeash('mainnet') });

// ----- the agent's book, as the stand-in chain holds it -----
function placementOf(p: StandInPosition): PoolPlacement {
  const pool = world.poolOf(p.pool);
  return { kind: 'pool', venueId: venueOf(p.pool), token0: pool.token0, token1: pool.token1, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity, fees0: p.owed[0], fees1: p.owed[1] };
}

function agentBook(): Book {
  const placements = world.positionsOf(account.evm).map(placementOf);
  const idle = [
    { token: usdc, amount: world.tokenOf(usdc, account.evm) },
    { token: USDT0, amount: world.tokenOf(USDT0, account.evm) },
    { token: whbar, amount: world.tokenOf(whbar, account.evm) + world.hbarOf(account.evm) },
  ].filter((a) => a.amount > 0n);
  return { placements, idle };
}

function seriesPoint(t: number): SeriesPoint {
  const priceUsd: Record<string, number> = {};
  for (const id of [usdc, whbar, USDT0]) {
    const p = history.priceAt(id, t);
    if (p === undefined) throw new Error(`no pinned price for ${id} at ${new Date(t * 1000).toISOString()}`);
    priceUsd[id] = p;
  }
  const pools: SeriesPoint['pools'] = {};
  for (const pool of POOLS) {
    const s = history.poolAt(pool, t);
    const fg = history.feeGrowthAt(pool, t);
    // The recorded pool never held the agent's money: agentLiquidity 0 makes accrueFees dilute each placement's share.
    pools[venueOf(pool)] = { sqrtPriceX96: s.sqrtPriceX96, tick: s.tick, liquidity: s.liquidity, agentLiquidity: 0n, ...(fg ? { feeGrowthGlobal0X128: fg[0], feeGrowthGlobal1X128: fg[1] } : {}) };
  }
  return { at: new Date(t * 1000).toISOString(), priceUsd, pools };
}

// ----- the run -----
const reports: RoundReport[] = [];
const series: SeriesPoint[] = [];
const agentRows: { at: string; valueUsd: number; feesUsd: number; networkFeesUsd: number; modelUsd: number }[] = [];
let startBook: Book | null = null;
let startNote = '';
let earnedBook: Book = { placements: [], idle: [] }; // fees the agent's positions earned by the pool's counters
let prevPoint: SeriesPoint | null = null;
let modelUsd = 0;
let networkFeesUsd = 0;
let stoppedAt: string | null = null;
let stopWhy = '';
const t0 = performance.now();

const agent = new Agent(parts);
for (let t = FROM; t < TO && reports.length < maxRounds; t += STEP) {
  setClock(t);
  const point = (t - FROM) % HOUR === 0 ? seriesPoint(t) : null;
  if (point && prevPoint) {
    // The fees the agent's positions earned over the hour from other people's trades, by the pool's recorded
    // counters, wait in the positions on the stand-in chain as they would on mainnet: the agent reads them as
    // unclaimed, counts them in a position's value, and can collect them.
    const earned = creditFees(world.positionsOf(account.evm), placementOf, prevPoint, point);
    earnedBook = { placements: [], idle: [...earnedBook.idle, ...earned] };
  }
  const before = readAnswerRecords().length;
  const report = await agent.round();
  reports.push(report);
  modelUsd += modelCostUsd(readAnswerRecords().slice(before));
  if (answers.missing) {
    stoppedAt = now().toISOString();
    stopWhy = `no recorded model answer for a question at ${stoppedAt}: record it first (--model record)`;
    break;
  }
  for (const m of report.moved) networkFeesUsd += (Number(m.networkFee.amount) / 1e8) * (history.rateAt(t).cent_equivalent / history.rateAt(t).hbar_equivalent / 100);
  if (startBook === null) {
    startBook = agentBook();
    // The first round placed nothing: the allocator's targets for that round, placed at the period's first
    // prices over the default range, stand for the starting book of all three lines.
    startNote = 'the agent\'s book after its first round';
    if (startBook.placements.length === 0 && report.allocation) {
      startBook = targetBook(report.allocation.targets, t);
      startNote = 'the first round placed nothing: the allocator\'s targets for that round, placed at the first prices over the default range';
    }
  }
  if (point) {
    // The book holds the fees: those still owed in the positions, and those collected in the account.
    // `feesUsd` is what was earned, collected or not, at this hour's prices.
    const book = agentBook();
    series.push(point);
    const feesUsd = bookValueUsd(earnedBook, point, tokens);
    agentRows.push({ at: point.at, valueUsd: bookValueUsd(book, point, tokens) - modelUsd, feesUsd, networkFeesUsd, modelUsd });
    prevPoint = point;
    if ((t - FROM) % (24 * HOUR) === 0) console.log(`${point.at}: agent $${agentRows[agentRows.length - 1]!.valueUsd.toFixed(2)}, ${reports.length} rounds, ${Math.round((performance.now() - t0) / 1000)} s`);
  }
  if (modelUsd > maxModelUsd) {
    stoppedAt = now().toISOString();
    stopWhy = `the model budget of $${maxModelUsd} was reached at ${stoppedAt}`;
    break;
  }
}

function targetBook(targets: { venueId: string; targetUsd: number }[], t: number): Book {
  const point = seriesPoint(t - (t % HOUR));
  const placements: Book['placements'] = [];
  let spentUsd = 0;
  for (const target of targets) {
    const pool = POOLS.find((p) => venueOf(p) === target.venueId);
    if (!pool || target.targetUsd <= 0) continue;
    const m = POOL_META[pool]!;
    const s = history.poolAt(pool, t);
    const range = rangeAroundTick(s.tick, m.spacing, LIMITS.rangePct, true);
    // Liquidity scales linearly with value: price one unit, then size it to the target.
    const unit = 10n ** 18n;
    const a = positionAmounts(s.sqrtPriceX96, range.tickLower, range.tickUpper, unit);
    const unitUsd = bookValueUsd({ placements: [], idle: [{ token: m.token0, amount: a.amount0 }, { token: m.token1, amount: a.amount1 }] }, point, tokens);
    const liquidity = (unit * BigInt(Math.round(target.targetUsd * 1e6))) / BigInt(Math.round(unitUsd * 1e6));
    placements.push({ kind: 'pool', venueId: target.venueId, token0: m.token0, token1: m.token1, ...range, liquidity, fees0: 0n, fees1: 0n });
    spentUsd += target.targetUsd;
  }
  const cash = BigInt(Math.round((500 - spentUsd) * 1e6));
  return { placements, idle: [{ token: usdc, amount: cash > 0n ? cash : 0n }, { token: whbar, amount: world.hbarOf(account.evm) }] };
}

function readAnswerRecords(): (AnswerRecord & { costUsd?: number })[] {
  const file = answersFile(parts.dataDir, 'mainnet');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// ----- the lines -----
if (!startBook || series.length < 2) throw new Error('too few rounds ran to draw any line');
const hold = holdLine(startBook, series, tokens);
const ghost = ghostLine(startBook, series, tokens);
const hbarAtStart = series[0]!.priceUsd[whbar]!;
const rules = twinLine(startBook, series, tokens, { lossStopPct: firstLeash('mainnet').lossStopPct, network: 'mainnet', dollarTokens: [USDT0], saleCostBps: LIMITS.twinSaleCostBps, moveCostUsd: 1.65 * hbarAtStart });

// ----- the files -----
mkdirSync(outDir, { recursive: true });
const csv = (rows: (string | number | boolean | null | undefined)[][]): string =>
  rows.map((r) => r.map((v) => (v === null || v === undefined ? '' : typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(6)) : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))).join(',')).join('\n') + '\n';
const write = (name: string, text: string): void => writeFileSync(join(outDir, name), text);

write('lines.csv', csv([
  ['label', 'at', 'agent_usd', 'hold_usd', 'rules_usd', 'ghost_usd', 'agent_fees_usd', 'agent_network_fees_usd', 'agent_model_usd', 'hbar_usd'],
  ...agentRows.map((a, i) => [label, a.at, a.valueUsd, hold.points[i]!.valueUsd, rules.points[i]!.valueUsd, ghost.points[i]!.valueUsd, a.feesUsd, a.networkFeesUsd, a.modelUsd, series[i]!.priceUsd[whbar]]),
]));

const gradeRows: (string | number)[][] = [];
for (const r of reports) {
  for (const p of r.profiles) {
    const x = p as typeof p & { rawGrade?: string; weighted?: number; held?: { what: string }[]; factors: { finding?: string }[] };
    const unread = x.factors.filter((f) => /not read|could not be read|unread/i.test(f.finding ?? '')).length;
    gradeRows.push([label, r.at, p.venue.id, p.grade, x.rawGrade ?? p.grade, x.weighted ?? '', p.scores.security, p.scores.price, p.scores.profit, p.scores.sentiment, (x.held ?? []).map((h) => h.what).join('; '), unread]);
  }
}
write('grades.csv', csv([['label', 'at', 'venue', 'grade_acted', 'grade_raw', 'weighted', 'security', 'price', 'profit', 'sentiment', 'held_inputs', 'unread_inputs'], ...gradeRows]));

const calls: Call[] = (await log.read('calls')).flatMap((e) => (e.msg.type === 'call' ? [e.msg.call] : []));
const records = readAnswerRecords();
write('decisions.csv', csv([
  ['label', 'at', 'round', 'venue', 'why_asked', 'word', 'fraction_bps', 'kind', 'decided_by', 'model', 'reason', 'input_hash', 'cost_usd'],
  ...calls.map((c) => {
    const rec = records.find((r) => r.at === c.at && r.venueId === c.venueId);
    const by = c.decidedBy as { by: string; rule?: string; model?: string };
    return [label, c.at, reports.findIndex((r) => r.at === c.at), c.venueId, rec?.asked ?? '', c.word, c.fractionBps ?? '', c.kind, by.by === 'rule' ? `rule:${by.rule}` : by.by, rec?.answeredBy || rec?.model || by.model || '', c.reason, (rec as { inputHash?: string } | undefined)?.inputHash ?? '', rec?.costUsd ?? 0];
  }),
]));

const moveRows: (string | number)[][] = [];
for (const r of reports) {
  for (const m of r.moved) {
    const t = Math.floor(Date.parse(m.consensusAt) / 1000);
    const point = seriesPoint(t - (t % STEP));
    const usd = (list: { token: string; amount: bigint }[]): number => list.reduce((s, a) => s + (Number(a.amount) / 10 ** (tokens[a.token === 'HBAR' ? whbar : a.token]?.decimals ?? 8)) * (point.priceUsd[a.token === 'HBAR' ? whbar : a.token] ?? 0), 0);
    moveRows.push([label, m.consensusAt, m.venueId, m.action, m.callSeq, m.received.map((x) => `${x.amount} ${x.token}`).join(' '), m.spent.map((x) => `${x.amount} ${x.token}`).join(' '), Number(m.networkFee.amount) / 1e8, (usd(m.spent) * LIMITS.twinSaleCostBps) / 10_000, usd(m.spent), usd(m.received)]);
  }
}
write('moves.csv', csv([['label', 'at', 'venue', 'action', 'call_round', 'tokens_in', 'tokens_out', 'network_fee_hbar', 'sale_cost_usd', 'value_before_usd', 'value_after_usd'], ...moveRows]));

// Each round's own notes, as the agent wrote them (why it asked, what it read and could not read, what it did),
// and the signals the watchers raised in it.
write('notes.jsonl', reports.map((r) => JSON.stringify({ label, at: r.at, notes: r.notes, signals: r.signals.map((x) => ({ id: x.id, at: x.at, watcher: x.watcher, severity: x.severity, summary: x.summary })) })).join('\n') + '\n');
// What the model was shown in each call, as the prompt carried it (written with the model off too).
write('shown.jsonl', shownLines.map((l) => l + '\n').join(''));

write('rules.csv', csv([
  ['label', 'at', 'venue', 'rule', 'value_usd'],
  ...rules.events.map((e) => [label, e.at, e.decision?.venueId ?? '', e.rule, rules.points.find((p) => p.at >= e.at)?.valueUsd ?? '']),
]));

const worstFall = (values: number[]): number => {
  let peak = -Infinity;
  let worst = 0;
  for (const v of values) {
    peak = Math.max(peak, v);
    worst = Math.min(worst, v / peak - 1);
  }
  return Math.round(worst * 10_000) / 100;
};
const fileHash = (f: string): string => createHash('sha256').update(readFileSync(f)).digest('hex');
const histDir = join('sim', 'history', `${from}_${to}`);
const commit = (() => {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
})();
const signalsPerWatcher: Record<string, number> = {};
for (const r of reports) for (const s of r.signals) signalsPerWatcher[s.watcher] = (signalsPerWatcher[s.watcher] ?? 0) + 1;
// Rounds in which a watcher could not read all it asked for (src/app/agent.ts notes each one).
const watcherFailures: Record<string, number> = {};
for (const r of reports) {
  for (const n of new Set(r.notes.flatMap((x) => /^watcher (\S+) could not read/.exec(x)?.[1] ?? []))) watcherFailures[n] = (watcherFailures[n] ?? 0) + 1;
}
const last = agentRows.length - 1;
const summary = {
  label,
  from: `${from}T00:00:00Z`,
  to: stoppedAt ?? `${to}T00:00:00Z`,
  stopped: stoppedAt ? stopWhy : null,
  step: `${STEP / 60} minutes per round, lines valued hourly`,
  rounds: reports.length,
  start_book: { usd: bookValueUsd(startBook, series[0]!, tokens), placements: startBook.placements.length, note: startNote },
  end: { agent_usd: agentRows[last]!.valueUsd, hold_usd: hold.points[last]!.valueUsd, rules_usd: rules.points[last]!.valueUsd, ghost_usd: ghost.points[last]!.valueUsd },
  worst_fall_pct: { agent: worstFall(agentRows.map((a) => a.valueUsd)), hold: worstFall(hold.points.map((p) => p.valueUsd)), rules: worstFall(rules.points.map((p) => p.valueUsd)), ghost: worstFall(ghost.points.map((p) => p.valueUsd)) },
  fees_known: { hold: hold.feesKnown, rules: rules.feesKnown, ghost: ghost.feesKnown },
  model: {
    mode,
    // Rounds where the agent asked; with the model off an unanswered check is asked again next round, so this is an upper bound there.
    rounds_asked: reports.filter((r) => r.notes.some((n) => n.startsWith('asking the model'))).length,
    asked_why: reports.flatMap((r) => r.notes.filter((n) => n.startsWith('asking the model')).map((n) => n.replace(/^asking the model \((.*)\)$/, '$1').replace(/[\d.]+/g, 'N'))).reduce<Record<string, number>>((m, w) => ({ ...m, [w]: (m[w] ?? 0) + 1 }), {}),
    cli_starts: reports.reduce((n, r) => n + r.modelCalls, 0),
    cost_usd: modelUsd,
    recorded: answers.recorded,
    replayed: answers.replayed,
    budget_usd: maxModelUsd,
  },
  moves: moveRows.length,
  network_fees_usd: networkFeesUsd,
  signals_per_watcher: signalsPerWatcher,
  rounds_a_watcher_could_not_read: watcherFailures,
  held_inputs: [...history.heldUsed].sort(),
  unread_inputs: [...history.refused.entries()].map(([shape, n]) => `${shape} (refused ${n} times: not pinned)`).sort(),
  input_file_hashes: Object.fromEntries(['held', 'held-extra', 'candles', 'slots', 'slot0', 'balances', 'tokens', 'rates', 'llama', 'watch'].map((n) => [`${n}.jsonl`, fileHash(join(histDir, `${n}.jsonl`))])),
  commit,
  version_hash: readFileSync(join(BRAINS_DIR, 'ACTIVE'), 'utf8').trim(),
};
write('summary.json', JSON.stringify(summary, null, 2) + '\n');
writeChart(outDir);
rmSync(work, { recursive: true, force: true });
console.log(`${label}: ${reports.length} rounds; ${JSON.stringify(summary.end)}; written to ${resolve(outDir)}`);
