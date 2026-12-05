// Deploys the wash-volume simulation on Hedera TESTNET: one token, one SaucerSwap V2 pool for it against HBAR
// through the real testnet factory, liquidity in it, and the trader accounts.
//
//   npx tsx sims/wash-volume/deploy.ts --name <name> --symbol <SYMBOL> [--dry-run] [settings]
//
// The token gets the name and symbol given and no memo: the watching agent's model reads both, so nothing on
// chain may say what the token is for. Every finished step is saved to deployments.json at once, and every step
// first looks for what an earlier run already made, so a run that stops resumes where it stopped and never pays
// for the token or the pool twice. Every transaction is printed with its HashScan link.
import { AccountId, Hbar, TokenCreateTransaction, TokenId, TokenSupplyType, TransferTransaction } from '@hiero-ledger/sdk';
import { Interface, ZeroAddress } from 'ethers';
import { longZero } from '../../src/config.js';
import { HederaSender, MirrorChain, SaucerV2Adapter, getAllPages } from '../../src/venues/index.js';
import {
  HBAR, accountIdOf, accountLink, cfg, checkTokenName, checkTokenSymbol, contractLink, creationValue, deployerKeyHex, evmAddressOf, hbarText,
  parseArgs, readDeployments, signerFor, sqrtPriceX96, testnetOnly, tinycentsToTinybar, tokenNameProblem, tokenUnitsPerHbar, tokenLink, traderKeyHex,
  txLink, venueId, writeDeployments, type Deployments,
} from './lib.js';

testnetOnly();
const a = parseArgs({
  'dry-run': 'flag',
  name: 'value', // the token's name: required for a live run, and neutral (see checkTokenName)
  symbol: 'value', // the token's symbol: required for a live run, 3 to 5 capital letters
  'liquidity-hbar': 'value', // HBAR put in the pool (default 30)
  'tokens-per-hbar': 'value', // starting price (default 10 tokens for 1 HBAR)
  'range-pct': 'value', // the liquidity's range either side of the price (default 5)
  'wash-traders': 'value', // accounts that wash (default 2)
  'trader-hbar': 'value', // HBAR given to each wash trader (default 24: five buy-and-sell pairs and its association, with a margin)
  'ordinary-hbar': 'value', // HBAR given to the ordinary trader (default 8)
});
const dryRun = a['dry-run'] === true;
// The name guard runs before anything is read or sent. The dry run may leave both out and shows placeholders.
const name = typeof a.name === 'string' ? a.name : undefined;
const symbol = typeof a.symbol === 'string' ? a.symbol : undefined;
if (!dryRun && (name === undefined || symbol === undefined)) throw new Error('a live run needs --name <name> --symbol <SYMBOL>. Nothing was read or sent.');
if (name !== undefined) checkTokenName(name);
if (symbol !== undefined) checkTokenSymbol(symbol);
const liquidityHbar = Number(a['liquidity-hbar'] ?? 30);
const tokensPerHbar = Number(a['tokens-per-hbar'] ?? 10);
// Narrow on purpose. With 30 HBAR over +/-5%, a 3 HBAR buy moves the price about 0.5% and gets about 0.25% less
// than the pool's price after its fee; over +/-20% the same buy would move the price about 2%. The swaps go
// through the agent's own adapter, whose minimum sits 0.5% under the venue's quote; it does not refuse a swap
// for its size, so the pool must be deep enough near its price for the wash to stay small against it.
const rangePct = Number(a['range-pct'] ?? 5);
const washTraders = Number(a['wash-traders'] ?? 2);
const traderHbar = Number(a['trader-hbar'] ?? 24);
const ordinaryHbar = Number(a['ordinary-hbar'] ?? 8);
for (const [k, v] of Object.entries({ liquidityHbar, tokensPerHbar, rangePct, washTraders, traderHbar, ordinaryHbar })) if (!(v > 0)) throw new Error(`${k} must be above 0`);
if (!Number.isInteger(washTraders)) throw new Error('--wash-traders must be a whole number');

const DECIMALS = 6;
const SUPPLY = 10_000_000n * 10n ** BigInt(DECIMALS);
const FEE_PIPS = 3000; // 0.30%, tick spacing 60: the tier the agent's own testnet pool uses
// The creation's gas limit. Measured on testnet on 5 Dec 2026: a creation used 5,735,858 gas, the mirror node
// estimates about 6.27 million, and a limit under that estimate reverts. Only the gas used is charged.
const CREATION_GAS = 8_000_000;
const CREATION_GAS_USED = 5_735_858n;
const npm = new Interface([
  'function createAndInitializePoolIfNecessary(address token0,address token1,uint24 fee,uint160 sqrtPriceX96) payable returns (address pool)',
  'function refundETH() payable',
  'function multicall(bytes[] data) payable returns (bytes[] results)',
]);
const factory = new Interface(['function poolCreateFee() view returns (uint256)', 'function getPool(address,address,uint24) view returns (address)']);
const chain = new MirrorChain('testnet');
const hbarUnits = (n: number): bigint => BigInt(Math.round(n * 1e8));

/** The factory's pool creation fee in tinybars, at whichever of the current and next exchange rate asks more. */
async function poolFeeTinybar(): Promise<bigint> {
  const raw = await chain.call({ to: longZero(cfg.saucer.factory), data: factory.encodeFunctionData('poolCreateFee') });
  const tinycents = BigInt(factory.decodeFunctionResult('poolCreateFee', raw)[0]);
  type Rate = { cent_equivalent: number; hbar_equivalent: number };
  const rates = await chain.get<{ current_rate: Rate; next_rate?: Rate }>('/api/v1/network/exchangerate');
  // The rate changes on the hour; the larger of the two keeps the fee covered across the change.
  let fee = 0n;
  for (const rate of [rates.current_rate, rates.next_rate]) {
    const tinybar = rate ? tinycentsToTinybar(tinycents, rate) : 0n;
    if (tinybar > fee) fee = tinybar;
  }
  if (fee === 0n) throw new Error('could not work out the pool creation fee in HBAR');
  return fee;
}

/** The network's gas price for contract calls, in tinybars. */
async function gasPriceTinybar(): Promise<bigint> {
  const body = await chain.get<{ fees?: { gas?: number; transaction_type?: string }[] }>('/api/v1/network/fees');
  const gas = (body.fees ?? []).find((f) => f.transaction_type === 'ContractCall')?.gas;
  if (!gas) throw new Error('mirror node gave no gas price for contract calls');
  return BigInt(Math.ceil(gas));
}

async function getPool(token0: string, token1: string): Promise<string> {
  const raw = await chain.call({ to: longZero(cfg.saucer.factory), data: factory.encodeFunctionData('getPool', [longZero(token0), longZero(token1), FEE_PIPS]) });
  return factory.decodeFunctionResult('getPool', raw)[0] as string;
}

// ----- the plan and its cost -----
const poolFee = await poolFeeTinybar();
const gasPrice = await gasPriceTinybar();
const roles: ('wash' | 'ordinary')[] = [...Array<'wash'>(washTraders).fill('wash'), 'ordinary'];
const fundingOf = (role: 'wash' | 'ordinary'): number => (role === 'wash' ? traderHbar : ordinaryHbar);

/** Every cost of the deploy, in tinybars. With a deployment record, each line says whether it is already paid. */
function costs(d?: Deployments): { what: string; tinybar: bigint; paid: boolean }[] {
  const unfunded = roles.filter((_, i) => !d?.traders.some((t) => t.n === i + 1));
  return [
    { what: "the pool creation fee (SaucerSwap's $10, at the live rate)", tinybar: poolFee, paid: !!d?.pool },
    { what: 'gas for the pool creation (about 5.74 million gas at the live gas price)', tinybar: CREATION_GAS_USED * gasPrice, paid: !!d?.pool },
    { what: 'the token creation (about $1)', tinybar: 25n * HBAR, paid: !!d?.token },
    { what: 'liquidity (comes back when it is taken out)', tinybar: hbarUnits(liquidityHbar), paid: !!d?.pool?.liquidity },
    { what: 'mint fee and gas for the position', tinybar: 10n * HBAR, paid: !!d?.pool?.liquidity },
    {
      what: `trader funding (${washTraders} wash traders x ${traderHbar} + 1 ordinary trader x ${ordinaryHbar}, kept by them)`,
      tinybar: unfunded.reduce((s, r) => s + hbarUnits(fundingOf(r)), 0n),
      paid: unfunded.length === 0,
    },
    { what: 'transfers, associations and approvals', tinybar: 5n * HBAR, paid: false },
  ];
}
const sum = (list: { tinybar: bigint }[]): bigint => list.reduce((s, c) => s + c.tinybar, 0n);
const total = sum(costs());
console.log('TESTNET SIMULATION: wash-volume deploy plan');
console.log(`  one token ${name ?? '<name>'} (${symbol ?? '<SYMBOL>'}), 10,000,000 of it, no memo, no admin, supply, freeze, wipe, pause or KYC key`);
console.log(`  one SaucerSwap V2 pool token/HBAR at 0.30% through factory ${cfg.saucer.factory}, ${tokensPerHbar} tokens per HBAR`);
console.log(`  ${liquidityHbar} HBAR and its tokens in it, over +/-${rangePct}%; ${washTraders} wash traders and 1 ordinary trader`);
for (const c of costs()) console.log(`  ${c.what}: about ${hbarText(c.tinybar)} test HBAR`);
console.log(`  total: about ${hbarText(total)} test HBAR, of which ${liquidityHbar} comes back when the liquidity is taken out`);
console.log(`  the creation call also carries ${hbarText(creationValue(poolFee) - poolFee)} HBAR of headroom (5% + 1 HBAR), which refundETH returns in the same call`);
if (dryRun) {
  console.log('dry run: no key was read and nothing was sent');
} else {
  await live(name!, symbol!);
}

async function live(name: string, symbol: string): Promise<void> {

// ----- the deployer -----
const deployerHex = deployerKeyHex();
const deployer = await signerFor(deployerHex);
const sender = new HederaSender(deployer, chain);
const balance = BigInt((await chain.get<{ balance: { balance: number } }>(`/api/v1/accounts/${deployer.accountId}`)).balance.balance);
console.log(`deployer ${deployer.accountId} holds ${hbarText(balance)} test HBAR (${accountLink(deployer.accountId)})`);
const done: Deployments = readDeployments() ?? {
  note: 'TESTNET SIMULATION: wash-volume. A token and pool made for testing; not real assets.',
  network: 'testnet',
  createdAt: new Date().toISOString(),
  deployer: { account: deployer.accountId, link: accountLink(deployer.accountId) },
  liquidityProviders: [],
  traders: [],
};
if (done.deployer.account !== deployer.accountId) throw new Error(`deployments.json was made by ${done.deployer.account}, not ${deployer.accountId}. Nothing was sent.`);
if (done.token && done.token.symbol !== symbol) throw new Error(`deployments.json holds token ${done.token.id} (${done.token.symbol}), not ${symbol}. Nothing was sent.`);
const left = costs(done).filter((c) => !c.paid);
if (balance < sum(left)) throw new Error(`the deployer needs about ${hbarText(sum(left))} test HBAR for what is left to do; it holds ${hbarText(balance)}, ${hbarText(sum(left) - balance)} short. Nothing was sent.`);
const save = (): void => writeDeployments(done);

// ----- 1. the token: one the deployer already made with this symbol, or a new one -----
if (!done.token) {
  const held = await getAllPages<{ token_id: string; symbol: string }>(chain, `/api/v1/tokens?account.id=${deployer.accountId}&limit=100`, 'tokens', 100);
  const found: { id: string; name: string; memo: string; decimals: number }[] = [];
  for (const t of held.filter((t) => t.symbol === symbol)) {
    const info = await chain.get<{ treasury_account_id?: string; symbol?: string; name?: string; memo?: string; decimals?: string | number }>(`/api/v1/tokens/${t.token_id}`);
    if (info.treasury_account_id === deployer.accountId && info.symbol === symbol) found.push({ id: t.token_id, name: info.name ?? '', memo: info.memo ?? '', decimals: Number(info.decimals) });
  }
  if (found.length > 1) throw new Error(`the deployer is already the treasury of ${found.length} tokens with symbol ${symbol} (${found.map((f) => f.id).join(', ')}); say which one by hand in deployments.json. Nothing was sent.`);
  if (found.length === 1) {
    const f = found[0]!;
    // A token made earlier is held to the same rules as a new one: a neutral name and no memo.
    const problem = tokenNameProblem(f.name);
    if (problem) throw new Error(`token ${f.id} (${symbol}) was already made by the deployer, but ${problem}; make a new token with another symbol. Nothing was sent.`);
    if (f.memo) throw new Error(`token ${f.id} (${symbol}) already has a memo, and the agent's model would read it; make a new token with another symbol. Nothing was sent.`);
    if (f.decimals !== DECIMALS) throw new Error(`token ${f.id} (${symbol}) has ${f.decimals} decimals; the price maths here need ${DECIMALS}. Nothing was sent.`);
    done.token = { id: f.id, symbol, name: f.name, decimals: DECIMALS, link: tokenLink(f.id) };
    save();
    console.log(`token ${symbol} ${f.id} was already made by the deployer${f.name === name ? '' : ` (named "${f.name}")`}; nothing created: ${tokenLink(f.id)}`);
  } else {
    const tx = await new TokenCreateTransaction()
      .setTokenName(name)
      .setTokenSymbol(symbol)
      .setDecimals(DECIMALS)
      .setInitialSupply(SUPPLY)
      .setSupplyType(TokenSupplyType.Finite)
      .setMaxSupply(SUPPLY)
      .setTreasuryAccountId(AccountId.fromString(deployer.accountId))
      .execute(deployer.native);
    const receipt = await tx.getReceipt(deployer.native);
    const id = receipt.tokenId!.toString();
    done.token = { id, symbol, name, decimals: DECIMALS, link: tokenLink(id), createTx: txLink(tx.transactionId.toString()) };
    save();
    console.log(`token ${symbol} ${id}: ${done.token.createTx}`);
  }
}
const token = done.token.id;

// ----- 2. the pool, through the testnet factory -----
const whbar = cfg.tokens.whbar;
if (!done.pool) {
  // token0 is the lower address; a new token's number is above WHBAR's.
  if (Number(token.split('.')[2]) < Number(whbar.split('.')[2])) throw new Error(`token ${token} sorts below WHBAR; this script prices token1 per token0`);
  let address = await getPool(whbar, token);
  let createTx: string | undefined;
  if (address !== ZeroAddress) {
    console.log(`the pool already exists at ${address}; no creation and no fee sent`);
  } else {
    const fee = await poolFeeTinybar();
    const value = creationValue(fee);
    const data = npm.encodeFunctionData('multicall', [[
      npm.encodeFunctionData('createAndInitializePoolIfNecessary', [longZero(whbar), longZero(token), FEE_PIPS, sqrtPriceX96(tokensPerHbar)]),
      npm.encodeFunctionData('refundETH'),
    ]]);
    // The exact call, run first on the mirror node as the deployer: a creation that would fail is never paid for.
    // The mirror node learns of a token a few seconds after it is made, and until then the dry run fails with
    // INVALID_TOKEN_ID: that answer alone is waited out, for up to a minute. Any other failure stops the run.
    let simulated: string | undefined;
    for (let attempt = 1; simulated === undefined; attempt++) {
      try {
        const raw = await chain.call({ to: longZero(cfg.saucer.positionManager), data, from: deployer.evmAddress, valueTinybar: value, gas: CREATION_GAS });
        const results = npm.decodeFunctionResult('multicall', raw)[0] as string[];
        simulated = npm.decodeFunctionResult('createAndInitializePoolIfNecessary', results[0]!)[0] as string;
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        if (!why.includes('INVALID_TOKEN_ID') || attempt >= 12) throw new Error(`the pool creation fails on the mirror node's dry run, so it was not sent: ${why}`);
        console.log(`the mirror node does not know the token yet (try ${attempt} of 12); waiting 5 s`);
        await new Promise((r) => setTimeout(r, 5_000));
      }
    }
    console.log(`dry run of the creation passed: the pool will be at ${simulated}; sending with ${hbarText(value)} HBAR (fee ${hbarText(fee)})`);
    const out = await sender.contractCall({ contractId: cfg.saucer.positionManager, data, gas: CREATION_GAS, payableTinybar: value });
    console.log(`pool created: ${out.url}`);
    createTx = out.url;
    address = await getPool(whbar, token);
    if (address === ZeroAddress) throw new Error(`the creation went through (${out.url}) but the factory shows no pool yet; run again to carry on`);
  }
  const contract = (await chain.get<{ contract_id: string }>(`/api/v1/contracts/${address}`)).contract_id;
  done.pool = { venue: venueId(contract), contract, tokens: [whbar, token], feePips: FEE_PIPS, link: contractLink(contract), ...(createTx ? { createTx } : {}) };
  save();
  console.log(`pool ${venueId(contract)}: ${contractLink(contract)}`);
}
const pool = done.pool;

// ----- 3. liquidity, through the agent's own adapter -----
if (!pool.liquidity) {
  const adapter = await SaucerV2Adapter.open({ chain, poolId: pool.contract, sender, venueId: pool.venue });
  // A position already open was minted by an earlier run that stopped before it saved it.
  const open = (await adapter.readPositions(deployer.accountId)).find((p) => p.open);
  if (open) {
    pool.liquidity = { provider: deployer.accountId, positionSerial: open.range.tokenSerial, txs: [] };
    console.log(`liquidity ${pool.venue}: position ${open.range.tokenSerial} is already open; nothing sent`);
  } else {
    const hbarIn = hbarUnits(liquidityHbar);
    const tokenIn = (hbarIn * tokenUnitsPerHbar(tokensPerHbar)) / HBAR;
    const action = await adapter.planEnter({ give: [{ token: 'HBAR', amount: hbarIn }, { token, amount: tokenIn }], rangePct });
    const receipt = await adapter.execute(action, 1);
    pool.liquidity = { provider: deployer.accountId, ...(receipt.position ? { positionSerial: receipt.position.tokenSerial } : {}), txs: receipt.steps.map((s) => s.url) };
    for (const s of receipt.steps) console.log(`liquidity ${pool.venue} (${s.what}): ${s.url}`);
  }
  if (!done.liquidityProviders.includes(deployer.accountId)) done.liquidityProviders.push(deployer.accountId);
  save();
}

// ----- 4. the traders: accounts made from keys derived from the deployer's -----
for (let i = 0; i < roles.length; i++) {
  const n = i + 1;
  const role = roles[i]!;
  const existing = done.traders.find((t) => t.n === n);
  if (existing) {
    if (existing.role !== role) throw new Error(`trader ${n} was made as a ${existing.role} trader; run with the same --wash-traders as before`);
    continue;
  }
  const hbar = fundingOf(role);
  const hex = traderKeyHex(deployerHex, n);
  const evm = evmAddressOf(hex);
  const fundTxs: string[] = [];
  // An account already there was made by an earlier run that stopped before it saved this trader.
  let account = await accountIdOf(evm);
  if (!account) {
    // HBAR sent to a new EVM address makes the account; it finishes when its own key first signs.
    const tx = await new TransferTransaction()
      .addHbarTransfer(AccountId.fromString(deployer.accountId), Hbar.fromTinybars((-hbarUnits(hbar)).toString()))
      .addHbarTransfer(AccountId.fromEvmAddress(0, 0, evm), Hbar.fromTinybars(hbarUnits(hbar).toString()))
      .execute(deployer.native);
    await tx.getReceipt(deployer.native);
    fundTxs.push(txLink(tx.transactionId.toString()));
    console.log(`trader ${n} (${role}) made and given ${hbar} HBAR: ${fundTxs[fundTxs.length - 1]}`);
    for (let w = 0; w < 30 && !account; w++) {
      await new Promise((r) => setTimeout(r, 2_000));
      account = await accountIdOf(evm);
    }
    if (!account) throw new Error(`the mirror node does not show trader ${n} yet; run again to carry on`);
  }
  const held = (await chain.get<{ tokens?: { balance: number }[] }>(`/api/v1/accounts/${account}/tokens?token.id=${token}`)).tokens ?? [];
  if (held.length === 0) {
    const trader = await signerFor(hex);
    const assoc = await new HederaSender(trader, chain).associateTokens([token]);
    trader.native.close();
    fundTxs.push(assoc.url);
    console.log(`trader ${n} ${account} associated the token: ${assoc.url}`);
  }
  // Only the ordinary trader sells tokens it did not buy first, so only it is given some.
  const units = role === 'ordinary' ? (hbarUnits(hbar) * tokenUnitsPerHbar(tokensPerHbar)) / HBAR : 0n;
  if (units > BigInt(held[0]?.balance ?? 0)) {
    const gave = await new TransferTransaction()
      .addTokenTransfer(TokenId.fromString(token), AccountId.fromString(deployer.accountId), -Number(units))
      .addTokenTransfer(TokenId.fromString(token), AccountId.fromString(account), Number(units))
      .execute(deployer.native);
    await gave.getReceipt(deployer.native);
    fundTxs.push(txLink(gave.transactionId.toString()));
    console.log(`trader ${n} given ${Number(units) / 1e6} tokens: ${fundTxs[fundTxs.length - 1]}`);
  }
  done.traders.push({ role, n, account, evm, hbar, link: accountLink(account), fundTxs });
  save();
}

// ----- 5. does SaucerSwap's testnet API list the pool? -----
done.saucerApiListed = false;
for (let w = 0; w < 12 && !done.saucerApiListed; w++) {
  if (w > 0) await new Promise((r) => setTimeout(r, 10_000));
  const list = (await (await fetch(`${cfg.saucerApi}/v2/pools/`)).json()) as { contractId: string }[];
  done.saucerApiListed = list.some((p) => p.contractId === pool.contract);
}
save();
console.log(`SaucerSwap test API lists the pool: ${done.saucerApiListed}`);
console.log(`pool: ${pool.venue}. Put this venue id in the test agent's leash before running wash.ts.`);
deployer.native.close();
}
