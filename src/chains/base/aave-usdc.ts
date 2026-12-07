// Lending USDC on Aave V3 on Base, as one of Stakeout's venues.
//
// SWITCHED OFF BY DEFAULT. Reads always work. `execute` refuses unless the adapter was constructed with
// `enabled: true`. The owner turns it on in three steps: sign a leash whose `allowedVenues` lists
// "base:aave-v3:USDC", fund the agent's Base address with USDC and a little ETH for fees, then
// construct the adapter with `enabled: true` and that wallet as `signer`. The wallet is built only when
// mainnet is selected (STAKEOUT_NETWORK=mainnet, see provider.ts), and it must be connected through the
// same provider object the adapter reads from.
//
// What it can do with money, and nothing else:
//   enter  - approve the exact amount of USDC to the Aave pool, then supply it for the signer's own address
//   exit   - withdraw a fraction of the signer's position to the signer's own address
// The address that receives is always read from the signer. No action field, option or argument can name another.
import { getAddress } from 'ethers';
import type { Action, ActionReceipt, PositionState, TokenAmount, VenueAdapter, VenueRef, VenueState } from '../../types.js';
import * as abi from './abi.js';
import { AAVE_V3_BASE, BASE, USDC_BASE, USDC_DECIMALS, VENUE_ID } from './addresses.js';
import { capInUnits, fractionOf, isFractionBps, MAX_UINT256, minBig, ORACLE_UNIT, oraclePriceUsd, rayToPct, usdValue, utilisationBps } from './maths.js';

// ---------- the chain, as narrowly as this adapter needs it ----------
// An ethers Provider and an ethers Wallet fit these shapes as they are. Tests pass a fake that refuses what Aave refuses.
// The reader must not answer from a cache: build it with `baseProvider()` (provider.ts), which switches ethers' own off.

export interface ChainLog {
  address: string;
  topics: readonly string[];
  data: string;
}
export interface ChainReceipt {
  hash: string;
  status: number | null;
  gasUsed: bigint;
  gasPrice: bigint; // the price actually paid per unit of gas
  blockNumber: number;
  logs: readonly ChainLog[];
}
export interface ChainReader {
  getNetwork(): Promise<{ chainId: bigint }>;
  getBlock(tag: number | 'latest'): Promise<{ number: number; timestamp: number } | null>;
  call(tx: { to: string; data: string; blockTag?: number | 'latest' }): Promise<string>;
  /** Raw JSON-RPC. Used only to read the L1 data fee, which Base reports as an extra receipt field. */
  send?(method: string, params: unknown[]): Promise<unknown>;
}
export interface ChainSigner {
  provider: { getNetwork(): Promise<{ chainId: bigint }> } | null;
  getAddress(): Promise<string>;
  getNonce(blockTag?: 'pending'): Promise<number>;
  sendTransaction(tx: { to: string; data: string; nonce: number }): Promise<{
    hash: string;
    wait(confirms?: number, timeoutMs?: number): Promise<ChainReceipt | null>;
  }>;
}

// ---------- what callers get back ----------

/** The reserve's lending figures, beside the fields every venue reports. */
export interface LendingVenueState extends VenueState {
  lending: {
    block: number; // every figure here was read at this block
    totalSupplied: bigint; // USDC owed to suppliers
    totalBorrowed: bigint; // USDC owed by borrowers
    availableLiquidity: bigint; // USDC that can be withdrawn right now
    utilisationBps: number; // borrowed share of the reserve
    supplyRateRay: bigint; // yearly supply rate as Aave stores it (1e27 = 100%)
    supplyRatePct: number; // the same as a simple yearly percentage
    supplyCap: bigint | null; // the most the reserve accepts, null when uncapped
    active: boolean;
    frozen: boolean; // no new supply; withdrawals still work
    paused: boolean; // nothing works, withdrawals included
  };
}

export type StepName = 'approve' | 'supply' | 'withdraw' | 'revoke';

/** The shared receipt plus every transaction behind it. `txId` is the one that moved the money. */
export interface LendingActionReceipt extends ActionReceipt {
  steps: { step: StepName; txId: string; fee: bigint }[];
  /** False if the node did not report the L1 data fee, in which case `networkFee` is the L2 part only. */
  l1FeeIncluded: boolean;
}

export type RefusalCode =
  | 'switched-off'
  | 'no-signer'
  | 'wrong-venue'
  | 'wrong-chain'
  | 'split-connection'
  | 'deployment-mismatch'
  | 'unsupported-action'
  | 'not-supported' // an action this venue takes, in a form it does not have: an enter that adds to a pool position
  | 'nothing-to-collect'
  | 'bad-action'
  | 'reserve-not-active'
  | 'reserve-frozen'
  | 'reserve-paused'
  | 'supply-cap'
  | 'insufficient-balance'
  | 'no-position'
  | 'not-enough-liquidity'
  | 'minimum-not-reachable';

/** The adapter declined before sending anything. No transaction exists and no money moved. */
export class Refusal extends Error {
  override readonly name = 'Refusal';
  constructor(
    readonly code: RefusalCode,
    message: string,
  ) {
    super(`${VENUE_ID} refused (${code}): ${message}`);
  }
}

/**
 * Something went wrong after the first transaction was sent. The fields say how far it got, so the
 * caller can read the position and decide instead of guessing.
 */
export class ExecutionError extends Error {
  override readonly name = 'ExecutionError';
  constructor(
    message: string,
    readonly detail: {
      step: StepName | 'check';
      /** not-sent: the node rejected it. reverted: mined and failed. unknown: sent, outcome not seen. mined: on chain, but a later check failed. */
      state: 'not-sent' | 'reverted' | 'unknown' | 'mined';
      txIds: string[]; // every transaction that reached the chain or may have
      /** What is left of the USDC allowance to the pool: none, or possibly still open. */
      allowance: 'none' | 'maybe-open';
      receipt?: LendingActionReceipt; // present when the money did move
    },
    options?: { cause?: unknown },
  ) {
    super(`${VENUE_ID}: ${message}`, options);
  }
}

export interface AaveBaseUsdcOptions {
  /** Reads go through this. It must be connected to Base mainnet (or a local fork of it). */
  provider: ChainReader;
  /**
   * Needed by `execute` only. Its own address is the only address that ever receives. It must be connected
   * through the same `provider` object given above, so that what is read and what is sent meet one chain state.
   */
  signer?: ChainSigner;
  /** The off-switch. Anything but exactly `true` leaves the adapter read-only. Default: false. */
  enabled?: boolean;
  /** How long to wait for one transaction to be mined. Default: two minutes. */
  confirmTimeoutMs?: number;
  /** Pause between retries of a read that waits for the node to catch up. Default: half a second. */
  pollMs?: number;
}

interface ReserveStatus {
  block: number;
  timestamp: number;
  totalSupplied: bigint;
  totalBorrowed: bigint;
  availableLiquidity: bigint;
  supplyRateRay: bigint;
  supplyCap: bigint | null;
  active: boolean;
  frozen: boolean;
  paused: boolean;
}

const POOL = getAddress(AAVE_V3_BASE.pool);
const USDC = getAddress(USDC_BASE);
const A_USDC = getAddress(AAVE_V3_BASE.aUsdc);
const TRANSFER_TOPIC = abi.erc20.getEvent('Transfer')!.topicHash;
const READ_RETRIES = 10;

// Error codes ethers gives when a transaction was certainly never broadcast.
const NOT_SENT_CODES = new Set(['CALL_EXCEPTION', 'INSUFFICIENT_FUNDS', 'NONCE_EXPIRED', 'REPLACEMENT_UNDERPRICED', 'INVALID_ARGUMENT', 'ACTION_REJECTED']);

class StepFailure extends Error {
  constructor(
    readonly step: StepName,
    readonly state: 'not-sent' | 'reverted' | 'unknown',
    readonly txId: string | undefined,
    cause: unknown,
  ) {
    super(`${step} ${state}${txId ? ` (${txId})` : ''}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const topicOf = (address: string): string => '0x' + address.slice(2).toLowerCase().padStart(64, '0');

export class AaveBaseUsdcAdapter implements VenueAdapter {
  readonly ref: VenueRef = Object.freeze({
    id: VENUE_ID,
    chain: 'base',
    network: 'mainnet',
    kind: 'lending',
    name: 'Aave V3 USDC on Base',
    contract: POOL,
    tokens: [USDC],
    exposure: 'steady',
  });

  // A true private field: set once in the constructor, and not reachable or writable from outside the class.
  readonly #enabled: boolean;
  // The connection and the wallet are true private fields as well: nothing outside this class can reach the
  // wallet, swap it, or call a step of the money path on its own.
  readonly #provider: ChainReader;
  readonly #signer: ChainSigner | undefined;
  private readonly confirmTimeoutMs: number;
  private readonly pollMs: number;
  #verified = false;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: AaveBaseUsdcOptions) {
    this.#provider = options.provider;
    this.#signer = options.signer;
    this.#enabled = options.enabled === true;
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? 120_000;
    this.pollMs = options.pollMs ?? 500;
  }

  /** Whether `execute` may act. Fixed at construction. */
  get enabled(): boolean {
    return this.#enabled;
  }

  // ---------- reads (free for anyone, on or off) ----------

  async readVenue(): Promise<LendingVenueState> {
    const status = await this.readStatus();
    const price = await this.readPrice(status.block);
    return {
      venueId: VENUE_ID,
      at: new Date(status.timestamp * 1000).toISOString(),
      priceUsd: { [USDC]: oraclePriceUsd(price) },
      tvlUsd: usdValue(status.totalSupplied, USDC_DECIMALS, price),
      lending: {
        block: status.block,
        totalSupplied: status.totalSupplied,
        totalBorrowed: status.totalBorrowed,
        availableLiquidity: status.availableLiquidity,
        utilisationBps: utilisationBps(status.totalBorrowed, status.availableLiquidity),
        supplyRateRay: status.supplyRateRay,
        supplyRatePct: rayToPct(status.supplyRateRay),
        supplyCap: status.supplyCap,
        active: status.active,
        frozen: status.frozen,
        paused: status.paused,
      },
    };
  }

  /**
   * The owner's supplied USDC, interest included. Aave pays interest by growing the aUSDC balance, so the
   * balance is reported under USDC (the token it is redeemed for, one for one) and nothing is ever
   * "unclaimed". Telling interest apart from deposits would mean replaying the owner's whole supply and
   * withdrawal history, which this adapter does not do: `unclaimed` is always empty.
   */
  async readPosition(owner: string): Promise<PositionState> {
    const who = getAddress(owner);
    const block = await this.latestBlock();
    const [balance, price] = await Promise.all([this.balanceOf(A_USDC, who, block.number), this.readPrice(block.number)]);
    return {
      venueId: VENUE_ID,
      at: new Date(block.timestamp * 1000).toISOString(),
      open: balance > 0n,
      holdings: balance > 0n ? [{ token: USDC, amount: balance }] : [],
      unclaimed: [],
      valueUsd: usdValue(balance, USDC_DECIMALS, price),
    };
  }

  /**
   * Checks every hard-coded address against the chain: the pool, data provider and oracle against Aave's
   * own registry, the aToken against the pool and the token it wraps, and USDC's symbol and decimals.
   * Runs once before the first action; a mismatch refuses the action.
   */
  async verifyDeployment(): Promise<void> {
    if (this.#verified) return;
    await this.requireBase(this.#provider, 'the read provider');
    const ap = AAVE_V3_BASE.addressesProvider;
    const one = async (to: string, iface: typeof abi.erc20, fn: string, args: unknown[] = []): Promise<unknown> =>
      iface.decodeFunctionResult(fn, await this.#provider.call({ to, data: iface.encodeFunctionData(fn, args) }))[0];
    const [regPool, regData, regOracle, aTokenOfUsdc, underlying, aTokenPool, symbol, decimals, unit] = await Promise.all([
      one(ap, abi.addressesProvider, 'getPool'),
      one(ap, abi.addressesProvider, 'getPoolDataProvider'),
      one(ap, abi.addressesProvider, 'getPriceOracle'),
      one(AAVE_V3_BASE.dataProvider, abi.dataProvider, 'getReserveTokensAddresses', [USDC]),
      one(A_USDC, abi.aToken, 'UNDERLYING_ASSET_ADDRESS'),
      one(A_USDC, abi.aToken, 'POOL'),
      one(USDC, abi.erc20, 'symbol'),
      one(USDC, abi.erc20, 'decimals'),
      one(AAVE_V3_BASE.oracle, abi.oracle, 'BASE_CURRENCY_UNIT'),
    ]);
    const wrong: string[] = [];
    const expectAddress = (what: string, got: unknown, want: string): void => {
      if (typeof got !== 'string' || !sameAddress(got, want)) wrong.push(`${what} is ${String(got)}, expected ${want}`);
    };
    expectAddress("the registry's pool", regPool, POOL);
    expectAddress("the registry's data provider", regData, AAVE_V3_BASE.dataProvider);
    expectAddress("the registry's oracle", regOracle, AAVE_V3_BASE.oracle);
    expectAddress("the reserve's aToken", aTokenOfUsdc, A_USDC);
    expectAddress("the aToken's underlying token", underlying, USDC);
    expectAddress("the aToken's pool", aTokenPool, POOL);
    if (symbol !== 'USDC') wrong.push(`the token's symbol is ${String(symbol)}, expected USDC`);
    if (decimals !== BigInt(USDC_DECIMALS)) wrong.push(`the token has ${String(decimals)} decimals, expected ${USDC_DECIMALS}`);
    if (unit !== ORACLE_UNIT) wrong.push(`the oracle's unit is ${String(unit)}, expected ${ORACLE_UNIT}`);
    if (wrong.length > 0) throw new Refusal('deployment-mismatch', wrong.join('; '));
    this.#verified = true;
  }

  // ---------- money ----------

  /** One action at a time: a second call waits for the first, so an approval is never shared by two supplies. */
  execute(action: Action, callSeq: number): Promise<LendingActionReceipt> {
    // Copied on arrival: a caller that changes or reuses its object while the action waits its turn cannot
    // change what is sent.
    const copy = copyOf(action);
    const run = this.#queue.then(
      () => this.#run(copy, callSeq),
      () => this.#run(copy, callSeq),
    );
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #run(action: Action, callSeq: number): Promise<LendingActionReceipt> {
    // The off-switch comes first: while it is off nothing below runs, not even a read.
    if (this.#enabled !== true) {
      throw new Refusal('switched-off', 'this venue is built but not enabled; the owner turns it on by listing it in the leash, funding the Base wallet and constructing the adapter with enabled: true');
    }
    if (!this.#signer) throw new Refusal('no-signer', 'no wallet was given, so the adapter is read-only');
    if (action === null || typeof action !== 'object') throw new Refusal('bad-action', 'the action is not an object of plain data');
    if (action.venueId !== VENUE_ID) throw new Refusal('wrong-venue', `the action names ${String(action.venueId)}`);
    if (!Number.isSafeInteger(callSeq) || callSeq < 1) throw new Refusal('bad-action', `callSeq must be a positive whole number, got ${String(callSeq)}`);

    switch (action.kind) {
      case 'enter': {
        const amount = checkEnter(action);
        return this.#enter(amount, callSeq);
      }
      case 'exit': {
        const { fractionBps, min } = checkExit(action);
        return this.#exit(fractionBps, min, callSeq);
      }
      case 'collect':
        // Interest is not paid out separately: it grows the balance and leaves with it on exit.
        throw new Refusal('nothing-to-collect', 'interest accrues inside the supplied balance; there is nothing to collect and no transaction was sent');
      case 'swap':
        throw new Refusal('unsupported-action', 'a lending venue does not swap');
      default:
        throw new Refusal('unsupported-action', `unknown action kind ${String((action as { kind?: unknown }).kind)}`);
    }
  }

  /**
   * Confirms both connections are Base and the addresses are real, then returns the wallet with its own
   * address. That address is the only one money is supplied for or withdrawn to, and it is read here, from
   * the wallet this adapter was built with: no caller passes it in.
   */
  async #prepare(): Promise<{ signer: ChainSigner; me: string }> {
    const signer = this.#signer;
    if (!signer) throw new Refusal('no-signer', 'no wallet was given, so the adapter is read-only');
    if (!signer.provider) throw new Refusal('no-signer', 'the wallet is not connected to a provider');
    await this.requireBase(signer.provider, 'the wallet');
    // Reads decide what is sent, so both must see one chain state. Two endpoints can report the same chain id
    // and still differ (a local fork beside the real network), and the address checks below only vouch for the
    // connection they ran on. So the wallet must be connected through the very provider this adapter reads from.
    if (signer.provider !== this.#provider) {
      throw new Refusal('split-connection', 'the wallet is connected through a different provider than the one the adapter reads from; build the wallet on the same provider object');
    }
    await this.verifyDeployment();
    return { signer, me: getAddress(await signer.getAddress()) };
  }

  async #enter(amount: bigint, callSeq: number): Promise<LendingActionReceipt> {
    const { signer, me } = await this.#prepare();
    const status = await this.readStatus();
    if (!status.active) throw new Refusal('reserve-not-active', 'the USDC reserve is not active');
    if (status.paused) throw new Refusal('reserve-paused', 'the USDC reserve is paused');
    if (status.frozen) throw new Refusal('reserve-frozen', 'the USDC reserve is frozen and takes no new supply');
    if (status.supplyCap !== null && status.totalSupplied + amount > status.supplyCap) {
      throw new Refusal('supply-cap', `supplying ${amount} would pass the reserve's cap of ${status.supplyCap} (now ${status.totalSupplied})`);
    }
    const wallet = await this.balanceOf(USDC, me, status.block);
    if (wallet < amount) throw new Refusal('insufficient-balance', `the wallet holds ${wallet} USDC units, the action gives ${amount}`);

    let nonce = await signer.getNonce('pending');
    const steps: { step: StepName; rc: ChainReceipt }[] = [];

    // Step 1: an allowance for exactly this amount, to the pool and to nothing else.
    let approveRc: ChainReceipt;
    try {
      approveRc = await this.#send(signer, 'approve', USDC, abi.erc20.encodeFunctionData('approve', [POOL, amount]), nonce);
    } catch (err) {
      const f = asStepFailure(err, 'approve');
      throw new ExecutionError(`entering stopped at the approval: ${f.message}`, { step: 'approve', state: f.state, txIds: f.txId ? [f.txId] : [], allowance: f.state === 'unknown' ? 'maybe-open' : 'none' }, { cause: err });
    }
    steps.push({ step: 'approve', rc: approveRc });
    nonce += 1;

    // Step 2: supply for the signer's own address. If it fails, the allowance is taken back.
    let supplyRc: ChainReceipt;
    try {
      await this.waitForAllowance(me, amount);
      supplyRc = await this.#send(signer, 'supply', POOL, abi.pool.encodeFunctionData('supply', [USDC, amount, me, 0]), nonce);
    } catch (err) {
      const f = asStepFailure(err, 'supply');
      const txIds = [approveRc.hash, ...(f.txId ? [f.txId] : [])];
      let allowance: 'none' | 'maybe-open' = 'maybe-open';
      // When the supply's fate is unknown it may still be mined, so its nonce cannot be reused: leave the allowance and say so.
      if (f.state !== 'unknown') {
        try {
          const revokeRc = await this.#send(signer, 'revoke', USDC, abi.erc20.encodeFunctionData('approve', [POOL, 0n]), f.state === 'reverted' ? nonce + 1 : nonce);
          txIds.push(revokeRc.hash);
          allowance = 'none';
        } catch (revokeErr) {
          const r = asStepFailure(revokeErr, 'revoke');
          if (r.txId) txIds.push(r.txId);
        }
      }
      throw new ExecutionError(
        `entering stopped at the supply: ${f.message}. ${allowance === 'none' ? 'The allowance was taken back.' : `An allowance of ${amount} USDC units to the Aave pool may still be open.`} Read the position before trying again.`,
        { step: 'supply', state: f.state, txIds, allowance },
        { cause: err },
      );
    }
    steps.push({ step: 'supply', rc: supplyRc });

    const paid = sumTransfers(supplyRc, USDC, me, A_USDC);
    const receipt = await this.receipt('enter', callSeq, supplyRc, steps, [], [{ token: USDC, amount: paid }]);
    if (paid !== amount) {
      throw new ExecutionError(`the supply moved ${paid} USDC units, the action gave ${amount}`, { step: 'check', state: 'mined', txIds: steps.map((s) => s.rc.hash), allowance: 'maybe-open', receipt });
    }
    return receipt;
  }

  async #exit(fractionBps: number, min: bigint, callSeq: number): Promise<LendingActionReceipt> {
    const { signer, me } = await this.#prepare();
    const status = await this.readStatus();
    // A frozen reserve still pays withdrawals, and that is when leaving matters most, so frozen does not stop an exit.
    if (!status.active) throw new Refusal('reserve-not-active', 'the USDC reserve is not active');
    if (status.paused) throw new Refusal('reserve-paused', 'the USDC reserve is paused; Aave rejects withdrawals until it is unpaused');
    const balance = await this.balanceOf(A_USDC, me, status.block);
    if (balance === 0n) throw new Refusal('no-position', 'the wallet has nothing supplied here');
    const all = fractionBps === 10_000;
    const expected = all ? balance : fractionOf(balance, fractionBps);
    if (expected === 0n) throw new Refusal('bad-action', `${fractionBps} basis points of ${balance} units rounds to nothing`);
    if (min > expected) throw new Refusal('minimum-not-reachable', `the action asks for at least ${min} USDC units; this exit returns about ${expected}`);
    if (expected > status.availableLiquidity) {
      throw new Refusal('not-enough-liquidity', `the reserve can pay out ${status.availableLiquidity} USDC units now; this exit needs ${expected}`);
    }

    // A full exit asks for "everything", so interest earned up to the block it lands in leaves too and no dust stays.
    const data = abi.pool.encodeFunctionData('withdraw', [USDC, all ? MAX_UINT256 : expected, me]);
    const nonce = await signer.getNonce('pending');
    let rc: ChainReceipt;
    try {
      rc = await this.#send(signer, 'withdraw', POOL, data, nonce);
    } catch (err) {
      const f = asStepFailure(err, 'withdraw');
      throw new ExecutionError(`the withdrawal did not go through: ${f.message}. Read the position before trying again.`, { step: 'withdraw', state: f.state, txIds: f.txId ? [f.txId] : [], allowance: 'none' }, { cause: err });
    }
    const steps: { step: StepName; rc: ChainReceipt }[] = [{ step: 'withdraw', rc }];
    const got = sumTransfers(rc, USDC, A_USDC, me);
    const receipt = await this.receipt('exit', callSeq, rc, steps, [{ token: USDC, amount: got }], []);
    // A mined withdrawal always pays something. A receipt that shows no payment (its logs are missing or do not
    // match) is not passed on as a withdrawal of nothing: the caller is told to read the position instead.
    if (got === 0n || got < min || (!all && got !== expected)) {
      throw new ExecutionError(`the withdrawal's receipt shows ${got} USDC units returned; expected ${all ? `at least ${min > 0n ? min : 1n}` : expected}. Read the position before trying again.`, { step: 'check', state: 'mined', txIds: [rc.hash], allowance: 'none', receipt });
    }
    return receipt;
  }

  // ---------- helpers ----------

  private async requireBase(source: { getNetwork(): Promise<{ chainId: bigint }> }, what: string): Promise<void> {
    const { chainId } = await source.getNetwork();
    if (BigInt(chainId) !== BASE.chainId) throw new Refusal('wrong-chain', `${what} is connected to chain ${chainId}, not Base (${BASE.chainId})`);
  }

  private async latestBlock(): Promise<{ number: number; timestamp: number }> {
    const block = await this.#provider.getBlock('latest');
    if (!block) throw new Error(`${VENUE_ID}: the node returned no latest block`);
    return { number: block.number, timestamp: block.timestamp };
  }

  private async callAt(to: string, iface: typeof abi.erc20, fn: string, args: unknown[], block: number | 'latest') {
    return iface.decodeFunctionResult(fn, await this.#provider.call({ to, data: iface.encodeFunctionData(fn, args), blockTag: block }));
  }

  private async balanceOf(token: string, owner: string, block: number | 'latest'): Promise<bigint> {
    return (await this.callAt(token, abi.erc20, 'balanceOf', [owner], block))[0] as bigint;
  }

  private async readPrice(block: number): Promise<bigint> {
    const price = (await this.callAt(AAVE_V3_BASE.oracle, abi.oracle, 'getAssetPrice', [USDC], block))[0] as bigint;
    if (price <= 0n) throw new Error(`${VENUE_ID}: the oracle returned no price for USDC`);
    return price;
  }

  /** The reserve's totals and flags, all read at one block so they agree with each other. */
  private async readStatus(): Promise<ReserveStatus> {
    const block = await this.latestBlock();
    const dp = AAVE_V3_BASE.dataProvider;
    const [data, config, paused, caps, virtual, held] = await Promise.all([
      this.callAt(dp, abi.dataProvider, 'getReserveData', [USDC], block.number),
      this.callAt(dp, abi.dataProvider, 'getReserveConfigurationData', [USDC], block.number),
      this.callAt(dp, abi.dataProvider, 'getPaused', [USDC], block.number),
      this.callAt(dp, abi.dataProvider, 'getReserveCaps', [USDC], block.number),
      this.callAt(POOL, abi.pool, 'getVirtualUnderlyingBalance', [USDC], block.number),
      this.balanceOf(USDC, A_USDC, block.number),
    ]);
    return {
      block: block.number,
      timestamp: block.timestamp,
      totalSupplied: data.totalAToken as bigint,
      totalBorrowed: (data.totalStableDebt as bigint) + (data.totalVariableDebt as bigint),
      // Aave pays withdrawals out of the balance it accounts for, and cannot pay more than the aToken really holds.
      availableLiquidity: minBig(virtual[0] as bigint, held),
      supplyRateRay: data.liquidityRate as bigint,
      supplyCap: capInUnits(caps.supplyCap as bigint, USDC_DECIMALS),
      active: config.isActive as boolean,
      frozen: config.isFrozen as boolean,
      paused: paused[0] as boolean,
    };
  }

  /**
   * Public endpoints answer from several nodes; one may not have seen the approval's block yet. Waits until a
   * read shows exactly the allowance just approved: a different figure, larger ones included, is not this
   * approval. Nothing has been sent for the supply at this point, so a failure here is "not-sent".
   */
  private async waitForAllowance(owner: string, amount: bigint): Promise<void> {
    let last: unknown = new Error('the approval was mined but the allowance never showed up in a read');
    for (let i = 0; i < READ_RETRIES; i++) {
      try {
        const allowance = (await this.callAt(USDC, abi.erc20, 'allowance', [owner, POOL], 'latest'))[0] as bigint;
        if (allowance === amount) return;
      } catch (err) {
        last = err;
      }
      await sleep(this.pollMs);
    }
    throw new StepFailure('supply', 'not-sent', undefined, last);
  }

  /** Sends one transaction with a fixed nonce and waits for it. Throws a StepFailure that says how far it got. */
  async #send(signer: ChainSigner, step: StepName, to: string, data: string, nonce: number): Promise<ChainReceipt> {
    let tx: Awaited<ReturnType<ChainSigner['sendTransaction']>>;
    try {
      tx = await signer.sendTransaction({ to, data, nonce });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      throw new StepFailure(step, typeof code === 'string' && NOT_SENT_CODES.has(code) ? 'not-sent' : 'unknown', undefined, err);
    }
    let rc: ChainReceipt | null;
    try {
      rc = await tx.wait(1, this.confirmTimeoutMs);
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      throw new StepFailure(step, code === 'CALL_EXCEPTION' ? 'reverted' : 'unknown', tx.hash, err);
    }
    if (!rc) throw new StepFailure(step, 'unknown', tx.hash, new Error('no receipt'));
    if (rc.status !== 1) throw new StepFailure(step, 'reverted', rc.hash, new Error(`status ${String(rc.status)}`));
    return rc;
  }

  /**
   * What one transaction cost in ETH. On Base that is the L2 execution fee plus the L1 data fee, which the
   * node reports as `l1Fee` on the raw receipt.
   */
  private async feeOf(rc: ChainReceipt): Promise<{ fee: bigint; l1Included: boolean }> {
    const l2 = rc.gasUsed * rc.gasPrice;
    if (!this.#provider.send) return { fee: l2, l1Included: false };
    for (let i = 0; i < 3; i++) {
      try {
        const raw = (await this.#provider.send('eth_getTransactionReceipt', [rc.hash])) as { l1Fee?: unknown } | null;
        if (raw && typeof raw.l1Fee === 'string' && /^0x[0-9a-fA-F]+$/.test(raw.l1Fee)) return { fee: l2 + BigInt(raw.l1Fee), l1Included: true };
        if (raw) break; // the receipt is there and has no L1 fee field: this node does not report one
      } catch {
        // try again below
      }
      await sleep(this.pollMs);
    }
    return { fee: l2, l1Included: false };
  }

  /** The block's own timestamp. If the node will not give the block, the local clock stands in rather than losing the receipt. */
  private async minedAt(blockNumber: number): Promise<string> {
    for (let i = 0; i < READ_RETRIES; i++) {
      try {
        const block = await this.#provider.getBlock(blockNumber);
        if (block) return new Date(block.timestamp * 1000).toISOString();
      } catch {
        // try again below
      }
      await sleep(this.pollMs);
    }
    return new Date().toISOString();
  }

  private async receipt(
    action: 'enter' | 'exit',
    callSeq: number,
    main: ChainReceipt,
    steps: { step: StepName; rc: ChainReceipt }[],
    received: TokenAmount[],
    spent: TokenAmount[],
  ): Promise<LendingActionReceipt> {
    const fees = await Promise.all(steps.map((s) => this.feeOf(s.rc)));
    return {
      callSeq,
      action,
      venueId: VENUE_ID,
      txId: main.hash,
      consensusAt: await this.minedAt(main.blockNumber),
      url: `${BASE.explorer}/tx/${main.hash}`,
      received,
      spent,
      networkFee: { token: BASE.nativeCoin, amount: fees.reduce((sum, f) => sum + f.fee, 0n) },
      steps: steps.map((s, i) => ({ step: s.step, txId: s.rc.hash, fee: fees[i]!.fee })),
      l1FeeIncluded: fees.every((f) => f.l1Included),
    };
  }
}

// ---------- checks that need no network ----------

function onlyOne(list: unknown, what: string): TokenAmount {
  if (!Array.isArray(list) || list.length !== 1) throw new Refusal('bad-action', `${what} must name exactly one token`);
  const entry = list[0] as TokenAmount | null;
  if (!entry || typeof entry.token !== 'string' || typeof entry.amount !== 'bigint') throw new Refusal('bad-action', `${what} needs a token and a bigint amount`);
  return entry;
}

/** An optional floor in USDC. Returns 0 when the action sets none. */
function minimumUsdc(min: unknown): bigint {
  if (!Array.isArray(min)) throw new Refusal('bad-action', 'min must be a list');
  if (min.length === 0) return 0n;
  const entry = onlyOne(min, 'min');
  if (!sameAddress(entry.token, USDC)) throw new Refusal('bad-action', `min names ${entry.token}; this venue only pays USDC (${USDC})`);
  if (entry.amount < 0n) throw new Refusal('bad-action', 'min is negative');
  return entry.amount;
}

/** Returns the USDC amount to supply, or refuses. */
function checkEnter(action: Extract<Action, { kind: 'enter' }>): bigint {
  const give = onlyOne(action.give, 'give');
  if (!sameAddress(give.token, USDC)) throw new Refusal('bad-action', `give names ${give.token}; this venue only takes USDC (${USDC})`);
  if (give.amount <= 0n || give.amount >= MAX_UINT256) throw new Refusal('bad-action', `give must be a positive amount, got ${give.amount}`);
  if (action.range !== undefined) throw new Refusal('bad-action', 'a lending position has no price range');
  if (action.into !== undefined) throw new Refusal('not-supported', 'a lending position is not a pool position; an enter here supplies more and adds to no position by serial');
  // Aave has no minimum-out on a supply: it credits what it takes, one for one, and may round the credited balance
  // down by a wei or two. A floor up to the amount given counts as met; one above it can never be met.
  const min = minimumUsdc(action.min);
  if (min > give.amount) throw new Refusal('minimum-not-reachable', `min ${min} is more than the ${give.amount} given`);
  return give.amount;
}

function checkExit(action: Extract<Action, { kind: 'exit' }>): { fractionBps: number; min: bigint } {
  if (!isFractionBps(action.fractionBps)) throw new Refusal('bad-action', `fractionBps must be a whole number from 1 to 10000, got ${String(action.fractionBps)}`);
  return { fractionBps: action.fractionBps, min: minimumUsdc(action.min) };
}

/** A deep copy of an action. Anything that is not plain data (a function, say) cannot be one and comes back as null. */
function copyOf(action: Action): Action {
  try {
    return structuredClone(action);
  } catch {
    return null as unknown as Action;
  }
}

/** Adds up what `token` moved from one address to another in a transaction, from its Transfer events. */
function sumTransfers(rc: ChainReceipt, token: string, from: string, to: string): bigint {
  let sum = 0n;
  for (const log of rc.logs) {
    if (!sameAddress(log.address, token) || log.topics.length !== 3) continue;
    if (log.topics[0] !== TRANSFER_TOPIC || log.topics[1]?.toLowerCase() !== topicOf(from) || log.topics[2]?.toLowerCase() !== topicOf(to)) continue;
    sum += BigInt(log.data);
  }
  return sum;
}

function asStepFailure(err: unknown, step: StepName): StepFailure {
  return err instanceof StepFailure ? err : new StepFailure(step, 'unknown', undefined, err);
}
