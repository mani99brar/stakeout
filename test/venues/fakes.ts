// A small in-memory stand-in for the mirror node, SaucerSwap V2's contracts and the transaction sender.
// It refuses what the real services refuse: calls without an allowance, without the mint fee, past their
// deadline, under their minimums, a decrease or collect from someone who does not own the position, or paying
// a token to an account that cannot hold it. A dry run of a mint stops at the NFT step, as the real mirror
// node's does. An addition to a position (increaseLiquidity) is accepted as the real manager accepts it: from
// any caller, into a closed or out-of-range position, with a dry run that runs to the end
// (test/venues/mainnet-read.live.test.ts pins each of these against the testnet manager).
import { getAddress } from 'ethers';
import { NETWORKS, longZero, type Network } from '../../src/config.js';
import { erc20Abi, factoryAbi, poolAbi, positionManagerAbi, quoterAbi, swapRouterAbi } from '../../src/venues/abis.js';
import { CallReverted, NotFound, TxFailed, VenueRefused, type CallRequest, type ChainReader, type TxOutcome, type TxSender } from '../../src/venues/ports.js';
import { amountsForLiquidity, mintOutcome, sqrtRatioAtTick, tickAtSqrtRatio } from '../../src/venues/v3-math.js';

class Revert extends Error {}

export interface FakeAccount {
  id: string;
  evm: string;
  unlimitedAuto: boolean; // can receive any token without associating first
}

export interface FakePool {
  id: string;
  address: string;
  token0: string; // token ids
  token1: string;
  fee: number;
  spacing: number;
  sqrtPriceX96: bigint;
  liquidity: bigint; // liquidity from other providers, always in range
}

interface FakePosition {
  owner: string;
  pool: string;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  owed: [bigint, bigint];
}

interface State {
  hbar: Map<string, bigint>;
  tokens: Map<string, bigint>; // `${tokenId}|${address}`
  allowances: Map<string, bigint>; // `${tokenId}|${owner}|${spender}`
  associated: Set<string>; // `${address}|${tokenId}`
  positions: Map<number, FakePosition>;
  nextSerial: number;
  pools: Map<string, FakePool>;
}

export interface SentRecord {
  from: string;
  kind: 'call' | 'approve' | 'associate';
  contractId?: string;
  data?: string;
  value?: bigint;
  tokenId?: string;
  spenderId?: string;
  amount?: bigint;
  failed?: string;
  txId?: string; // set once the transaction reached consensus, failed or not
  // What the transaction did to its payer, as its record on the mirror node shows it: the fee charged, the
  // payer's net HBAR change with that fee in it, and its net change per token. Set once it reached consensus.
  effect?: { feeTinybar: bigint; hbarDelta: bigint; tokenDeltas: Record<string, bigint> };
}

const lower = (address: string): string => address.toLowerCase();
const NETWORK_FEE = 500_000n; // flat stand-in for the network fee of any transaction

export class FakeWorld implements ChainReader {
  readonly network: Network;
  readonly cfg;
  readonly tokenInfo = new Map<string, { symbol: string; decimals: number }>();
  readonly accounts = new Map<string, FakeAccount>();
  readonly sent: SentRecord[] = [];
  /** Every dry run asked of the chain, for tests that check one happened. */
  readonly dryRuns: CallRequest[] = [];
  mintFeeTinycents = 500_000_000n;
  rate = { cent_equivalent: 150_000, hbar_equivalent: 30_000 }; // 5 cents per HBAR
  nowSeconds = 1_800_000_000;
  /**
   * What the network charges, per kind of transaction, in tinybars. Flat by default; tests of the fee checks set
   * the figures measured on testnet.
   */
  fees: { call: bigint; approve: bigint; associate: bigint } = { call: NETWORK_FEE, approve: NETWORK_FEE, associate: NETWORK_FEE };
  /** The gas price in tinybars. A node refuses a contract call at precheck unless the payer holds gas limit x price + value. */
  gasPriceTinybar = 173n;
  /** Transactions the mirror node lists beside the ones sent here, such as the SDK's payments for queries. */
  readonly extraTransactions: { transaction_id: string; consensus_timestamp: string; [field: string]: unknown }[] = [];
  /** How many dry runs still see no allowances, standing in for a mirror node that is a few seconds behind. */
  staleDryRuns = 0;
  private state: State = {
    hbar: new Map(),
    tokens: new Map(),
    allowances: new Map(),
    associated: new Set(),
    positions: new Map(),
    nextSerial: 1,
    pools: new Map(),
  };
  private txCounter = 0;

  constructor(network: Network = 'testnet') {
    this.network = network;
    this.cfg = NETWORKS[network];
    this.tokenInfo.set(this.cfg.tokens.usdc, { symbol: 'USDC', decimals: 6 });
    this.tokenInfo.set(this.cfg.tokens.whbar, { symbol: 'WHBAR', decimals: 8 });
  }

  // ----- setup -----

  get manager(): string {
    return lower(longZero(this.cfg.saucer.positionManager));
  }
  get router(): string {
    return lower(longZero(this.cfg.saucer.swapRouter));
  }

  addToken(id: string, symbol: string, decimals: number): void {
    this.tokenInfo.set(id, { symbol, decimals });
  }

  addAccount(id: string, evm: string, hbar: bigint, unlimitedAuto = true): FakeAccount {
    const account = { id, evm: lower(evm), unlimitedAuto };
    this.accounts.set(id, account);
    this.state.hbar.set(account.evm, hbar);
    return account;
  }

  addPool(pool: Omit<FakePool, 'address' | 'sqrtPriceX96'> & { address: string; tick: number }, reserves: [bigint, bigint]): FakePool {
    const made: FakePool = { ...pool, address: lower(pool.address), sqrtPriceX96: sqrtRatioAtTick(pool.tick) };
    this.state.pools.set(made.id, made);
    this.credit(made.token0, made.address, reserves[0]);
    this.credit(made.token1, made.address, reserves[1]);
    return made;
  }

  give(account: FakeAccount, tokenId: string, amount: bigint): void {
    this.state.associated.add(`${account.evm}|${tokenId}`);
    this.credit(tokenId, account.evm, amount);
  }

  /** Sets an account's HBAR, as a transfer by its owner would. */
  setHbar(account: FakeAccount, tinybar: bigint): void {
    this.state.hbar.set(account.evm, tinybar);
  }

  /** Moves a pool's price, as trading by others would between a plan and its execution. */
  setTick(poolId: string, tick: number): void {
    this.poolById(poolId).sqrtPriceX96 = sqrtRatioAtTick(tick);
  }

  /**
   * Hands a position NFT from its holder to another account, in a transfer `payer` paid for, and writes the row
   * the mirror node lists for it. The holder must be the payer or have let the payer move it; that is not
   * modelled, as the tests only need the history the transfer leaves.
   */
  transferPosition(serial: number, to: FakeAccount, payer: FakeAccount): void {
    const p = this.state.positions.get(serial);
    if (!p) throw new Error(`no position NFT ${serial}`);
    const from = [...this.accounts.values()].find((a) => a.evm === p.owner);
    p.owner = to.evm;
    const counter = ++this.txCounter;
    const nanos = String(counter).padStart(9, '0');
    const rows = this.nftRows.get(serial) ?? [];
    rows.push({
      // The same time scheme as recordMints, so rows sort by when they happened.
      consensus_timestamp: `${this.nowSeconds}.${String(counter * 10).padStart(9, '0')}`,
      is_approval: false,
      nonce: 0,
      receiver_account_id: to.id,
      sender_account_id: from?.id ?? null,
      transaction_id: `${payer.id}-${this.nowSeconds}-${nanos}`,
      type: 'CRYPTOTRANSFER',
    });
    this.nftRows.set(serial, rows);
  }

  // ----- inspection -----

  hbarOf(address: string): bigint {
    return this.state.hbar.get(lower(address)) ?? 0n;
  }
  tokenOf(tokenId: string, address: string): bigint {
    return this.state.tokens.get(`${tokenId}|${lower(address)}`) ?? 0n;
  }
  allowanceOf(tokenId: string, owner: string, spender: string): bigint {
    return this.state.allowances.get(`${tokenId}|${lower(owner)}|${lower(spender)}`) ?? 0n;
  }
  /** Every allowance that is not zero right now. */
  openAllowances(): string[] {
    return [...this.state.allowances].filter(([, amount]) => amount > 0n).map(([key]) => key);
  }
  /** A pool as it stands, for tests that answer for it over HTTP. */
  poolOf(poolId: string): FakePool {
    const pool = this.state.pools.get(poolId);
    if (!pool) throw new Error(`no pool ${poolId}`);
    return pool;
  }

  /** The open positions of one owner. */
  positionsOf(owner: string): FakePosition[] {
    return [...this.state.positions.values()].filter((p) => p.owner === lower(owner) && p.liquidity > 0n);
  }

  positionCount(): number {
    return this.state.positions.size;
  }

  sender(account: FakeAccount): TxSender {
    return new FakeSender(this, account);
  }

  // ----- ChainReader -----

  async get<T>(path: string): Promise<T> {
    const url = new URL(path, 'http://mirror');
    const parts = url.pathname.split('/').filter(Boolean).slice(2); // drop api, v1
    const tokenFilter = url.searchParams.get('token.id');
    if (parts[0] === 'contracts' && parts[1]) {
      const pool = this.state.pools.get(parts[1]);
      if (pool) return { evm_address: pool.address } as T;
    }
    if (parts[0] === 'tokens' && parts[1] === this.cfg.saucer.positionNft && parts[2] === 'nfts' && parts[4] === 'transactions') return this.nftTransactions(Number(parts[3]), url) as T;
    if (parts[0] === 'tokens' && parts[1]) {
      const info = this.tokenInfo.get(parts[1]);
      if (info) return { symbol: info.symbol, decimals: String(info.decimals), type: 'FUNGIBLE_COMMON' } as T;
    }
    if (parts[0] === 'transactions' && !parts[1]) {
      // The agent's own transactions since a time, as the mirror node lists them (payer first in the id).
      const account = url.searchParams.get('account.id');
      const since = Number((url.searchParams.get('timestamp') ?? 'gte:0').replace(/^gte:/, ''));
      const name = { call: 'CONTRACTCALL', approve: 'CRYPTOAPPROVEALLOWANCE', associate: 'TOKENASSOCIATE' } as const;
      const transactions = this.sent
        .filter((r) => r.txId && r.from === account && Number(r.txId.split('@')[1]!.split('.')[0]) >= since)
        .map((r) => {
          const [payer, time] = r.txId!.split('@') as [string, string];
          const [sec, nanos] = time.split('.') as [string, string];
          return { transaction_id: `${payer}-${sec}-${nanos}`, name: name[r.kind], result: r.failed ? 'CONTRACT_REVERT_EXECUTED' : 'SUCCESS', consensus_timestamp: `${sec}.${nanos}` };
        });
      const extra = this.extraTransactions.filter((r) => r.transaction_id.startsWith(`${account}-`) && Number(r.consensus_timestamp.split('.')[0]) >= since);
      return { transactions: [...transactions, ...extra], links: { next: null } } as T;
    }
    if (parts[0] === 'transactions' && parts[1]) return this.transactionRecords(path, parts[1]) as T;
    if (parts[0] === 'network' && parts[1] === 'exchangerate') return { current_rate: this.rate, next_rate: this.rate } as T;
    if (parts[0] === 'accounts' && parts[1]) {
      const account = this.accounts.get(parts[1]) ?? [...this.accounts.values()].find((a) => a.evm === lower(parts[1]!));
      if (account) {
        if (parts[2] === 'nfts') {
          const nfts = [...this.state.positions]
            .filter(([, p]) => p.owner === account.evm && tokenFilter === this.cfg.saucer.positionNft)
            .map(([serial]) => ({ serial_number: serial, deleted: false }));
          return { nfts, links: { next: null } } as T;
        }
        if (parts[2] === 'tokens') {
          const has = tokenFilter !== null && this.state.associated.has(`${account.evm}|${tokenFilter}`);
          return { tokens: has ? [{ token_id: tokenFilter, balance: Number(this.tokenOf(tokenFilter!, account.evm)) }] : [], links: { next: null } } as T;
        }
        return {
          account: account.id,
          evm_address: account.evm,
          max_automatic_token_associations: account.unlimitedAuto ? -1 : 0,
          balance: { balance: Number(this.hbarOf(account.evm)) },
        } as T;
      }
    }
    throw new NotFound(path);
  }

  /**
   * One transaction by its id, as the mirror node's /api/v1/transactions/{id} lists it: the transaction itself
   * (nonce 0) with its fee and every HBAR movement netted per account, then one record per token-service step
   * inside it (nonce 1, 2 ...), each naming the transaction's consensus time as its parent and charged nothing,
   * as the testnet records in test/watch/fixtures/trading-pool.testnet.json show. Only the payer's own side and
   * one counterparty are modelled. Like the real service: an id not in the 0.0.N-seconds-nanos form is a bad
   * request, and an id it has never seen is not found.
   */
  private transactionRecords(path: string, id: string): { transactions: unknown[] } {
    const m = /^(\d+\.\d+\.\d+)-(\d+)-(\d+)$/.exec(id);
    if (!m) throw new Error(`mirror node answered 400 for ${path}`);
    const extra = this.extraTransactions.filter((r) => r.transaction_id === id);
    if (extra.length > 0) return { transactions: extra };
    const record = this.sent.find((r) => r.txId === `${m[1]}@${m[2]}.${m[3]}`);
    if (!record?.effect) throw new NotFound(path);
    const { feeTinybar, hbarDelta, tokenDeltas } = record.effect;
    const payer = m[1]!;
    const at = `${m[2]}.${m[3]}`;
    const counterparty = record.contractId ?? record.spenderId ?? '0.0.98';
    const name = { call: 'CONTRACTCALL', approve: 'CRYPTOAPPROVEALLOWANCE', associate: 'TOKENASSOCIATE' } as const;
    const moved = -(hbarDelta + feeTinybar); // what went to the other side, apart from the fee
    const top = {
      transaction_id: id,
      consensus_timestamp: at,
      parent_consensus_timestamp: null,
      nonce: 0,
      scheduled: false,
      name: name[record.kind],
      result: record.failed ? 'CONTRACT_REVERT_EXECUTED' : 'SUCCESS',
      charged_tx_fee: Number(feeTinybar),
      transfers: [
        { account: payer, amount: Number(hbarDelta), is_approval: false },
        { account: '0.0.802', amount: Number(feeTinybar), is_approval: false },
        ...(moved !== 0n ? [{ account: counterparty, amount: Number(moved), is_approval: false }] : []),
      ],
      token_transfers: [],
      nft_transfers: [],
    };
    const children = Object.entries(tokenDeltas).map(([tokenId, delta], i) => ({
      transaction_id: id,
      consensus_timestamp: `${m[2]}.${String(Number(m[3]) + i + 1).padStart(9, '0')}`,
      parent_consensus_timestamp: at,
      nonce: i + 1,
      scheduled: false,
      name: 'CRYPTOTRANSFER',
      result: 'SUCCESS',
      charged_tx_fee: 0,
      transfers: [],
      token_transfers: [
        { token_id: tokenId, account: payer, amount: Number(delta), is_approval: false },
        { token_id: tokenId, account: counterparty, amount: Number(-delta), is_approval: false },
      ],
      nft_transfers: [],
    }));
    return { transactions: [top, ...children] };
  }

  async call(req: CallRequest): Promise<string> {
    if (req.from) this.dryRuns.push(req);
    const saved = this.state;
    this.state = cloneState(saved);
    const stale = req.from !== undefined && this.staleDryRuns > 0;
    if (stale) {
      this.staleDryRuns--;
      this.state.allowances.clear();
    }
    try {
      return this.run(lower(req.from ?? '0x0000000000000000000000000000000000000000'), lower(req.to), req.data, req.valueTinybar ?? 0n, true);
    } catch (err) {
      if (err instanceof Revert) throw new CallReverted(err.message, '');
      throw err;
    } finally {
      this.state = saved; // a dry run changes nothing
    }
  }

  // ----- sending (used by FakeSender) -----

  execute(account: FakeAccount, req: { contractId: string; data: string; gas: number; payableTinybar?: bigint }): TxOutcome {
    const record: SentRecord = { from: account.id, kind: 'call', contractId: req.contractId, data: req.data, value: req.payableTinybar ?? 0n };
    this.sent.push(record);
    // The node's precheck: the payer must hold what the gas limit could cost, and the value it sends. A refused
    // transaction never reaches consensus: no id, no fee, nothing moves.
    const need = BigInt(req.gas) * this.gasPriceTinybar + (req.payableTinybar ?? 0n);
    if (this.hbarOf(account.evm) < need) {
      record.failed = 'INSUFFICIENT_PAYER_BALANCE';
      throw new TxFailed('INSUFFICIENT_PAYER_BALANCE', 'refused by the node before it ran', null, true);
    }
    return this.transact(account, record, () => this.run(account.evm, lower(longZero(req.contractId)), req.data, req.payableTinybar ?? 0n, false), this.fees.call);
  }

  /** The precheck of a transaction with no gas: the payer must hold its fee. */
  private precheckFee(account: FakeAccount, record: SentRecord, fee: bigint): void {
    if (this.hbarOf(account.evm) >= fee) return;
    record.failed = 'INSUFFICIENT_PAYER_BALANCE';
    throw new TxFailed('INSUFFICIENT_PAYER_BALANCE', 'refused by the node before it ran', null, true);
  }

  approve(account: FakeAccount, req: { tokenId: string; spenderId: string; amount: bigint }): TxOutcome {
    const record: SentRecord = { from: account.id, kind: 'approve', ...req };
    this.sent.push(record);
    this.precheckFee(account, record, this.fees.approve);
    return this.transact(account, record, () => {
      if (!this.state.associated.has(`${account.evm}|${req.tokenId}`)) throw new Revert('TOKEN_NOT_ASSOCIATED_TO_ACCOUNT');
      this.state.allowances.set(`${req.tokenId}|${account.evm}|${lower(longZero(req.spenderId))}`, req.amount);
      return null;
    }, this.fees.approve);
  }

  associate(account: FakeAccount, tokenIds: string[]): TxOutcome {
    const record: SentRecord = { from: account.id, kind: 'associate', tokenId: tokenIds.join(',') };
    this.sent.push(record);
    this.precheckFee(account, record, this.fees.associate);
    return this.transact(account, record, () => {
      for (const tokenId of tokenIds) this.state.associated.add(`${account.evm}|${tokenId}`);
      return null;
    }, this.fees.associate);
  }

  private transact(account: FakeAccount, record: SentRecord, body: () => string | null, fee: bigint = NETWORK_FEE): TxOutcome {
    const txId = `${account.id}@${this.nowSeconds}.${String(++this.txCounter).padStart(9, '0')}`;
    record.txId = txId;
    const before = this.state;
    const snapshot = cloneState(before);
    this.state = cloneState(before);
    let callResult: string | null;
    try {
      callResult = body();
    } catch (err) {
      this.state = before;
      this.debit(account.evm, fee); // a failed transaction still pays its fee
      if (err instanceof Revert) {
        record.failed = err.message;
        record.effect = { feeTinybar: fee, hbarDelta: -fee, tokenDeltas: {} };
        throw new TxFailed('CONTRACT_REVERT_EXECUTED', err.message, txId);
      }
      throw err;
    }
    this.debit(account.evm, fee);
    this.recordMints(account, txId, snapshot);
    const tokenDeltas: Record<string, bigint> = {};
    for (const tokenId of this.tokenInfo.keys()) {
      const delta = this.tokenOf(tokenId, account.evm) - (snapshot.tokens.get(`${tokenId}|${account.evm}`) ?? 0n);
      if (delta !== 0n) tokenDeltas[tokenId] = delta;
    }
    record.effect = { feeTinybar: fee, hbarDelta: this.hbarOf(account.evm) - (snapshot.hbar.get(account.evm) ?? 0n), tokenDeltas: { ...tokenDeltas } };
    const nfts: TxOutcome['nfts'] = [];
    for (const [serial, position] of this.state.positions) {
      if (!snapshot.positions.has(serial) && position.owner === account.evm) {
        nfts.push({ tokenId: this.cfg.saucer.positionNft, serial, direction: 'in' });
      }
    }
    return {
      txId,
      consensusAt: new Date(this.nowSeconds * 1000).toISOString(),
      url: `${this.cfg.hashscan}/transaction/${txId}`,
      feeTinybar: fee,
      hbarDelta: this.hbarOf(account.evm) - (snapshot.hbar.get(account.evm) ?? 0n),
      tokenDeltas,
      nfts,
      callResult,
      gasUsed: callResult === null ? 0 : 100_000,
    };
  }

  // ----- position NFT history, as the mirror node lists it -----

  /** Every transfer of each position NFT, oldest first. */
  private readonly nftRows = new Map<number, NftRow[]>();

  /**
   * Writes down the position NFTs a finished transaction minted. A mint is two rows under the payer's
   * transaction id: the NFT minted to the position manager, then handed to the recipient. The adapter reads
   * only the receiver and the transaction id of a row.
   */
  private recordMints(payer: FakeAccount, txId: string, before: State): void {
    const [sec, nanos] = txId.split('@')[1]!.split('.') as [string, string];
    const manager = this.cfg.saucer.positionManager;
    const row = (nonce: number, type: string, sender: string | null, receiver: string | null): NftRow => ({
      consensus_timestamp: `${sec}.${String(Number(nanos) * 10 + nonce).padStart(9, '0')}`,
      is_approval: false,
      nonce,
      receiver_account_id: receiver,
      sender_account_id: sender,
      transaction_id: `${payer.id}-${sec}-${nanos}`,
      type,
    });
    for (const [serial, position] of this.state.positions) {
      if (before.positions.has(serial)) continue;
      const receiver = [...this.accounts.values()].find((a) => a.evm === position.owner)?.id ?? null;
      this.nftRows.set(serial, [row(1, 'TOKENMINT', null, manager), row(2, 'CRYPTOTRANSFER', manager, receiver)]);
    }
  }

  /** GET /api/v1/tokens/{id}/nfts/{serial}/transactions: newest first unless asked otherwise, `limit` rows a page. */
  private nftTransactions(serial: number, url: URL): { transactions: NftRow[]; links: { next: string | null } } {
    const rows = this.nftRows.get(serial);
    if (!rows) throw new NotFound(url.pathname);
    const order = url.searchParams.get('order') ?? 'desc';
    const limit = Number(url.searchParams.get('limit') ?? 25);
    if ((order !== 'asc' && order !== 'desc') || !Number.isInteger(limit) || limit < 1) throw new Error(`mirror node answered 400 for ${url.pathname}`);
    const listed = order === 'desc' ? [...rows].reverse() : rows;
    const page = listed.slice(0, Math.min(limit, 100));
    const last = page[page.length - 1];
    const next = listed.length > page.length && last ? `${url.pathname}?order=${order}&limit=${limit}&timestamp=${order === 'desc' ? 'lt' : 'gt'}:${last.consensus_timestamp}` : null;
    return { transactions: page, links: { next } };
  }

  // ----- the contracts -----

  private run(from: string, to: string, data: string, value: bigint, dryRun: boolean): string {
    for (const pool of this.state.pools.values()) {
      if (to === pool.address || to === lower(longZero(pool.id))) return this.poolView(pool, data);
    }
    if (to === lower(longZero(this.cfg.saucer.factory))) {
      return factoryAbi.encodeFunctionResult('mintFee', [this.mintFeeTinycents]);
    }
    if (to === lower(longZero(this.cfg.saucer.quoterV2))) {
      const [path, amountIn] = quoterAbi.decodeFunctionData('quoteExactInput', data);
      const route = this.route(path as string);
      return quoterAbi.encodeFunctionResult('quoteExactInput', [this.swapOut(route.pool, route.zeroForOne, BigInt(amountIn)), [], [], 0n]);
    }
    for (const tokenId of this.tokenInfo.keys()) {
      if (to !== lower(longZero(tokenId))) continue;
      const parsed = erc20Abi.parseTransaction({ data });
      if (parsed?.name === 'balanceOf') {
        const holder = lower(parsed.args[0] as string);
        // The token service does not know a pool by its 0.0.N written as an address.
        for (const pool of this.state.pools.values()) if (holder === lower(longZero(pool.id))) throw new Revert('INVALID_ACCOUNT_ID');
        return erc20Abi.encodeFunctionResult('balanceOf', [this.tokenOf(tokenId, holder)]);
      }
      if (parsed?.name === 'allowance') {
        return erc20Abi.encodeFunctionResult('allowance', [this.allowanceOf(tokenId, parsed.args[0] as string, parsed.args[1] as string)]);
      }
    }
    if (to === this.manager) return this.managerCall(from, data, value, dryRun);
    if (to === this.router) return this.routerCall(from, data, value);
    throw new Revert(`no contract at ${to}`);
  }

  private poolView(pool: FakePool, data: string): string {
    const parsed = poolAbi.parseTransaction({ data });
    switch (parsed?.name) {
      case 'token0':
        return poolAbi.encodeFunctionResult('token0', [longZero(pool.token0)]);
      case 'token1':
        return poolAbi.encodeFunctionResult('token1', [longZero(pool.token1)]);
      case 'fee':
        return poolAbi.encodeFunctionResult('fee', [pool.fee]);
      case 'tickSpacing':
        return poolAbi.encodeFunctionResult('tickSpacing', [pool.spacing]);
      case 'liquidity':
        return poolAbi.encodeFunctionResult('liquidity', [this.activeLiquidity(pool)]);
      case 'slot0':
        return poolAbi.encodeFunctionResult('slot0', [pool.sqrtPriceX96, tickAtSqrtRatio(pool.sqrtPriceX96), 0, 1, 1, 0, true]);
      default:
        throw new Revert('pool function not modelled');
    }
  }

  private activeLiquidity(pool: FakePool): bigint {
    const tick = tickAtSqrtRatio(pool.sqrtPriceX96);
    let total = pool.liquidity;
    for (const p of this.state.positions.values()) if (p.pool === pool.id && p.tickLower <= tick && tick < p.tickUpper) total += p.liquidity;
    return total;
  }

  private managerCall(from: string, data: string, value: bigint, dryRun: boolean): string {
    const top = positionManagerAbi.parseTransaction({ data });
    if (!top) throw new Revert('unknown function');
    if (top.name === 'positions') {
      const p = this.state.positions.get(Number(top.args[0]));
      if (!p) throw new Revert('Invalid token ID');
      const pool = this.poolById(p.pool);
      return positionManagerAbi.encodeFunctionResult('positions', [
        longZero(pool.token0), longZero(pool.token1), pool.fee, p.tickLower, p.tickUpper, p.liquidity, 0n, 0n, p.owed[0], p.owed[1],
      ]);
    }
    if (top.name !== 'multicall') throw new Revert('call the position manager through multicall');
    this.debit(from, value);
    let valueLeft = value;
    const results: string[] = [];
    for (const inner of top.args[0] as string[]) {
      const call = positionManagerAbi.parseTransaction({ data: inner });
      if (!call) throw new Revert('unknown function');
      switch (call.name) {
        case 'mint': {
          const m = call.args[0];
          if (BigInt(m.deadline) < BigInt(this.nowSeconds)) throw new Revert('Transaction too old');
          const pool = this.poolByTokens(m.token0 as string, m.token1 as string, Number(m.fee));
          const fee = this.mintFeeTinybar();
          if (valueLeft < fee) throw new Revert('MF');
          valueLeft -= fee;
          const out = mintOutcome(pool.sqrtPriceX96, sqrtRatioAtTick(Number(m.tickLower)), sqrtRatioAtTick(Number(m.tickUpper)), BigInt(m.amount0Desired), BigInt(m.amount1Desired));
          if (out.liquidity === 0n) throw new Revert('zero liquidity');
          if (out.amount0 < BigInt(m.amount0Min) || out.amount1 < BigInt(m.amount1Min)) throw new Revert('Price slippage check');
          for (const [tokenId, amount] of [[pool.token0, out.amount0], [pool.token1, out.amount1]] as const) {
            if (amount === 0n) continue;
            if (tokenId === this.cfg.tokens.whbar && valueLeft >= amount) {
              valueLeft -= amount; // wrapped from the call's value
              this.credit(tokenId, pool.address, amount);
            } else {
              this.pull(tokenId, from, this.manager, pool.address, amount);
            }
          }
          if (dryRun) throw new Revert('CONTRACT_REVERT_EXECUTED; INVALID_NFT_ID');
          const recipient = lower(m.recipient as string);
          this.requireCanHold(recipient, this.cfg.saucer.positionNft);
          const serial = this.state.nextSerial++;
          this.state.positions.set(serial, { owner: recipient, pool: pool.id, tickLower: Number(m.tickLower), tickUpper: Number(m.tickUpper), liquidity: out.liquidity, owed: [0n, 0n] });
          results.push(positionManagerAbi.encodeFunctionResult('mint', [serial, out.liquidity, out.amount0, out.amount1]));
          break;
        }
        case 'increaseLiquidity': {
          // As the real manager: no owner check, no range check and no liquidity check on the position. Anyone
          // may add to any serial, closed or out of range, and the liquidity belongs to whoever holds the NFT.
          // The checks run in the real contract's order.
          const add = call.args[0];
          // live: 'refuses a past deadline'
          if (BigInt(add.deadline) < BigInt(this.nowSeconds)) throw new Revert('Transaction too old');
          // live: 'refuses a serial that does not exist, with no reason'. Its pool key is empty.
          const p = this.state.positions.get(Number(add.tokenSN));
          if (!p) throw new Revert('');
          const pool = this.poolById(p.pool);
          // live: 'refuses an addition sent with no value'. The fee is charged before any token moves.
          const fee = this.mintFeeTinybar();
          if (valueLeft < fee) throw new Revert('MF');
          valueLeft -= fee;
          const out = mintOutcome(pool.sqrtPriceX96, sqrtRatioAtTick(p.tickLower), sqrtRatioAtTick(p.tickUpper), BigInt(add.amount0Desired), BigInt(add.amount1Desired));
          if (out.liquidity === 0n) throw new Revert('zero liquidity');
          // The real manager settles the fees the position earned at its old liquidity into what it is owed
          // before it adds. Here each swap pays a position's share straight into `owed`, so that is already done
          // and the addition leaves `owed` as it is.
          // live: 'refuses a value that covers the fee but not the HBAR side'. The HBAR side is wrapped from what
          // is left of the value after the fee; short of that, the manager pulls wrapped HBAR from the caller,
          // who holds none and never approved any.
          for (const [tokenId, amount] of [[pool.token0, out.amount0], [pool.token1, out.amount1]] as const) {
            if (amount === 0n) continue;
            if (tokenId === this.cfg.tokens.whbar && valueLeft >= amount) {
              valueLeft -= amount; // wrapped from the call's value
              this.credit(tokenId, pool.address, amount);
            } else {
              this.pull(tokenId, from, this.manager, pool.address, amount);
            }
          }
          // live: 'refuses minimums above what the addition takes'. Checked after the tokens are paid in.
          if (out.amount0 < BigInt(add.amount0Min) || out.amount1 < BigInt(add.amount1Min)) throw new Revert('Price slippage check');
          // live: 'adds from an account that does not hold the NFT, to a position out of its range', and '..., to a
          // closed position'. The dry run runs to the end: no NFT is made.
          p.liquidity += out.liquidity;
          results.push(positionManagerAbi.encodeFunctionResult('increaseLiquidity', [out.liquidity, out.amount0, out.amount1]));
          break;
        }
        case 'refundETH':
          this.creditHbar(from, valueLeft);
          valueLeft = 0n;
          results.push('0x');
          break;
        case 'decreaseLiquidity': {
          const d = call.args[0];
          const p = this.ownedPosition(from, Number(d.tokenSN));
          if (BigInt(d.deadline) < BigInt(this.nowSeconds)) throw new Revert('Transaction too old');
          const amount = BigInt(d.liquidity);
          if (amount <= 0n || amount > p.liquidity) throw new Revert('liquidity out of bounds');
          const pool = this.poolById(p.pool);
          const out = amountsForLiquidity(pool.sqrtPriceX96, sqrtRatioAtTick(p.tickLower), sqrtRatioAtTick(p.tickUpper), amount, false);
          if (out.amount0 < BigInt(d.amount0Min) || out.amount1 < BigInt(d.amount1Min)) throw new Revert('Price slippage check');
          p.liquidity -= amount;
          p.owed = [p.owed[0] + out.amount0, p.owed[1] + out.amount1];
          results.push(positionManagerAbi.encodeFunctionResult('decreaseLiquidity', [out.amount0, out.amount1]));
          break;
        }
        case 'collect': {
          const c = call.args[0];
          const p = this.ownedPosition(from, Number(c.tokenSN));
          const max: [bigint, bigint] = [BigInt(c.amount0Max), BigInt(c.amount1Max)];
          if (max[0] === 0n && max[1] === 0n) throw new Revert('nothing asked');
          const zero = '0x0000000000000000000000000000000000000000';
          const recipient = lower(c.recipient as string) === zero ? this.manager : lower(c.recipient as string);
          const pool = this.poolById(p.pool);
          const paid: [bigint, bigint] = [0n, 0n];
          for (const i of [0, 1] as const) {
            const amount = p.owed[i] < max[i] ? p.owed[i] : max[i];
            if (amount === 0n) continue;
            this.payOut(i === 0 ? pool.token0 : pool.token1, pool.address, recipient, amount);
            p.owed[i] -= amount;
            paid[i] = amount;
          }
          results.push(positionManagerAbi.encodeFunctionResult('collect', paid));
          break;
        }
        case 'unwrapWHBAR':
          this.unwrap(this.manager, BigInt(call.args[0]), lower(call.args[1] as string));
          results.push('0x');
          break;
        default:
          throw new Revert('function not modelled');
      }
    }
    this.creditHbar(this.manager, valueLeft); // HBAR nobody asked back stays in the manager
    return positionManagerAbi.encodeFunctionResult('multicall', [results]);
  }

  private routerCall(from: string, data: string, value: bigint): string {
    const top = swapRouterAbi.parseTransaction({ data });
    if (top?.name !== 'multicall') throw new Revert('call the router through multicall');
    this.debit(from, value);
    let valueLeft = value;
    const results: string[] = [];
    for (const inner of top.args[0] as string[]) {
      const call = swapRouterAbi.parseTransaction({ data: inner });
      if (!call) throw new Revert('unknown function');
      switch (call.name) {
        case 'exactInput': {
          const s = call.args[0];
          if (BigInt(s.deadline) < BigInt(this.nowSeconds)) throw new Revert('Transaction too old');
          const { pool, zeroForOne } = this.route(s.path as string);
          const amountIn = BigInt(s.amountIn);
          const tokenIn = zeroForOne ? pool.token0 : pool.token1;
          const tokenOut = zeroForOne ? pool.token1 : pool.token0;
          const amountOut = this.swapOut(pool, zeroForOne, amountIn);
          if (tokenIn === this.cfg.tokens.whbar && valueLeft >= amountIn) {
            valueLeft -= amountIn;
            this.credit(tokenIn, pool.address, amountIn);
          } else {
            this.pull(tokenIn, from, this.router, pool.address, amountIn);
          }
          this.payOut(tokenOut, pool.address, lower(s.recipient as string), amountOut);
          if (amountOut < BigInt(s.amountOutMinimum)) throw new Revert('Too little received');
          // The swap fee is shared among the liquidity in range; each position's share waits to be collected.
          const fee = (amountIn * BigInt(pool.fee)) / 1_000_000n;
          const active = this.activeLiquidity(pool);
          const tick = tickAtSqrtRatio(pool.sqrtPriceX96);
          for (const p of this.state.positions.values()) {
            if (p.pool !== pool.id || !(p.tickLower <= tick && tick < p.tickUpper) || active === 0n) continue;
            p.owed[zeroForOne ? 0 : 1] += (fee * p.liquidity) / active;
          }
          results.push(swapRouterAbi.encodeFunctionResult('exactInput', [amountOut]));
          break;
        }
        case 'unwrapWHBAR':
          this.unwrap(this.router, BigInt(call.args[0]), lower(call.args[1] as string));
          results.push('0x');
          break;
        case 'refundETH':
          this.creditHbar(from, valueLeft);
          valueLeft = 0n;
          results.push('0x');
          break;
        default:
          throw new Revert('function not modelled');
      }
    }
    this.creditHbar(this.router, valueLeft);
    return swapRouterAbi.encodeFunctionResult('multicall', [results]);
  }

  /** No price impact: the amount in at the pool's price, less the pool fee. Enough to test minimums. */
  private swapOut(pool: FakePool, zeroForOne: boolean, amountIn: bigint): bigint {
    const afterFee = (amountIn * BigInt(1_000_000 - pool.fee)) / 1_000_000n;
    const priceX192 = pool.sqrtPriceX96 * pool.sqrtPriceX96;
    return zeroForOne ? (afterFee * priceX192) >> 192n : (afterFee << 192n) / priceX192;
  }

  private route(path: string): { pool: FakePool; zeroForOne: boolean } {
    const hex = path.slice(2);
    if (hex.length !== 86) throw new Revert('only single-pool routes are modelled');
    const tokenIn = '0x' + hex.slice(0, 40);
    const fee = parseInt(hex.slice(40, 46), 16);
    const tokenOut = '0x' + hex.slice(46);
    for (const pool of this.state.pools.values()) {
      if (pool.fee !== fee) continue;
      if (lower(longZero(pool.token0)) === lower(tokenIn) && lower(longZero(pool.token1)) === lower(tokenOut)) return { pool, zeroForOne: true };
      if (lower(longZero(pool.token1)) === lower(tokenIn) && lower(longZero(pool.token0)) === lower(tokenOut)) return { pool, zeroForOne: false };
    }
    throw new Revert('no pool on that route');
  }

  private unwrap(holder: string, minimum: bigint, recipient: string): void {
    const whbar = this.cfg.tokens.whbar;
    const balance = this.tokenOf(whbar, holder);
    if (balance < minimum) throw new Revert('Insufficient WHBAR');
    if (balance === 0n) return;
    this.state.tokens.set(`${whbar}|${holder}`, 0n);
    this.creditHbar(recipient, balance);
  }

  /** The venue's fee for a mint or an addition, in tinybars at the current rate. */
  private mintFeeTinybar(): bigint {
    return (this.mintFeeTinycents * BigInt(this.rate.hbar_equivalent)) / BigInt(this.rate.cent_equivalent);
  }

  private ownedPosition(from: string, serial: number): FakePosition {
    const p = this.state.positions.get(serial);
    if (!p || p.owner !== from) throw new Revert('not authorized');
    return p;
  }

  /**
   * transferFrom by a contract: needs the balance, and the owner's allowance to that contract. The token service
   * looks at the balance first: an account holding none of the token is refused for its balance, whatever its
   * allowance (live: 'refuses a value that covers the fee but not the HBAR side').
   */
  private pull(tokenId: string, owner: string, spender: string, to: string, amount: bigint): void {
    const key = `${tokenId}|${owner}|${spender}`;
    const allowed = this.state.allowances.get(key) ?? 0n;
    if (this.tokenOf(tokenId, owner) < amount) throw new Revert('INSUFFICIENT_TOKEN_BALANCE');
    if (allowed < amount) throw new Revert('SPENDER_DOES_NOT_HAVE_ALLOWANCE');
    this.state.allowances.set(key, allowed - amount);
    this.state.tokens.set(`${tokenId}|${owner}`, this.tokenOf(tokenId, owner) - amount);
    this.credit(tokenId, to, amount);
  }

  private payOut(tokenId: string, from: string, to: string, amount: bigint): void {
    this.requireCanHold(to, tokenId);
    if (this.tokenOf(tokenId, from) < amount) throw new Revert('INSUFFICIENT_TOKEN_BALANCE');
    this.state.tokens.set(`${tokenId}|${from}`, this.tokenOf(tokenId, from) - amount);
    this.credit(tokenId, to, amount);
  }

  /** The venue's own contracts hold wrapped HBAR and nothing else; an account holds what it is associated with. */
  private requireCanHold(holder: string, tokenId: string): void {
    const whbar = this.cfg.tokens.whbar;
    if (holder === this.manager || holder === this.router) {
      if (tokenId !== whbar) throw new Revert('TOKEN_NOT_ASSOCIATED_TO_ACCOUNT');
      return;
    }
    const account = [...this.accounts.values()].find((a) => a.evm === holder);
    if (!account) throw new Revert('INVALID_ALIAS_KEY');
    if (this.state.associated.has(`${holder}|${tokenId}`)) return;
    if (!account.unlimitedAuto) throw new Revert('TOKEN_NOT_ASSOCIATED_TO_ACCOUNT');
    this.state.associated.add(`${holder}|${tokenId}`);
  }

  private poolById(id: string): FakePool {
    const pool = this.state.pools.get(id);
    if (!pool) throw new Revert('no such pool');
    return pool;
  }
  private poolByTokens(token0: string, token1: string, fee: number): FakePool {
    for (const pool of this.state.pools.values()) {
      if (pool.fee === fee && lower(longZero(pool.token0)) === lower(token0) && lower(longZero(pool.token1)) === lower(token1)) return pool;
    }
    throw new Revert('no such pool');
  }
  private credit(tokenId: string, address: string, amount: bigint): void {
    const key = `${tokenId}|${lower(address)}`;
    this.state.tokens.set(key, (this.state.tokens.get(key) ?? 0n) + amount);
  }
  private creditHbar(address: string, amount: bigint): void {
    this.state.hbar.set(address, this.hbarOf(address) + amount);
  }
  private debit(address: string, amount: bigint): void {
    if (this.hbarOf(address) < amount) throw new Revert('INSUFFICIENT_PAYER_BALANCE');
    this.state.hbar.set(address, this.hbarOf(address) - amount);
  }
}

function cloneState(state: State): State {
  return {
    hbar: new Map(state.hbar),
    tokens: new Map(state.tokens),
    allowances: new Map(state.allowances),
    associated: new Set(state.associated),
    positions: new Map([...state.positions].map(([serial, p]) => [serial, { ...p, owed: [p.owed[0], p.owed[1]] as [bigint, bigint] }])),
    nextSerial: state.nextSerial,
    pools: new Map([...state.pools].map(([id, pool]) => [id, { ...pool }])),
  };
}

/** One row of a position NFT's history, in the mirror node's shape. */
interface NftRow {
  consensus_timestamp: string;
  is_approval: boolean;
  nonce: number;
  receiver_account_id: string | null;
  sender_account_id: string | null;
  transaction_id: string;
  type: string;
}

class FakeSender implements TxSender {
  readonly network: Network;
  readonly accountId: string;
  readonly evmAddress: string;
  constructor(
    private readonly world: FakeWorld,
    private readonly account: FakeAccount,
  ) {
    this.network = world.network;
    this.accountId = account.id;
    this.evmAddress = getAddress(account.evm);
  }
  // Like the real sender, it signs for the venue's two contracts only.
  async contractCall(req: { contractId: string; data: string; gas: number; payableTinybar?: bigint }): Promise<TxOutcome> {
    const { positionManager, swapRouter } = this.world.cfg.saucer;
    if (req.contractId !== positionManager && req.contractId !== swapRouter) throw new VenueRefused('contract-not-allowed', req.contractId);
    return this.world.execute(this.account, req);
  }
  async approveToken(req: { tokenId: string; spenderId: string; amount: bigint }): Promise<TxOutcome> {
    const { positionManager, swapRouter } = this.world.cfg.saucer;
    if (req.spenderId !== positionManager && req.spenderId !== swapRouter) throw new VenueRefused('spender-not-allowed', req.spenderId);
    if (req.tokenId === this.world.cfg.tokens.whbar) throw new VenueRefused('spender-not-allowed', req.tokenId);
    return this.world.approve(this.account, req);
  }
  async associateTokens(tokenIds: string[]): Promise<TxOutcome> {
    return this.world.associate(this.account, tokenIds);
  }
}

/** A testnet world with the USDC/HBAR pool and an HBAR/OTHER pool, an agent and a tester. */
export function standardWorld(): {
  world: FakeWorld;
  agent: FakeAccount;
  tester: FakeAccount;
  usdc: string;
  whbar: string;
  other: string;
  poolId: string;
  otherPoolId: string;
} {
  const world = new FakeWorld('testnet');
  const { usdc, whbar } = world.cfg.tokens;
  const other = '0.0.1183558';
  world.addToken(other, 'OTHER', 6);
  const poolId = world.cfg.saucer.pool;
  const otherPoolId = '0.0.2661057';
  world.addPool(
    { id: poolId, address: '0x914b98992d7ed602d1f5d9084ece8160fc0e741a', token0: usdc, token1: whbar, fee: 3000, spacing: 60, tick: 37524, liquidity: 120_000_000_000n },
    [30_000_000_000n, 800_000_000_000n],
  );
  world.addPool(
    { id: otherPoolId, address: '0x1111111111111111111111111111111111111111', token0: whbar, token1: other, fee: 3000, spacing: 60, tick: -7262, liquidity: 1_200_000_000_000n },
    [3_000_000_000_000n, 1_000_000_000_000n],
  );
  const agent = world.addAccount('0.0.5001', '0x' + 'a1'.repeat(20), 50n * 100_000_000n);
  const tester = world.addAccount('0.0.5002', '0x' + 'b2'.repeat(20), 15n * 100_000_000n);
  world.give(agent, usdc, 10_000_000n);
  world.give(tester, usdc, 10_000_000n);
  return { world, agent, tester, usdc, whbar, other, poolId, otherPoolId };
}
