// The money-moving steps both adapters share: exact allowances to one allowed spender, a dry run before
// every send, and a receipt built from what the transaction records say reached the signer's account.
import { longZero, type NetworkConfig } from '../config.js';
import type { Action, ActionReceipt, TokenAmount } from '../types.js';
import { erc20Abi, swapRouterAbi } from './abis.js';
import { HBAR, type PoolToken, type SaucerV2Pool } from './pool.js';
import { CallReverted, VenueRefused, type ChainReader, type TxOutcome, type TxSender } from './ports.js';

export interface ReceiptStep {
  what: string;
  txId: string;
  url: string;
  consensusAt: string;
  feeTinybar: bigint;
  gasUsed: number;
}

/** An ActionReceipt with the detail a pool action has and the shared shape does not. */
export interface PoolActionReceipt extends ActionReceipt {
  /** Every transaction the action sent, in order. `txId` above is the one that moved the money. */
  steps: ReceiptStep[];
  /** A fee the venue itself charged (SaucerSwap's mint fee). It is part of `spent`, not of `networkFee`. */
  venueFee?: TokenAmount;
  /** The position this action opened or changed. */
  position?: { tokenSerial: number; tickLower: number; tickUpper: number; liquidity: bigint };
  /** The amounts the contract call itself returned, kept beside the record-based totals as a cross-check. */
  contractSays?: TokenAmount[];
}

export interface RunnerOptions {
  simulate: boolean; // dry-run each contract call on the mirror node before paying for it
  pause: (ms: number) => Promise<void>;
  now: () => number; // milliseconds
}

export const DEADLINE_SECONDS = 180;

/** Runs the transactions of one action for one signer, and may approve exactly one spender. */
export class Runner {
  readonly steps: { what: string; outcome: TxOutcome }[] = [];

  constructor(
    private readonly chain: ChainReader,
    private readonly sender: TxSender,
    private readonly cfg: NetworkConfig,
    /** The only contract this action may give an allowance to: the position manager or the swap router. */
    private readonly spenderId: string,
    private readonly opts: RunnerOptions,
  ) {
    const allowed = [cfg.saucer.positionManager, cfg.saucer.swapRouter];
    if (!allowed.includes(spenderId) || spenderId === cfg.tokens.whbarContract) {
      throw new VenueRefused('spender-not-allowed', `${spenderId} may not be given an allowance`);
    }
  }

  /** The signer's own address. Every recipient field in every call is filled from here and nowhere else. */
  get self(): string {
    return this.sender.evmAddress;
  }

  deadline(): bigint {
    return BigInt(Math.floor(this.opts.now() / 1000) + DEADLINE_SECONDS);
  }

  async allowance(token: PoolToken): Promise<bigint> {
    const raw = await this.chain.call({
      to: token.address,
      data: erc20Abi.encodeFunctionData('allowance', [this.self, longZero(this.spenderId)]),
    });
    return BigInt(erc20Abi.decodeFunctionResult('allowance', raw)[0]);
  }

  /** Sets the spender's allowance for `token` to exactly `amount`, sending nothing if it already is. */
  async approveExactly(token: PoolToken, amount: bigint): Promise<void> {
    if (token.isHbar) {
      // HBAR travels as the call's value. The wrapped token is never approved to anyone.
      throw new VenueRefused('spender-not-allowed', 'the wrapped-HBAR token is never given an allowance');
    }
    if (amount <= 0n) throw new VenueRefused('bad-amounts', 'an allowance must be for a positive amount');
    if ((await this.allowance(token)) === amount) return;
    const outcome = await this.sender.approveToken({ tokenId: token.id, spenderId: this.spenderId, amount });
    this.steps.push({ what: `allow ${this.spenderId} to take ${amount} of ${token.id}`, outcome });
  }

  /** After the main call, takes back whatever allowance it did not use. */
  async revokeLeftover(token: PoolToken): Promise<void> {
    if (token.isHbar) return;
    const left = await this.allowance(token);
    if (left === 0n) return;
    const outcome = await this.sender.approveToken({ tokenId: token.id, spenderId: this.spenderId, amount: 0n });
    this.steps.push({ what: `take back the unused allowance of ${left} ${token.id} from ${this.spenderId}`, outcome });
  }

  /** Makes sure the signer's account can hold a token it is about to receive. */
  async ensureCanReceive(tokenId: string): Promise<void> {
    const account = await this.chain.get<{ max_automatic_token_associations?: number }>(
      `/api/v1/accounts/${this.sender.accountId}?transactions=false`,
    );
    if (account.max_automatic_token_associations === -1) return; // unlimited automatic associations
    const held = await this.chain.get<{ tokens?: unknown[] }>(
      `/api/v1/accounts/${this.sender.accountId}/tokens?token.id=${tokenId}`,
    );
    if ((held.tokens ?? []).length > 0) return;
    const outcome = await this.sender.associateTokens([tokenId]);
    this.steps.push({ what: `associate ${tokenId}`, outcome });
  }

  /**
   * Dry-runs then sends one contract call. A call that would revert is never paid for.
   * `reachesEnd` names a revert that only the dry run produces, at a step the mirror node cannot imitate;
   * getting that far counts as passing, since everything before it ran clean.
   */
  async send(
    what: string,
    contractId: string,
    data: string,
    gas: number,
    payableTinybar: bigint,
    reachesEnd?: (reason: string) => boolean,
  ): Promise<TxOutcome> {
    if (this.opts.simulate) {
      let lastReason = '';
      let passed = false;
      // An allowance or a balance set seconds ago can still be missing from the mirror node's view: try again briefly.
      for (let attempt = 0; attempt < 4 && !passed; attempt++) {
        if (attempt > 0) await this.opts.pause(2_500);
        try {
          await this.chain.call({ to: longZero(contractId), data, from: this.self, valueTinybar: payableTinybar, gas });
          passed = true;
        } catch (err) {
          if (!(err instanceof CallReverted)) throw err;
          lastReason = err.reason;
          if (reachesEnd?.(err.reason)) passed = true;
        }
      }
      if (!passed) throw new VenueRefused('simulation-failed', `${what} would fail: ${lastReason}`);
    }
    const outcome = await this.sender.contractCall({ contractId, data, gas, payableTinybar });
    this.steps.push({ what, outcome });
    return outcome;
  }

  /**
   * Runs the call that an allowance was set for. If that call is refused or fails, the allowance is taken
   * back before the error goes up, so a call that never happened leaves nothing approved behind.
   */
  async sendWithAllowance(tokens: PoolToken[], send: () => Promise<TxOutcome>): Promise<TxOutcome> {
    let outcome: TxOutcome;
    try {
      outcome = await send();
    } catch (err) {
      for (const token of tokens) {
        try {
          await this.revokeLeftover(token);
        } catch {
          // The first error is the one that matters; a failed clean-up shows up as an open allowance on the next read.
        }
      }
      throw err;
    }
    // The main call went through and moved money: its receipt must reach the caller whatever the clean-up
    // does. An error here would be read as the action's own, and a refusal as proof that nothing moved.
    for (const token of tokens) {
      try {
        await this.revokeLeftover(token);
      } catch {
        // A take-back that failed shows up as an open allowance on the next read, to the same allowed spender.
      }
    }
    return outcome;
  }

  /** Builds the receipt from the records of every step: what left the signer's account and what came back. */
  receipt(
    action: Action,
    callSeq: number,
    venueId: string,
    main: TxOutcome,
    extra: Pick<PoolActionReceipt, 'venueFee' | 'position' | 'contractSays'> = {},
  ): PoolActionReceipt {
    let fee = 0n;
    let hbar = 0n;
    const tokens = new Map<string, bigint>();
    for (const { outcome } of this.steps) {
      fee += outcome.feeTinybar;
      hbar += outcome.hbarDelta + outcome.feeTinybar; // the HBAR that moved apart from the network fee
      for (const [tokenId, delta] of Object.entries(outcome.tokenDeltas)) tokens.set(tokenId, (tokens.get(tokenId) ?? 0n) + delta);
    }
    const received: TokenAmount[] = [];
    const spent: TokenAmount[] = [];
    const book = (token: string, delta: bigint): void => {
      if (delta > 0n) received.push({ token, amount: delta });
      else if (delta < 0n) spent.push({ token, amount: -delta });
    };
    for (const [tokenId, delta] of tokens) book(tokenId, delta);
    book(HBAR, hbar);
    return {
      callSeq,
      action: action.kind,
      venueId,
      txId: main.txId,
      consensusAt: main.consensusAt,
      url: main.url,
      received,
      spent,
      networkFee: { token: HBAR, amount: fee },
      steps: this.steps.map(({ what, outcome }) => ({
        what,
        txId: outcome.txId,
        url: outcome.url,
        consensusAt: outcome.consensusAt,
        feeTinybar: outcome.feeTinybar,
        gasUsed: outcome.gasUsed,
      })),
      ...extra,
    };
  }
}

/**
 * Gas limits. Only gas used is charged, so these are ceilings, not estimates. They leave room for the one
 * thing that makes a call suddenly dear on Hedera: a token-service step priced at five cents (the first
 * automatic association of a token or position NFT, or the allowance the manager sets to unwrap HBAR), which
 * alone costs about 720,000 gas. A plain swap uses about 200,000; a mint about 650,000; an exit that unwraps
 * HBAR about 1,000,000. Adding to an open position mints no NFT, so it uses less than a mint; it keeps the
 * mint's ceiling.
 */
export const GAS = {
  mint: 2_200_000,
  increase: 2_200_000,
  exit: 2_000_000,
  collect: 1_800_000,
  swap: 1_300_000,
  swapToHbar: 1_800_000,
} as const;

/**
 * An exact-input swap through one pool, paid out to the signer's own account.
 * HBAR in goes as the call's value; HBAR out is unwrapped by the router and paid to the signer in the same call.
 */
export async function swapThroughPool(
  pool: SaucerV2Pool,
  runner: Runner,
  giveIndex: 0 | 1,
  amountIn: bigint,
  minOut: bigint,
): Promise<{ outcome: TxOutcome; amountOut: bigint }> {
  if (typeof amountIn !== 'bigint' || typeof minOut !== 'bigint') throw new VenueRefused('bad-amounts', 'swap amounts are whole numbers of the smallest unit');
  if (amountIn <= 0n) throw new VenueRefused('bad-amounts', 'a swap needs a positive amount to give');
  if (minOut <= 0n) throw new VenueRefused('missing-minimum', 'a swap needs a minimum to receive above zero');
  const give = pool.tokens[giveIndex];
  const take = pool.tokens[giveIndex === 0 ? 1 : 0];
  const routerId = pool.cfg.saucer.swapRouter;
  const exactInput = (recipient: string): string =>
    swapRouterAbi.encodeFunctionData('exactInput', [
      { path: pool.path(giveIndex), recipient, deadline: runner.deadline(), amountIn, amountOutMinimum: minOut },
    ]);
  let calls: string[];
  let value = 0n;
  if (give.isHbar) {
    await runner.ensureCanReceive(take.id);
    value = amountIn;
    calls = [exactInput(runner.self), swapRouterAbi.encodeFunctionData('refundETH')];
  } else if (take.isHbar) {
    // The router must hold the wrapped HBAR for an instant to unwrap it; the same call pays it on to the signer.
    calls = [exactInput(longZero(routerId)), swapRouterAbi.encodeFunctionData('unwrapWHBAR', [minOut, runner.self])];
  } else {
    await runner.ensureCanReceive(take.id);
    calls = [exactInput(runner.self)];
  }
  const data = swapRouterAbi.encodeFunctionData('multicall', [calls]);
  // The allowance is set inside the clean-up scope, so it is taken back even if setting it ends in doubt.
  const outcome = await runner.sendWithAllowance(give.isHbar ? [] : [give], async () => {
    if (!give.isHbar) await runner.approveExactly(give, amountIn);
    return runner.send(
      `swap ${amountIn} ${give.label} for at least ${minOut} ${take.label}`,
      routerId,
      data,
      take.isHbar ? GAS.swapToHbar : GAS.swap,
      value,
    );
  });
  let amountOut = 0n;
  if (outcome.callResult) {
    const results = swapRouterAbi.decodeFunctionResult('multicall', outcome.callResult)[0] as string[];
    amountOut = BigInt(swapRouterAbi.decodeFunctionResult('exactInput', results[0]!)[0]);
  }
  return { outcome, amountOut };
}
