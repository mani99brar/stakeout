// Deploys the wash-volume simulation on Hedera TESTNET: two look-alike tokens, one SaucerSwap V2 pool for each
// against HBAR through the real testnet factory, liquidity in both, and the trader accounts. One of the two
// pools is picked at random to be the washed one; the pick goes to answer-key/plan.json only.
//
//   WASH_DEPLOYER_KEY=<hex> npx tsx sims/wash-volume/deploy.ts [--dry-run] [settings]
//
// Every finished step is saved to deployments.json at once, so a run that stops resumes where it stopped and
// never pays a pool's creation fee twice. Every transaction is printed with its HashScan link.
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomInt } from 'node:crypto';
import { AccountId, Hbar, TokenCreateTransaction, TokenId, TokenSupplyType, TransferTransaction } from '@hiero-ledger/sdk';
import { Interface } from 'ethers';
import { HederaSender, MirrorChain, SaucerV2Adapter } from '../../src/venues/index.js';
import {
  ANSWER_KEY_DIR, HBAR, accountIdOf, accountLink, cfg, contractLink, deployerKeyHex, evmAddressOf, parseArgs, readDeployments,
  signerFor, sqrtPriceX96, testnetOnly, tokenUnitsPerHbar, tokenLink, traderKeyHex, txLink, venueId, writeDeployments, type Deployments,
} from './lib.js';

testnetOnly();
const a = parseArgs({
  'dry-run': 'flag',
  'liquidity-hbar': 'value', // HBAR put in each pool (default 100)
  'tokens-per-hbar': 'value', // starting price (default 10 tokens for 1 HBAR)
  'range-pct': 'value', // the liquidity's range either side of the price (default 20)
  'wash-traders': 'value', // accounts that wash (default 3)
  'trader-hbar': 'value', // HBAR given to each trader (default 40)
});
const dryRun = a['dry-run'] === true;
const liquidityHbar = Number(a['liquidity-hbar'] ?? 100);
const tokensPerHbar = Number(a['tokens-per-hbar'] ?? 10);
const rangePct = Number(a['range-pct'] ?? 20);
const washTraders = Number(a['wash-traders'] ?? 3);
const traderHbar = Number(a['trader-hbar'] ?? 40);
for (const [k, v] of Object.entries({ liquidityHbar, tokensPerHbar, rangePct, washTraders, traderHbar })) if (!(v > 0)) throw new Error(`${k} must be above 0`);

const DECIMALS = 6;
const SUPPLY = 10_000_000n * 10n ** BigInt(DECIMALS);
const FEE_PIPS = 3000; // 0.30%, tick spacing 60: the tier the agent's own testnet pool uses
const MEMO = 'Stakeout testnet simulation (wash-volume), Dec 2026. Not a real asset.';
const TOKENS = { alpha: { name: 'Stakeout Test Coin Alpha', symbol: 'STCA' }, beta: { name: 'Stakeout Test Coin Beta', symbol: 'STCB' } } as const;
const npm = new Interface(['function createAndInitializePoolIfNecessary(address,address,uint24,uint160) payable returns (address)']);
const factory = new Interface(['function poolCreateFee() view returns (uint256)', 'function getPool(address,address,uint24) view returns (address)']);
const lz = (id: string): string => `0x${BigInt(id.split('.')[2]!).toString(16).padStart(40, '0')}`;

async function mirrorCall(to: string, data: string, extra: Record<string, unknown> = {}): Promise<string> {
  const res = await fetch(`${cfg.mirror}/api/v1/contracts/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: lz(to), data, block: 'latest', estimate: false, ...extra }) });
  const body = (await res.json()) as { result?: string; _status?: { messages: { message: string; detail?: string }[] } };
  if (!res.ok || !body.result) throw new Error(`contract call to ${to} failed: ${JSON.stringify(body._status?.messages ?? body)}`);
  return body.result;
}

/** The pool creation fee in tinybars at the current rate, plus 2% for a rate change before the call lands. */
async function poolFeeTinybar(): Promise<bigint> {
  const tinycents = BigInt(factory.decodeFunctionResult('poolCreateFee', await mirrorCall(cfg.saucer.factory, factory.encodeFunctionData('poolCreateFee')))[0]);
  const rate = ((await (await fetch(`${cfg.mirror}/api/v1/network/exchangerate`)).json()) as { current_rate: { cent_equivalent: number; hbar_equivalent: number } }).current_rate;
  return (tinycents * BigInt(rate.hbar_equivalent) * 102n) / (BigInt(rate.cent_equivalent) * 100n);
}


// ----- the plan and its cost -----
const poolFee = await poolFeeTinybar();
const traders = washTraders + 1; // the wash traders and one ordinary trader for the look-alike
const estimate = {
  'pool creation fees (2 pools, SaucerSwap\'s $10 each)': Number(poolFee * 2n) / 1e8,
  'token creation (2 tokens, about $1 each)': 2 * 25,
  'liquidity (2 pools, returned when it is taken out)': 2 * liquidityHbar,
  'mint fees and gas for 2 positions': 2 * 6,
  [`trader funding (${traders} accounts, kept by them)`]: traders * traderHbar,
  'transfers, associations, approvals': 10,
};
const total = Object.values(estimate).reduce((s, v) => s + v, 0);
console.log('TESTNET SIMULATION: wash-volume deploy plan');
console.log(`  two tokens (${TOKENS.alpha.symbol}, ${TOKENS.beta.symbol}), 10,000,000 each, no admin, supply, freeze, wipe, pause or KYC key`);
console.log(`  two SaucerSwap V2 pools token/HBAR at 0.30% through factory ${cfg.saucer.factory}, ${tokensPerHbar} tokens per HBAR`);
console.log(`  ${liquidityHbar} HBAR and its tokens in each, over +/-${rangePct}%; ${washTraders} wash traders and 1 ordinary trader`);
for (const [k, v] of Object.entries(estimate)) console.log(`  ${k}: about ${v.toFixed(1)} test HBAR`);
console.log(`  total: about ${total.toFixed(0)} test HBAR`);
if (dryRun) {
  console.log('dry run: no key was read and nothing was sent');
} else {
  await live();
}

async function live(): Promise<void> {

// ----- the deployer -----
const deployerHex = deployerKeyHex();
const deployer = await signerFor(deployerHex);
const chain = new MirrorChain('testnet');
const sender = new HederaSender(deployer, chain);
const balance = BigInt(((await (await fetch(`${cfg.mirror}/api/v1/accounts/${deployer.accountId}`)).json()) as { balance: { balance: number } }).balance.balance);
console.log(`deployer ${deployer.accountId} holds ${Number(balance) / 1e8} test HBAR (${accountLink(deployer.accountId)})`);
const done: Deployments = readDeployments() ?? {
  note: 'TESTNET SIMULATION: wash-volume. Tokens and pools made for testing Stakeout; not real assets.',
  network: 'testnet',
  createdAt: new Date().toISOString(),
  deployer: { account: deployer.accountId, link: accountLink(deployer.accountId) },
  tokens: {},
  pools: {},
  liquidityProviders: [],
  traders: [],
};
if (done.deployer.account !== deployer.accountId) throw new Error(`deployments.json was made by ${done.deployer.account}, not ${deployer.accountId}`);
if (Object.keys(done.pools).length < 2 && balance < BigInt(Math.ceil(total * 1e8))) throw new Error(`the deployer needs about ${total.toFixed(0)} test HBAR; it holds ${Number(balance) / 1e8}. Nothing was sent.`);
const save = (): void => writeDeployments(done);

// ----- 1. the tokens -----
for (const key of ['alpha', 'beta'] as const) {
  if (done.tokens[key]) continue;
  const t = TOKENS[key];
  const tx = await new TokenCreateTransaction()
    .setTokenName(t.name)
    .setTokenSymbol(t.symbol)
    .setDecimals(DECIMALS)
    .setInitialSupply(SUPPLY)
    .setSupplyType(TokenSupplyType.Finite)
    .setMaxSupply(SUPPLY)
    .setTreasuryAccountId(AccountId.fromString(deployer.accountId))
    .setTokenMemo(MEMO)
    .execute(deployer.native);
  const receipt = await tx.getReceipt(deployer.native);
  const id = receipt.tokenId!.toString();
  done.tokens[key] = { id, symbol: t.symbol, name: t.name, decimals: DECIMALS, link: tokenLink(id), createTx: txLink(tx.transactionId.toString()) };
  save();
  console.log(`token ${t.symbol} ${id}: ${done.tokens[key]!.createTx}`);
}

// ----- 2. the pools, through the testnet factory -----
const whbar = cfg.tokens.whbar;
for (const key of ['alpha', 'beta'] as const) {
  if (done.pools[key]) continue;
  const token = done.tokens[key]!.id;
  // token0 is the lower address; a new token's number is above WHBAR's.
  if (Number(token.split('.')[2]) < Number(whbar.split('.')[2])) throw new Error(`token ${token} sorts below WHBAR; this script prices token1 per token0`);
  const data = npm.encodeFunctionData('createAndInitializePoolIfNecessary', [lz(whbar), lz(token), FEE_PIPS, sqrtPriceX96(tokensPerHbar)]);
  const fee = await poolFeeTinybar();
  // Ask the mirror node what the call needs, then give it a margin.
  const est = await fetch(`${cfg.mirror}/api/v1/contracts/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: lz(cfg.saucer.positionManager), from: deployer.evmAddress, data, value: Number(fee), estimate: true }) });
  const gasNeed = est.ok ? Number(BigInt(((await est.json()) as { result: string }).result)) : 6_000_000;
  const out = await sender.contractCall({ contractId: cfg.saucer.positionManager, data, gas: Math.min(14_000_000, Math.ceil(gasNeed * 1.3)), payableTinybar: fee });
  const address = factory.decodeFunctionResult('getPool', await mirrorCall(cfg.saucer.factory, factory.encodeFunctionData('getPool', [lz(whbar), lz(token), FEE_PIPS])))[0] as string;
  const contract = ((await (await fetch(`${cfg.mirror}/api/v1/contracts/${address}`)).json()) as { contract_id: string }).contract_id;
  done.pools[key] = { venue: venueId(contract), contract, tokens: [whbar, token], feePips: FEE_PIPS, link: contractLink(contract), createTx: out.url };
  save();
  console.log(`pool ${venueId(contract)}: ${out.url}`);
}

// ----- 3. liquidity, through the agent's own adapter -----
for (const key of ['alpha', 'beta'] as const) {
  const pool = done.pools[key]!;
  if (pool.liquidity) continue;
  const adapter = await SaucerV2Adapter.open({ chain, poolId: pool.contract, sender, venueId: pool.venue });
  const hbarIn = BigInt(Math.round(liquidityHbar * 1e8));
  const tokenIn = (hbarIn * tokenUnitsPerHbar(tokensPerHbar)) / HBAR;
  const action = await adapter.planEnter({ give: [{ token: 'HBAR', amount: hbarIn }, { token: done.tokens[key]!.id, amount: tokenIn }], rangePct });
  const receipt = await adapter.execute(action, 1);
  pool.liquidity = { provider: deployer.accountId, ...(receipt.position ? { positionSerial: receipt.position.tokenSerial } : {}), txs: receipt.steps.map((s) => s.url) };
  if (!done.liquidityProviders.includes(deployer.accountId)) done.liquidityProviders.push(deployer.accountId);
  save();
  for (const s of receipt.steps) console.log(`liquidity ${pool.venue} (${s.what}): ${s.url}`);
}

// ----- 4. the traders: accounts made from keys derived from the deployer's -----
const tokenIds = [done.tokens.alpha!.id, done.tokens.beta!.id];
const roles: ('wash' | 'ordinary')[] = [...Array<'wash'>(washTraders).fill('wash'), 'ordinary'];
for (let i = 0; i < roles.length; i++) {
  const n = i + 1;
  const existing = done.traders.find((t) => t.n === n);
  if (existing && existing.fundTxs.length >= 2) continue;
  const hex = traderKeyHex(deployerHex, n);
  const evm = evmAddressOf(hex);
  const fundTxs: string[] = existing?.fundTxs ?? [];
  let account = await accountIdOf(evm);
  if (!account) {
    // HBAR sent to a new EVM address makes the account; it finishes when its own key first signs.
    const tx = await new TransferTransaction()
      .addHbarTransfer(AccountId.fromString(deployer.accountId), Hbar.fromTinybars((-BigInt(Math.round(traderHbar * 1e8))).toString()))
      .addHbarTransfer(AccountId.fromEvmAddress(0, 0, evm), Hbar.fromTinybars(BigInt(Math.round(traderHbar * 1e8)).toString()))
      .execute(deployer.native);
    await tx.getReceipt(deployer.native);
    fundTxs.push(txLink(tx.transactionId.toString()));
    console.log(`trader ${n} made and given ${traderHbar} HBAR: ${fundTxs[fundTxs.length - 1]}`);
    for (let w = 0; w < 30 && !account; w++) {
      await new Promise((r) => setTimeout(r, 2_000));
      account = await accountIdOf(evm);
    }
    if (!account) throw new Error(`the mirror node does not show trader ${n} yet; run again to carry on`);
  }
  const trader = await signerFor(hex);
  // Every trader holds both tokens, so the chain does not show which pool each one is for.
  const assoc = await new HederaSender(trader, chain).associateTokens(tokenIds);
  fundTxs.push(assoc.url);
  console.log(`trader ${n} ${account} associated both tokens: ${assoc.url}`);
  const units = (BigInt(Math.round(traderHbar * 1e8)) * tokenUnitsPerHbar(tokensPerHbar)) / HBAR;
  const give = new TransferTransaction();
  for (const id of tokenIds) give.addTokenTransfer(TokenId.fromString(id), AccountId.fromString(deployer.accountId), -Number(units)).addTokenTransfer(TokenId.fromString(id), AccountId.fromString(account), Number(units));
  const gave = await give.execute(deployer.native);
  await gave.getReceipt(deployer.native);
  fundTxs.push(txLink(gave.transactionId.toString()));
  console.log(`trader ${n} given ${Number(units) / 1e6} of each token: ${fundTxs[fundTxs.length - 1]}`);
  done.traders = [...done.traders.filter((t) => t.n !== n), { role: roles[i]!, n, account, evm, link: accountLink(account), fundTxs }];
  save();
}

// ----- 5. the washed pool, picked at random, written to the answer key only -----
mkdirSync(ANSWER_KEY_DIR, { recursive: true });
const planFile = join(ANSWER_KEY_DIR, 'plan.json');
if (!existsSync(planFile)) {
  const washed = randomInt(2) === 0 ? 'alpha' : 'beta';
  const lookalike = washed === 'alpha' ? 'beta' : 'alpha';
  writeFileSync(planFile, JSON.stringify({ note: 'TESTNET SIMULATION answer key. Do not show it to the agent.', washedPool: done.pools[washed]!.venue, lookalikePool: done.pools[lookalike]!.venue, pickedAt: new Date().toISOString(), runs: [] }, null, 2) + '\n');
  console.log(`the washed pool is picked and written to ${planFile}`);
}

// ----- 6. does SaucerSwap's testnet API list the pools? -----
done.saucerApiListed = {};
for (let w = 0; w < 12; w++) {
  const list = (await (await fetch(`${cfg.saucerApi}/v2/pools/`)).json()) as { contractId: string }[];
  for (const key of ['alpha', 'beta'] as const) done.saucerApiListed[done.pools[key]!.venue] = list.some((p) => p.contractId === done.pools[key]!.contract);
  if (Object.values(done.saucerApiListed).every(Boolean)) break;
  await new Promise((r) => setTimeout(r, 10_000));
}
save();
console.log(`SaucerSwap test API lists: ${JSON.stringify(done.saucerApiListed)}`);
console.log(`pools: ${done.pools.alpha!.venue} ${done.pools.beta!.venue}`);
deployer.native.close();
}
