import { describe, expect, it } from 'vitest';
import { HBAR, SaucerV2Adapter, TokenHoldingAdapter, readWallet } from '../../src/venues/index.js';
import { sqrtRatioAtTick } from '../../src/venues/v3-math.js';
import { standardWorld } from './fakes.js';

describe('reading a wallet', () => {
  it('lists HBAR in tinybars and each token asked for, with zero for a token not held', async () => {
    const { world, agent, usdc, other } = standardWorld();
    expect(await readWallet(world, agent.id, [usdc, other, usdc])).toEqual([
      { token: HBAR, amount: 5_000_000_000n },
      { token: usdc, amount: 10_000_000n },
      { token: other, amount: 0n },
    ]);
  });

  it('fails rather than report a balance for an account it cannot find', async () => {
    const { world, usdc } = standardWorld();
    await expect(readWallet(world, '0.0.999999', [usdc])).rejects.toThrow(/not found/);
  });
});

describe('a pool quote for the planner', () => {
  it('names the tokens as actions do and carries the price and fee, for a pool and for a holding', async () => {
    const { world, usdc, other, poolId, otherPoolId } = standardWorld();
    const pool = await SaucerV2Adapter.open({ chain: world, poolId });
    expect(await pool.poolQuote()).toEqual({
      venueId: pool.ref.id,
      token0: usdc,
      token1: HBAR,
      sqrtPriceX96: sqrtRatioAtTick(37524),
      feePips: 3000,
    });
    const holding = await TokenHoldingAdapter.open({ chain: world, tokenId: other, poolId: otherPoolId });
    expect(await holding.poolQuote()).toEqual({
      venueId: holding.ref.id,
      token0: HBAR,
      token1: other,
      sqrtPriceX96: sqrtRatioAtTick(-7262),
      feePips: 3000,
    });
  });
});
