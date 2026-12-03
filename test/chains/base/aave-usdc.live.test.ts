// Runs the adapter against the real contracts on a local Anvil fork of Base. Nothing here reaches the real
// network except reads made by Anvil to build the fork. Run with: STAKEOUT_LIVE=1 npx vitest run test/chains/base
//
// No key is used and nothing is signed. The fork answers with Base's own chain id, so a signed transaction
// would also be valid on the real network. The test wallet is therefore an address nobody holds a key for,
// and Anvil is told to accept unsigned transactions from it.
//
// The fork endpoint is the first that works of STAKEOUT_BASE_FORK_RPC and the free public ones below.
import { type ChildProcess, spawn } from 'node:child_process';
import { AbiCoder, Interface, type JsonRpcProvider, JsonRpcSigner, getAddress, keccak256, toBeHex, toUtf8Bytes } from 'ethers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AaveBaseUsdcAdapter, Refusal } from '../../../src/chains/base/aave-usdc.js';
import { AAVE_V3_BASE, BASE, USDC_BASE, VENUE_ID } from '../../../src/chains/base/addresses.js';
import { baseProvider } from '../../../src/chains/base/provider.js';
import type { Action } from '../../../src/types.js';

const PORT = Number(process.env.STAKEOUT_ANVIL_PORT ?? 8600); // this part's local servers use 8600-8609
const LOCAL = `http://127.0.0.1:${PORT}`;
const ENDPOINTS = [process.env.STAKEOUT_BASE_FORK_RPC, ...BASE.rpc].filter((u): u is string => !!u);

// Two addresses made from the hash of a label. Nobody holds a key for either.
const keyless = (label: string): string => getAddress('0x' + keccak256(toUtf8Bytes(label)).slice(-40));
const ME = keyless('stakeout fork test: the wallet');
const OTHER = keyless('stakeout fork test: someone else');
// Aave's pool configurator and the governance executor that administers it, from the same address book
// as the pool. Used here only to freeze and pause the reserve on the fork.
const CONFIGURATOR = '0x5731a04B1E775f0fdd454Bf70f3335886e9A96be';
const ACL_ADMIN = '0x9390B1735def18560c509E2d0bc090E9d6BA257a';

const USD = 1_000_000n;
const START = 5_000n * USD;
const SLOW = 180_000; // steps that make Anvil fetch a lot of fresh state through a rate-limited public endpoint
const erc20 = new Interface([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function transfer(address,uint256) returns (bool)',
]);
const admin = new Interface(['function setReserveFreeze(address asset, bool freeze)', 'function setReservePause(address asset, bool paused)']);
const poolAbi = new Interface(['function withdraw(address,uint256,address) returns (uint256)', 'function supply(address,uint256,address,uint16)']);

let anvil: ChildProcess | undefined;
let forkedFrom = '';
let provider: JsonRpcProvider;
let me: JsonRpcSigner;
let on: AaveBaseUsdcAdapter;
let off: AaveBaseUsdcAdapter;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(LOCAL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

/** Starts Anvil as a fork of Base from one endpoint. Resolves true once the fork answers a real read. */
async function startFork(url: string): Promise<boolean> {
  const child = spawn('anvil', ['--fork-url', url, '--port', String(PORT), '--host', '127.0.0.1', '--no-storage-caching', '--quiet'], { stdio: 'ignore' });
  let exited = false;
  child.once('exit', () => (exited = true));
  for (let i = 0; i < 80 && !exited; i++) {
    await sleep(250);
    try {
      // Only a local Anvil will do: another server on this port is never treated as the fork.
      if (!String(await rpc('web3_clientVersion')).toLowerCase().startsWith('anvil')) continue;
      if ((await rpc('eth_chainId')) !== '0x2105') continue;
      const symbol = (await rpc('eth_call', [{ to: USDC_BASE, data: erc20.encodeFunctionData('symbol') }, 'latest'])) as string;
      if (erc20.decodeFunctionResult('symbol', symbol)[0] === 'USDC') {
        anvil = child;
        return true;
      }
    } catch {
      // not up yet, or the endpoint refused the read: keep trying until the loop ends
    }
  }
  if (!exited) child.kill();
  return false;
}

const usdcOf = async (who: string): Promise<bigint> => erc20.decodeFunctionResult('balanceOf', await provider.call({ to: USDC_BASE, data: erc20.encodeFunctionData('balanceOf', [who]) }))[0] as bigint;
const aUsdcOf = async (who: string): Promise<bigint> => erc20.decodeFunctionResult('balanceOf', await provider.call({ to: AAVE_V3_BASE.aUsdc, data: erc20.encodeFunctionData('balanceOf', [who]) }))[0] as bigint;
const allowanceToPool = async (who: string): Promise<bigint> =>
  erc20.decodeFunctionResult('allowance', await provider.call({ to: USDC_BASE, data: erc20.encodeFunctionData('allowance', [who, AAVE_V3_BASE.pool]) }))[0] as bigint;

/** Sends one transaction on the fork as an address we do not hold a key for. */
async function sendAs(from: string, to: string, data: string): Promise<void> {
  await rpc('anvil_impersonateAccount', [from]);
  await rpc('anvil_setBalance', [from, toBeHex(10n ** 18n)]);
  const nonce = BigInt((await rpc('eth_getTransactionCount', [from, 'latest'])) as string);
  const hash = (await rpc('eth_sendTransaction', [{ from, to, data }])) as string;
  // Anvil hands back the hash before the block is mined, and a fork passes a receipt lookup for a
  // transaction it has not mined yet on to the remote endpoint. So wait on local state: the sender's nonce.
  for (let i = 0; i < 1_500 && BigInt((await rpc('eth_getTransactionCount', [from, 'latest'])) as string) === nonce; i++) await sleep(100);
  const rc = (await rpc('eth_getTransactionReceipt', [hash])) as { status: string } | null;
  await rpc('anvil_stopImpersonatingAccount', [from]);
  if (rc?.status !== '0x1') throw new Error(`fork transaction from ${from} ${rc ? 'failed' : 'was not mined'}`);
}

/** Gives `who` USDC on the fork: by writing the balance into the token's storage, or failing that from the reserve itself. */
async function giveUsdc(who: string, amount: bigint): Promise<string> {
  // Circle's token keeps balances in a mapping at storage slot 9.
  const slot = keccak256(AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [who, 9n]));
  await rpc('anvil_setStorageAt', [USDC_BASE, slot, toBeHex(amount, 32)]);
  if ((await usdcOf(who)) === amount) return 'storage slot';
  await rpc('anvil_setStorageAt', [USDC_BASE, slot, toBeHex(0n, 32)]);
  await sendAs(AAVE_V3_BASE.aUsdc, USDC_BASE, erc20.encodeFunctionData('transfer', [who, amount]));
  return 'transfer from the reserve';
}

const enter = (amount: bigint, extra: object = {}): Action => ({ kind: 'enter', venueId: VENUE_ID, give: [{ token: USDC_BASE, amount }], min: [], ...extra }) as Action;
const exit = (fractionBps: number, extra: object = {}): Action => ({ kind: 'exit', venueId: VENUE_ID, fractionBps, min: [], ...extra }) as Action;
const redirect = { recipient: OTHER, to: OTHER, onBehalfOf: OTHER, owner: OTHER };
const code = async (run: Promise<unknown>): Promise<string> => run.then(() => 'went through', (e) => (e instanceof Refusal ? e.code : `error: ${String(e)}`));
const show = (label: string, units: bigint): string => `${label} ${(Number(units) / 1e6).toFixed(6)}`;

beforeAll(async () => {
  for (const url of ENDPOINTS) {
    if (await startFork(url)) {
      forkedFrom = url;
      break;
    }
    console.log(`fork from ${new URL(url).host} did not come up, trying the next endpoint`);
  }
  if (!anvil) throw new Error(`no endpoint gave a working fork of Base on port ${PORT} (tried ${ENDPOINTS.map((u) => new URL(u).host).join(', ')}); check that anvil is installed and the port is free`);
  provider = baseProvider(LOCAL);
  provider.pollingInterval = 100;
  // The fork sends for this address without a signature; the adapter sees an ordinary wallet on its own provider.
  await rpc('anvil_impersonateAccount', [ME]);
  me = new JsonRpcSigner(provider, ME);
  for (const a of [ME, OTHER]) {
    await rpc('anvil_setCode', [a, '0x']);
    await rpc('anvil_setBalance', [a, toBeHex(10n ** 18n)]);
  }
  const how = await giveUsdc(me.address, START);
  on = new AaveBaseUsdcAdapter({ provider, signer: me, enabled: true, pollMs: 100 });
  off = new AaveBaseUsdcAdapter({ provider, signer: me });
  console.log(`fork of Base from ${new URL(forkedFrom).host} at block ${await provider.getBlockNumber()}; test wallet funded by ${how}`);
}, 180_000);

afterAll(async () => {
  provider?.destroy();
  anvil?.kill();
});

describe('Aave V3 USDC on a fork of Base', () => {
  it('finds every hard-coded address on the chain', async () => {
    expect((await provider.getNetwork()).chainId).toBe(8453n);
    await expect(on.verifyDeployment()).resolves.toBeUndefined();
    const decimals = erc20.decodeFunctionResult('decimals', await provider.call({ to: USDC_BASE, data: erc20.encodeFunctionData('decimals') }))[0];
    expect(decimals).toBe(6n);
    expect(await usdcOf(me.address)).toBe(START);
  });

  it('reads the live reserve', async () => {
    const v = await on.readVenue();
    console.log(
      `reserve: supplied ${(Number(v.lending.totalSupplied) / 1e6).toFixed(0)} USDC, available ${(Number(v.lending.availableLiquidity) / 1e6).toFixed(0)}, ` +
        `utilisation ${v.lending.utilisationBps / 100}%, supply rate ${v.lending.supplyRatePct}%, price $${v.priceUsd[USDC_BASE]}, ` +
        `active ${v.lending.active}, frozen ${v.lending.frozen}, paused ${v.lending.paused}`,
    );
    expect(v.lending).toMatchObject({ active: true, frozen: false, paused: false });
    expect(v.tvlUsd).toBeGreaterThan(1_000_000);
    expect(v.priceUsd[USDC_BASE]).toBeGreaterThan(0.95);
    expect(v.priceUsd[USDC_BASE]).toBeLessThan(1.05);
    expect(v.lending.utilisationBps).toBeGreaterThan(0);
    expect(v.lending.utilisationBps).toBeLessThanOrEqual(10_000);
    expect(v.lending.availableLiquidity).toBeGreaterThan(START);
    expect(v.lending.supplyRatePct).toBeGreaterThan(0);
    expect(v.lending.supplyRatePct).toBeLessThan(100);
  });

  it('refuses every action while switched off, and sends nothing', async () => {
    const nonce = await me.getNonce();
    expect(await code(off.execute(enter(100n * USD), 1))).toBe('switched-off');
    expect(await code(off.execute(exit(10_000), 1))).toBe('switched-off');
    expect(await code(off.execute({ kind: 'collect', venueId: VENUE_ID }, 1))).toBe('switched-off');
    expect(await me.getNonce()).toBe(nonce);
    expect(await usdcOf(me.address)).toBe(START);
    expect(await aUsdcOf(me.address)).toBe(0n);
    expect((await off.readPosition(me.address)).open).toBe(false);
  });

  it('enters: the exact amount leaves the wallet and the position belongs to the wallet, not to an address the action names', async () => {
    const receipt = await on.execute(enter(1_000n * USD, redirect), 1);
    const [usdc, supplied, allowance] = [await usdcOf(me.address), await aUsdcOf(me.address), await allowanceToPool(me.address)];
    console.log(`after entering 1000: ${show('wallet USDC', usdc)}, ${show('supplied', supplied)}, allowance ${allowance}, fee ${receipt.networkFee.amount} wei`);
    expect(usdc).toBe(START - 1_000n * USD);
    expect(supplied).toBeGreaterThanOrEqual(1_000n * USD - 2n); // Aave may round the credited balance down by a wei or two
    expect(supplied).toBeLessThanOrEqual(1_000n * USD + 2n);
    expect(allowance).toBe(0n);
    expect(await aUsdcOf(OTHER)).toBe(0n);
    expect(await usdcOf(OTHER)).toBe(0n);
    expect(receipt.spent).toEqual([{ token: USDC_BASE, amount: 1_000n * USD }]);
    expect(receipt.steps.map((s) => s.step)).toEqual(['approve', 'supply']);
    expect(receipt.networkFee.token).toBe('ETH');
    expect(receipt.networkFee.amount).toBeGreaterThan(0n);
    expect(receipt.txId).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('reads the position', async () => {
    const p = await on.readPosition(me.address);
    expect(p.open).toBe(true);
    expect(p.holdings).toHaveLength(1);
    expect(p.holdings[0]!.token).toBe(USDC_BASE);
    expect(p.holdings[0]!.amount).toBe(await aUsdcOf(me.address));
    expect(p.unclaimed).toEqual([]);
    expect(p.valueUsd).toBeGreaterThan(950);
    expect(p.valueUsd).toBeLessThan(1_050);
    expect((await on.readPosition(OTHER)).open).toBe(false);
  });

  it('earns interest as time passes', async () => {
    const before = await aUsdcOf(me.address);
    await rpc('evm_increaseTime', [30 * 24 * 3600]);
    await rpc('evm_mine');
    const after = await aUsdcOf(me.address);
    console.log(`after 30 days: ${show('supplied', after)} (was ${(Number(before) / 1e6).toFixed(6)})`);
    expect(after).toBeGreaterThan(before);
    expect(after).toBeLessThan(before + 100n * USD);
  });

  it('exits half', async () => {
    const [usdc0, supplied0] = [await usdcOf(me.address), await aUsdcOf(me.address)];
    const receipt = await on.execute(exit(5_000, redirect), 2);
    const [usdc, supplied] = [await usdcOf(me.address), await aUsdcOf(me.address)];
    const got = receipt.received[0]!.amount;
    console.log(`after exiting half: ${show('wallet USDC', usdc)}, ${show('supplied', supplied)}, received ${(Number(got) / 1e6).toFixed(6)}`);
    expect(receipt.received[0]!.token).toBe(USDC_BASE);
    expect(usdc - usdc0).toBe(got);
    expect(got).toBeGreaterThanOrEqual(supplied0 / 2n); // half of the balance read just before, which only grows
    expect(got).toBeLessThanOrEqual(supplied0 / 2n + USD);
    expect(supplied).toBeGreaterThanOrEqual(supplied0 - got - 2n);
    expect(supplied).toBeLessThanOrEqual(supplied0 - got + USD);
    expect(await usdcOf(OTHER)).toBe(0n);
  });

  it('on a frozen reserve: refuses to enter, still exits, as the real pool does', async () => {
    await sendAs(ACL_ADMIN, CONFIGURATOR, admin.encodeFunctionData('setReserveFreeze', [USDC_BASE, true]));
    expect((await on.readVenue()).lending.frozen).toBe(true);
    const nonce = await me.getNonce();
    expect(await code(on.execute(enter(100n * USD), 3))).toBe('reserve-frozen');
    expect(await me.getNonce()).toBe(nonce);
    expect(await allowanceToPool(me.address)).toBe(0n);
    // The pool itself rejects a supply now, so the refusal matches the chain.
    await expect(provider.call({ from: me.address, to: AAVE_V3_BASE.pool, data: poolAbi.encodeFunctionData('supply', [USDC_BASE, 1n, me.address, 0]) })).rejects.toThrow();

    const supplied0 = await aUsdcOf(me.address);
    const receipt = await on.execute(exit(2_000), 4);
    console.log(`frozen reserve: exited 20%, received ${(Number(receipt.received[0]!.amount) / 1e6).toFixed(6)}`);
    expect(receipt.received[0]!.amount).toBeGreaterThanOrEqual(supplied0 / 5n);
    await sendAs(ACL_ADMIN, CONFIGURATOR, admin.encodeFunctionData('setReserveFreeze', [USDC_BASE, false]));
  }, SLOW);

  it('on a paused reserve: refuses to enter and to exit, as the real pool does', async () => {
    await sendAs(ACL_ADMIN, CONFIGURATOR, admin.encodeFunctionData('setReservePause', [USDC_BASE, true]));
    expect((await on.readVenue()).lending.paused).toBe(true);
    const [nonce, supplied0] = [await me.getNonce(), await aUsdcOf(me.address)];
    expect(await code(on.execute(enter(100n * USD), 5))).toBe('reserve-paused');
    expect(await code(on.execute(exit(10_000), 5))).toBe('reserve-paused');
    expect(await me.getNonce()).toBe(nonce);
    expect(await aUsdcOf(me.address)).toBe(supplied0);
    await expect(provider.call({ from: me.address, to: AAVE_V3_BASE.pool, data: poolAbi.encodeFunctionData('withdraw', [USDC_BASE, 1n, me.address]) })).rejects.toThrow();
    await sendAs(ACL_ADMIN, CONFIGURATOR, admin.encodeFunctionData('setReservePause', [USDC_BASE, false]));
    expect((await on.readVenue()).lending).toMatchObject({ frozen: false, paused: false });
  }, SLOW);

  it('exits fully: nothing is left supplied, everything is back in the wallet, and nothing went elsewhere', async () => {
    const [usdc0, supplied0] = [await usdcOf(me.address), await aUsdcOf(me.address)];
    const receipt = await on.execute(exit(10_000, redirect), 6);
    const [usdc, supplied] = [await usdcOf(me.address), await aUsdcOf(me.address)];
    console.log(`after exiting fully: ${show('wallet USDC', usdc)}, ${show('supplied', supplied)}, received ${(Number(receipt.received[0]!.amount) / 1e6).toFixed(6)}`);
    expect(supplied).toBe(0n);
    expect(usdc - usdc0).toBe(receipt.received[0]!.amount);
    expect(receipt.received[0]!.amount).toBeGreaterThanOrEqual(supplied0);
    expect(usdc).toBeGreaterThan(START); // the 30 days of interest came back with it
    expect(await usdcOf(OTHER)).toBe(0n);
    expect(await aUsdcOf(OTHER)).toBe(0n);
    expect(await allowanceToPool(me.address)).toBe(0n);
    expect((await on.readPosition(me.address)).open).toBe(false);
    expect(await code(on.execute(exit(10_000), 7))).toBe('no-position');
  });
});
