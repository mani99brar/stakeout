// Small builders for leash, profile, position and venue-state records used across these tests.
import { NETWORKS } from '../../src/config.js';
import type { Grade, GuardContext, Leash, PositionState, PriceExposure, RiskProfile, VenueState } from '../../src/types.js';

export const USDC = NETWORKS.testnet.tokens.usdc;
export const WHBAR = NETWORKS.testnet.tokens.whbar;
export const POOL = 'hedera:saucerswap-v2:USDC-HBAR-3000';
export const STABLE = 'hedera:saucerswap-v2:USDC-USDT-500';
export const TOKEN = 'hedera:token:SAUCE';
export const AT = '2026-12-04T10:00:00.000Z';

export const usdc = (dollars: number): bigint => BigInt(Math.round(dollars * 1_000_000));
export const hbar = (coins: number): bigint => BigInt(Math.round(coins * 100_000_000));

export function leash(over: Partial<Leash> = {}): Leash {
  return {
    version: 1,
    network: 'testnet',
    allowedVenues: [POOL, STABLE],
    maxTotalUsd: 500,
    maxUsdByGrade: { A: 300, B: 200, C: 50, D: 0 },
    maxMovingUsd: 250,
    securityFloor: 60,
    dataBudgetUsdPerDay: 0,
    paidSources: [],
    lossStopPct: 6,
    exitOnly: false,
    ...over,
  };
}

export function profile(id: string, grade: Grade, exposure: PriceExposure, over: { security?: number; profit?: number; at?: string; network?: 'testnet' | 'mainnet'; tokens?: string[] } = {}): RiskProfile {
  return {
    venue: { id, chain: 'hedera', network: over.network ?? 'testnet', kind: 'saucerswap-v2-pool', name: id, tokens: over.tokens ?? [USDC, WHBAR], exposure },
    at: over.at ?? AT,
    grade,
    scores: { security: over.security ?? 80, price: 70, profit: over.profit ?? 60, sentiment: 50 },
    summary: 'A test venue.',
    factors: [],
    hasStake: false,
    stakeNote: 'I have no money there; this is a read, not a stake.',
  };
}

export function position(venueId: string, valueUsd: number, over: Partial<PositionState> = {}): PositionState {
  return { venueId, at: AT, open: valueUsd > 0, holdings: [], unclaimed: [], valueUsd, ...over };
}

export function venueState(venueId: string, over: Partial<VenueState> = {}): VenueState {
  return { venueId, at: AT, priceUsd: { [USDC]: 1, [WHBAR]: 0.2 }, tvlUsd: 1_000_000, ...over };
}

/** A context in which a modest entry into POOL (grade B, moving) or STABLE (grade A, steady) passes. */
export function context(over: Partial<GuardContext> = {}): GuardContext {
  return {
    leash: leash(),
    profiles: [profile(POOL, 'B', 'moving'), profile(STABLE, 'A', 'steady')],
    positions: [],
    venues: [venueState(POOL), venueState(STABLE)],
    ...over,
  };
}
