// Read-only checks against the live networks. Nothing here signs or sends.
// Run with: STAKEOUT_LIVE=1 npx vitest run test/venues/mainnet-read.live.test.ts
import { describe, expect, it } from 'vitest';
import { NETWORKS } from '../../src/config.js';
import { MirrorChain, SaucerV2Adapter, TokenHoldingAdapter } from '../../src/venues/index.js';

describe('mainnet reads', () => {
  const chain = new MirrorChain('mainnet');

  it('reads the USDC/HBAR pool', async () => {
    const adapter = await SaucerV2Adapter.open({ chain, poolId: NETWORKS.mainnet.saucer.pool });
    expect(adapter.ref.id).toBe('hedera:saucerswap-v2:USDC-HBAR-1500');
    expect(adapter.ref.tokens).toEqual([NETWORKS.mainnet.tokens.usdc, NETWORKS.mainnet.tokens.whbar]);
    const state = await adapter.readVenue();
    console.log(adapter.ref.name, JSON.stringify(state, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    expect(state.pool?.feePips).toBe(1500);
    expect(state.pool?.tickSpacing).toBe(30);
    expect(state.pool!.liquidity > 0n).toBe(true);
    expect(state.priceUsd[NETWORKS.mainnet.tokens.usdc]).toBe(1);
    expect(state.priceUsd.HBAR).toBeGreaterThan(0.005);
    expect(state.priceUsd.HBAR).toBeLessThan(5);
    expect(state.priceUsd[NETWORKS.mainnet.tokens.whbar]).toBe(state.priceUsd.HBAR);
    expect(state.tvlUsd).toBeGreaterThan(100_000);
  });

  it('reads the USDC/USDT0 pool', async () => {
    const adapter = await SaucerV2Adapter.open({ chain, poolId: NETWORKS.mainnet.saucer.stablePool!, exposure: 'steady' });
    const state = await adapter.readVenue();
    console.log(adapter.ref.name, adapter.ref.id, JSON.stringify(state, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    expect(state.pool?.feePips).toBe(500);
    const other = adapter.ref.tokens.find((t) => t !== NETWORKS.mainnet.tokens.usdc)!;
    expect(state.priceUsd[other]).toBeGreaterThan(0.97);
    expect(state.priceUsd[other]).toBeLessThan(1.03);
    expect(state.tvlUsd).toBeGreaterThan(10_000);
  });

  it('reports a closed, empty position for an account with none', async () => {
    const adapter = await SaucerV2Adapter.open({ chain, poolId: NETWORKS.mainnet.saucer.pool });
    const position = await adapter.readPosition('0.0.800');
    expect(position.open).toBe(false);
    expect(position.valueUsd).toBe(0);
  });

  it('refuses to execute without a signer', async () => {
    const adapter = await SaucerV2Adapter.open({ chain, poolId: NETWORKS.mainnet.saucer.pool });
    await expect(adapter.execute({ kind: 'collect', venueId: adapter.ref.id }, 1)).rejects.toThrow(/read-only/);
  });
});

describe('testnet reads', () => {
  const chain = new MirrorChain('testnet');

  it('reads the testnet USDC/HBAR pool', async () => {
    const adapter = await SaucerV2Adapter.open({ chain, poolId: NETWORKS.testnet.saucer.pool });
    const state = await adapter.readVenue();
    console.log(adapter.ref.name, adapter.ref.id, JSON.stringify(state, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    expect(state.pool?.feePips).toBe(3000);
    expect(state.pool?.tickSpacing).toBe(60);
    expect(state.tvlUsd).toBeGreaterThan(0);
  });

  it('prices a token paired with HBAR through the USDC/HBAR pool', async () => {
    const holding = await TokenHoldingAdapter.open({ chain, tokenId: '0.0.1183558', poolId: '0.0.2661057' });
    const state = await holding.readVenue();
    console.log(holding.ref.name, holding.ref.id, JSON.stringify(state, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    expect(state.priceUsd['0.0.1183558']).toBeGreaterThan(0);
    expect(state.priceUsd.HBAR).toBeGreaterThan(0);
  });
});
