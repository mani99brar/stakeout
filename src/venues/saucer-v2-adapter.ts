// Liquidity in one SaucerSwap V2 pool, for any pool id. The pool says what it is: tokens, fee and tick spacing
// are read from the contract, never typed in.
//
// How money moves here, in the venue's own documented way:
// - enter: one multicall on the position manager, mint + refundETH. HBAR goes in as the call's value and the
//   manager wraps it; the other token is pulled under an allowance set to exactly the amount the mint takes.
// - enter with `into`: the same, with increaseLiquidity in place of mint, into the account's own open position
//   in its own range. The manager checks no owner, range or liquidity on an addition, so every one of those
//   checks is this adapter's, on a fresh read, before any allowance is set.
// - exit: one multicall, decreaseLiquidity + collect + unwrapWHBAR. The token side is paid straight to the
//   signer. The wrapped-HBAR side has to pass through the manager to be unwrapped, and the same call pays the
//   HBAR on to the signer.
// - the wrapped-HBAR contract is never called and never given an allowance.
import { LIMITS, NETWORKS, longZero } from '../config.js';
import type { PoolQuote } from '../rules/sale.js';
import type { Action, PositionState, TokenAmount, VenueAdapter, VenueRef, VenueState } from '../types.js';
import { factoryAbi, poolAbi, positionManagerAbi } from './abis.js';
import { GAS, Runner, swapThroughPool, type PoolActionReceipt, type RunnerOptions } from './exec.js';
import { getAllPages } from './mirror.js';
import { HBAR, SaucerV2Pool } from './pool.js';
import { CallReverted, VenueRefused, type ChainReader, type TxSender } from './ports.js';
import {
  MAX_UINT128,
  amountsForLiquidity,
  feeGrowthInside,
  exitMinimums,
  feesEarned,
  insideWithMargin,
  mintMinimums,
  rangeAroundTick,
  sizeMint,
  sqrtRatioAtTick,
} from './v3-math.js';

export interface SaucerV2AdapterOptions {
  chain: ChainReader;
  poolId: string; // 0.0.N of the pool contract
  sender?: TxSender; // absent for a read-only adapter
  venueId?: string; // defaults to hedera:saucerswap-v2:<SYM0>-<SYM1>-<fee>
  name?: string;
  exposure?: VenueRef['exposure']; // defaults to 'moving'; pass 'steady' for a dollar-to-dollar pool
  simulate?: boolean; // dry-run every contract call before sending it (default true)
  pause?: (ms: number) => Promise<void>;
  now?: () => number;
  /** The most the venue may charge for a mint, in tinycents (1 cent = 100,000,000). Above it, enter is refused. */
  maxMintFeeTinycents?: bigint;
  /** Where a line for the operator goes, such as a position NFT left alone because the owner did not bring it in. */
  log?: (line: string) => void;
}

/**
 * The venue's mint fee is set by its owner and is not part of the amounts an enter action names, so it gets a
 * ceiling of its own: 50 cents, ten times the 5 cents both networks charged in December 2026.
 */
export const MAX_MINT_FEE_TINYCENTS = 5_000_000_000n;

/** A position NFT of this pool with everything known about it. */
export interface PoolPosition extends PositionState {
  range: NonNullable<PositionState['range']>;
  /** How the uncollected fees were read: a dry run of collect, or the pool's fee counters when that was refused. */
  unclaimedFrom: 'static-collect' | 'fee-counters';
}

interface RawPosition {
  serial: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  feeGrowthInside0LastX128: bigint;
  feeGrowthInside1LastX128: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
}

type EnterAction = Extract<Action, { kind: 'enter' }>;

/** An addition to the account's own open position, read afresh and checked; nothing has been sent. */
interface Addition {
  serial: number;
  range: { tickLower: number; tickUpper: number };
  liquidityBefore: bigint;
  sized: { desired: [bigint, bigint]; liquidity: bigint; amount0: bigint; amount1: bigint };
  min: [bigint, bigint];
  /** The venue's fee as the call offers it: its charge with a little headroom, which comes back unused. */
  venueFee: bigint;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class SaucerV2Adapter implements VenueAdapter {
  readonly ref: VenueRef;
  private readonly chain: ChainReader;
  private readonly sender: TxSender | undefined;
  private readonly runnerOpts: RunnerOptions;
  private readonly maxMintFeeTinycents: bigint;
  private readonly log: (line: string) => void;
  /** Verdicts read from position NFT histories, by `<account>|<serial>`: true when the account itself brought the NFT in. */
  private readonly broughtIn = new Map<string, boolean>();

  private constructor(
    readonly pool: SaucerV2Pool,
    opts: SaucerV2AdapterOptions,
  ) {
    this.chain = opts.chain;
    this.sender = opts.sender;
    this.maxMintFeeTinycents = opts.maxMintFeeTinycents ?? MAX_MINT_FEE_TINYCENTS;
    this.log = opts.log ?? ((line) => console.log(line));
    if (this.sender && this.sender.network !== this.chain.network) throw new Error('sender and chain reader are on different networks');
    this.runnerOpts = { simulate: opts.simulate ?? true, pause: opts.pause ?? sleep, now: opts.now ?? Date.now };
    const [a, b] = pool.tokens;
    const percent = `${(pool.feePips / 10_000).toFixed(2)}%`;
    this.ref = {
      id: opts.venueId ?? `hedera:saucerswap-v2:${a.symbol}-${b.symbol}-${pool.feePips}`,
      chain: 'hedera',
      network: this.chain.network,
      kind: 'saucerswap-v2-pool',
      name: opts.name ?? `SaucerSwap V2 ${a.symbol}/${b.symbol} ${percent}`,
      contract: pool.poolId,
      tokens: [a.id, b.id],
      exposure: opts.exposure ?? 'moving',
    };
  }

  static async open(opts: SaucerV2AdapterOptions): Promise<SaucerV2Adapter> {
    return new SaucerV2Adapter(await SaucerV2Pool.open(opts.chain, opts.poolId), opts);
  }

  // ---------- reads ----------

  /** Price of each token in dollars, the pool's dollar depth, and its tick, price and liquidity. */
  readVenue(): Promise<VenueState> {
    return this.pool.state(this.ref.id);
  }

  /**
   * The owner's position in this pool. An owner is expected to keep one; if several are open, this is the one
   * with the most liquidity, and readPositions lists them all. With none open it reports a closed, empty position.
   */
  async readPosition(owner: string): Promise<PositionState> {
    const all = await this.readPositions(owner);
    const open = all.filter((p) => p.open).sort((x, y) => (y.range.liquidity > x.range.liquidity ? 1 : -1));
    const leftover = all.filter((p) => !p.open && p.unclaimed.some((u) => u.amount > 0n));
    const pick = open[0] ?? leftover[0];
    if (pick) return pick;
    return {
      venueId: this.ref.id,
      at: new Date().toISOString(),
      open: false,
      holdings: this.pool.tokens.map((token) => ({ token: token.label, amount: 0n })),
      unclaimed: [],
      valueUsd: 0,
    };
  }

  /**
   * The owner's position NFTs in this pool that still have liquidity or money owed, as the position manager
   * records them: no prices and no fee estimate, so it works whatever state the pool's price is in.
   * Only NFTs the owner brought in itself count; see broughtInBy. The history of `freshSerial` is read again
   * whatever verdict is kept for it.
   */
  private async rawPositions(owner: string, freshSerial?: number): Promise<{ evmAddress: string; raws: RawPosition[] }> {
    const account = await this.chain.get<{ account?: string; evm_address?: string }>(`/api/v1/accounts/${owner}?transactions=false`);
    if (!account.account || !account.evm_address) throw new Error(`mirror node does not know account ${owner}`);
    const accountId = account.account;
    const nfts = await getAllPages<{ serial_number?: number; deleted?: boolean }>(
      this.chain,
      `/api/v1/accounts/${accountId}/nfts?token.id=${this.pool.cfg.saucer.positionNft}&limit=100`,
      'nfts',
    );
    const serials = nfts.filter((n) => !n.deleted && typeof n.serial_number === 'number').map((n) => n.serial_number!);
    const raws = (await Promise.all(serials.map((serial) => this.rawPosition(serial)))).filter(
      (raw): raw is RawPosition => raw !== null && (raw.liquidity > 0n || raw.tokensOwed0 > 0n || raw.tokensOwed1 > 0n),
    );
    const own = await Promise.all(raws.map((raw) => this.broughtInBy(accountId, raw.serial, raw.serial === freshSerial)));
    return { evmAddress: account.evm_address, raws: raws.filter((_, i) => own[i]) };
  }

  /**
   * Whether the account itself paid for the transaction that brought this position NFT into it. Anyone can mint
   * a position to any account for a few cents, and such a gift is not the account's position: it is left alone,
   * so it can never stand in for the real one. The account's own mint is paid by the account, as every
   * transaction its sender signs is.
   *
   * The NFT's history on the mirror node says it: the newest transfer to the account, and the payer named at the
   * front of that transfer's transaction id. Only the newest page is read, so however long a history someone
   * gives an NFT before sending it, the read stays one call. A history that cannot be read, or that does not show
   * the NFT coming in, fails the read like any other position read: a position that may be the account's own is
   * never set aside on a guess. A verdict that was read is kept, since only the account can move the NFT on.
   *
   * `fresh` reads the history again even when a verdict is kept: the account may have sent the NFT away since,
   * and another account sent it back. Money going into a position reads it so, never from a kept verdict.
   */
  private async broughtInBy(accountId: string, serial: number, fresh = false): Promise<boolean> {
    const key = `${accountId}|${serial}`;
    const known = this.broughtIn.get(key);
    if (known !== undefined && !fresh) return known;
    const path = `/api/v1/tokens/${this.pool.cfg.saucer.positionNft}/nfts/${serial}/transactions?order=desc&limit=100`;
    const body = await this.chain.get<{ transactions?: unknown } | null>(path);
    const rows = body?.transactions;
    if (!Array.isArray(rows)) throw new Error(`mirror node answered without the history of position NFT ${serial}`);
    let newest: { at: bigint; payer: string } | null = null;
    for (const row of rows as ({ receiver_account_id?: unknown; transaction_id?: unknown; consensus_timestamp?: unknown } | null)[]) {
      if (row?.receiver_account_id !== accountId) continue;
      const at = /^(\d+)\.(\d{1,9})$/.exec(String(row.consensus_timestamp));
      const id = /^(\d+\.\d+\.\d+)-\d+-\d+$/.exec(String(row.transaction_id));
      if (!at || !id) throw new Error(`mirror node gave a transfer of position NFT ${serial} that cannot be read`);
      const time = BigInt(at[1]!) * 1_000_000_000n + BigInt(at[2]!.padEnd(9, '0'));
      if (!newest || time > newest.at) newest = { at: time, payer: id[1]! };
    }
    if (!newest) throw new Error(`the mirror node's history of position NFT ${serial} does not show it coming into ${accountId}`);
    const own = newest.payer === accountId;
    this.broughtIn.set(key, own);
    if (!own && known !== false) this.log(`${this.ref.id}: position NFT ${serial} is left alone: ${newest.payer} paid to bring it into ${accountId}, not ${accountId} itself`);
    return own;
  }

  /** Every position NFT the owner brought into its account itself in this pool that still has liquidity or money owed. */
  async readPositions(owner: string): Promise<PoolPosition[]> {
    const { evmAddress, raws } = await this.rawPositions(owner);
    if (raws.length === 0) return [];
    const slot = await this.pool.slot();
    const prices = await this.pool.dollarPrices(slot.sqrtPriceX96);
    const at = new Date().toISOString();
    return Promise.all(
      raws.map(async (raw) => {
        const held = amountsForLiquidity(
          slot.sqrtPriceX96,
          sqrtRatioAtTick(raw.tickLower),
          sqrtRatioAtTick(raw.tickUpper),
          raw.liquidity,
          false,
        );
        const fees = await this.uncollected(evmAddress, raw, slot.tick);
        const amounts: [bigint, bigint] = [held.amount0, held.amount1];
        let valueUsd = 0;
        this.pool.tokens.forEach((token, i) => {
          valueUsd += (Number(amounts[i]! + fees.amounts[i]!) / 10 ** token.decimals) * prices[i]!;
        });
        return {
          venueId: this.ref.id,
          at,
          open: raw.liquidity > 0n,
          holdings: this.pool.tokens.map((token, i) => ({ token: token.label, amount: amounts[i]! })),
          unclaimed: this.pool.tokens.map((token, i) => ({ token: token.label, amount: fees.amounts[i]! })),
          valueUsd,
          range: {
            tokenSerial: raw.serial,
            tickLower: raw.tickLower,
            tickUpper: raw.tickUpper,
            liquidity: raw.liquidity,
            inRange: raw.tickLower <= slot.tick && slot.tick < raw.tickUpper,
          },
          unclaimedFrom: fees.from,
        };
      }),
    );
  }

  private async rawPosition(serial: number): Promise<RawPosition | null> {
    const manager = longZero(this.pool.cfg.saucer.positionManager);
    const raw = await this.chain.call({ to: manager, data: positionManagerAbi.encodeFunctionData('positions', [serial]) });
    const p = positionManagerAbi.decodeFunctionResult('positions', raw);
    const [a, b] = this.pool.tokens;
    const sameToken = (x: string, y: string): boolean => x.toLowerCase() === y.toLowerCase();
    if (!sameToken(p.token0, a.address) || !sameToken(p.token1, b.address) || Number(p.fee) !== this.pool.feePips) return null;
    return {
      serial,
      tickLower: Number(p.tickLower),
      tickUpper: Number(p.tickUpper),
      liquidity: BigInt(p.liquidity),
      feeGrowthInside0LastX128: BigInt(p.feeGrowthInside0LastX128),
      feeGrowthInside1LastX128: BigInt(p.feeGrowthInside1LastX128),
      tokensOwed0: BigInt(p.tokensOwed0),
      tokensOwed1: BigInt(p.tokensOwed1),
    };
  }

  /**
   * Fees earned and not yet collected. First choice is a dry run of the very collect the owner would send.
   * If the mirror node refuses that dry run, the same figure is worked out from the pool's fee counters.
   */
  private async uncollected(
    ownerAddress: string,
    raw: RawPosition,
    tick: number,
  ): Promise<{ amounts: [bigint, bigint]; from: PoolPosition['unclaimedFrom'] }> {
    try {
      const calls = this.collectCalls(raw.serial, ownerAddress, [true, true], 0n);
      const result = await this.chain.call({
        to: longZero(this.pool.cfg.saucer.positionManager),
        from: ownerAddress,
        data: positionManagerAbi.encodeFunctionData('multicall', [calls.data]),
      });
      const results = positionManagerAbi.decodeFunctionResult('multicall', result)[0] as string[];
      return { amounts: this.sumCollects(results, calls.collectAt), from: 'static-collect' };
    } catch (err) {
      if (!(err instanceof CallReverted)) throw err;
    }
    const read = async (fn: 'feeGrowthGlobal0X128' | 'feeGrowthGlobal1X128'): Promise<bigint> =>
      BigInt(poolAbi.decodeFunctionResult(fn, await this.chain.call({ to: this.pool.address, data: poolAbi.encodeFunctionData(fn) }))[0]);
    const tickInfo = async (at: number): Promise<[bigint, bigint]> => {
      const info = poolAbi.decodeFunctionResult(
        'ticks',
        await this.chain.call({ to: this.pool.address, data: poolAbi.encodeFunctionData('ticks', [at]) }),
      );
      return [BigInt(info.feeGrowthOutside0X128), BigInt(info.feeGrowthOutside1X128)];
    };
    const [global0, global1, lower, upper] = await Promise.all([
      read('feeGrowthGlobal0X128'),
      read('feeGrowthGlobal1X128'),
      tickInfo(raw.tickLower),
      tickInfo(raw.tickUpper),
    ]);
    const inside0 = feeGrowthInside(tick, raw.tickLower, raw.tickUpper, global0, lower[0], upper[0]);
    const inside1 = feeGrowthInside(tick, raw.tickLower, raw.tickUpper, global1, lower[1], upper[1]);
    return {
      amounts: [
        raw.tokensOwed0 + feesEarned(inside0, raw.feeGrowthInside0LastX128, raw.liquidity),
        raw.tokensOwed1 + feesEarned(inside1, raw.feeGrowthInside1LastX128, raw.liquidity),
      ],
      from: 'fee-counters',
    };
  }

  /**
   * The collect calls for a position, paid to `recipient`. A plain token is collected straight to the recipient.
   * Wrapped HBAR is collected to the position manager and unwrapped to the recipient by the last call, which
   * fails unless at least `minHbar` comes out.
   */
  private collectCalls(
    serial: number,
    recipient: string,
    sides: [boolean, boolean],
    minHbar: bigint,
  ): { data: string[]; collectAt: { index: number; side: 0 | 1 | 'both' }[] } {
    const manager = longZero(this.pool.cfg.saucer.positionManager);
    const collect = (to: string, max0: bigint, max1: bigint): string =>
      positionManagerAbi.encodeFunctionData('collect', [{ tokenSN: serial, recipient: to, amount0Max: max0, amount1Max: max1 }]);
    const data: string[] = [];
    const collectAt: { index: number; side: 0 | 1 | 'both' }[] = [];
    const [a] = this.pool.tokens;
    if (!this.pool.hasHbar) {
      if (sides[0] || sides[1]) {
        collectAt.push({ index: data.length, side: 'both' });
        data.push(collect(recipient, sides[0] ? MAX_UINT128 : 0n, sides[1] ? MAX_UINT128 : 0n));
      }
      return { data, collectAt };
    }
    const hbarSide: 0 | 1 = a.isHbar ? 0 : 1;
    const tokenSide: 0 | 1 = hbarSide === 0 ? 1 : 0;
    if (sides[tokenSide]) {
      collectAt.push({ index: data.length, side: tokenSide });
      data.push(collect(recipient, tokenSide === 0 ? MAX_UINT128 : 0n, tokenSide === 1 ? MAX_UINT128 : 0n));
    }
    if (sides[hbarSide]) {
      collectAt.push({ index: data.length, side: hbarSide });
      data.push(collect(manager, hbarSide === 0 ? MAX_UINT128 : 0n, hbarSide === 1 ? MAX_UINT128 : 0n));
      data.push(positionManagerAbi.encodeFunctionData('unwrapWHBAR', [minHbar, recipient]));
    }
    return { data, collectAt };
  }

  private sumCollects(results: string[], collectAt: { index: number }[]): [bigint, bigint] {
    const total: [bigint, bigint] = [0n, 0n];
    for (const { index } of collectAt) {
      const out = positionManagerAbi.decodeFunctionResult('collect', results[index]!);
      total[0] += BigInt(out.amount0);
      total[1] += BigInt(out.amount1);
    }
    return total;
  }

  // ---------- planning (free, read-only) ----------

  /** The default range: LIMITS.rangePct either side of the current price, widened to the tick spacing. */
  async defaultRange(pct: number = LIMITS.rangePct): Promise<{ tickLower: number; tickUpper: number }> {
    const { tick } = await this.pool.slot();
    return rangeAroundTick(tick, this.pool.tickSpacing, pct, this.pool.pricedInToken0);
  }

  /**
   * Builds an enter action with a minimum for each token. The minimums are what the mint would still take if
   * the price moved `slippageBps` either way before it lands.
   */
  async planEnter(input: {
    give: TokenAmount[];
    range?: { tickLower: number; tickUpper: number };
    rangePct?: number;
    slippageBps?: number;
  }): Promise<Extract<Action, { kind: 'enter' }>> {
    const give = this.bothSides(input.give, 'give', false);
    const { tick, sqrtPriceX96 } = await this.pool.slot();
    const range = input.range ?? rangeAroundTick(tick, this.pool.tickSpacing, input.rangePct ?? LIMITS.rangePct, this.pool.pricedInToken0);
    this.checkRange(range);
    const sized = this.sizeEnter(sqrtPriceX96, range, give);
    const min = mintMinimums(
      sqrtPriceX96,
      sqrtRatioAtTick(range.tickLower),
      sqrtRatioAtTick(range.tickUpper),
      sized.desired,
      input.slippageBps ?? LIMITS.slippageBps,
    );
    return {
      kind: 'enter',
      venueId: this.ref.id,
      give: this.pool.tokens.map((token, i) => ({ token: token.label, amount: give[i]! })),
      min: this.pool.tokens.map((token, i) => ({ token: token.label, amount: min[i]! })),
      range,
    };
  }

  /**
   * Builds an enter that adds to the owner's own open position, in that position's range, with minimums as
   * planEnter sets them. It names the position's serial and the liquidity it holds now, so the venue refuses
   * the addition if the position has changed by the time it is sent. Refused when the owner has no open
   * position of its own here, more than one, or one whose range does not hold the price with room to spare.
   */
  async planAddition(owner: string, input: { give: TokenAmount[]; slippageBps?: number }): Promise<EnterAction> {
    const give = this.bothSides(input.give, 'give', false);
    const raw = this.onlyOpen((await this.rawPositions(owner)).raws);
    const range = { tickLower: raw.tickLower, tickUpper: raw.tickUpper };
    const { sqrtPriceX96 } = await this.pool.slot();
    this.checkInside(sqrtPriceX96, raw);
    const sized = this.sizeEnter(sqrtPriceX96, range, give);
    const min = mintMinimums(
      sqrtPriceX96,
      sqrtRatioAtTick(range.tickLower),
      sqrtRatioAtTick(range.tickUpper),
      sized.desired,
      input.slippageBps ?? LIMITS.slippageBps,
    );
    return {
      kind: 'enter',
      venueId: this.ref.id,
      give: this.pool.tokens.map((token, i) => ({ token: token.label, amount: give[i]! })),
      min: this.pool.tokens.map((token, i) => ({ token: token.label, amount: min[i]! })),
      range,
      into: { tokenSerial: raw.serial, liquidity: raw.liquidity },
    };
  }

  /** Builds an exit action for a share of the owner's position, with minimums that allow `slippageBps` of price move. */
  async planExit(owner: string, fractionBps: number, slippageBps: number = LIMITS.slippageBps): Promise<Extract<Action, { kind: 'exit' }>> {
    const position = await this.readPosition(owner);
    if (!position.open || !position.range) throw new VenueRefused('no-position', `${owner} has no open position in ${this.ref.id}`);
    const liquidity = shareOf(position.range.liquidity, fractionBps);
    const { sqrtPriceX96 } = await this.pool.slot();
    const min = exitMinimums(
      sqrtPriceX96,
      sqrtRatioAtTick(position.range.tickLower),
      sqrtRatioAtTick(position.range.tickUpper),
      liquidity,
      slippageBps,
    );
    return {
      kind: 'exit',
      venueId: this.ref.id,
      fractionBps,
      min: this.pool.tokens.map((token, i) => ({ token: token.label, amount: min[i]! })),
    };
  }

  /** This pool's price and fee right now, for the planner and for the loss stop's sale. Swaps planned from it go through this venue. */
  poolQuote(): Promise<PoolQuote> {
    return this.pool.quote(this.ref.id);
  }

  /** Builds a swap action through this pool with a minimum out from the venue's own quoter. */
  async planSwap(give: TokenAmount, slippageBps: number = LIMITS.slippageBps): Promise<Extract<Action, { kind: 'swap' }>> {
    const giveIndex = this.pool.indexOf(give.token);
    if (giveIndex === -1) throw new VenueRefused('bad-amounts', `${give.token} is not a token of ${this.ref.id}`);
    const quoted = await this.pool.quoteSwap(giveIndex, give.amount);
    const take = this.pool.tokens[giveIndex === 0 ? 1 : 0];
    return {
      kind: 'swap',
      venueId: this.ref.id,
      give: { token: this.pool.tokens[giveIndex].label, amount: give.amount },
      min: { token: take.label, amount: (quoted * BigInt(10_000 - slippageBps)) / 10_000n },
    };
  }

  // ---------- money ----------

  /**
   * Reads what execute would check before it sends this action, and refuses as execute would, sending nothing.
   * Only an addition to an open position has anything to check this way: every read and refusal of the send
   * path, and the venue's fee, which it returns (as offered: the charge with its small headroom). Any other
   * action returns at once without reading.
   */
  async check(action: Action): Promise<{ venueFee?: TokenAmount }> {
    if (action.kind !== 'enter' || action.into === undefined) return {};
    const sender = this.signerFor(action);
    const addition = await this.readAddition(action, sender.accountId);
    return { venueFee: { token: HBAR, amount: addition.venueFee } };
  }

  async execute(action: Action, callSeq: number): Promise<PoolActionReceipt> {
    const sender = this.signerFor(action);
    const cfg = NETWORKS[this.chain.network];
    switch (action.kind) {
      case 'enter':
        // An enter that names a position adds to it and never mints; one that names none mints and never adds.
        if (action.into !== undefined) {
          return this.add(action, callSeq, new Runner(this.chain, sender, cfg, cfg.saucer.positionManager, this.runnerOpts), sender);
        }
        return this.enter(action, callSeq, new Runner(this.chain, sender, cfg, cfg.saucer.positionManager, this.runnerOpts), sender);
      case 'exit':
        return this.exit(action, callSeq, new Runner(this.chain, sender, cfg, cfg.saucer.positionManager, this.runnerOpts), sender);
      case 'collect':
        return this.collect(action, callSeq, new Runner(this.chain, sender, cfg, cfg.saucer.positionManager, this.runnerOpts), sender);
      case 'swap':
        return this.swap(action, callSeq, new Runner(this.chain, sender, cfg, cfg.saucer.swapRouter, this.runnerOpts));
    }
  }

  /** The sender for an action meant for this venue; refused for another venue or a read-only adapter. */
  private signerFor(action: Action): TxSender {
    if (action.venueId !== this.ref.id) throw new VenueRefused('wrong-venue', `action is for ${action.venueId}, this adapter is ${this.ref.id}`);
    if (!this.sender) throw new VenueRefused('no-signer', 'this adapter was opened read-only');
    return this.sender;
  }

  private async enter(
    action: Extract<Action, { kind: 'enter' }>,
    callSeq: number,
    runner: Runner,
    sender: TxSender,
  ): Promise<PoolActionReceipt> {
    const give = this.bothSides(action.give, 'give', false);
    const min = this.bothSides(action.min, 'min', true);
    if ((await this.readPositions(sender.accountId)).some((p) => p.open)) {
      throw new VenueRefused('position-open', `a position is already open in ${this.ref.id}; exit it before entering again`);
    }
    const { tick, sqrtPriceX96 } = await this.pool.slot();
    const range = action.range ?? rangeAroundTick(tick, this.pool.tickSpacing, LIMITS.rangePct, this.pool.pricedInToken0);
    this.checkRange(range);
    const sized = this.sizeEnter(sqrtPriceX96, range, give);
    this.checkMinimums(min, [sized.amount0, sized.amount1], 'the mint would take');

    const cfg = this.pool.cfg;
    // Read, and checked against its ceiling, before anything is sent or approved.
    const mintFee = await this.mintFeeTinybar();
    await runner.ensureCanReceive(cfg.saucer.positionNft);
    const [a, b] = this.pool.tokens;
    const hbarIn = a.isHbar ? sized.desired[0] : b.isHbar ? sized.desired[1] : 0n;
    const mint = positionManagerAbi.encodeFunctionData('mint', [
      {
        token0: a.address,
        token1: b.address,
        fee: this.pool.feePips,
        tickLower: range.tickLower,
        tickUpper: range.tickUpper,
        amount0Desired: sized.desired[0],
        amount1Desired: sized.desired[1],
        amount0Min: min[0],
        amount1Min: min[1],
        recipient: runner.self,
        deadline: runner.deadline(),
      },
    ]);
    // refundETH sends back any HBAR the manager did not use: the fee headroom and the unused part of the HBAR side.
    const data = positionManagerAbi.encodeFunctionData('multicall', [[mint, positionManagerAbi.encodeFunctionData('refundETH')]]);
    // The allowances are set inside the clean-up scope, so one that landed is taken back whatever fails after
    // it: the other token's allowance, the dry run or the mint itself.
    const outcome = await runner.sendWithAllowance([a, b], async () => {
      for (const [i, token] of [a, b].entries()) {
        if (!token.isHbar && sized.desired[i]! > 0n) await runner.approveExactly(token, sized.desired[i]!);
      }
      return runner.send(
        `mint a position in ${this.ref.id} between ticks ${range.tickLower} and ${range.tickUpper}`,
        cfg.saucer.positionManager,
        data,
        GAS.mint,
        mintFee + hbarIn,
        // The mirror node cannot imitate creating the position NFT: its dry run of a mint always stops there
        // with INVALID_NFT_ID. By then the fee is paid, the tokens are pulled and the minimums have held, which
        // is everything a dry run can show; only handing over the NFT and the refund come after.
        (reason) => reason.includes('INVALID_NFT_ID'),
      );
    });

    const results = positionManagerAbi.decodeFunctionResult('multicall', outcome.callResult ?? '0x')[0] as string[];
    const minted = positionManagerAbi.decodeFunctionResult('mint', results[0]!);
    const used: [bigint, bigint] = [BigInt(minted.amount0), BigInt(minted.amount1)];
    const hbarSide = a.isHbar ? 0 : b.isHbar ? 1 : -1;
    // HBAR that left beyond the network fee and the HBAR put into the pool is the venue's mint fee.
    const hbarOut = -(outcome.hbarDelta + outcome.feeTinybar);
    const venueFee = hbarOut - (hbarSide === -1 ? 0n : used[hbarSide]!);
    return runner.receipt(action, callSeq, this.ref.id, outcome, {
      venueFee: { token: HBAR, amount: venueFee > 0n ? venueFee : 0n },
      position: {
        tokenSerial: Number(minted.tokenSN),
        tickLower: range.tickLower,
        tickUpper: range.tickUpper,
        liquidity: BigInt(minted.liquidity),
      },
      contractSays: [a, b].map((token, i) => ({ token: token.label, amount: used[i]! })),
    });
  }

  /**
   * Adds to the account's own open position, in its own range: one multicall, increaseLiquidity + refundETH,
   * paid as a mint is. HBAR goes in as the call's value with the venue's fee; the other token under an allowance
   * of exactly what the addition takes, taken back afterwards. Every check is made here again on a fresh read,
   * whatever an earlier check said.
   */
  private async add(action: EnterAction, callSeq: number, runner: Runner, sender: TxSender): Promise<PoolActionReceipt> {
    const addition = await this.readAddition(action, sender.accountId);
    const { serial, range, sized, min } = addition;
    const [a, b] = this.pool.tokens;
    const hbarIn = a.isHbar ? sized.desired[0] : b.isHbar ? sized.desired[1] : 0n;
    const increase = positionManagerAbi.encodeFunctionData('increaseLiquidity', [
      {
        tokenSN: serial,
        amount0Desired: sized.desired[0],
        amount1Desired: sized.desired[1],
        amount0Min: min[0],
        amount1Min: min[1],
        deadline: runner.deadline(),
      },
    ]);
    // refundETH sends back any HBAR the manager did not use: the fee headroom and the unused part of the HBAR side.
    const data = positionManagerAbi.encodeFunctionData('multicall', [[increase, positionManagerAbi.encodeFunctionData('refundETH')]]);
    const outcome = await runner.sendWithAllowance([a, b], async () => {
      for (const [i, token] of [a, b].entries()) {
        if (!token.isHbar && sized.desired[i]! > 0n) await runner.approveExactly(token, sized.desired[i]!);
      }
      // No escape for the dry run: an addition makes no NFT, so the mirror node's dry run runs to the end.
      return runner.send(
        `add to position ${serial} in ${this.ref.id} between ticks ${range.tickLower} and ${range.tickUpper}`,
        this.pool.cfg.saucer.positionManager,
        data,
        GAS.increase,
        addition.venueFee + hbarIn,
      );
    });

    const results = positionManagerAbi.decodeFunctionResult('multicall', outcome.callResult ?? '0x')[0] as string[];
    const added = positionManagerAbi.decodeFunctionResult('increaseLiquidity', results[0]!);
    const used: [bigint, bigint] = [BigInt(added.amount0), BigInt(added.amount1)];
    const hbarSide = a.isHbar ? 0 : b.isHbar ? 1 : -1;
    // As for a mint: HBAR that left beyond the network fee and the HBAR put into the pool is the venue's fee.
    const hbarOut = -(outcome.hbarDelta + outcome.feeTinybar);
    const venueFee = hbarOut - (hbarSide === -1 ? 0n : used[hbarSide]!);
    return runner.receipt(action, callSeq, this.ref.id, outcome, {
      venueFee: { token: HBAR, amount: venueFee > 0n ? venueFee : 0n },
      // The same position, holding its old liquidity and what this call added.
      position: {
        tokenSerial: serial,
        tickLower: range.tickLower,
        tickUpper: range.tickUpper,
        liquidity: addition.liquidityBefore + BigInt(added.liquidity),
      },
      contractSays: [a, b].map((token, i) => ({ token: token.label, amount: used[i]! })),
    });
  }

  private async exit(
    action: Extract<Action, { kind: 'exit' }>,
    callSeq: number,
    runner: Runner,
    sender: TxSender,
  ): Promise<PoolActionReceipt> {
    const min = this.bothSides(action.min, 'min', true);
    // Getting out needs the position's own numbers only. It does not wait on a dollar price or a fee estimate,
    // either of which can be unreadable in the very moments an exit matters most.
    const position = (await this.rawPositions(sender.accountId)).raws
      .filter((raw) => raw.liquidity > 0n)
      .sort((x, y) => (y.liquidity > x.liquidity ? 1 : -1))[0];
    if (!position) throw new VenueRefused('no-position', `no open position in ${this.ref.id}`);
    const liquidity = shareOf(position.liquidity, action.fractionBps);
    const { sqrtPriceX96 } = await this.pool.slot();
    const expected = amountsForLiquidity(
      sqrtPriceX96,
      sqrtRatioAtTick(position.tickLower),
      sqrtRatioAtTick(position.tickUpper),
      liquidity,
      false,
    );
    this.checkMinimums(min, [expected.amount0, expected.amount1], 'the exit would return', true);
    // The payout fails for a token the account cannot hold, so that is settled first.
    for (const token of this.pool.tokens) if (!token.isHbar) await runner.ensureCanReceive(token.id);

    const serial = position.serial;
    const decrease = positionManagerAbi.encodeFunctionData('decreaseLiquidity', [
      { tokenSN: serial, liquidity, amount0Min: min[0], amount1Min: min[1], deadline: runner.deadline() },
    ]);
    const hbarSide = this.pool.tokens[0].isHbar ? 0 : this.pool.tokens[1].isHbar ? 1 : -1;
    const collects = this.collectCalls(serial, runner.self, [true, true], hbarSide === -1 ? 0n : min[hbarSide]!);
    const data = positionManagerAbi.encodeFunctionData('multicall', [[decrease, ...collects.data]]);
    const outcome = await runner.send(
      `take ${action.fractionBps / 100}% of position ${serial} out of ${this.ref.id}`,
      this.pool.cfg.saucer.positionManager,
      data,
      GAS.exit,
      0n,
    );
    const results = positionManagerAbi.decodeFunctionResult('multicall', outcome.callResult ?? '0x')[0] as string[];
    const paid = this.sumCollects(results, collects.collectAt.map(({ index }) => ({ index: index + 1 })));
    return runner.receipt(action, callSeq, this.ref.id, outcome, {
      position: {
        tokenSerial: serial,
        tickLower: position.tickLower,
        tickUpper: position.tickUpper,
        liquidity: position.liquidity - liquidity,
      },
      contractSays: this.pool.tokens.map((token, i) => ({ token: token.label, amount: paid[i]! })),
    });
  }

  private async collect(
    action: Extract<Action, { kind: 'collect' }>,
    callSeq: number,
    runner: Runner,
    sender: TxSender,
  ): Promise<PoolActionReceipt> {
    const all = await this.readPositions(sender.accountId);
    const position =
      all.filter((p) => p.open).sort((x, y) => (y.range.liquidity > x.range.liquidity ? 1 : -1))[0] ??
      all.find((p) => p.unclaimed.some((u) => u.amount > 0n));
    if (!position) throw new VenueRefused('no-position', `no position in ${this.ref.id}`);
    const owed: [bigint, bigint] = [position.unclaimed[0]!.amount, position.unclaimed[1]!.amount];
    if (owed[0] === 0n && owed[1] === 0n) throw new VenueRefused('nothing-to-collect', `position ${position.range.tokenSerial} has no fees to collect`);
    const hbarSide = this.pool.tokens[0].isHbar ? 0 : this.pool.tokens[1].isHbar ? 1 : -1;
    for (const [i, token] of this.pool.tokens.entries()) if (!token.isHbar && owed[i]! > 0n) await runner.ensureCanReceive(token.id);
    // Fees only grow, so the HBAR seen owed now is a safe floor for the unwrap.
    const collects = this.collectCalls(
      position.range.tokenSerial,
      runner.self,
      [owed[0] > 0n, owed[1] > 0n],
      hbarSide === -1 ? 0n : owed[hbarSide]!,
    );
    const data = positionManagerAbi.encodeFunctionData('multicall', [collects.data]);
    const outcome = await runner.send(
      `collect fees of position ${position.range.tokenSerial} in ${this.ref.id}`,
      this.pool.cfg.saucer.positionManager,
      data,
      GAS.collect,
      0n,
    );
    const results = positionManagerAbi.decodeFunctionResult('multicall', outcome.callResult ?? '0x')[0] as string[];
    const paid = this.sumCollects(results, collects.collectAt);
    return runner.receipt(action, callSeq, this.ref.id, outcome, {
      position: { ...position.range },
      contractSays: this.pool.tokens.map((token, i) => ({ token: token.label, amount: paid[i]! })),
    });
  }

  private async swap(action: Extract<Action, { kind: 'swap' }>, callSeq: number, runner: Runner): Promise<PoolActionReceipt> {
    const giveIndex = this.pool.indexOf(action.give.token);
    const takeIndex = this.pool.indexOf(action.min.token);
    if (giveIndex === -1 || takeIndex === -1 || giveIndex === takeIndex) {
      throw new VenueRefused('bad-amounts', `a swap in ${this.ref.id} gives one of its tokens and takes the other`);
    }
    const { outcome, amountOut } = await swapThroughPool(this.pool, runner, giveIndex, action.give.amount, action.min.amount);
    return runner.receipt(action, callSeq, this.ref.id, outcome, {
      contractSays: [{ token: this.pool.tokens[takeIndex].label, amount: amountOut }],
    });
  }

  // ---------- checks and sizing ----------

  /**
   * Everything an addition needs, read afresh and checked before any allowance is set or anything is sent, in
   * this order: the amounts, and the range the action must name; the account's own positions here, with the
   * history of the named serial read again; that exactly one of them is open and it is the one the action
   * names, holding the liquidity and spanning the ticks it names; the pool's price inside that range with room
   * for the allowed move; the minimums against what the addition would take; the venue's fee against its
   * ceiling. check() and the send path both run this, so they cannot differ. A read that fails is refused as
   * read-failed: nothing has moved, and the caller can tell.
   */
  private async readAddition(action: EnterAction, accountId: string): Promise<Addition> {
    const into = action.into;
    if (into === null || typeof into !== 'object' || !Number.isSafeInteger(into.tokenSerial) || typeof into.liquidity !== 'bigint') {
      throw new VenueRefused('bad-amounts', 'an addition names the serial of the position and the liquidity it held');
    }
    const give = this.bothSides(action.give, 'give', false);
    const min = this.bothSides(action.min, 'min', true);
    const range = action.range;
    if (!range) throw new VenueRefused('bad-range', `an addition to position ${into.tokenSerial} must name that position's range`);
    this.checkRange(range);

    const { raws } = await this.readOrRefuse(`the position NFTs of ${accountId}`, () => this.rawPositions(accountId, into.tokenSerial));
    const raw = this.onlyOpen(raws);
    if (raw.serial !== into.tokenSerial || raw.liquidity !== into.liquidity) {
      throw new VenueRefused(
        'position-changed',
        `the open position in ${this.ref.id} is ${raw.serial} holding ${raw.liquidity}; the addition was planned for ${into.tokenSerial} holding ${into.liquidity}`,
      );
    }
    if (raw.tickLower !== range.tickLower || raw.tickUpper !== range.tickUpper) {
      throw new VenueRefused(
        'position-changed',
        `position ${raw.serial} spans ticks ${raw.tickLower}..${raw.tickUpper}, not the ${range.tickLower}..${range.tickUpper} the addition names`,
      );
    }

    const { sqrtPriceX96 } = await this.readOrRefuse(`the price of ${this.ref.id}`, () => this.pool.slot());
    this.checkInside(sqrtPriceX96, raw);
    const sized = this.sizeEnter(sqrtPriceX96, range, give);
    this.checkMinimums(min, [sized.amount0, sized.amount1], 'the addition would take');
    const venueFee = await this.readOrRefuse(`the venue fee of ${this.ref.id}`, () => this.mintFeeTinybar());
    return { serial: raw.serial, range, liquidityBefore: raw.liquidity, sized, min, venueFee };
  }

  /** The one open position the account brought in itself; refused when there is none, or more than one. */
  private onlyOpen(raws: RawPosition[]): RawPosition {
    const open = raws.filter((raw) => raw.liquidity > 0n);
    const [only] = open;
    if (!only) throw new VenueRefused('no-position', `no open position of the account's own in ${this.ref.id} to add to`);
    if (open.length > 1) {
      throw new VenueRefused(
        'position-changed',
        `${open.length} positions of the account's own are open in ${this.ref.id} (${open.map((raw) => raw.serial).join(', ')}); an addition goes only where exactly one is`,
      );
    }
    return only;
  }

  /** In the position's range and not at its edge: the price stays strictly inside after the allowed move either way. */
  private checkInside(sqrtPriceX96: bigint, raw: RawPosition): void {
    if (!insideWithMargin(sqrtPriceX96, raw.tickLower, raw.tickUpper, LIMITS.slippageBps)) {
      throw new VenueRefused(
        'position-out-of-range',
        `the price of ${this.ref.id} is outside ticks ${raw.tickLower}..${raw.tickUpper} of position ${raw.serial}, on an edge, or within ${LIMITS.slippageBps} basis points of one`,
      );
    }
  }

  /** Runs a read an addition needs. One that fails is a refusal: nothing has been sent, and the caller can tell. */
  private async readOrRefuse<T>(what: string, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (err) {
      if (err instanceof VenueRefused) throw err;
      throw new VenueRefused('read-failed', `${what} could not be read, so nothing was sent: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Reads a list of amounts as [token0, token1]. Unknown or repeated tokens are refused. */
  private bothSides(list: TokenAmount[], what: 'give' | 'min', needBoth: boolean): [bigint, bigint] {
    const out: [bigint | null, bigint | null] = [null, null];
    for (const entry of list) {
      const index = this.pool.indexOf(entry.token);
      if (index === -1) throw new VenueRefused('bad-amounts', `${what}: ${entry.token} is not a token of ${this.ref.id}`);
      if (out[index] !== null) throw new VenueRefused('bad-amounts', `${what}: ${entry.token} is listed twice`);
      if (typeof entry.amount !== 'bigint' || entry.amount < 0n) throw new VenueRefused('bad-amounts', `${what}: bad amount for ${entry.token}`);
      out[index] = entry.amount;
    }
    if (needBoth && (out[0] === null || out[1] === null)) {
      throw new VenueRefused('missing-minimum', `a minimum is needed for each token of ${this.ref.id}`);
    }
    const both: [bigint, bigint] = [out[0] ?? 0n, out[1] ?? 0n];
    if (what === 'give' && both[0] === 0n && both[1] === 0n) throw new VenueRefused('bad-amounts', 'nothing to put in');
    return both;
  }

  /**
   * A minimum of zero is only accepted where nothing is expected; a minimum above the expected amount cannot pass.
   *
   * On the way out (`leaving`) one token may carry a zero minimum when the other carries a real one. Near an
   * edge of the range the allowed price move crosses it, and past the edge that token's amount really is zero,
   * so zero is the honest floor; refusing it would block an exit at the edge. It gives nothing away: liquidity
   * taken out at a pushed price is worth more at the true price, never less, so the floors of an exit only pin
   * the mix of tokens, and the other token's floor still pins it from its side.
   */
  private checkMinimums(min: [bigint, bigint], expected: [bigint, bigint], what: string, leaving = false): void {
    for (const i of [0, 1] as const) {
      const token = this.pool.tokens[i].label;
      const otherHasFloor = min[i === 0 ? 1 : 0] > 0n;
      if (min[i] === 0n && expected[i] > 0n && !(leaving && otherHasFloor)) {
        throw new VenueRefused('missing-minimum', `the minimum for ${token} is zero while ${what} ${expected[i]}`);
      }
      if (min[i] > expected[i]) {
        throw new VenueRefused('missing-minimum', `the minimum for ${token} (${min[i]}) is above what ${what} now (${expected[i]})`);
      }
    }
  }

  private checkRange(range: { tickLower: number; tickUpper: number }): void {
    const spacing = this.pool.tickSpacing;
    const ok =
      Number.isInteger(range.tickLower) &&
      Number.isInteger(range.tickUpper) &&
      range.tickLower < range.tickUpper &&
      range.tickLower % spacing === 0 &&
      range.tickUpper % spacing === 0;
    if (!ok) throw new VenueRefused('bad-range', `ticks ${range.tickLower}..${range.tickUpper} do not fit a spacing of ${spacing}`);
  }

  /**
   * Sizes a mint. A token that needs an allowance is offered at exactly what the mint will pull, so the
   * allowance is exact and nothing is left approved afterwards. The HBAR side is offered in full, because
   * whatever the mint does not use comes straight back through refundETH.
   */
  private sizeEnter(
    sqrtPriceX96: bigint,
    range: { tickLower: number; tickUpper: number },
    give: [bigint, bigint],
  ): { desired: [bigint, bigint]; liquidity: bigint; amount0: bigint; amount1: bigint } {
    const out = sizeMint(sqrtPriceX96, sqrtRatioAtTick(range.tickLower), sqrtRatioAtTick(range.tickUpper), give, [
      this.pool.tokens[0].isHbar,
      this.pool.tokens[1].isHbar,
    ]);
    if (out.liquidity === 0n) throw new VenueRefused('bad-amounts', 'these amounts fund no liquidity in this range at the current price');
    return out;
  }

  /** SaucerSwap's fee for minting, set in tinycents on the factory, turned into tinybars with a little headroom. */
  async mintFeeTinybar(): Promise<bigint> {
    const raw = await this.chain.call({
      to: longZero(this.pool.cfg.saucer.factory),
      data: factoryAbi.encodeFunctionData('mintFee'),
    });
    const tinycents = BigInt(factoryAbi.decodeFunctionResult('mintFee', raw)[0]);
    if (tinycents > this.maxMintFeeTinycents) {
      throw new VenueRefused('venue-fee-too-high', `the venue asks ${tinycents} tinycents to mint; the most allowed is ${this.maxMintFeeTinycents}`);
    }
    if (tinycents === 0n) return 0n;
    type Rate = { cent_equivalent?: number; hbar_equivalent?: number };
    const rates = await this.chain.get<{ current_rate?: Rate; next_rate?: Rate }>('/api/v1/network/exchangerate');
    let fee = 0n;
    // The rate changes on the hour; take whichever of the current and the next one asks for more HBAR.
    for (const rate of [rates.current_rate, rates.next_rate]) {
      if (!rate || !rate.cent_equivalent || !rate.hbar_equivalent) continue;
      const cents = BigInt(rate.cent_equivalent);
      const tinybar = (tinycents * BigInt(rate.hbar_equivalent) + cents - 1n) / cents;
      if (tinybar > fee) fee = tinybar;
    }
    if (fee === 0n) throw new Error('mirror node gave no HBAR exchange rate for the mint fee');
    return fee + fee / 50n + 1n; // 2% headroom; refundETH returns what is not charged
  }
}

/** A share of a position's liquidity in basis points. 10000 is all of it, to the last unit. */
export function shareOf(liquidity: bigint, fractionBps: number): bigint {
  if (!Number.isInteger(fractionBps) || fractionBps < 1 || fractionBps > 10_000) {
    throw new VenueRefused('bad-amounts', `an exit fraction must be 1 to 10000 basis points, got ${fractionBps}`);
  }
  const share = fractionBps === 10_000 ? liquidity : (liquidity * BigInt(fractionBps)) / 10_000n;
  if (share <= 0n) throw new VenueRefused('bad-amounts', 'that share of the position is nothing');
  return share;
}
