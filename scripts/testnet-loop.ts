// A full round of the money side on Hedera testnet, with tiny amounts:
//   1. the agent swaps a little HBAR for test USDC
//   2. the agent opens a USDC/HBAR position 10% either side of the price
//   3. a second wallet (the tester) swaps both ways so the position earns fees
//   4. the agent collects the fees
//   5. the agent takes half the position out
//   6. the agent takes the rest out
//   7. the agent buys a little of another token and sells it back
// Every transaction is printed with its HashScan link. It ends with what each account spent.
//
// Usage: STAKEOUT_NETWORK=testnet STAKEOUT_KEYRING_SERVICE=<service> STAKEOUT_AGENT_KEY=<entry>
//        STAKEOUT_TESTER_KEY=<entry> npx tsx scripts/testnet-loop.ts
// Optional: STAKEOUT_LOOP_STEPS=3,4 runs only those steps (each step reads what it needs from the chain);
//           STAKEOUT_AGENT_FLOOR_HBAR / STAKEOUT_TESTER_FLOOR_HBAR stop the run before a step if a balance is lower.
import { NETWORKS, netFromEnv } from '../src/config.js';
import { signerFromKeyring, type Signer } from '../src/hedera.js';
import { KEY_NAMES } from '../src/keys.js';
import type { TokenAmount } from '../src/types.js';
import {
  HBAR,
  HederaSender,
  MirrorChain,
  SaucerV2Adapter,
  TokenHoldingAdapter,
  type PoolActionReceipt,
} from '../src/venues/index.js';
import { mintOutcome, rangeAroundTick, sqrtRatioAtTick } from '../src/venues/v3-math.js';

const network = netFromEnv();
if (network !== 'testnet') throw new Error('this script moves money and runs on testnet only');
const cfg = NETWORKS.testnet;

// Sizes, all tiny. HBAR in tinybars (8 decimals), USDC in millionths.
const HBAR_TO_USDC = 10_000_000n; // step 1: 0.1 HBAR
const POSITION_USDC = 1_000_000n; // step 2: 1 USDC plus the HBAR that matches it
const TESTER_SWAP_HBAR = 100_000_000n; // step 3: 1 HBAR each way
const HOLDING_BUY_HBAR = 30_000_000n; // step 7: 0.3 HBAR
const OTHER_TOKEN = { tokenId: '0.0.1183558', poolId: '0.0.2661057' }; // testnet SAUCE and its HBAR pool
const SLIPPAGE_BPS = 100;

const chain = new MirrorChain('testnet');
const only = (process.env.STAKEOUT_LOOP_STEPS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const wants = (step: number): boolean => only.length === 0 || only.includes(String(step));
const floorOf = (name: string): bigint => BigInt(Math.round(Number(process.env[name] ?? '0') * 1e8));
const floors = { agent: floorOf('STAKEOUT_AGENT_FLOOR_HBAR'), tester: floorOf('STAKEOUT_TESTER_FLOOR_HBAR') };

const fmt = (amount: bigint, decimals: number): string => {
  const negative = amount < 0n;
  const digits = (negative ? -amount : amount).toString().padStart(decimals + 1, '0');
  if (decimals === 0) return `${negative ? '-' : ''}${digits}`;
  return `${negative ? '-' : ''}${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`;
};
const decimalsOf = new Map<string, number>([[HBAR, 8]]);
const show = (list: TokenAmount[]): string =>
  list.length === 0 ? 'nothing' : list.map((t) => `${fmt(t.amount, decimalsOf.get(t.token) ?? 0)} ${t.token}`).join(' + ');

async function hbarBalance(accountId: string): Promise<bigint> {
  const body = await chain.get<{ balance?: { balance?: number } }>(`/api/v1/accounts/${accountId}?transactions=false`);
  return BigInt(body.balance?.balance ?? 0);
}
async function tokenBalance(accountId: string, tokenId: string): Promise<bigint> {
  const body = await chain.get<{ tokens?: { balance?: number }[] }>(`/api/v1/accounts/${accountId}/tokens?token.id=${tokenId}`);
  return BigInt(body.tokens?.[0]?.balance ?? 0);
}

const txLog: string[] = [];
function report(who: string, title: string, receipt: PoolActionReceipt): void {
  console.log(`  ${title}: gave ${show(receipt.spent)}, got ${show(receipt.received)}, network fee ${fmt(receipt.networkFee.amount, 8)} HBAR`);
  if (receipt.venueFee && receipt.venueFee.amount > 0n) console.log(`    venue fee ${fmt(receipt.venueFee.amount, 8)} HBAR (inside "gave")`);
  for (const step of receipt.steps) {
    const line = `    ${step.txId}  ${step.url}  [${who}: ${step.what}; gas ${step.gasUsed}, fee ${fmt(step.feeTinybar, 8)} HBAR]`;
    console.log(line);
    txLog.push(line.trim());
  }
}
function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`check failed: ${message}`);
  console.log(`  ok: ${message}`);
}

let agent: Signer | undefined;
let tester: Signer | undefined;
try {
  agent = await signerFromKeyring('testnet', KEY_NAMES.agent);
  tester = await signerFromKeyring('testnet', KEY_NAMES.tester);
  if (agent.accountId === tester.accountId) throw new Error('the agent and the tester must be different accounts');
  const agentId = agent.accountId;
  const testerId = tester.accountId;
  const start = { agent: await hbarBalance(agentId), tester: await hbarBalance(testerId) };
  console.log(`agent  ${agentId}  ${fmt(start.agent, 8)} HBAR`);
  console.log(`tester ${testerId}  ${fmt(start.tester, 8)} HBAR`);

  const guardBalances = async (): Promise<void> => {
    const [a, t] = [await hbarBalance(agentId), await hbarBalance(testerId)];
    if (a < floors.agent) throw new Error(`agent balance ${fmt(a, 8)} HBAR is under its floor; stopping before spending more`);
    if (t < floors.tester) throw new Error(`tester balance ${fmt(t, 8)} HBAR is under its floor; stopping before spending more`);
  };

  const agentSender = new HederaSender(agent, chain);
  const testerSender = new HederaSender(tester, chain);
  const pool = await SaucerV2Adapter.open({ chain, poolId: cfg.saucer.pool, sender: agentSender });
  const testerPool = await SaucerV2Adapter.open({ chain, poolId: cfg.saucer.pool, sender: testerSender });
  const holding = await TokenHoldingAdapter.open({ chain, ...OTHER_TOKEN, sender: agentSender });
  for (const token of [...pool.pool.tokens, holding.token]) decimalsOf.set(token.label, token.decimals);
  const usdc = cfg.tokens.usdc;
  const venue = await pool.readVenue();
  console.log(`venue  ${pool.ref.name} (${pool.ref.id}): HBAR at ${venue.priceUsd[HBAR]?.toFixed(4)} USDC, depth $${venue.tvlUsd.toFixed(0)}, tick ${venue.pool?.tick}`);
  let seq = 0;

  if (wants(1)) {
    console.log('\n1. agent swaps a little HBAR for test USDC');
    await guardBalances();
    const action = await pool.planSwap({ token: HBAR, amount: HBAR_TO_USDC }, SLIPPAGE_BPS);
    const receipt = await pool.execute(action, ++seq);
    report('agent', 'swap', receipt);
    check(receipt.received.some((r) => r.token === usdc && r.amount >= action.min.amount), 'the USDC received is at least the minimum asked');
  }

  if (wants(2)) {
    console.log('\n2. agent opens a position 10% either side of the price');
    await guardBalances();
    check((await tokenBalance(agentId, usdc)) >= POSITION_USDC, 'the agent holds enough USDC for the position');
    const { tick, sqrtPriceX96 } = await pool.pool.slot();
    const range = rangeAroundTick(tick, pool.pool.tickSpacing, 10, pool.pool.pricedInToken0);
    // HBAR that matches the USDC at this price, plus 2% so the USDC side is the one used in full.
    const usdcIsToken0 = pool.pool.tokens[0].id === usdc;
    const big = 1n << 100n;
    const sized = mintOutcome(
      sqrtPriceX96,
      sqrtRatioAtTick(range.tickLower),
      sqrtRatioAtTick(range.tickUpper),
      usdcIsToken0 ? POSITION_USDC : big,
      usdcIsToken0 ? big : POSITION_USDC,
    );
    const hbarNeeded = usdcIsToken0 ? sized.amount1 : sized.amount0;
    const action = await pool.planEnter({
      give: [
        { token: usdc, amount: POSITION_USDC },
        { token: HBAR, amount: (hbarNeeded * 102n) / 100n },
      ],
      range,
      slippageBps: SLIPPAGE_BPS,
    });
    console.log(`  range ticks ${range.tickLower}..${range.tickUpper}, minimums ${show(action.min)}`);
    const receipt = await pool.execute(action, ++seq);
    report('agent', 'enter', receipt);
    const position = await pool.readPosition(agentId);
    check(position.open && position.range?.tokenSerial === receipt.position?.tokenSerial, `position NFT #${receipt.position?.tokenSerial} is open and read back`);
    check(position.range?.inRange === true, 'the position is in range');
    console.log(`  position holds ${show(position.holdings)}, worth $${position.valueUsd.toFixed(4)}`);
  }

  if (wants(3)) {
    console.log('\n3. tester swaps both ways so fees accrue');
    await guardBalances();
    const there = await testerPool.planSwap({ token: HBAR, amount: TESTER_SWAP_HBAR }, SLIPPAGE_BPS);
    report('tester', 'HBAR to USDC', await testerPool.execute(there, ++seq));
    const testerUsdc = await tokenBalance(testerId, usdc);
    check(testerUsdc > 0n, 'the tester holds USDC to swap back');
    const back = await testerPool.planSwap({ token: usdc, amount: testerUsdc }, SLIPPAGE_BPS);
    report('tester', 'USDC to HBAR', await testerPool.execute(back, ++seq));
  }

  if (wants(4)) {
    console.log('\n4. agent collects the fees');
    await guardBalances();
    const before = await pool.readPosition(agentId);
    console.log(`  uncollected: ${show(before.unclaimed)}`);
    check(before.unclaimed.some((u) => u.amount > 0n), 'the position has earned fees');
    const receipt = await pool.execute({ kind: 'collect', venueId: pool.ref.id }, ++seq);
    report('agent', 'collect', receipt);
    check(receipt.received.some((r) => r.amount > 0n), 'fees reached the agent account');
    const after = await pool.readPosition(agentId);
    check(after.unclaimed.every((u) => u.amount === 0n), 'nothing is left uncollected');
  }

  if (wants(5)) {
    console.log('\n5. agent takes half the position out');
    await guardBalances();
    const before = await pool.readPosition(agentId);
    const action = await pool.planExit(agentId, 5_000, SLIPPAGE_BPS);
    const receipt = await pool.execute(action, ++seq);
    report('agent', 'exit 50%', receipt);
    const after = await pool.readPosition(agentId);
    const half = before.range!.liquidity - before.range!.liquidity / 2n;
    check(after.open && after.range!.liquidity === half, 'half the liquidity is left');
  }

  if (wants(6)) {
    console.log('\n6. agent takes the rest out');
    await guardBalances();
    const action = await pool.planExit(agentId, 10_000, SLIPPAGE_BPS);
    const receipt = await pool.execute(action, ++seq);
    report('agent', 'exit 100%', receipt);
    const after = await pool.readPosition(agentId);
    check(!after.open, 'no position is open');
  }

  if (wants(7)) {
    console.log(`\n7. agent buys a little ${holding.token.symbol} and sells it back`);
    await guardBalances();
    const buy = await holding.planEnter(HOLDING_BUY_HBAR, SLIPPAGE_BPS);
    report('agent', 'buy', await holding.execute(buy, ++seq));
    const held = await holding.readPosition(agentId);
    check(held.open, `the agent holds ${show(held.holdings)}, worth $${held.valueUsd.toFixed(4)}`);
    const sell = await holding.planExit(agentId, 10_000, SLIPPAGE_BPS);
    report('agent', 'sell', await holding.execute(sell, ++seq));
    const after = await holding.readPosition(agentId);
    check(!after.open, `no ${holding.token.symbol} is left`);
  }

  console.log('\nfinal checks');
  check((await tokenBalance(agentId, cfg.tokens.whbar)) === 0n, 'the agent holds no wrapped HBAR');
  check((await tokenBalance(testerId, cfg.tokens.whbar)) === 0n, 'the tester holds no wrapped HBAR');
  const end = { agent: await hbarBalance(agentId), tester: await hbarBalance(testerId) };
  console.log(`\nagent  ${fmt(start.agent, 8)} -> ${fmt(end.agent, 8)} HBAR (${fmt(end.agent - start.agent, 8)}), USDC now ${fmt(await tokenBalance(agentId, usdc), 6)}`);
  console.log(`tester ${fmt(start.tester, 8)} -> ${fmt(end.tester, 8)} HBAR (${fmt(end.tester - start.tester, 8)})`);
  console.log(`\n${txLog.length} transactions:`);
  for (const line of txLog) console.log(line);
  console.log(only.length === 0 ? '\nLOOP OK' : `\nSTEPS ${only.join(',')} OK`);
} finally {
  agent?.native.close();
  tester?.native.close();
}
