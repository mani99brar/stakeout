import { describe, expect, it } from 'vitest';
import { accrueFees, bookValueUsd, type PoolPlacement, type SeriesPoint } from '../../src/score/index.js';
import { HBAR, SaucerV2Adapter } from '../../src/venues/index.js';
import { creditFees, PoolBalances, type StandInPosition } from '../../scripts/sim/stand-in.js';
import { standardWorld } from '../venues/fakes.js';

const noPause = async (): Promise<void> => {};
const Q128 = 1n << 128n;

async function setup() {
  const s = standardWorld();
  const now = (): number => s.world.nowSeconds * 1000;
  const adapter = await SaucerV2Adapter.open({ chain: s.world, poolId: s.poolId, sender: s.world.sender(s.agent), pause: noPause, now });
  const pool = s.world.poolOf(s.poolId);
  const standIn = { id: pool.id, address: pool.address, token0: pool.token0, token1: pool.token1 };
  return { ...s, adapter, pool, standIn };
}

describe('the replay pool holds what mainnet held', () => {
  it('shows the recorded balances in the venue state, not the seed', async () => {
    const s = await setup();
    const balances = new PoolBalances(s.world);
    // 1,005,294.636101 USDC and 38,411,592.49575397 WHBAR: the USDC/HBAR pool on 26 Nov 2026 00:00Z.
    const recorded: [bigint, bigint] = [1_005_294_636_101n, 3_841_159_249_575_397n];
    balances.follow(s.standIn, recorded);
    expect(s.world.tokenOf(s.usdc, s.pool.address)).toBe(recorded[0]);
    expect(s.world.tokenOf(s.whbar, s.pool.address)).toBe(recorded[1]);
    const state = await s.adapter.readVenue();
    const hbarUsd = state.priceUsd[HBAR]!;
    expect(state.tvlUsd).toBeCloseTo(1_005_294.636101 + 38_411_592.49575397 * hbarUsd, 2);
  });

  it('moves with the record and keeps what the agent put in itself', async () => {
    const s = await setup();
    const balances = new PoolBalances(s.world);
    balances.follow(s.standIn, [40_000_000_000n, 900_000_000_000n]);
    const planned = await s.adapter.planEnter({ give: [{ token: s.usdc, amount: 1_000_000n }, { token: HBAR, amount: 45_000_000n }], rangePct: 10, slippageBps: 100 });
    await s.adapter.execute(planned, 1);
    const usdcIn = s.world.tokenOf(s.usdc, s.pool.address) - 40_000_000_000n;
    const whbarIn = s.world.tokenOf(s.whbar, s.pool.address) - 900_000_000_000n;
    expect(usdcIn).toBeGreaterThan(0n);
    expect(whbarIn).toBeGreaterThan(0n);
    // An hour later the record says the pool lost 1,000 USDC and gained 5,000 WHBAR to other people's trades.
    balances.follow(s.standIn, [39_000_000_000n, 900_500_000_000n]);
    expect(s.world.tokenOf(s.usdc, s.pool.address)).toBe(39_000_000_000n + usdcIn);
    expect(s.world.tokenOf(s.whbar, s.pool.address)).toBe(900_500_000_000n + whbarIn);
  });

  it('refuses a record that would leave the pool holding less than nothing', async () => {
    const s = await setup();
    const balances = new PoolBalances(s.world);
    balances.follow(s.standIn, [5n, 5n]);
    expect(() => balances.follow(s.standIn, [5n, -1n])).toThrow(/less than nothing/);
  });
});

describe('the agent\'s positions earn fees from other people\'s trades', () => {
  const point = (at: string, fg0: bigint, fg1: bigint, sqrtPriceX96: bigint, liquidity: bigint): SeriesPoint => ({
    at,
    priceUsd: {},
    pools: { v: { sqrtPriceX96, liquidity, agentLiquidity: 0n, feeGrowthGlobal0X128: fg0, feeGrowthGlobal1X128: fg1 } },
  });

  it('adds the fees the counters show to the position, where the agent reads, values and collects them', async () => {
    const s = await setup();
    new PoolBalances(s.world).follow(s.standIn, [40_000_000_000n, 900_000_000_000n]);
    await s.adapter.execute(await s.adapter.planEnter({ give: [{ token: s.usdc, amount: 1_000_000n }, { token: HBAR, amount: 45_000_000n }], rangePct: 10, slippageBps: 100 }), 1);
    const before = await s.adapter.readPosition(s.agent.id);
    expect(before.unclaimed.every((u) => u.amount === 0n)).toBe(true);

    const positions: StandInPosition[] = s.world.positionsOf(s.agent.evm);
    expect(positions).toHaveLength(1);
    const placementOf = (p: StandInPosition): PoolPlacement => ({ kind: 'pool', venueId: 'v', token0: s.usdc, token1: s.whbar, tickLower: p.tickLower, tickUpper: p.tickUpper, liquidity: p.liquidity, fees0: p.owed[0], fees1: p.owed[1] });
    const prev = point('2026-11-26T00:00:00.000Z', 0n, 0n, s.pool.sqrtPriceX96, s.pool.liquidity);
    // Over the hour the pool's counters rose by 0.002 USDC units and 0.03 WHBAR units per unit of liquidity.
    const cur = point('2026-11-26T01:00:00.000Z', (2n * Q128) / 1000n, (3n * Q128) / 100n, s.pool.sqrtPriceX96, s.pool.liquidity);
    const want = accrueFees({ ...placementOf(positions[0]!), fees0: 0n, fees1: 0n }, prev, cur);
    expect(want.fees0).toBeGreaterThan(0n);
    expect(want.fees1).toBeGreaterThan(0n);

    const earned = creditFees(positions, placementOf, prev, cur);
    expect(earned).toEqual([{ token: s.usdc, amount: want.fees0 }, { token: s.whbar, amount: want.fees1 }]);
    const after = await s.adapter.readPosition(s.agent.id);
    expect(after.unclaimed).toEqual([{ token: s.usdc, amount: want.fees0 }, { token: HBAR, amount: want.fees1 }]);
    expect(after.valueUsd).toBeGreaterThan(before.valueUsd);

    // The book with the fees in the position is worth what the book without them and the fees beside it were.
    const tokens = { [s.usdc]: { decimals: 6 }, [s.whbar]: { decimals: 8 } };
    const at = { ...cur, priceUsd: { [s.usdc]: 1, [s.whbar]: 0.05 } };
    const withFees = bookValueUsd({ placements: positions.map(placementOf), idle: [] }, at, tokens);
    const without = bookValueUsd({ placements: positions.map((p) => ({ ...placementOf(p), fees0: 0n, fees1: 0n })), idle: [] }, at, tokens);
    expect(withFees).toBeCloseTo(without + bookValueUsd({ placements: [], idle: earned }, at, tokens), 9);

    // A collect pays them out of the pool's balance to the agent.
    const poolUsdc = s.world.tokenOf(s.usdc, s.pool.address);
    const agentUsdc = s.world.tokenOf(s.usdc, s.agent.evm);
    await s.adapter.execute({ kind: 'collect', venueId: s.adapter.ref.id }, 2);
    expect(s.world.tokenOf(s.usdc, s.agent.evm)).toBe(agentUsdc + want.fees0);
    expect(s.world.tokenOf(s.usdc, s.pool.address)).toBe(poolUsdc - want.fees0);
    expect((await s.adapter.readPosition(s.agent.id)).unclaimed.every((u) => u.amount === 0n)).toBe(true);
  });

  it('adds nothing to a position the price stayed outside of', async () => {
    const s = await setup();
    const p: StandInPosition = { pool: s.poolId, tickLower: 0, tickUpper: 60, liquidity: 1_000_000n, owed: [0n, 0n] };
    const placementOf = (x: StandInPosition): PoolPlacement => ({ kind: 'pool', venueId: 'v', token0: s.usdc, token1: s.whbar, tickLower: x.tickLower, tickUpper: x.tickUpper, liquidity: x.liquidity, fees0: x.owed[0], fees1: x.owed[1] });
    const earned = creditFees([p], placementOf, point('a', 0n, 0n, s.pool.sqrtPriceX96, s.pool.liquidity), point('b', Q128, Q128, s.pool.sqrtPriceX96, s.pool.liquidity));
    expect(earned).toEqual([]);
    expect(p.owed).toEqual([0n, 0n]);
  });
});
