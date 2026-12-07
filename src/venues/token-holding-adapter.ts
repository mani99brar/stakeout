// A token bought and held in the signer's own account. Entering buys it with USDC or HBAR through one
// SaucerSwap V2 pool, exiting sells it back the same way, and the position is simply the wallet balance,
// valued at that pool's price.
import { LIMITS, NETWORKS } from '../config.js';
import type { PoolQuote } from '../rules/sale.js';
import type { Action, PositionState, TokenAmount, VenueAdapter, VenueRef, VenueState } from '../types.js';
import { erc20Abi } from './abis.js';
import { Runner, swapThroughPool, type PoolActionReceipt, type RunnerOptions } from './exec.js';
import { SaucerV2Pool, type PoolToken } from './pool.js';
import { VenueRefused, type ChainReader, type TxSender } from './ports.js';
import { shareOf } from './saucer-v2-adapter.js';

export interface TokenHoldingOptions {
  chain: ChainReader;
  tokenId: string; // 0.0.N of the token to hold
  poolId: string; // the V2 pool that pairs it with USDC or HBAR
  sender?: TxSender;
  venueId?: string; // defaults to hedera:token:<SYMBOL>
  name?: string;
  simulate?: boolean;
  pause?: (ms: number) => Promise<void>;
  now?: () => number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class TokenHoldingAdapter implements VenueAdapter {
  readonly ref: VenueRef;
  readonly token: PoolToken; // what is held
  readonly money: PoolToken; // what it is bought with and sold for: USDC or HBAR
  private readonly tokenIndex: 0 | 1;
  private readonly chain: ChainReader;
  private readonly sender: TxSender | undefined;
  private readonly runnerOpts: RunnerOptions;

  private constructor(
    readonly pool: SaucerV2Pool,
    opts: TokenHoldingOptions,
  ) {
    const index = pool.indexOf(opts.tokenId);
    if (index === -1) throw new Error(`pool ${opts.poolId} does not hold ${opts.tokenId}`);
    this.tokenIndex = index;
    this.token = pool.tokens[index];
    this.money = pool.tokens[index === 0 ? 1 : 0];
    if (this.token.isHbar || this.token.isDollar) throw new Error('HBAR and USDC are money here, not a holding');
    if (!this.money.isHbar && !this.money.isDollar) throw new Error(`pool ${opts.poolId} does not pair ${opts.tokenId} with USDC or HBAR`);
    this.chain = opts.chain;
    this.sender = opts.sender;
    if (this.sender && this.sender.network !== this.chain.network) throw new Error('sender and chain reader are on different networks');
    this.runnerOpts = { simulate: opts.simulate ?? true, pause: opts.pause ?? sleep, now: opts.now ?? Date.now };
    this.ref = {
      id: opts.venueId ?? `hedera:token:${this.token.symbol}`,
      chain: 'hedera',
      network: this.chain.network,
      kind: 'token-holding',
      name: opts.name ?? `${this.token.symbol} held, traded on SaucerSwap V2 against ${this.money.symbol}`,
      contract: this.token.id,
      tokens: [this.token.id],
      exposure: 'moving',
      tradingPool: { contract: pool.poolId, tokens: pool.tokens.map((t) => t.id) },
    };
  }

  static async open(opts: TokenHoldingOptions): Promise<TokenHoldingAdapter> {
    return new TokenHoldingAdapter(await SaucerV2Pool.open(opts.chain, opts.poolId), opts);
  }

  /**
   * The token's dollar price, and the dollar depth of the pool it would be sold into. The pool's tick and
   * liquidity are left out: a holding has no range, and those fields mark a liquidity venue.
   */
  async readVenue(): Promise<VenueState> {
    const { venueId, at, priceUsd, tvlUsd } = await this.pool.state(this.ref.id);
    return { venueId, at, priceUsd, tvlUsd };
  }

  /** The owner's wallet balance of the token, valued at the pool price. */
  async readPosition(owner: string): Promise<PositionState> {
    const account = await this.chain.get<{ evm_address?: string }>(`/api/v1/accounts/${owner}?transactions=false`);
    if (!account.evm_address) throw new Error(`mirror node does not know account ${owner}`);
    const [balance, slot] = await Promise.all([this.balanceOf(account.evm_address), this.pool.slot()]);
    const prices = await this.pool.dollarPrices(slot.sqrtPriceX96);
    return {
      venueId: this.ref.id,
      at: new Date().toISOString(),
      open: balance > 0n,
      holdings: [{ token: this.token.id, amount: balance }],
      unclaimed: [],
      valueUsd: (Number(balance) / 10 ** this.token.decimals) * prices[this.tokenIndex]!,
    };
  }

  private async balanceOf(address: string): Promise<bigint> {
    const raw = await this.chain.call({ to: this.token.address, data: erc20Abi.encodeFunctionData('balanceOf', [address]) });
    return BigInt(erc20Abi.decodeFunctionResult('balanceOf', raw)[0]);
  }

  /** The price and fee of the pool this token is bought and sold through, for the planner. Trades planned from it go through this venue. */
  poolQuote(): Promise<PoolQuote> {
    return this.pool.quote(this.ref.id);
  }

  /** Builds a buy: give an amount of the money token, with a minimum of the held token from the venue's quoter. */
  async planEnter(giveAmount: bigint, slippageBps: number = LIMITS.slippageBps): Promise<Extract<Action, { kind: 'enter' }>> {
    const moneyIndex = this.tokenIndex === 0 ? 1 : 0;
    const quoted = await this.pool.quoteSwap(moneyIndex, giveAmount);
    return {
      kind: 'enter',
      venueId: this.ref.id,
      give: [{ token: this.money.label, amount: giveAmount }],
      min: [{ token: this.token.id, amount: (quoted * BigInt(10_000 - slippageBps)) / 10_000n }],
    };
  }

  /** Builds a sale of a share of the owner's balance, with a minimum of the money token from the venue's quoter. */
  async planExit(owner: string, fractionBps: number, slippageBps: number = LIMITS.slippageBps): Promise<Extract<Action, { kind: 'exit' }>> {
    const position = await this.readPosition(owner);
    const amount = shareOf(position.holdings[0]!.amount, fractionBps);
    const quoted = await this.pool.quoteSwap(this.tokenIndex, amount);
    return {
      kind: 'exit',
      venueId: this.ref.id,
      fractionBps,
      min: [{ token: this.money.label, amount: (quoted * BigInt(10_000 - slippageBps)) / 10_000n }],
    };
  }

  async execute(action: Action, callSeq: number): Promise<PoolActionReceipt> {
    if (action.venueId !== this.ref.id) throw new VenueRefused('wrong-venue', `action is for ${action.venueId}, this adapter is ${this.ref.id}`);
    const sender = this.sender;
    if (!sender) throw new VenueRefused('no-signer', 'this adapter was opened read-only');
    const cfg = NETWORKS[this.chain.network];
    const runner = new Runner(this.chain, sender, cfg, cfg.saucer.swapRouter, this.runnerOpts);
    const moneyIndex: 0 | 1 = this.tokenIndex === 0 ? 1 : 0;
    let giveIndex: 0 | 1;
    let amountIn: bigint;
    let minOut: bigint;
    switch (action.kind) {
      case 'enter': {
        // A held token has no position to add to: buying more is a plain enter.
        if (action.into !== undefined) throw new VenueRefused('not-supported', 'a held token has no position to add to; an enter here only buys');
        const give = this.single(action.give, this.money, 'give');
        minOut = this.single(action.min, this.token, 'min');
        giveIndex = moneyIndex;
        amountIn = give;
        break;
      }
      case 'exit': {
        minOut = this.single(action.min, this.money, 'min');
        giveIndex = this.tokenIndex;
        amountIn = shareOf(await this.balanceOf(sender.evmAddress), action.fractionBps);
        break;
      }
      case 'swap': {
        const from = this.pool.indexOf(action.give.token);
        const to = this.pool.indexOf(action.min.token);
        if (from === -1 || to === -1 || from === to) {
          throw new VenueRefused('bad-amounts', `a swap in ${this.ref.id} is between ${this.token.id} and ${this.money.label}`);
        }
        giveIndex = from;
        amountIn = action.give.amount;
        minOut = action.min.amount;
        break;
      }
      case 'collect':
        throw new VenueRefused('not-supported', 'a held token earns nothing to collect');
    }
    const { outcome, amountOut } = await swapThroughPool(this.pool, runner, giveIndex, amountIn, minOut);
    const take = this.pool.tokens[giveIndex === 0 ? 1 : 0];
    return runner.receipt(action, callSeq, this.ref.id, outcome, { contractSays: [{ token: take.label, amount: amountOut }] });
  }

  /** Reads a one-entry amount list that must name exactly the expected token. */
  private single(list: TokenAmount[], expected: PoolToken, what: 'give' | 'min'): bigint {
    const entry = list[0];
    if (list.length !== 1 || !entry || this.pool.indexOf(entry.token) !== this.pool.indexOf(expected.id)) {
      throw new VenueRefused(what === 'min' ? 'missing-minimum' : 'bad-amounts', `${what} must be one amount of ${expected.label}`);
    }
    if (typeof entry.amount !== 'bigint' || entry.amount <= 0n) {
      throw new VenueRefused(what === 'min' ? 'missing-minimum' : 'bad-amounts', `${what} of ${expected.label} must be above zero`);
    }
    return entry.amount;
  }
}
