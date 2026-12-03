// Turning token amounts into dollars for the leash's caps, and picking the newest record per venue.
// A cap check that cannot value an amount refuses; it never assumes a price or a number of decimals.
import { NETWORKS, type Network } from '../config.js';
import type { PositionState, RiskProfile, TokenAmount, VenueState } from '../types.js';

/** A venue state may carry the decimals of its tokens. The shared type does not have the field yet. */
export type VenueStateWithDecimals = VenueState & { decimals?: Record<string, number> };

export const NATIVE = 'HBAR';

/** Decimals the network fixes: its dollar token, wrapped HBAR and HBAR itself. */
export function knownDecimals(network: Network): Record<string, number> {
  const t = NETWORKS[network].tokens;
  return { [t.usdc]: 6, [t.whbar]: 8, [NATIVE]: 8 };
}

/** The token the agent holds as cash on this network. A swap that ends in it is a move toward safety. */
export const cashToken = (network: Network): string => NETWORKS[network].tokens.usdc;

export type Valued = { ok: true; usd: number } | { ok: false; why: string };

/** Dollar value of one amount, from the venue's own prices. Native HBAR and wrapped HBAR share a price. */
export function usdOf(
  amount: TokenAmount,
  venue: VenueStateWithDecimals,
  network: Network,
  extraDecimals: Record<string, number> = {},
): Valued {
  if (typeof amount.amount !== 'bigint' || amount.amount <= 0n) {
    return { ok: false, why: 'the amount of ' + amount.token + ' is not above zero' };
  }
  const whbar = NETWORKS[network].tokens.whbar;
  const alias = amount.token === NATIVE ? whbar : amount.token === whbar ? NATIVE : undefined;
  const decimalsOf: Record<string, number> = { ...extraDecimals, ...(venue.decimals ?? {}), ...knownDecimals(network) };
  const decimals = decimalsOf[amount.token];
  if (decimals === undefined || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    return { ok: false, why: 'the decimals of ' + amount.token + ' are not known' };
  }
  const price = venue.priceUsd[amount.token] ?? (alias === undefined ? undefined : venue.priceUsd[alias]);
  if (price === undefined || !Number.isFinite(price) || price <= 0) {
    return { ok: false, why: 'the venue state has no dollar price for ' + amount.token };
  }
  const usd = (Number(amount.amount) / 10 ** decimals) * price;
  if (!Number.isFinite(usd)) return { ok: false, why: 'the value of ' + amount.token + ' is not a number' };
  return { ok: true, usd };
}

/** The newest record for each key. */
export function latestBy<T extends { at: string }>(items: T[], key: (item: T) => string): Map<string, T> {
  const out = new Map<string, T>();
  for (const item of items) {
    const k = key(item);
    const seen = out.get(k);
    if (!seen || item.at > seen.at) out.set(k, item);
  }
  return out;
}

export const latestProfiles = (profiles: RiskProfile[]): Map<string, RiskProfile> => latestBy(profiles, (p) => p.venue.id);
export const latestPositions = (positions: PositionState[]): Map<string, PositionState> => latestBy(positions, (p) => p.venueId);
