// Runs the wash-volume simulation live on Hedera TESTNET while the agent watches, on the one deployed pool.
// First a quiet phase: the ordinary account makes a few trades at seeded times, as any small pool sees. Then the
// wash phase: a few accounts swap back and forth, each buy followed by a sale of exactly what it bought, so the
// volume grows far past the pool's liquidity while the price comes back after every pair. An optional ending
// (a liquidity pull or a dump) runs at its own time, counted from the start of the wash.
//
//   npx tsx sims/wash-volume/wash.ts [--dry-run] [settings]
//
// Every transaction is printed with its HashScan link, and everything done is logged to answer-key/run-<start>.jsonl.
// The dry run reads no key and sends nothing: it prints the schedule and the cost, and the quotes at today's
// prices once a pool is deployed.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Action, TokenAmount } from '../../src/types.js';
import { spotOut } from '../../src/rules/sale.js';
import { HederaSender, MirrorChain, SaucerV2Adapter } from '../../src/venues/index.js';
import {
  ANSWER_KEY_DIR, BUY_FEE_TINYBAR, DEFAULT_WASH_TRADERS, SALE_FEE_TINYBAR, buildSchedule, cfg, deployerKeyHex, duration, hbarText, parseArgs,
  readDeployments, signerFor, testnetOnly, traderKeyHex, type Step,
} from './lib.js';

testnetOnly();
const a = parseArgs({
  'dry-run': 'flag',
  quiet: 'value', // how long the quiet phase runs before the washing starts (default 60m)
  'quiet-trades': 'value', // ordinary trades in the quiet phase, at seeded times (default 4)
  'quiet-size-hbar': 'value', // HBAR in an ordinary trade, varied +/-50% (default 1)
  accounts: 'value', // wash accounts to use (default: every wash trader deployed)
  every: 'value', // time between two wash swaps (default 180s: ten buy-and-sell pairs in the default hour)
  'size-hbar': 'value', // HBAR in each wash buy (default 3)
  'buy-slack-pct': 'value', // where the venue's quoter cannot quote a buy: how far under the pool's price its minimum sits (default 2)
  duration: 'value', // how long the washing runs (default 60m)
  ending: 'value', // none | pull | dump (default none)
  'ending-after': 'value', // when the ending runs, from the start of the washing (default: when the washing stops)
  'dump-share': 'value', // dump: the share of the pool's token reserve the deployer sells (default 0.5)
  seed: 'value', // for the quiet trades' times, sides and sizes (default 1)
});
const dryRun = a['dry-run'] === true;
const text = (k: string, dflt: string): string => String(a[k] ?? dflt);
const quietMs = duration(text('quiet', '60m'));
const quietTrades = Number(text('quiet-trades', '4'));
const quietSize = Number(text('quiet-size-hbar', '1'));
const every = duration(text('every', '180s'));
const washFor = duration(text('duration', '60m'));
const sizeHbar = Number(text('size-hbar', '3'));
const buySlackPct = Number(text('buy-slack-pct', '2'));
const ending = text('ending', 'none');
const endingAfter = a['ending-after'] ? duration(String(a['ending-after'])) : washFor;
const dumpShare = Number(text('dump-share', '0.5'));
const seed = text('seed', '1');
if (!['none', 'pull', 'dump'].includes(ending)) throw new Error('--ending must be none, pull or dump');
if (!(every > 0 && washFor > 0)) throw new Error('--every and --duration must be above 0');
if (!(Number.isInteger(quietTrades) && quietTrades >= 0)) throw new Error('--quiet-trades must be a whole number, 0 or more');
if (!(quietSize > 0)) throw new Error('--quiet-size-hbar must be above 0');
if (!(sizeHbar > 0 && sizeHbar <= 100)) throw new Error('--size-hbar must be above 0 and at most 100');
if (!(buySlackPct > 0 && buySlackPct <= 50)) throw new Error('--buy-slack-pct must be above 0 and at most 50');
if (!(dumpShare > 0 && dumpShare <= 1)) throw new Error('--dump-share must be above 0 and at most 1');

const d = readDeployments();
const pool = d?.pool?.liquidity ? d.pool : undefined;
if (!dryRun && (!d || !pool)) throw new Error('no deployments.json with a pool that holds liquidity: run deploy.ts first. Nothing was read or sent.');
// With nothing deployed yet, the dry run shows the trader numbers deploy.ts makes by default.
const washAll = d ? d.traders.filter((t) => t.role === 'wash').map((t) => t.n) : Array.from({ length: DEFAULT_WASH_TRADERS }, (_, i) => i + 1);
const ordinary = d ? d.traders.find((t) => t.role === 'ordinary')?.n : DEFAULT_WASH_TRADERS + 1;
if (washAll.length === 0 || ordinary === undefined) throw new Error('deployments.json has no wash trader or no ordinary trader: run deploy.ts to the end');
const accounts = a.accounts ? Number(a.accounts) : washAll.length;
if (!(Number.isInteger(accounts) && accounts >= 1 && accounts <= washAll.length)) throw new Error(`--accounts must be 1 to ${washAll.length}, the wash traders deployed`);
const washNs = washAll.slice(0, accounts);

// ----- the schedule, all of it fixed before anything is sent -----
const { steps, washStartMs, washStopMs, endingAtMs, pairs } = buildSchedule({
  quietMs, quietTrades, quietSizeHbar: quietSize, ordinaryTrader: ordinary, washMs: washFor, everyMs: every, sizeHbar, washTraders: washNs,
  ending: ending as 'none' | 'pull' | 'dump', endingAfterMs: endingAfter, seed,
});
const min = (ms: number): string => `${(ms / 60_000).toFixed(ms % 60_000 === 0 ? 0 : 1)} min`;
const quietBuys = steps.filter((s) => s.role === 'ordinary' && s.what === 'buy');
const quietSales = steps.filter((s) => s.role === 'ordinary' && s.what === 'sell');
const washFees = BigInt(pairs) * (BUY_FEE_TINYBAR + SALE_FEE_TINYBAR);
const quietFees = BigInt(quietBuys.length) * BUY_FEE_TINYBAR + BigInt(quietSales.length) * SALE_FEE_TINYBAR;
const hbarUnits = (n: number): bigint => BigInt(Math.round(n * 1e8));
console.log('TESTNET SIMULATION: wash-volume run');
console.log(`  pool: ${pool ? pool.venue : '(none deployed yet)'}`);
console.log(`  quiet, +0 to +${min(washStartMs)}: ${quietTrades} ordinary trades of about ${quietSize} HBAR by trader ${ordinary}`);
console.log(`  wash, +${min(washStartMs)} to +${min(washStopMs)}: ${pairs} buy-and-sell pairs, one swap every ${every / 1000} s, ${sizeHbar} HBAR a buy, ${washNs.length} accounts taking turns`);
console.log(`  wash volume about ${(2 * pairs * sizeHbar).toFixed(0)} HBAR`);
console.log(`  ending: ${ending}${endingAtMs === undefined ? '' : ` at +${min(endingAtMs)} (${min(endingAfter)} into the washing)`}`);
console.log(`  cost: about ${hbarText(washFees + quietFees)} test HBAR in network fees (a buy about ${hbarText(BUY_FEE_TINYBAR)}, a sale about ${hbarText(SALE_FEE_TINYBAR)}), plus 0.30% of the volume in pool fees (paid to the pool's own liquidity)`);

const chain = new MirrorChain('testnet');
/**
 * What each account must hold for its share of the run: its network fees and the HBAR its biggest buy takes.
 * With a deployment, what it holds now beside it.
 */
async function checkBalances(): Promise<void> {
  for (const n of [...washNs, ordinary!]) {
    const mine = steps.filter((s) => s.trader === n);
    const fees = mine.reduce((sum, s) => sum + (s.what === 'buy' ? BUY_FEE_TINYBAR : SALE_FEE_TINYBAR), 0n);
    const need = fees + mine.reduce((m, s) => (s.what === 'buy' && hbarUnits(s.hbar!) > m ? hbarUnits(s.hbar!) : m), 0n);
    const t = d?.traders.find((x) => x.n === n);
    if (!t) {
      console.log(`  trader ${n} needs about ${hbarText(need)} test HBAR for this run`);
      continue;
    }
    const has = BigInt((await chain.get<{ balance: { balance: number } }>(`/api/v1/accounts/${t.account}`)).balance.balance);
    const note = has >= need ? 'enough' : `SHORT by about ${hbarText(need - has)}: its later steps will fail. Fund it more, or wash for less time or less often`;
    console.log(`  trader ${n} (${t.role}) ${t.account} holds ${hbarText(has)} HBAR and needs about ${hbarText(need)} for this run: ${note}`);
  }
}

type Swap = Extract<Action, { kind: 'swap' }>;

/**
 * A buy of the pool's token with HBAR. The adapter takes a swap's minimum from the venue's quoter, and that
 * quoter can only quote a swap whose output token it is associated with. The venue associates tokens with it
 * by hand, so it cannot quote a buy of a token made for this run (it reverts TOKEN_NOT_ASSOCIATED_TO_ACCOUNT);
 * a sale for HBAR it quotes as usual. Where the quoter cannot quote, the minimum is worked out from the pool's
 * own price instead: what the HBAR is worth there after the pool's fee, less --buy-slack-pct for the buy's own
 * effect on the price. The swap itself goes through the adapter either way.
 */
async function planBuy(ad: SaucerV2Adapter, amount: bigint): Promise<{ action: Swap; from: 'the quoter' | "the pool's price" }> {
  try {
    return { action: await ad.planSwap({ token: 'HBAR', amount }), from: 'the quoter' };
  } catch (err) {
    const give = ad.pool.indexOf('HBAR');
    if (give === -1) throw err;
    const q = await ad.poolQuote();
    const atPrice = (spotOut(q, 'HBAR', amount) * BigInt(1_000_000 - q.feePips)) / 1_000_000n;
    const min = (atPrice * BigInt(Math.round((100 - buySlackPct) * 100))) / 10_000n;
    if (min <= 0n) throw err;
    return {
      action: { kind: 'swap', venueId: ad.ref.id, give: { token: ad.pool.tokens[give as 0 | 1].label, amount }, min: { token: ad.pool.tokens[give === 0 ? 1 : 0].label, amount: min } },
      from: "the pool's price",
    };
  }
}

// A buy of --size-hbar must be one that can be planned in this pool now; a live run refuses one that cannot.
let reader: SaucerV2Adapter | undefined;
let sizeRefused: string | undefined;
if (pool) {
  reader = await SaucerV2Adapter.open({ chain, poolId: pool.contract, venueId: pool.venue });
  try {
    console.log(`  the pool is now worth $${(await reader.readVenue()).tvlUsd.toFixed(2)} on testnet prices`);
  } catch (err) {
    console.log(`  the pool's dollar worth could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  const amount = hbarUnits(sizeHbar);
  let buy: Awaited<ReturnType<typeof planBuy>> | undefined;
  try {
    buy = await planBuy(reader, amount);
  } catch (err) {
    sizeRefused = err instanceof Error ? err.message : String(err);
  }
  if (buy?.from === 'the quoter') {
    // The adapter does not refuse a swap for its size, so its effect on the price is shown here.
    const q = await reader.poolQuote();
    const atPrice = (spotOut(q, 'HBAR', amount) * BigInt(1_000_000 - q.feePips)) / 1_000_000n;
    const quoted = await reader.pool.quoteSwap(reader.pool.indexOf('HBAR') as 0 | 1, amount);
    const short = atPrice > 0n ? Number(((atPrice - quoted) * 1_000_000n) / atPrice) / 10_000 : 0;
    console.log(`  a ${sizeHbar} HBAR buy now gets ${Number(quoted) / 1e6} tokens (at least ${Number(buy.action.min.amount) / 1e6}), ${short.toFixed(2)}% under the pool's price after its fee`);
  } else if (buy) {
    console.log(`  the venue's quoter cannot quote a buy of this token, so a buy's minimum comes from the pool's price: a ${sizeHbar} HBAR buy must get at least ${Number(buy.action.min.amount) / 1e6} tokens (${buySlackPct}% under the pool's price after its fee). A buy that moves the price further than that fails: keep --size-hbar small against the pool, or raise --buy-slack-pct`);
  }
}
await checkBalances();

if (dryRun) {
  const quotes = new Map<number, string>();
  const quote = async (hbar: number): Promise<string> => {
    let q = quotes.get(hbar);
    if (q === undefined) {
      try {
        const { action, from } = await planBuy(reader!, hbarUnits(hbar));
        q = `${hbar} HBAR -> at least ${Number(action.min.amount) / 1e6} tokens (minimum from ${from})`;
      } catch (err) {
        q = `${hbar} HBAR: this buy cannot be planned (${err instanceof Error ? err.message : String(err)})`;
      }
      quotes.set(hbar, q);
    }
    return q;
  };
  for (const s of steps) {
    let what = '';
    if (s.what === 'buy') what = reader ? await quote(s.hbar!) : `${s.hbar} HBAR`;
    else if (s.what === 'sell') what = s.pairOf !== undefined ? `sells what step ${s.pairOf} bought` : `about ${s.hbar} HBAR of tokens`;
    console.log(`  ${String(steps.indexOf(s)).padStart(3)} +${(s.atMs / 1000).toFixed(0).padStart(5)} s  ${s.role.padEnd(8)} trader ${s.trader}  ${s.what.padEnd(4)} ${what}`);
  }
  if (!pool) console.log('quotes and balances need a deployed pool: run deploy.ts first');
  if (sizeRefused) console.log(`--size-hbar ${sizeHbar} is one that cannot be planned in this pool now (${sizeRefused}); a live run with it is refused`);
  console.log('dry run: no key was read and nothing was sent');
} else {
  if (sizeRefused) throw new Error(`a ${sizeHbar} HBAR buy cannot be planned in ${pool!.venue} now (${sizeRefused}), so --size-hbar ${sizeHbar} is refused. Nothing was read or sent.`);
  await live();
}

async function live(): Promise<void> {

// ----- live -----
const dep = d!;
const p = pool!;
const token = p.tokens[1];
const deployerHex = deployerKeyHex();
const signers = new Map<number, Awaited<ReturnType<typeof signerFor>>>();
const signer = async (n: number) => {
  let s = signers.get(n);
  if (!s) signers.set(n, (s = await signerFor(n === 0 ? deployerHex : traderKeyHex(deployerHex, n))));
  return s;
};
const adapters = new Map<number, SaucerV2Adapter>();
const adapter = async (n: number): Promise<SaucerV2Adapter> => {
  let ad = adapters.get(n);
  if (!ad) adapters.set(n, (ad = await SaucerV2Adapter.open({ chain, poolId: p.contract, venueId: p.venue, sender: new HederaSender(await signer(n), chain) })));
  return ad;
};
const accountOf = (n: number): string => (n === 0 ? dep.deployer.account : dep.traders.find((t) => t.n === n)!.account);

// ----- the answer key: this run's phases, settings and accounts, written before the first step -----
mkdirSync(ANSWER_KEY_DIR, { recursive: true });
const planFile = join(ANSWER_KEY_DIR, 'plan.json');
type Run = Record<string, unknown> & { startedAt: string };
const readPlan = (): { note: string; pool: string; runs: Run[] } =>
  existsSync(planFile) ? JSON.parse(readFileSync(planFile, 'utf8')) : { note: 'TESTNET SIMULATION answer key. Do not show it to the agent.', pool: p.venue, runs: [] };
const start = Date.now();
const iso = (ms: number): string => new Date(start + ms).toISOString();
const startIso = iso(0);
const log = join(ANSWER_KEY_DIR, `run-${startIso.replace(/[:.]/g, '-')}.jsonl`);
const run: Run = {
  startedAt: startIso,
  pool: p.venue,
  quietStartsAt: startIso,
  washStartsAt: iso(washStartMs),
  washStopsAt: iso(washStopMs),
  settings: { quiet: text('quiet', '60m'), quietTrades, quietSizeHbar: quietSize, every: text('every', '180s'), sizeHbar, buySlackPct, duration: text('duration', '60m'), pairs, seed },
  ordinaryAccount: accountOf(ordinary!),
  washAccounts: washNs.map(accountOf),
  ending: endingAtMs === undefined ? { kind: 'none' } : { kind: ending, at: iso(endingAtMs), ...(ending === 'dump' ? { dumpShare } : {}) },
  log: log.split(/[\\/]/).pop(),
};
const plan = readPlan();
plan.runs.push(run);
writeFileSync(planFile, JSON.stringify(plan, null, 2) + '\n');
appendFileSync(log, JSON.stringify({ kind: 'run', ...run }) + '\n');
console.log(`logging to ${log}`);

const bought = new Map<number, bigint>(); // step index -> tokens bought
const washTimes: string[] = [];
let failed = 0;
let seq = 1;
for (let i = 0; i < steps.length; i++) {
  const s: Step = steps[i]!;
  const wait = start + s.atMs - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const entry: Record<string, unknown> = { at: new Date().toISOString(), plannedAt: iso(s.atMs), pool: p.venue, role: s.role, trader: accountOf(s.trader), what: s.what };
  if (s.role === 'wash') washTimes.push(entry.at as string);
  try {
    const ad = await adapter(s.trader);
    let action: Action;
    if (s.what === 'buy') action = (await planBuy(ad, hbarUnits(s.hbar!))).action;
    else if (s.what === 'sell') {
      // An ordinary sale: the tokens that s.hbar would buy in the pool now.
      const amount = s.pairOf !== undefined ? (bought.get(s.pairOf) ?? 0n) : (await planBuy(ad, hbarUnits(s.hbar!))).action.min.amount;
      if (amount <= 0n) throw new Error('nothing to sell: the buy it pairs with did not go through');
      action = await ad.planSwap({ token, amount });
    } else if (s.what === 'pull') action = await ad.planExit(dep.deployer.account, 10_000);
    else {
      const reserve = BigInt(((await (await fetch(`${cfg.mirror}/api/v1/accounts/${p.contract}/tokens?token.id=${token}`)).json()) as { tokens: { balance: number }[] }).tokens[0]?.balance ?? 0);
      action = await ad.planSwap({ token, amount: BigInt(Math.floor(Number(reserve) * dumpShare)) });
    }
    const receipt = await ad.execute(action, seq++);
    const got = receipt.received.find((x: TokenAmount) => x.token === token)?.amount;
    if (s.what === 'buy' && got !== undefined) bought.set(i, got);
    entry.gave = receipt.spent.map((x) => `${x.amount} ${x.token}`);
    entry.got = receipt.received.map((x) => `${x.amount} ${x.token}`);
    entry.txs = receipt.steps.map((x) => x.url);
    for (const x of receipt.steps) console.log(`${entry.at} ${s.role} ${s.what} ${p.venue} (${x.what}): ${x.url}`);
  } catch (err) {
    failed++;
    entry.error = err instanceof Error ? err.message : String(err);
    console.log(`${entry.at} ${s.role} ${s.what} ${p.venue} FAILED: ${entry.error}`);
  }
  appendFileSync(log, JSON.stringify(entry) + '\n');
}
for (const s of signers.values()) s.native.close();

// ----- when the washing really started and stopped -----
const end = { finishedAt: new Date().toISOString(), washStartedAt: washTimes[0], washStoppedAt: washTimes[washTimes.length - 1], steps: steps.length, failed };
appendFileSync(log, JSON.stringify({ kind: 'end', ...end }) + '\n');
const after = readPlan();
const mine = after.runs.find((r) => r.startedAt === startIso);
if (mine) Object.assign(mine, end);
writeFileSync(planFile, JSON.stringify(after, null, 2) + '\n');
console.log(`done: ${steps.length} steps, ${failed} failed; the log is ${log}`);
}
