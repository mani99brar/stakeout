// Read-only checks of the planner against the live pools. Nothing here signs or sends.
// Run with: STAKEOUT_LIVE=1 npx vitest run test/actions/plan.live.test.ts
import { describe, expect, it } from 'vitest';
import { planEntry, usdcAmount } from '../../src/actions/index.js';
import { NETWORKS } from '../../src/config.js';
import { HBAR, MirrorChain, SaucerV2Adapter } from '../../src/venues/index.js';

const show = (value: unknown): string => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));

describe('plans from live mainnet state', () => {
  const chain = new MirrorChain('mainnet');
  const usdc = NETWORKS.mainnet.tokens.usdc;

  it('plans $100 into the USDC/HBAR pool, with a swap minimum the venue\'s own quoter would meet', async () => {
    const adapter = await SaucerV2Adapter.open({ chain, poolId: NETWORKS.mainnet.saucer.pool });
    const state = await adapter.readVenue();
    const plan = planEntry({
      venue: adapter.ref,
      state,
      wallet: [{ token: HBAR, amount: 100_00000000n }, { token: usdc, amount: 100_000_000n }],
      give: [usdcAmount('mainnet', 100)],
      feeReserveTinybar: 20_00000000n,
    });
    console.log(adapter.ref.name, 'tick', state.pool!.tick, show(plan));
    expect(plan.actions.map((a) => a.kind)).toEqual(['swap', 'enter']);
    expect(plan.range!.tickLower % state.pool!.tickSpacing).toBe(0);
    expect(plan.range!.tickUpper % state.pool!.tickSpacing).toBe(0);
    expect(plan.range!.tickLower < state.pool!.tick && state.pool!.tick < plan.range!.tickUpper).toBe(true);
    // The quoter prices the real swap, price impact included. The planned minimum must sit under it, and close.
    const quoted = await adapter.pool.quoteSwap(0, plan.swap!.give.amount);
    console.log('swap', plan.swap!.give.amount, 'USDC units; quoter says', quoted, 'planned minimum', plan.swap!.min.amount);
    expect(plan.swap!.min.amount <= quoted).toBe(true);
    expect(plan.swap!.min.amount * 100n >= quoted * 99n).toBe(true);
    // About half goes each way in a range centred on the price.
    expect(plan.swap!.give.amount > 40_000_000n && plan.swap!.give.amount < 60_000_000n).toBe(true);
  });

  it('plans $100 into the dollar-to-dollar pool in its narrow range', async () => {
    const adapter = await SaucerV2Adapter.open({ chain, poolId: NETWORKS.mainnet.saucer.stablePool!, exposure: 'steady' });
    const state = await adapter.readVenue();
    const plan = planEntry({
      venue: adapter.ref,
      state,
      wallet: [{ token: HBAR, amount: 100_00000000n }, { token: usdc, amount: 100_000_000n }],
      give: [usdcAmount('mainnet', 100)],
      feeReserveTinybar: 20_00000000n,
    });
    console.log(adapter.ref.name, 'tick', state.pool!.tick, 'spacing', state.pool!.tickSpacing, show(plan));
    const width = plan.range!.tickUpper - plan.range!.tickLower;
    expect(width >= 198 && width <= 200 + 2 * state.pool!.tickSpacing).toBe(true); // 1% is about 100 ticks each way
    const giveIndex = adapter.pool.indexOf(usdc) as 0 | 1;
    const quoted = await adapter.pool.quoteSwap(giveIndex, plan.swap!.give.amount);
    console.log('swap', plan.swap!.give.amount, 'USDC units; quoter says', quoted, 'planned minimum', plan.swap!.min.amount);
    expect(plan.swap!.min.amount <= quoted).toBe(true);
    expect(plan.swap!.min.amount * 100n >= quoted * 99n).toBe(true);
    expect(plan.enter.min.every((m) => m.amount > 0n)).toBe(true);
  });
});
