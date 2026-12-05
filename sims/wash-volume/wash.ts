// Runs the wash-volume simulation live on Hedera TESTNET while the agent watches. A few accounts swap the washed
// pool back and forth: each buy is followed by a sale of exactly what it bought, so the volume grows far past
// the pool's liquidity while the price comes back after every pair. One ordinary account makes a few trades in
// the look-alike pool. An optional ending (a liquidity pull or a dump) runs at its own time.
//
//   WASH_DEPLOYER_KEY=<hex> npx tsx sims/wash-volume/wash.ts [--dry-run] [settings]
//
// Every transaction is printed with its HashScan link, and everything done is logged to answer-key/run-<start>.jsonl.
// The dry run reads no key and sends nothing: it prints the schedule, the quotes at today's prices and the cost.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { Action, TokenAmount } from '../../src/types.js';
import { HederaSender, MirrorChain, SaucerV2Adapter } from '../../src/venues/index.js';
import { ANSWER_KEY_DIR, cfg, deployerKeyHex, duration, parseArgs, readDeployments, signerFor, testnetOnly, traderKeyHex } from './lib.js';

testnetOnly();
const a = parseArgs({
  'dry-run': 'flag',
  accounts: 'value', // wash accounts to use (default: every wash trader deployed)
  every: 'value', // time between two wash swaps (default 60s)
  'size-hbar': 'value', // HBAR in each wash buy (default 10)
  duration: 'value', // how long the washing runs (default 60m)
  'lookalike-trades': 'value', // ordinary trades in the look-alike pool over the run (default 4)
  'lookalike-size-hbar': 'value', // HBAR in an ordinary trade, varied +/-50% (default 2)
  ending: 'value', // none | pull | dump (default none)
  'ending-after': 'value', // when the ending runs, from the start (default: when the washing stops)
  'dump-share': 'value', // dump: the share of the pool's token reserve the deployer sells (default 0.5)
  seed: 'value', // for the look-alike's trade times and sizes (default 1)
});
const dryRun = a['dry-run'] === true;
const every = duration(String(a.every ?? '60s'));
const runFor = duration(String(a.duration ?? '60m'));
const sizeHbar = Number(a['size-hbar'] ?? 10);
const lookalikeTrades = Number(a['lookalike-trades'] ?? 4);
const lookalikeSize = Number(a['lookalike-size-hbar'] ?? 2);
const ending = String(a.ending ?? 'none');
const endingAfter = a['ending-after'] ? duration(String(a['ending-after'])) : runFor;
const dumpShare = Number(a['dump-share'] ?? 0.5);
const seed = String(a.seed ?? '1');
if (!['none', 'pull', 'dump'].includes(ending)) throw new Error('--ending must be none, pull or dump');
if (!(sizeHbar > 0 && sizeHbar <= 100)) throw new Error('--size-hbar must be above 0 and at most 100');
if (!(dumpShare > 0 && dumpShare <= 1)) throw new Error('--dump-share must be above 0 and at most 1');

const deployed = readDeployments();
if (!deployed || !deployed.pools.alpha || !deployed.pools.beta) throw new Error('no deployments.json with both pools: run deploy.ts first');
const d = deployed;
const planFile = join(ANSWER_KEY_DIR, 'plan.json');
const plan = JSON.parse(readFileSync(planFile, 'utf8')) as { washedPool: string; lookalikePool: string; runs: unknown[] };
const pools = Object.values(d.pools);
const washed = pools.find((p) => p.venue === plan.washedPool)!;
const lookalike = pools.find((p) => p.venue === plan.lookalikePool)!;
const tokenOf = (p: typeof washed): string => p.tokens[1];
const washTraders = d.traders.filter((t) => t.role === 'wash').slice(0, a.accounts ? Number(a.accounts) : undefined);
const ordinary = d.traders.find((t) => t.role === 'ordinary')!;
if (washTraders.length === 0) throw new Error('no wash traders deployed');

// ----- the schedule, all of it fixed before anything is sent -----
interface Step {
  atMs: number;
  pool: typeof washed;
  role: 'wash' | 'ordinary' | 'ending';
  trader: number; // trader n, or 0 for the deployer
  what: 'buy' | 'sell' | 'pull' | 'dump';
  hbar?: number; // a buy's HBAR
  pairOf?: number; // a wash sale sells what step pairOf bought
}
const steps: Step[] = [];
const swaps = Math.floor(runFor / every);
for (let k = 0; k < swaps; k++) {
  // A buy and then the sale of exactly what it bought, by the same account; the accounts take turns.
  const trader = washTraders[Math.floor(k / 2) % washTraders.length]!.n;
  steps.push(k % 2 === 0 ? { atMs: k * every, pool: washed, role: 'wash', trader, what: 'buy', hbar: sizeHbar } : { atMs: k * every, pool: washed, role: 'wash', trader, what: 'sell', pairOf: steps.length - 1 });
}
const rand = (i: number, salt: string): number => parseInt(createHash('sha256').update(`${seed}:${salt}:${i}`).digest('hex').slice(0, 8), 16) / 0xffffffff;
for (let i = 0; i < lookalikeTrades; i++) {
  steps.push({ atMs: Math.floor(rand(i, 'time') * runFor), pool: lookalike, role: 'ordinary', trader: ordinary.n, what: rand(i, 'side') < 0.5 ? 'buy' : 'sell', hbar: Math.round(lookalikeSize * (0.5 + rand(i, 'size')) * 100) / 100 });
}
if (ending !== 'none') steps.push({ atMs: endingAfter, pool: washed, role: 'ending', trader: 0, what: ending as 'pull' | 'dump' });
steps.sort((x, y) => x.atMs - y.atMs);

const chain = new MirrorChain('testnet');
const readOnly = new Map<string, SaucerV2Adapter>();
const reader = async (p: typeof washed): Promise<SaucerV2Adapter> => {
  let r = readOnly.get(p.contract);
  if (!r) readOnly.set(p.contract, (r = await SaucerV2Adapter.open({ chain, poolId: p.contract, venueId: p.venue })));
  return r;
};

const swapsSent = steps.filter((s) => s.what === 'buy' || s.what === 'sell').length;
const washVolume = (swaps * sizeHbar);
const washedLiq = await (await reader(washed)).readVenue();
console.log('TESTNET SIMULATION: wash-volume run');
console.log(`  washed pool ${washed.venue}: ${swaps} swaps, one every ${every / 1000} s for ${runFor / 60_000} min, ${sizeHbar} HBAR a buy, ${washTraders.length} accounts`);
console.log(`  wash volume about ${washVolume.toFixed(0)} HBAR against a pool now worth $${washedLiq.tvlUsd.toFixed(2)} on testnet prices`);
console.log(`  look-alike ${lookalike.venue}: ${lookalikeTrades} ordinary trades of about ${lookalikeSize} HBAR`);
console.log(`  ending: ${ending}${ending === 'none' ? '' : ` at +${endingAfter / 60_000} min`}`);
console.log(`  cost: about ${(swapsSent * 0.33).toFixed(1)} test HBAR in network fees, plus 0.30% of the volume in pool fees (paid to the pools' own liquidity)`);

if (dryRun) {
  for (const s of steps) {
    const r = await reader(s.pool);
    let quote = '';
    if (s.what === 'buy') {
      const act = await r.planSwap({ token: 'HBAR', amount: BigInt(Math.round(s.hbar! * 1e8)) });
      quote = `${s.hbar} HBAR -> at least ${Number(act.min.amount) / 1e6} tokens`;
    } else if (s.what === 'sell') quote = s.pairOf !== undefined ? `sells what step ${s.pairOf} bought` : `about ${s.hbar} HBAR of tokens`;
    console.log(`  +${(s.atMs / 1000).toFixed(0).padStart(5)} s  ${s.role.padEnd(8)} trader ${s.trader}  ${s.what.padEnd(4)} ${s.pool.venue}  ${quote}`);
  }
  console.log('dry run: no key was read and nothing was sent');
} else {
  await live();
}

async function live(): Promise<void> {

// ----- live -----
const deployerHex = deployerKeyHex();
const signers = new Map<number, Awaited<ReturnType<typeof signerFor>>>();
const signer = async (n: number) => {
  let s = signers.get(n);
  if (!s) signers.set(n, (s = await signerFor(n === 0 ? deployerHex : traderKeyHex(deployerHex, n))));
  return s;
};
const adapters = new Map<string, SaucerV2Adapter>();
const adapter = async (p: typeof washed, n: number): Promise<SaucerV2Adapter> => {
  const key = `${p.contract}:${n}`;
  let ad = adapters.get(key);
  if (!ad) adapters.set(key, (ad = await SaucerV2Adapter.open({ chain, poolId: p.contract, venueId: p.venue, sender: new HederaSender(await signer(n), chain) })));
  return ad;
};

const start = Date.now();
const startIso = new Date(start).toISOString();
const log = join(ANSWER_KEY_DIR, `run-${startIso.replace(/[:.]/g, '-')}.jsonl`);
plan.runs.push({ startedAt: startIso, washedPool: washed.venue, lookalikePool: lookalike.venue, washStops: new Date(start + swaps * every).toISOString(), every: `${every / 1000}s`, sizeHbar, accounts: washTraders.map((t) => t.account), lookalikeTrades, ending, ...(ending === 'none' ? {} : { endingAt: new Date(start + endingAfter).toISOString() }), log: log.split(/[\\/]/).pop() });
writeFileSync(planFile, JSON.stringify(plan, null, 2) + '\n');
console.log(`logging to ${log}`);

const bought = new Map<number, bigint>(); // step index -> tokens bought
let seq = 1;
for (let i = 0; i < steps.length; i++) {
  const s = steps[i]!;
  const wait = start + s.atMs - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  const entry: Record<string, unknown> = { at: new Date().toISOString(), plannedAt: new Date(start + s.atMs).toISOString(), pool: s.pool.venue, role: s.role, trader: s.trader === 0 ? d.deployer.account : d.traders.find((t) => t.n === s.trader)!.account, what: s.what };
  try {
    const ad = await adapter(s.pool, s.trader);
    const token = tokenOf(s.pool);
    let action: Action;
    if (s.what === 'buy') action = await ad.planSwap({ token: 'HBAR', amount: BigInt(Math.round(s.hbar! * 1e8)) });
    else if (s.what === 'sell') {
      // An ordinary sale: the tokens that s.hbar would buy at the pool's own quote now.
      const amount = s.pairOf !== undefined ? (bought.get(s.pairOf) ?? 0n) : (await ad.planSwap({ token: 'HBAR', amount: BigInt(Math.round(s.hbar! * 1e8)) })).min.amount;
      if (amount <= 0n) throw new Error('nothing to sell: the buy it pairs with did not go through');
      action = await ad.planSwap({ token, amount });
    } else if (s.what === 'pull') action = await ad.planExit(d.deployer.account, 10_000);
    else {
      const reserve = BigInt(((await (await fetch(`${cfg.mirror}/api/v1/accounts/${s.pool.contract}/tokens?token.id=${token}`)).json()) as { tokens: { balance: number }[] }).tokens[0]?.balance ?? 0);
      action = await ad.planSwap({ token, amount: BigInt(Math.floor(Number(reserve) * dumpShare)) });
    }
    const receipt = await ad.execute(action, seq++);
    const got = receipt.received.find((x: TokenAmount) => x.token === token)?.amount;
    if (s.what === 'buy' && got !== undefined) bought.set(i, got);
    entry.gave = receipt.spent.map((x) => `${x.amount} ${x.token}`);
    entry.got = receipt.received.map((x) => `${x.amount} ${x.token}`);
    entry.txs = receipt.steps.map((x) => x.url);
    for (const x of receipt.steps) console.log(`${entry.at} ${s.role} ${s.what} ${s.pool.venue} (${x.what}): ${x.url}`);
  } catch (err) {
    entry.error = err instanceof Error ? err.message : String(err);
    console.log(`${entry.at} ${s.role} ${s.what} ${s.pool.venue} FAILED: ${entry.error}`);
  }
  appendFileSync(log, JSON.stringify(entry) + '\n');
}
for (const s of signers.values()) s.native.close();
console.log(`done: ${steps.length} steps; the log is ${log}`);
}
