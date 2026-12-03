import type { Book, PoolPlacement, PoolPoint, SeriesPoint, TokenTable } from '../../src/score/book.js';

export const USDC = '0.0.456858';
export const WHBAR = '0.0.1456986';
export const USDT = '0.0.1055472';
export const POOL = 'hedera:saucerswap-v2:USDC-HBAR-1500';
export const HOLD = 'hedera:token:WHBAR';

export const tokens: TokenTable = { [USDC]: { decimals: 6 }, [WHBAR]: { decimals: 8 }, [USDT]: { decimals: 6 } };

// The worked example: a USDC/WHBAR position of liquidity 2^38 over ticks 75480 up to 77400.
// token0 is USDC (6 decimals) and token1 is WHBAR (8 decimals), so the raw pool price is
// (WHBAR in tinybars) per (USDC in millionths) and its square root is what the pool stores.
export const L = 1n << 38n; // 274,877,906,944
export const TICK_LOWER = 75480;
export const TICK_UPPER = 77400;

// floor(1.0001^(tick/2) * 2^96), worked out with 90-digit decimal arithmetic outside this codebase.
export const SQRT_AT = {
  76440: 3619679393819893996447412573958n, // sqrt = 45.6867770115, 1/sqrt = 0.021888171270
  76020: 3544462429525229353396390008228n, // sqrt = 44.7374054508, 1/sqrt = 0.022352659702
  77760: 3866625477019086714014401857704n, // sqrt = 48.8036747832
} as const;

// One step of 2^90 on the fee-growth counter pays liquidity 2^38 exactly one smallest unit:
// 2^38 * 2^90 / 2^128 = 1.
export const G = 1n << 90n;

export const placement: PoolPlacement = {
  kind: 'pool',
  venueId: POOL,
  token0: USDC,
  token1: WHBAR,
  tickLower: TICK_LOWER,
  tickUpper: TICK_UPPER,
  liquidity: L,
  fees0: 0n,
  fees1: 0n,
};

export const book: Book = { placements: [placement], idle: [{ token: USDC, amount: 100_000_000n }] };

export function poolPoint(tick: keyof typeof SQRT_AT, fee0Units: bigint, fee1Units: bigint, change: Partial<PoolPoint> = {}): PoolPoint {
  return {
    sqrtPriceX96: SQRT_AT[tick],
    tick,
    liquidity: 50n * L,
    agentLiquidity: L, // the agent's real position is this very placement, so the ghost shares nothing extra
    feeGrowthGlobal0X128: (1000n + fee0Units) * G,
    feeGrowthGlobal1X128: (7n + fee1Units) * G,
    ...change,
  };
}

export function point(at: string, hbarUsd: number, pool?: PoolPoint): SeriesPoint {
  return { at, priceUsd: { [USDC]: 1, [WHBAR]: hbarUsd, [USDT]: 1 }, pools: pool ? { [POOL]: pool } : {} };
}

// Three moments. Cumulative fee growth since the first: 0.25 USDC and 5 WHBAR by the second,
// 0.35 USDC and 7 WHBAR by the third.
export const P0 = point('2026-12-04T10:00:00Z', 0.048, poolPoint(76440, 0n, 0n));
export const P1 = point('2026-12-04T11:00:00Z', 0.05, poolPoint(76020, 250_000n, 500_000_000n));
export const P2 = point('2026-12-04T12:00:00Z', 0.042, poolPoint(77760, 350_000n, 700_000_000n));
export const series = [P0, P1, P2];
