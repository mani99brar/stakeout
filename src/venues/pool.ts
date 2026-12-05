// One SaucerSwap V2 pool, read from the chain itself: which tokens, what fee, what price, how deep.
// Both adapters stand on this: the liquidity adapter and the token-holding adapter that trades through a pool.
import { getAddress, solidityPacked } from 'ethers';
import { NETWORKS, longZero, type NetworkConfig } from '../config.js';
import type { VenueStateWithDecimals } from '../leash/value.js';
import type { PoolQuote } from '../rules/sale.js';
import type { VenueState } from '../types.js';
import { erc20Abi, poolAbi, quoterAbi } from './abis.js';
import type { ChainReader } from './ports.js';
import { priceToken1PerToken0 } from './v3-math.js';

/** The name every part of the codebase uses for native HBAR in a TokenAmount. */
export const HBAR = 'HBAR';

export interface PoolToken {
  id: string; // 0.0.N of the HTS token the pool holds
  address: string; // its 0x address
  symbol: string;
  decimals: number;
  isHbar: boolean; // the pool's wrapped-HBAR token; the agent pays and is paid in native HBAR instead
  isDollar: boolean; // the network's USDC, which this codebase treats as one dollar
  label: string; // what the token is called in actions and receipts: 'HBAR' or its id
}

export interface PoolSnapshot {
  at: string;
  tick: number;
  sqrtPriceX96: bigint;
  liquidity: bigint;
  balances: [bigint, bigint]; // what the pool contract holds of each token
}

/** 20-byte long-zero address -> 0.0.N. HTS tokens always have this form. */
export function idFromLongZero(address: string): string {
  const value = BigInt(address);
  if (value >= 1n << 64n) throw new Error(`not a long-zero Hedera address: ${address}`);
  return `0.0.${value.toString()}`;
}

export class SaucerV2Pool {
  private reference: SaucerV2Pool | null = null;

  private constructor(
    readonly chain: ChainReader,
    readonly cfg: NetworkConfig,
    readonly poolId: string,
    readonly address: string,
    readonly tokens: readonly [PoolToken, PoolToken],
    readonly feePips: number,
    readonly tickSpacing: number,
  ) {}

  /** Reads the pool's own token0, token1, fee and tick spacing, and each token's symbol and decimals. */
  static async open(chain: ChainReader, poolId: string): Promise<SaucerV2Pool> {
    const cfg = NETWORKS[chain.network];
    // A pool has its own 0x address, and the token service only recognises a pool by that one (asking a
    // token for the balance of the pool's 0.0.N written as an address fails), so it is looked up, not derived.
    const contract = await chain.get<{ evm_address?: string }>(`/api/v1/contracts/${poolId}`);
    if (!contract.evm_address) throw new Error(`mirror node gave no address for contract ${poolId}`);
    const address = getAddress(contract.evm_address);
    const read = async (fn: 'token0' | 'token1' | 'fee' | 'tickSpacing'): Promise<unknown> =>
      poolAbi.decodeFunctionResult(fn, await chain.call({ to: address, data: poolAbi.encodeFunctionData(fn) }))[0];
    const [token0, token1, fee, spacing] = await Promise.all([read('token0'), read('token1'), read('fee'), read('tickSpacing')]);
    const describe = async (tokenAddress: string): Promise<PoolToken> => {
      const id = idFromLongZero(tokenAddress);
      const info = await chain.get<{ symbol?: string; decimals?: string | number; type?: string }>(`/api/v1/tokens/${id}`);
      if (info.type !== 'FUNGIBLE_COMMON') throw new Error(`pool token ${id} is not a fungible token`);
      const decimals = Number(info.decimals);
      if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error(`pool token ${id} has unusable decimals`);
      const isHbar = id === cfg.tokens.whbar;
      return {
        id,
        address: getAddress(tokenAddress),
        symbol: isHbar ? HBAR : (info.symbol ?? id),
        decimals,
        isHbar,
        isDollar: id === cfg.tokens.usdc,
        label: isHbar ? HBAR : id,
      };
    };
    const tokens = await Promise.all([describe(token0 as string), describe(token1 as string)]);
    return new SaucerV2Pool(chain, cfg, poolId, address, [tokens[0]!, tokens[1]!], Number(fee), Number(spacing));
  }

  /** 0 or 1 for a token of this pool, named by its id or, for the HBAR side, by 'HBAR'. -1 for anything else. */
  indexOf(token: string): 0 | 1 | -1 {
    if (token === this.tokens[0].id || (token === HBAR && this.tokens[0].isHbar)) return 0;
    if (token === this.tokens[1].id || (token === HBAR && this.tokens[1].isHbar)) return 1;
    return -1;
  }

  get hasHbar(): boolean {
    return this.tokens[0].isHbar || this.tokens[1].isHbar;
  }

  /** True when the price people quote for this pool is token0 per token1 (token0 is the money side). */
  get pricedInToken0(): boolean {
    const [a, b] = this.tokens;
    if (a.isDollar) return true;
    if (b.isDollar) return false;
    return a.isHbar;
  }

  async slot(): Promise<{ tick: number; sqrtPriceX96: bigint }> {
    const raw = await this.chain.call({ to: this.address, data: poolAbi.encodeFunctionData('slot0') });
    const slot0 = poolAbi.decodeFunctionResult('slot0', raw);
    return { tick: Number(slot0.tick), sqrtPriceX96: BigInt(slot0.sqrtPriceX96) };
  }

  async snapshot(): Promise<PoolSnapshot> {
    const balanceOf = async (token: PoolToken): Promise<bigint> =>
      BigInt(
        erc20Abi.decodeFunctionResult(
          'balanceOf',
          await this.chain.call({ to: token.address, data: erc20Abi.encodeFunctionData('balanceOf', [this.address]) }),
        )[0],
      );
    const [slot, liquidityRaw, balance0, balance1] = await Promise.all([
      this.slot(),
      this.chain.call({ to: this.address, data: poolAbi.encodeFunctionData('liquidity') }),
      balanceOf(this.tokens[0]),
      balanceOf(this.tokens[1]),
    ]);
    return {
      at: new Date().toISOString(),
      tick: slot.tick,
      sqrtPriceX96: slot.sqrtPriceX96,
      liquidity: BigInt(poolAbi.decodeFunctionResult('liquidity', liquidityRaw)[0]),
      balances: [balance0, balance1],
    };
  }

  /**
   * Dollars per whole token, for token0 and token1. USDC is the dollar. A pool without USDC is priced through
   * its HBAR side, with HBAR's dollar price read from the network's USDC/HBAR pool.
   */
  async dollarPrices(sqrtPriceX96: bigint): Promise<[number, number]> {
    const [a, b] = this.tokens;
    const oneForZero = priceToken1PerToken0(sqrtPriceX96, a.decimals, b.decimals); // token1 per token0
    if (!(oneForZero > 0) || !Number.isFinite(oneForZero)) throw new Error(`pool ${this.poolId} has no usable price`);
    if (a.isDollar) return [1, 1 / oneForZero];
    if (b.isDollar) return [oneForZero, 1];
    if (a.isHbar || b.isHbar) {
      const hbarUsd = await this.hbarDollarPrice();
      return a.isHbar ? [hbarUsd, hbarUsd / oneForZero] : [hbarUsd * oneForZero, hbarUsd];
    }
    throw new Error(`pool ${this.poolId} holds neither USDC nor HBAR, so it has no dollar price here`);
  }

  private async hbarDollarPrice(): Promise<number> {
    if (!this.reference) {
      const reference = await SaucerV2Pool.open(this.chain, this.cfg.saucer.pool);
      const [a, b] = reference.tokens;
      if (!((a.isDollar && b.isHbar) || (a.isHbar && b.isDollar))) throw new Error('the configured reference pool is not USDC/HBAR');
      this.reference = reference;
    }
    const { sqrtPriceX96 } = await this.reference.slot();
    const prices = await this.reference.dollarPrices(sqrtPriceX96);
    return this.reference.tokens[0].isHbar ? prices[0] : prices[1];
  }

  /**
   * The venue's public state: price of each token in dollars, pool depth, and the pool's own numbers. It also
   * carries the decimals of each token, as the token's own record gave them when the pool was opened, so that
   * the leash check can value an amount of a token the network config does not name.
   */
  async state(venueId: string): Promise<VenueStateWithDecimals & { pool: NonNullable<VenueState['pool']>; decimals: Record<string, number> }> {
    const snap = await this.snapshot();
    const prices = await this.dollarPrices(snap.sqrtPriceX96);
    const priceUsd: Record<string, number> = {};
    const decimals: Record<string, number> = {};
    let tvlUsd = 0;
    this.tokens.forEach((token, i) => {
      priceUsd[token.id] = prices[i]!;
      if (token.isHbar) priceUsd[HBAR] = prices[i]!;
      decimals[token.id] = token.decimals;
      tvlUsd += (Number(snap.balances[i]!) / 10 ** token.decimals) * prices[i]!;
    });
    return {
      venueId,
      at: snap.at,
      priceUsd,
      decimals,
      tvlUsd,
      pool: {
        tick: snap.tick,
        sqrtPriceX96: snap.sqrtPriceX96,
        liquidity: snap.liquidity,
        tickSpacing: this.tickSpacing,
        feePips: this.feePips,
      },
    };
  }

  /**
   * The pool's price and fee in the shape the planner and the loss stop's sale take, under a venue's id.
   * Tokens carry the names actions and holdings use: 'HBAR' for the wrapped-HBAR side, the token id otherwise.
   */
  async quote(venueId: string): Promise<PoolQuote> {
    const { sqrtPriceX96 } = await this.slot();
    return { venueId, token0: this.tokens[0].label, token1: this.tokens[1].label, sqrtPriceX96, feePips: this.feePips };
  }

  /** The single-hop route through this pool, in the packed form the router and the quoter take. */
  path(giveIndex: 0 | 1): string {
    const give = this.tokens[giveIndex];
    const take = this.tokens[giveIndex === 0 ? 1 : 0];
    return solidityPacked(['address', 'uint24', 'address'], [give.address, this.feePips, take.address]);
  }

  /** What an exact-input swap through this pool would pay out right now, by the venue's own quoter. */
  async quoteSwap(giveIndex: 0 | 1, amountIn: bigint): Promise<bigint> {
    const raw = await this.chain.call({
      to: longZero(this.cfg.saucer.quoterV2),
      data: quoterAbi.encodeFunctionData('quoteExactInput', [this.path(giveIndex), amountIn]),
    });
    return BigInt(quoterAbi.decodeFunctionResult('quoteExactInput', raw).amountOut);
  }
}
