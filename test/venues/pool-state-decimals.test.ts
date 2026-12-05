// A pool's state carries the decimals of its two tokens, as each token's own record gave them when the pool
// was opened. The leash check values an amount of a token the network config does not name with them; for
// USDC and HBAR it keeps the network's own numbers, so nothing it says about the USDC/HBAR pool changes.
import { describe, expect, it } from 'vitest';
import { makeGuard } from '../../src/leash/guard.js';
import { usdOf } from '../../src/leash/value.js';
import type { Action, GuardContext, VenueState } from '../../src/types.js';
import { HBAR, SaucerV2Adapter, TokenHoldingAdapter } from '../../src/venues/index.js';
import { SaucerV2Pool } from '../../src/venues/pool.js';
import { leash, profile } from '../leash/fixtures.js';
import { standardWorld } from './fakes.js';

const noPause = async (): Promise<void> => {};
const STABLE = '0.0.7300001'; // six decimals, about one dollar
const STABLE_POOL = '0.0.7300002';
const EIGHT = '0.0.7300003'; // eight decimals, about fifty cents
const EIGHT_POOL = '0.0.7300004';

/** The standard world, plus a USDC/STABLE pool at 0.05% and a USDC/EIGHT pool. */
function world() {
  const s = standardWorld();
  s.world.addToken(STABLE, 'USDT0', 6);
  s.world.addPool(
    { id: STABLE_POOL, address: '0x3333333333333333333333333333333333333333', token0: s.usdc, token1: STABLE, fee: 500, spacing: 10, tick: 2, liquidity: 50_000_000_000_000n },
    [70_000_000_000n, 70_000_000_000n],
  );
  s.world.addToken(EIGHT, 'EIGHT', 8);
  // Two whole EIGHT (2e8 raw) per whole USDC (1e6 raw) is 200 raw per raw, about tick 52980.
  s.world.addPool(
    { id: EIGHT_POOL, address: '0x4444444444444444444444444444444444444444', token0: s.usdc, token1: EIGHT, fee: 3000, spacing: 60, tick: 52_980, liquidity: 1_000_000_000_000n },
    [70_000_000_000n, 14_000_000_000_000n],
  );
  return s;
}

/** A context in which an entry of `venueId` (grade B, steady) is checked against `state`. */
function ctxFor(venueId: string, tokens: string[], state: VenueState): GuardContext {
  return { leash: leash({ allowedVenues: [venueId] }), profiles: [profile(venueId, 'B', 'steady', { tokens })], positions: [], venues: [state] };
}

describe("a pool's state", () => {
  it('carries the decimals of both tokens of a pool of two dollar tokens', async () => {
    const s = world();
    const pool = await SaucerV2Pool.open(s.world, STABLE_POOL);
    const state = await pool.state(`hedera:saucerswap-v2:${STABLE_POOL}`);
    expect(state.decimals).toEqual({ [s.usdc]: 6, [STABLE]: 6 });
    expect(state.priceUsd[STABLE]).toBeCloseTo(1, 3);
    // The liquidity adapter hands the same state on.
    const adapter = await SaucerV2Adapter.open({ chain: s.world, poolId: STABLE_POOL, pause: noPause });
    expect((await adapter.readVenue() as VenueState & { decimals?: unknown }).decimals).toEqual({ [s.usdc]: 6, [STABLE]: 6 });
  });

  it("follows each token's own record, whatever the number", async () => {
    const s = world();
    const state = await (await SaucerV2Pool.open(s.world, EIGHT_POOL)).state('eight');
    expect(state.decimals).toEqual({ [s.usdc]: 6, [EIGHT]: 8 });
    expect(state.priceUsd[EIGHT]).toBeCloseTo(0.5, 2);
  });

  it('carries the network-fixed decimals of the USDC/HBAR pool, under the token ids', async () => {
    const s = world();
    const state = await (await SaucerV2Pool.open(s.world, s.poolId)).state('usdc-hbar');
    expect(state.decimals).toEqual({ [s.usdc]: 6, [s.whbar]: 8 });
  });

  it('is left as it was in a held token\'s venue state, which names no decimals', async () => {
    const s = world();
    const holding = await TokenHoldingAdapter.open({ chain: s.world, tokenId: STABLE, poolId: STABLE_POOL, pause: noPause });
    const state = await holding.readVenue();
    expect(Object.keys(state).sort()).toEqual(['at', 'priceUsd', 'tvlUsd', 'venueId']);
  });
});

describe('the leash check on a pool state with decimals', () => {
  it('values both sides of an enter into a pool of two dollar tokens; without them it refuses, as before', async () => {
    const s = world();
    const venueId = `hedera:saucerswap-v2:${STABLE_POOL}`;
    const state = await (await SaucerV2Pool.open(s.world, STABLE_POOL)).state(venueId);
    const enter: Action = { kind: 'enter', venueId, give: [{ token: s.usdc, amount: 100_000_000n }, { token: STABLE, amount: 100_000_000n }], min: [] };
    const guard = makeGuard();
    expect(guard(enter, ctxFor(venueId, [s.usdc, STABLE], state))).toEqual({ ok: true });
    const valued = usdOf({ token: STABLE, amount: 100_000_000n }, state, 'testnet');
    expect(valued.ok && valued.usd).toBeCloseTo(100, 1);
    // Just under $200 in all (the token is a little under a dollar at this tick): a $199 cap refuses it.
    const tight = { ...ctxFor(venueId, [s.usdc, STABLE], state), leash: leash({ allowedVenues: [venueId], maxUsdByGrade: { A: 300, B: 199, C: 50, D: 0 } }) };
    expect(guard(enter, tight)).toMatchObject({ ok: false, why: expect.stringMatching(/would hold \$199\.9\d, over the \$199\.00/) });
    const { decimals: _decimals, ...without } = state;
    expect(guard(enter, ctxFor(venueId, [s.usdc, STABLE], without))).toEqual({ ok: false, why: `the decimals of ${STABLE} are not known` });
  });

  it('says the same about the USDC/HBAR pool with or without them, to the cent', async () => {
    const s = world();
    const venueId = `hedera:saucerswap-v2:${s.poolId}`;
    const state = await (await SaucerV2Pool.open(s.world, s.poolId)).state(venueId);
    const { decimals: _decimals, ...without } = state;
    const guard = makeGuard();
    const tokens = [s.usdc, s.whbar];
    const enter: Action = { kind: 'enter', venueId, give: [{ token: s.usdc, amount: 40_000_000n }, { token: HBAR, amount: 1_700_000_000n }], min: [] };
    const swap: Action = { kind: 'swap', venueId, give: { token: s.usdc, amount: 20_000_000n }, min: { token: HBAR, amount: 1n } };
    // The enter is $40 of USDC and 17 HBAR at about $2.346: just under $80.
    const verdicts: string[] = [];
    for (const cap of [300, 80, 79]) {
      const caps = { maxUsdByGrade: { A: 500, B: cap, C: 50, D: 0 } };
      for (const action of [enter, swap]) {
        const withThem = guard(action, { ...ctxFor(venueId, tokens, state), leash: leash({ allowedVenues: [venueId], ...caps }) });
        const withoutThem = guard(action, { ...ctxFor(venueId, tokens, without), leash: leash({ allowedVenues: [venueId], ...caps }) });
        expect(withThem).toEqual(withoutThem);
        verdicts.push(`${cap} ${action.kind} ${withThem.ok ? 'yes' : withThem.why}`);
      }
    }
    expect(verdicts).toEqual([
      '300 enter yes',
      '300 swap yes',
      '80 enter yes',
      '80 swap yes',
      expect.stringMatching(/^79 enter .* would hold \$79\.\d\d, over the \$79\.00 a grade B venue may hold$/),
      '79 swap yes',
    ]);
    for (const amount of [{ token: s.usdc, amount: 40_000_000n }, { token: HBAR, amount: 1_700_000_000n }, { token: s.whbar, amount: 1_700_000_000n }]) {
      expect(usdOf(amount, state, 'testnet')).toEqual(usdOf(amount, without, 'testnet'));
    }
  });
});
