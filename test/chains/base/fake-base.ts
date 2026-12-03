// An in-memory stand-in for Base with USDC and the Aave V3 USDC reserve on it. It answers the adapter's
// reads and applies its transactions, and it refuses what the real contracts refuse: a supply without an
// allowance or into a frozen, paused or full reserve, a withdrawal beyond the balance or the liquidity,
// anything on a paused reserve, a transaction with the wrong nonce. A frozen reserve still pays withdrawals.
//
// The function signatures below are written out again here, apart from the adapter's own, so a wrong
// argument order in the adapter shows up as a failed test rather than cancelling out.
import { Interface, id, toBeHex, zeroPadValue } from 'ethers';
import type { ChainLog, ChainReader, ChainReceipt, ChainSigner } from '../../../src/chains/base/aave-usdc.js';
import { AAVE_V3_BASE, USDC_BASE } from '../../../src/chains/base/addresses.js';

const token = new Interface([
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address,address) view returns (uint256)',
  'function approve(address,uint256) returns (bool)',
  'function UNDERLYING_ASSET_ADDRESS() view returns (address)',
  'function POOL() view returns (address)',
]);
const aave = new Interface([
  'function supply(address,uint256,address,uint16)',
  'function withdraw(address,uint256,address) returns (uint256)',
  'function getVirtualUnderlyingBalance(address) view returns (uint128)',
  'function getReserveData(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint40)',
  'function getReserveConfigurationData(address) view returns (uint256,uint256,uint256,uint256,uint256,bool,bool,bool,bool,bool)',
  'function getPaused(address) view returns (bool)',
  'function getReserveCaps(address) view returns (uint256,uint256)',
  'function getReserveTokensAddresses(address) view returns (address,address,address)',
  'function getPool() view returns (address)',
  'function getPoolDataProvider() view returns (address)',
  'function getPriceOracle() view returns (address)',
  'function getAssetPrice(address) view returns (uint256)',
  'function BASE_CURRENCY_UNIT() view returns (uint256)',
]);

const MAX = (1n << 256n) - 1n;
const TRANSFER = id('Transfer(address,address,uint256)');
const lc = (a: string): string => a.toLowerCase();
const USDC = lc(USDC_BASE);
const A_USDC = lc(AAVE_V3_BASE.aUsdc);
const POOL = lc(AAVE_V3_BASE.pool);
const DATA = lc(AAVE_V3_BASE.dataProvider);
const REGISTRY = lc(AAVE_V3_BASE.addressesProvider);
const ORACLE = lc(AAVE_V3_BASE.oracle);
const ZERO = '0x0000000000000000000000000000000000000000';

export type TxKind = 'approve' | 'supply' | 'withdraw';
export interface SentTx {
  from: string;
  to: string;
  nonce: number;
  kind: TxKind;
  args: unknown[]; // decoded with this file's own signatures
  outcome: 'mined' | 'reverted' | 'rejected' | 'lost';
  hash?: string;
}
/** What to do with the next transaction of a kind: reject it before it is sent, mine it as a failure, or lose sight of it. */
export type Fault = 'reject' | 'revert' | 'lose';

function rpcError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export class FakeBase {
  chainId = 8453n;
  blockNumber = 1_000;
  timestamp = 1_800_000_000;
  gasUsed = 100_000n;
  gasPrice = 5_000_000n;
  /** The extra L1 data fee Base adds to each receipt, or null for a node that reports none. */
  l1Fee: bigint | null = 3_000_000_000n;
  /** True for a node that hands back receipts without their event logs. The transaction still takes effect. */
  dropLogs = false;

  reserve = {
    active: true,
    frozen: false,
    paused: false,
    supplyCapWhole: 230_000_000n, // whole USDC; 0 = no cap
    otherSupplied: 150_000_000_000_000n, // what everyone else supplied
    totalBorrowed: 135_000_000_000_000n,
    liquidityRate: 40_321_032_356_419_116_491_223_667n, // about 4.03% a year
    price: 99_977_445n, // dollars, 8 decimals
    virtualBalance: null as bigint | null, // null = the same as the USDC the aToken holds
  };
  /** What the registry answers; tests change one to model a stale hard-coded address. */
  registry = { pool: AAVE_V3_BASE.pool as string, dataProvider: AAVE_V3_BASE.dataProvider as string, oracle: AAVE_V3_BASE.oracle as string };
  usdcSymbol = 'USDC';

  readonly usdc = new Map<string, bigint>([[A_USDC, 15_000_000_000_000n]]);
  readonly aUsdc = new Map<string, bigint>();
  readonly allowances = new Map<string, bigint>();
  readonly nonces = new Map<string, number>();
  readonly sent: SentTx[] = [];
  readonly reads: { to: string; blockTag: unknown }[] = [];
  readonly faults = new Map<TxKind, Fault[]>();
  private readonly receipts = new Map<string, ChainReceipt>();

  // ----- test controls -----

  fund(owner: string, amount: bigint): void {
    this.usdc.set(lc(owner), this.usdcOf(owner) + amount);
  }
  usdcOf(owner: string): bigint {
    return this.usdc.get(lc(owner)) ?? 0n;
  }
  suppliedOf(owner: string): bigint {
    return this.aUsdc.get(lc(owner)) ?? 0n;
  }
  allowanceOf(owner: string, spender: string): bigint {
    return this.allowances.get(`${lc(owner)}>${lc(spender)}`) ?? 0n;
  }
  /** Grows every supplied balance by `bps` basis points, as interest does. */
  accrue(bps: bigint): void {
    for (const [k, v] of this.aUsdc) this.aUsdc.set(k, v + (v * bps) / 10_000n);
    this.reserve.otherSupplied += (this.reserve.otherSupplied * bps) / 10_000n;
  }
  failNext(kind: TxKind, fault: Fault): void {
    this.faults.set(kind, [...(this.faults.get(kind) ?? []), fault]);
  }
  mined(): SentTx[] {
    return this.sent.filter((t) => t.outcome === 'mined');
  }

  // ----- the two faces the adapter sees -----

  reader(opts: { rawReceipts?: boolean } = {}): ChainReader {
    const reader: ChainReader = {
      getNetwork: async () => ({ chainId: this.chainId }),
      getBlock: async (tag) => {
        const number = tag === 'latest' ? this.blockNumber : tag;
        return number > this.blockNumber ? null : { number, timestamp: this.timestamp - 2 * (this.blockNumber - number) };
      },
      call: async (tx) => {
        this.reads.push({ to: lc(tx.to), blockTag: tx.blockTag });
        return this.read(lc(tx.to), tx.data);
      },
    };
    if (opts.rawReceipts !== false) {
      reader.send = async (method, params) => {
        if (method !== 'eth_getTransactionReceipt') throw new Error(`fake: no ${method}`);
        const rc = this.receipts.get(String(params[0]));
        if (!rc) return null;
        return this.l1Fee === null ? { transactionHash: rc.hash } : { transactionHash: rc.hash, l1Fee: '0x' + this.l1Fee.toString(16) };
      };
    }
    return reader;
  }

  /** A wallet on this chain. Pass the reader it is connected through; without one it gets a connection of its own. */
  signer(address: string, opts: { chainId?: bigint; provider?: ChainReader } = {}): ChainSigner {
    const from = lc(address);
    return {
      provider: opts.provider ?? { getNetwork: async () => ({ chainId: opts.chainId ?? this.chainId }) },
      getAddress: async () => address,
      getNonce: async () => this.nonces.get(from) ?? 0,
      sendTransaction: async (tx) => this.submit(from, lc(tx.to), tx.data, tx.nonce),
    };
  }

  // ----- reads -----

  private totalSupplied(): bigint {
    let sum = this.reserve.otherSupplied;
    for (const v of this.aUsdc.values()) sum += v;
    return sum;
  }

  private read(to: string, data: string): string {
    const sel = data.slice(0, 10);
    const is = (iface: Interface, fn: string): boolean => iface.getFunction(fn)!.selector === sel;
    const out = (iface: Interface, fn: string, values: unknown[]): string => iface.encodeFunctionResult(fn, values);
    const arg = (iface: Interface, fn: string): unknown[] => [...iface.decodeFunctionData(fn, data)];
    const mustBeUsdc = (a: unknown): void => {
      if (lc(String(a)) !== USDC) throw rpcError('CALL_EXCEPTION', 'execution reverted: unknown reserve');
    };

    if (to === USDC || to === A_USDC) {
      const book = to === USDC ? this.usdc : this.aUsdc;
      if (is(token, 'balanceOf')) return out(token, 'balanceOf', [book.get(lc(String(arg(token, 'balanceOf')[0]))) ?? 0n]);
      if (to === USDC && is(token, 'symbol')) return out(token, 'symbol', [this.usdcSymbol]);
      if (to === USDC && is(token, 'decimals')) return out(token, 'decimals', [6]);
      if (to === USDC && is(token, 'allowance')) {
        const [owner, spender] = arg(token, 'allowance');
        return out(token, 'allowance', [this.allowanceOf(String(owner), String(spender))]);
      }
      if (to === A_USDC && is(token, 'UNDERLYING_ASSET_ADDRESS')) return out(token, 'UNDERLYING_ASSET_ADDRESS', [USDC_BASE]);
      if (to === A_USDC && is(token, 'POOL')) return out(token, 'POOL', [AAVE_V3_BASE.pool]);
    }
    if (to === POOL && is(aave, 'getVirtualUnderlyingBalance')) {
      mustBeUsdc(arg(aave, 'getVirtualUnderlyingBalance')[0]);
      return out(aave, 'getVirtualUnderlyingBalance', [this.reserve.virtualBalance ?? this.usdcOf(A_USDC)]);
    }
    if (to === DATA) {
      const r = this.reserve;
      if (is(aave, 'getReserveData')) {
        mustBeUsdc(arg(aave, 'getReserveData')[0]);
        return out(aave, 'getReserveData', [0n, 0n, this.totalSupplied(), 0n, r.totalBorrowed, r.liquidityRate, 0n, 0n, 0n, 10n ** 27n, 10n ** 27n, this.timestamp]);
      }
      if (is(aave, 'getReserveConfigurationData')) {
        mustBeUsdc(arg(aave, 'getReserveConfigurationData')[0]);
        return out(aave, 'getReserveConfigurationData', [6n, 7500n, 7800n, 10500n, 1000n, true, true, false, r.active, r.frozen]);
      }
      if (is(aave, 'getPaused')) return out(aave, 'getPaused', [r.paused]);
      if (is(aave, 'getReserveCaps')) return out(aave, 'getReserveCaps', [195_000_000n, r.supplyCapWhole]);
      if (is(aave, 'getReserveTokensAddresses')) return out(aave, 'getReserveTokensAddresses', [AAVE_V3_BASE.aUsdc, ZERO, ZERO]);
    }
    if (to === REGISTRY) {
      if (is(aave, 'getPool')) return out(aave, 'getPool', [this.registry.pool]);
      if (is(aave, 'getPoolDataProvider')) return out(aave, 'getPoolDataProvider', [this.registry.dataProvider]);
      if (is(aave, 'getPriceOracle')) return out(aave, 'getPriceOracle', [this.registry.oracle]);
    }
    if (to === ORACLE) {
      if (is(aave, 'getAssetPrice')) return out(aave, 'getAssetPrice', [this.reserve.price]);
      if (is(aave, 'BASE_CURRENCY_UNIT')) return out(aave, 'BASE_CURRENCY_UNIT', [100_000_000n]);
    }
    throw rpcError('CALL_EXCEPTION', `execution reverted: fake has no ${sel} at ${to}`);
  }

  // ----- transactions -----

  private decode(to: string, data: string): { kind: TxKind; args: unknown[] } {
    const sel = data.slice(0, 10);
    if (to === USDC && sel === token.getFunction('approve')!.selector) return { kind: 'approve', args: [...token.decodeFunctionData('approve', data)] };
    if (to === POOL && sel === aave.getFunction('supply')!.selector) return { kind: 'supply', args: [...aave.decodeFunctionData('supply', data)] };
    if (to === POOL && sel === aave.getFunction('withdraw')!.selector) return { kind: 'withdraw', args: [...aave.decodeFunctionData('withdraw', data)] };
    throw new Error(`fake: the adapter sent a transaction it should never send: ${sel} to ${to}`);
  }

  /** Checks a transaction the way the contracts would and returns the change to apply. Throws on anything they reject. */
  private plan(from: string, kind: TxKind, args: unknown[]): () => ChainLog[] {
    const revert = (why: string): never => {
      throw rpcError('CALL_EXCEPTION', `execution reverted: ${why}`);
    };
    const r = this.reserve;
    const transferLog = (a: string, b: string, value: bigint): ChainLog => ({
      address: USDC_BASE,
      topics: [TRANSFER, zeroPadValue(a, 32), zeroPadValue(b, 32)],
      data: toBeHex(value, 32),
    });
    if (kind === 'approve') {
      const [spender, amount] = args as [string, bigint];
      return () => {
        this.allowances.set(`${from}>${lc(spender)}`, amount);
        return [];
      };
    }
    if (kind === 'supply') {
      const [asset, amount, onBehalfOf] = args as [string, bigint, string];
      if (lc(asset) !== USDC) revert('unknown reserve');
      if (amount === 0n) revert('invalid amount');
      if (!r.active) revert('reserve inactive');
      if (r.paused) revert('reserve paused');
      if (r.frozen) revert('reserve frozen');
      if (r.supplyCapWhole !== 0n && this.totalSupplied() + amount > r.supplyCapWhole * 1_000_000n) revert('supply cap exceeded');
      if (this.allowanceOf(from, POOL) < amount) revert('ERC20: transfer amount exceeds allowance');
      if (this.usdcOf(from) < amount) revert('ERC20: transfer amount exceeds balance');
      return () => {
        this.allowances.set(`${from}>${POOL}`, this.allowanceOf(from, POOL) - amount);
        this.usdc.set(from, this.usdcOf(from) - amount);
        this.usdc.set(A_USDC, this.usdcOf(A_USDC) + amount);
        this.aUsdc.set(lc(onBehalfOf), this.suppliedOf(onBehalfOf) + amount);
        return [transferLog(from, A_USDC, amount)];
      };
    }
    const [asset, asked, to] = args as [string, bigint, string];
    if (lc(asset) !== USDC) revert('unknown reserve');
    if (!r.active) revert('reserve inactive');
    if (r.paused) revert('reserve paused');
    const balance = this.suppliedOf(from);
    const amount = asked === MAX ? balance : asked;
    if (amount === 0n) revert('invalid amount');
    if (amount > balance) revert('not enough available user balance');
    if (amount > (r.virtualBalance ?? this.usdcOf(A_USDC)) || amount > this.usdcOf(A_USDC)) revert('not enough liquidity');
    return () => {
      this.aUsdc.set(from, balance - amount);
      this.usdc.set(A_USDC, this.usdcOf(A_USDC) - amount);
      this.usdc.set(lc(to), this.usdcOf(to) + amount);
      return [transferLog(A_USDC, lc(to), amount)];
    };
  }

  private async submit(from: string, to: string, data: string, nonce: number): Promise<{ hash: string; wait(): Promise<ChainReceipt | null> }> {
    const { kind, args } = this.decode(to, data);
    const record: SentTx = { from, to, nonce, kind, args, outcome: 'rejected' };
    this.sent.push(record);
    const expected = this.nonces.get(from) ?? 0;
    if (nonce !== expected) throw rpcError('NONCE_EXPIRED', `nonce ${nonce} is not the next one (${expected})`);
    const fault = this.faults.get(kind)?.shift();
    if (fault === 'reject') throw rpcError('CALL_EXCEPTION', 'execution reverted: injected');

    let apply: (() => ChainLog[]) | null = null;
    try {
      apply = this.plan(from, kind, args);
    } catch (err) {
      if (fault !== 'revert') throw err; // the node's gas estimate fails, so nothing is broadcast
    }
    // From here the transaction is on its way and its nonce is used.
    this.nonces.set(from, expected + 1);
    this.blockNumber += 1;
    this.timestamp += 2;
    const hash = id(`fake-tx-${this.sent.length}`);
    record.hash = hash;
    if (fault === 'lose') {
      record.outcome = 'lost';
      return { hash, wait: async () => Promise.reject(rpcError('TIMEOUT', 'wait for transaction timeout')) };
    }
    const ok = apply !== null && fault !== 'revert';
    const logs = ok ? apply!() : [];
    const rc: ChainReceipt = { hash, status: ok ? 1 : 0, gasUsed: this.gasUsed, gasPrice: this.gasPrice, blockNumber: this.blockNumber, logs: this.dropLogs ? [] : logs };
    this.receipts.set(hash, rc);
    record.outcome = ok ? 'mined' : 'reverted';
    return { hash, wait: async () => (ok ? rc : Promise.reject(Object.assign(rpcError('CALL_EXCEPTION', 'transaction execution reverted'), { receipt: rc }))) };
  }
}
