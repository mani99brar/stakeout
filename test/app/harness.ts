// A whole agent on stand-ins. Every part is the real code; the stand-ins sit where the network is:
//   - the public log: the mirror node's HTTP answers and the consensus service's submit (FakeHedera)
//   - grading and watchers: HTTP answers of the mirror node, SaucerSwap's API, DefiLlama, the status page
//   - the model: the output stream of the claude CLI
//   - the payment facilitator of the shop
// Two stand-ins sit one step above the true edge, because the parts they replace are thin and were
// tested against the real services on their own: the pool's chain is a ChainReader and a TxSender
// (FakeWorld) rather than mirror-node HTTP and the SDK, and the market is a MarketPort (FakeMarket)
// rather than JSON-RPC.
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { id as keccak } from 'ethers';
import { LIMITS, NETWORKS, longZero, type Feature } from '../../src/config.js';
import { Agent, type RoundReport } from '../../src/app/agent.js';
import type { Parts, Tuning } from '../../src/app/parts.js';
import { DEFAULT_SETTINGS } from '../../src/brain/settings.js';
import { BRAINS_DIR } from '../../src/heir/active.js';
import { Books } from '../../src/log/books.js';
import { HcsLog } from '../../src/log/hcs-log.js';
import { Mirror } from '../../src/log/mirror.js';
import { teamWallets } from '../../src/log/team-wallets.js';
import { createMarketClient } from '../../src/market/client.js';
import { positionManagerAbi } from '../../src/venues/abis.js';
import { makeReaders } from '../../src/profile/profile.js';
import type { Call, Leash, LogMessage, Signal } from '../../src/types.js';
import { stream } from '../brain/fixtures.js';
import { FakeHedera } from '../log/fake-hedera.js';
import { FakeMarket } from '../market/fake-market.js';
import { standardWorld } from '../venues/fakes.js';
import { KEYS, contractKeyOf, fakeNet, tokenRecord, when, type Route } from '../watch/fake.js';

export const OWNER = '0.0.1001';
export const ARBITRATOR = '0.0.1002';
export const TOPICS = { calls: '0.0.9001', books: '0.0.9002', approvals: '0.0.9003' };
export const MARKET_ID = '0.0.9100';
export const MODEL = 'claude-opus-5-5';
export const POLICY_HASH = `sha256:${'ab'.repeat(32)}`;
const OWNER_EVM = '0x' + 'c3'.repeat(20);
const ARBITRATOR_EVM = '0x' + 'd4'.repeat(20);

const sel = (sig: string): string => keccak(sig).slice(0, 10);
const word = (v: bigint | number): string => BigInt(v).toString(16).padStart(64, '0');
const reverted = (): Response =>
  new Response(JSON.stringify({ _status: { messages: [{ message: 'CONTRACT_REVERT_EXECUTED', detail: '', data: '0x' }] } }), { status: 400 });

export interface HarnessOptions {
  features?: Feature[];
  tune?: Partial<Tuning>;
  // The tier ladder's settings. Default: the mainnet ladder, on which the harness's $500 leash is the lowest tier.
  tiers?: Parts['tiers'];
  leash?: Partial<Leash> | null; // null: the owner signs nothing
  usdc?: bigint; // idle USDC the agent starts with
  submitDelayMs?: () => number; // how slow the consensus service is, asked per message
  policy?: false; // false: the owner never puts the policy's fingerprint on the log
  heirAsk?: Parts['heirAsk']; // the heir's writer; by default any writer call fails the test
}

export type ModelAnswer = Record<string, unknown>;

/** The model's first entry into the harness pool: RE-ENTER, citing the pool's own page from its profile. */
export const ENTER: ModelAnswer = {
  word: 'RE-ENTER',
  kind: 'allocation',
  reason: 'The pool is graded B with nothing unusual on record, and the leash leaves room there.',
  evidence: ['https://hashscan.io/testnet/contract/0.0.9283328'],
};

/** Builds the agent and everything it stands on. */
export function makeHarness(opts: HarnessOptions = {}) {
  const std = standardWorld();
  const { world, agent: account, poolId, usdc, whbar } = std;
  const venueId = `hedera:saucerswap-v2:${poolId}`;
  const poolAddress = world.poolOf(poolId).address;
  if (opts.usdc !== undefined) world.give(account, usdc, opts.usdc - world.tokenOf(usdc, account.evm));
  const dir = mkdtempSync(join(tmpdir(), 'stakeout-app-'));
  const brainsDir = join(dir, 'brains');
  cpSync(BRAINS_DIR, brainsDir, { recursive: true });

  // ----- the public log -----
  const hedera = new FakeHedera();
  hedera.createTopic(TOPICS.calls, account.id);
  hedera.createTopic(TOPICS.books, account.id);
  hedera.createTopic(TOPICS.approvals);
  const clock = (): Date => new Date(Number(hedera.now.split('.')[0]) * 1000 + Math.floor(Number(hedera.now.split('.')[1]) / 1e6));
  const mirror = new Mirror(NETWORKS.testnet.mirror, { fetch: hedera.fetch });
  const logFor = (payer: string, slow?: () => number): HcsLog =>
    new HcsLog({ network: 'testnet', topics: TOPICS, mirror, submitter: hedera.submitter(payer, slow ? { delayMs: slow } : {}) });
  const log = logFor(account.id, opts.submitDelayMs);
  const ownerLog = logFor(OWNER);
  const arbitratorLog = logFor(ARBITRATOR);

  // ----- grading and watchers: HTTP answers -----
  const extraRoutes: Route[] = [];
  const base: Route[] = [
    when(['/api/v1/contracts/call'], (_u, body) => {
      const { data, to } = JSON.parse(body ?? '{}') as { data: string; to: string };
      let pool = world.poolOf(poolId);
      if (to.toLowerCase() !== poolAddress) {
        // Any other pool of the world (a held token's trading pool) answers the same two reads.
        try {
          pool = world.poolOf(`0.0.${BigInt(to)}`);
        } catch {
          return reverted();
        }
        if (data === sel('slot0()')) return { result: `0x${word(pool.sqrtPriceX96)}${word(1)}${word(0)}${word(1)}${word(1)}${word(0)}${word(1)}` };
        if (data === sel('liquidity()')) return { result: `0x${word(pool.liquidity)}` };
        return reverted();
      }
      if (to.toLowerCase() === poolAddress && data === sel('slot0()')) return { result: `0x${word(pool.sqrtPriceX96)}${word(1)}${word(0)}${word(1)}${word(1)}${word(0)}${word(1)}` };
      if (to.toLowerCase() === poolAddress && data === sel('liquidity()')) return { result: `0x${word(pool.liquidity)}` };
      return reverted();
    }),
    when(['api.saucerswap.finance/v2/pools/conversionRates/'], []),
    when(['api.saucerswap.finance/v2/pools/'], [
      {
        id: 1,
        contractId: poolId,
        tokenA: { id: usdc, name: 'USDC', symbol: 'USDC', decimals: 6, priceUsd: 1 },
        tokenB: { id: whbar, name: 'WHBAR', symbol: 'HBAR', decimals: 8, priceUsd: 0.05 },
        amountA: '30000000000',
        amountB: '800000000000',
        fee: 3000,
        sqrtRatioX96: String(world.poolOf(poolId).sqrtPriceX96),
        tickCurrent: 37524,
        liquidity: '120000000000',
      },
    ]),
    when(['api.saucerswap.finance/tokens/'], [
      { id: usdc, name: 'USDC', symbol: 'USDC', decimals: 6, priceUsd: 1 },
      { id: whbar, name: 'WHBAR', symbol: 'HBAR', decimals: 8, priceUsd: 0.05 },
    ]),
    when([`/api/v1/tokens/${usdc}`], tokenRecord(usdc, 'USDC', { admin_key: KEYS.twoOfFour, freeze_key: KEYS.twoOfFour, supply_key: KEYS.twoOfFour })),
    when([`/api/v1/tokens/${whbar}`], tokenRecord(whbar, 'WHBAR', { decimals: '8' })),
    when([`/api/v1/contracts/${poolId}/state`], { state: [], links: { next: null } }),
    when([`/api/v1/contracts/${poolId}`], {
      contract_id: poolId,
      evm_address: poolAddress,
      deleted: false,
      admin_key: contractKeyOf(poolId),
      created_timestamp: '1774000000.000000000',
      runtime_bytecode: `0x608063${sel('swap(address,bool,int256,uint160,bytes)').slice(2)}`,
    }),
    // Like the mirror node: asked with ?token.id= it answers with that token's row only.
    when([`/api/v1/accounts/${poolId}/tokens`], (url) => {
      const rows = [
        { token_id: usdc, balance: 30_000_000_000, freeze_status: 'UNFROZEN', kyc_status: 'NOT_APPLICABLE' },
        { token_id: whbar, balance: 800_000_000_000, freeze_status: 'UNFROZEN', kyc_status: 'NOT_APPLICABLE' },
      ];
      const asked = url.searchParams.get('token.id');
      return { tokens: asked ? rows.filter((r) => r.token_id === asked) : rows, links: { next: null } };
    }),
    // Any other pool of the world (a held token's trading pool): its account's row for the token asked
    // for, from the world's balances, as the mirror node answers with ?token.id=.
    (url) => {
      const m = /^\/api\/v1\/accounts\/(0\.0\.\d+)\/tokens$/.exec(url.pathname);
      if (!m) return undefined;
      let pool;
      try {
        pool = world.poolOf(m[1]!);
      } catch {
        return undefined;
      }
      const asked = url.searchParams.get('token.id');
      const rows = [pool.token0, pool.token1]
        .filter((t) => t === asked)
        .map((t) => ({ token_id: t, balance: Number(world.tokenOf(t, pool.address)), freeze_status: 'NOT_APPLICABLE', kyc_status: 'NOT_APPLICABLE' }));
      return { tokens: rows, links: { next: null } };
    },
    when(['/api/v1/transactions'], { transactions: [], links: { next: null } }),
    when(['/api/v1/contracts/results'], { results: [], logs: [], links: { next: null } }),
    when(['api.llama.fi/protocols'], [{ id: '5966', name: 'SaucerSwap V2', slug: 'saucerswap-v2', address: 'hedera:0.0.731861', category: 'Dexs', chains: ['Hedera'], audits: '2', tvl: 11_158_542, change_1d: 0.1, change_7d: 0.2 }]),
    when(['api.llama.fi/hacks'], []),
    when(['coins.llama.fi/prices/current/'], { coins: {} }),
    when(['status.hedera.com/api/v2/incidents.json'], { incidents: [] }),
    when(['status.hedera.com/api/v2/scheduled-maintenances/'], { scheduled_maintenances: [] }),
    when(['/rss'], '<rss version="2.0"><channel></channel></rss>'),
  ];
  const net = fakeNet([(url, body) => extraRoutes.map((r) => r(url, body)).find((a) => a !== undefined), ...base], { startAt: clock().getTime() });
  const readers = makeReaders('testnet', { http: net.http, now: () => net.clock.now });

  // ----- the model: what the CLI prints -----
  const entersOn = (a: ModelAnswer): boolean =>
    a.needsDeepReview !== true && a.unavailable !== true && (a.word === 'RE-ENTER' || (Array.isArray(a.venues) && (a.venues as ModelAnswer[]).some((v) => v.word === 'RE-ENTER')));
  const answers: ModelAnswer[] = [];
  const asked: string[] = [];
  const runner: NonNullable<Parts['brain']['runner']> = async (req) => {
    asked.push(JSON.stringify(req));
    const next = answers.shift();
    if (!next) throw new Error('the test did not expect a model call here');
    if (next.unavailable === true) return { stdout: '', stderr: 'the model is down', exitCode: 1, timedOut: false };
    const item = (over: ModelAnswer): ModelAnswer => ({ venueId, word: 'STAY', fractionBps: null, kind: 'security', reason: 'Nothing unusual is on record.', evidence: [], unsure: null, ...over });
    // An answer with a `venues` list is the model's word for several venues in one call; any other is one venue's.
    const structured = Array.isArray(next.venues)
      ? { needsDeepReview: next.needsDeepReview ?? false, venues: (next.venues as ModelAnswer[]).map(item) }
      : { ...item(next), needsDeepReview: false, ...next };
    return { stdout: stream({ model: MODEL, structured }), stderr: '', exitCode: 0, timedOut: false };
  };

  // ----- the market -----
  const fakeMarket = new FakeMarket({ agent: account.evm, arbitrator: ARBITRATOR_EVM, owner: OWNER_EVM });
  const marketOn = (opts.features ?? []).includes('market');

  const tune: Tuning = {
    publishDeadlineMs: LIMITS.publishDeadlineMs,
    lateWaitMs: 2_000,
    hourlyMs: LIMITS.hourlyMs,
    feeReserveTinybar: 5n * 100_000_000n,
    minMoveUsd: 1,
    collectMinUsd: 1,
    marketWindowMs: LIMITS.marketWindowMs,
    marketChallengeSec: 4 * 3600,
    marketLeavePct: 60,
    minBetTinybar: 10_000_000n,
    maxBetTinybar: 10_000_000_000n,
    costlyFalseAlarmUsd: LIMITS.costlyFalseAlarmUsd,
    assumeCapitalUsd: 500,
    leashRaise: 1.5,
    callFreshMs: 15 * 60_000,
    ...opts.tune,
  };
  const lines: string[] = [];
  const team = teamWallets({ list: '0.0.7777' });
  const drillFile = join(dir, 'drill.json');

  const partsFor = (): Parts => ({
    network: 'testnet',
    dryRun: false,
    features: new Set(opts.features ?? []),
    dataDir: join(dir, 'data'),
    agentAccount: account.id,
    roles: { owner: OWNER, arbitrator: ARBITRATOR, agent: account.id },
    challengePeriodMs: 4 * 3_600_000,
    policy: { text: 'STAY when nothing unusual is on record. LEAVE when a public record shows the money can be taken or locked.', hash: POLICY_HASH },
    chain: world,
    sender: world.sender(account),
    log,
    draftLeash: null,
    readers,
    http: net.http,
    brain: { settings: { ...DEFAULT_SETTINGS, login: 'own-login', ask: { marketCostUsd: 0.01, rewardShare: 0.5 } }, runner, parentEnv: {} },
    brainsDir,
    market: marketOn ? { client: createMarketClient(fakeMarket.as(account.evm), { contractId: MARKET_ID }), contractId: MARKET_ID } : null,
    books: new Books({ file: join(dir, 'data', 'books.jsonl'), team }),
    feeMirror: mirror,
    logTxIds: [],
    drillFile,
    tune,
    tiers: opts.tiers ?? { scale: 1, windowHours: 6 },
    heirAsk:
      opts.heirAsk ??
      (async () => {
        throw new Error('the test did not expect a call to the heir writer here');
      }),
    now: clock,
    say: (line) => lines.push(line),
  });

  let parts = partsFor();
  let agent = new Agent(parts);
  let policyPosted = false;

  const leash: Leash = {
    version: 1,
    network: 'testnet',
    allowedVenues: [venueId],
    maxTotalUsd: 500,
    maxUsdByGrade: { A: 500, B: 300, C: 100, D: 0 },
    maxMovingUsd: 300,
    securityFloor: 60,
    dataBudgetUsdPerDay: 1,
    paidSources: [],
    lossStopPct: 15,
    exitOnly: false,
    ...(opts.leash ?? {}),
  };

  const h = {
    dir,
    world,
    account,
    hedera,
    net,
    fakeMarket,
    venueId,
    poolId,
    usdc,
    whbar,
    leash,
    lines,
    asked,
    answers,
    extraRoutes,
    team,
    get agent(): Agent {
      return agent;
    },
    get parts(): Parts {
      return parts;
    },
    ownerLog,
    arbitratorLog,
    log,
    now: clock,
    /** Moves every clock on together. */
    advance(ms: number): void {
      hedera.advance(ms);
      net.clock.now = clock().getTime();
      world.nowSeconds = Math.floor(clock().getTime() / 1000);
      fakeMarket.now = BigInt(world.nowSeconds);
    },
    async signLeash(over: Partial<Leash> = {}): Promise<void> {
      // Before the first leash, the owner puts the policy's fingerprint on the log, as the runbook says.
      if (!policyPosted && opts.policy !== false) {
        policyPosted = true;
        await ownerLog.publish({ v: 1, type: 'policy', hash: POLICY_HASH, at: clock().toISOString() });
      }
      await ownerLog.publish({ v: 1, type: 'leash', leash: { ...leash, ...over } });
      h.advance(1000);
    },
    /**
     * What the model's CLI will print next. A quick check that says RE-ENTER without asking for a deep
     * review is always followed by one, which code asks for; here the deep review gives the same answer.
     * Use `checks` to set the two answers apart.
     */
    model(...next: ModelAnswer[]): void {
      for (const a of next) answers.push(...(entersOn(a) ? [a, a] : [a]));
    },
    /** Exactly these answers, in order: each quick check and each deep review given on its own. */
    checks(...next: ModelAnswer[]): void {
      answers.push(...next);
    },
    /** A labelled drill for the next rounds: a graded profile, and findings if any. */
    drill(grade: 'A' | 'B' | 'C' | 'D', signals: Partial<Signal>[] = [], scores = { security: 85, price: 70, profit: 70, sentiment: 80 }): void {
      writeFileSync(
        drillFile,
        JSON.stringify({
          drill: true,
          note: 'a test rehearsal',
          profiles: [{ venueId, grade, scores, summary: `the pool is graded ${grade} for this rehearsal` }],
          signals: signals.map((s, i) => ({ id: `finding-${i}`, at: clock().toISOString(), severity: 'alarm', summary: 'a finding', evidence: [], venueId, ...s })),
        }),
      );
    },
    async round(): Promise<RoundReport> {
      const report = await agent.round();
      h.advance(60_000);
      return report;
    },
    /** A new process on the same disk, log and chain. */
    restart(): Agent {
      parts = partsFor();
      agent = new Agent(parts);
      return agent;
    },
    async messages(): Promise<LogMessage[]> {
      const out: LogMessage[] = [];
      for (const topic of ['calls', 'books', 'approvals'] as const) for (const e of await log.read(topic)) out.push(e.msg);
      return out;
    },
    async calls(): Promise<Call[]> {
      return (await log.read('calls')).flatMap((e) => (e.msg.type === 'call' ? [e.msg.call] : []));
    },
    position(): { open: boolean; liquidity: bigint } {
      const mine = world.positionsOf(account.evm);
      return { open: mine.length > 0, liquidity: mine.reduce((sum, p) => sum + p.liquidity, 0n) };
    },
    /**
     * The agent's open position NFTs one by one, as the chain records them: the NFTs its account holds, and the
     * position manager's record of each. position() sums them, which would hide a second NFT.
     */
    async openPositions(): Promise<{ count: number; serials: number[]; positions: { serial: number; tickLower: number; tickUpper: number; liquidity: bigint }[] }> {
      const { nfts } = await world.get<{ nfts: { serial_number: number }[] }>(`/api/v1/accounts/${account.id}/nfts?token.id=${world.cfg.saucer.positionNft}`);
      const positions: { serial: number; tickLower: number; tickUpper: number; liquidity: bigint }[] = [];
      for (const { serial_number: serial } of nfts) {
        const raw = await world.call({ to: longZero(world.cfg.saucer.positionManager), data: positionManagerAbi.encodeFunctionData('positions', [serial]) });
        const p = positionManagerAbi.decodeFunctionResult('positions', raw);
        if (BigInt(p.liquidity) > 0n) positions.push({ serial, tickLower: Number(p.tickLower), tickUpper: Number(p.tickUpper), liquidity: BigInt(p.liquidity) });
      }
      return { count: positions.length, serials: positions.map((p) => p.serial), positions };
    },
  };
  h.advance(0);
  return h;
}

export type Harness = ReturnType<typeof makeHarness>;
export { longZero };
