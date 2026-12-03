import type { Call, Evidence, Leash, PositionState, PublishedCall, VenueState } from '../../src/types.js';
import type { PoolQuote } from '../../src/rules/sale.js';

// The mainnet ids: the stop takes its dollar token and its wrapped-HBAR token from the network config.
export const NETWORK = 'mainnet';
export const USDC = '0.0.456858';
export const WHBAR = '0.0.1456986';
export const HBAR = 'HBAR'; // the native coin, as pool positions report their HBAR side
export const USDT = '0.0.1055472';
export const POOL = 'hedera:saucerswap-v2:USDC-HBAR-1500';
export const STABLE = 'hedera:saucerswap-v2:USDC-USDT-500';

export const RECORD: Evidence = { what: 'Pool state at the time of the call', url: 'https://hashscan.io/mainnet/contract/0.0.3964804' };

export function leash(change: Partial<Leash> = {}): Leash {
  return {
    version: 3,
    network: 'testnet',
    allowedVenues: [POOL, STABLE],
    maxTotalUsd: 500,
    maxUsdByGrade: { A: 400, B: 200, C: 50, D: 0 },
    maxMovingUsd: 300,
    securityFloor: 60,
    dataBudgetUsdPerDay: 2,
    paidSources: ['x'],
    lossStopPct: 6,
    exitOnly: false,
    ...change,
  };
}

// A pool at raw price 2500 (sqrt 50): 25 WHBAR per USDC in whole tokens, HBAR at $0.04.
export const SQRT_50 = 50n * (1n << 96n);
export const quote: PoolQuote = { venueId: POOL, token0: USDC, token1: WHBAR, sqrtPriceX96: SQRT_50, feePips: 1500 };

export function position(change: Partial<PositionState> = {}, range: Partial<NonNullable<PositionState['range']>> = {}): PositionState {
  return {
    venueId: POOL,
    at: '2026-12-04T10:00:00Z',
    open: true,
    holdings: [
      { token: USDC, amount: 250_000_000n },
      { token: WHBAR, amount: 100_000_000_000n },
    ],
    unclaimed: [
      { token: USDC, amount: 1_000_000n },
      { token: WHBAR, amount: 3n },
    ],
    valueUsd: 291,
    range: { tokenSerial: 7, tickLower: 77280, tickUpper: 79200, liquidity: 1_000_000n, inRange: true, ...range },
    ...change,
  };
}

export function venue(tick: number, venueId = POOL): VenueState {
  return {
    venueId,
    at: '2026-12-04T10:00:00Z',
    priceUsd: { [USDC]: 1, [WHBAR]: 0.04 },
    tvlUsd: 2_800_000,
    pool: { tick, sqrtPriceX96: SQRT_50, liquidity: 5n * 10n ** 13n, tickSpacing: 30, feePips: 1500 },
  };
}

export function published(seq: number, word: Call['word'], consensusAt: string, change: Partial<Call> = {}): PublishedCall {
  return {
    call: {
      seq,
      at: consensusAt,
      venueId: POOL,
      word,
      reason: 'test',
      kind: 'price',
      evidence: [RECORD],
      decidedBy: { by: 'model', model: 'test-model', promptHash: 'p' },
      policyHash: 'h',
      leashVersion: 3,
      ...change,
    },
    ref: { topicId: '0.0.1', sequenceNumber: seq, consensusAt, url: `https://hashscan.io/testnet/topic/0.0.1/message/${seq}` },
  };
}
