// Venue discovery: turns SaucerSwap's public pool and token lists into VenueRefs.
import type { Network } from '../config.js';
import type { VenueRef } from '../types.js';
import { tidy } from './offchain.js';
import { isDollarToken, knownToken } from './registry.js';
import type { Saucer, SaucerPool, SaucerTokenInfo } from './saucerswap.js';

const ID = /^0\.0\.\d+$/;

/** A pool's venue id is built from its contract id, which never changes and cannot be faked. */
export function poolVenueId(contractId: string): string {
  if (!ID.test(contractId)) throw new Error(`not a 0.0.N id: ${contractId}`);
  return `hedera:saucerswap-v2:${contractId}`;
}

export function tokenVenueId(tokenId: string): string {
  if (!ID.test(tokenId)) throw new Error(`not a 0.0.N id: ${tokenId}`);
  return `hedera:token:${tokenId}`;
}

export function parseVenueId(venueId: string): { kind: 'pool' | 'token'; entity: string } | undefined {
  const pool = /^hedera:saucerswap-v2:(0\.0\.\d+)$/.exec(venueId);
  if (pool) return { kind: 'pool', entity: pool[1]! };
  const token = /^hedera:token:(0\.0\.\d+)$/.exec(venueId);
  if (token) return { kind: 'token', entity: token[1]! };
  return undefined;
}

/** A symbol for display. Known ids use our own spelling; anything else shows the API's, marked by its id. */
export function displaySymbol(network: Network, t: Pick<SaucerTokenInfo, 'id' | 'symbol'>): string {
  const known = knownToken(network, t.id);
  if (known) return known.symbol === 'WHBAR' ? 'HBAR' : known.symbol;
  return tidy(t.symbol, 24);
}

export function poolToVenue(network: Network, p: SaucerPool): VenueRef {
  const steady = isDollarToken(network, p.tokenA.id) && isDollarToken(network, p.tokenB.id);
  return {
    id: poolVenueId(p.contractId),
    chain: 'hedera',
    network,
    kind: 'saucerswap-v2-pool',
    name: `SaucerSwap V2 ${displaySymbol(network, p.tokenA)}/${displaySymbol(network, p.tokenB)} ${(p.fee / 10_000).toFixed(2)}%`,
    contract: p.contractId,
    tokens: [p.tokenA.id, p.tokenB.id],
    exposure: steady ? 'steady' : 'moving',
  };
}

export function tokenToVenue(network: Network, t: SaucerTokenInfo): VenueRef {
  return {
    id: tokenVenueId(t.id),
    chain: 'hedera',
    network,
    kind: 'token-holding',
    name: `${displaySymbol(network, t)} token (${t.id})`,
    tokens: [t.id],
    exposure: isDollarToken(network, t.id) ? 'steady' : 'moving',
  };
}

export interface Discovered {
  pools: { venue: VenueRef; pool: SaucerPool; roughTvlUsd: number }[];
  tokens: { venue: VenueRef; token: SaucerTokenInfo }[];
}

const sane = (priceUsd: number): boolean => Number.isFinite(priceUsd) && priceUsd > 0 && priceUsd < 1e7;

/**
 * A rough dollar size for ranking only, from the API's own amounts and prices. The API can
 * return a negative amount for a dead pool, so anything that is not a positive number counts as 0.
 * Profiles read the real reserves from the mirror node instead.
 */
export function roughTvlUsd(p: SaucerPool): number {
  const side = (amount: string, t: SaucerTokenInfo): number => {
    const a = Number(amount);
    if (!Number.isFinite(a) || a <= 0 || !sane(t.priceUsd)) return 0;
    return (a / 10 ** t.decimals) * t.priceUsd;
  };
  return side(p.amountA, p.tokenA) + side(p.amountB, p.tokenB);
}

/** Lists every V2 pool, largest first, and every token that trades in a V2 pool. */
export async function discoverVenues(saucer: Saucer): Promise<Discovered> {
  const network = saucer.network;
  const pools = (await saucer.v2Pools())
    .filter((p) => ID.test(p.contractId) && ID.test(p.tokenA.id) && ID.test(p.tokenB.id))
    .map((pool) => ({ venue: poolToVenue(network, pool), pool, roughTvlUsd: roughTvlUsd(pool) }))
    .sort((a, b) => b.roughTvlUsd - a.roughTvlUsd);
  const inPools = new Set(pools.flatMap((p) => p.venue.tokens));
  const tokens = (await saucer.tokens())
    .filter((t) => ID.test(t.id) && t.id !== '0.0.0' && inPools.has(t.id))
    .map((token) => ({ venue: tokenToVenue(network, token), token }));
  return { pools, tokens };
}

/** Resolves a venue id, or a bare 0.0.N id of a pool or token, against the discovered lists. */
export function findVenue(found: Discovered, idOrEntity: string): VenueRef | undefined {
  const parsed = parseVenueId(idOrEntity);
  const entity = parsed?.entity ?? idOrEntity;
  if (!parsed || parsed.kind === 'pool') {
    const p = found.pools.find((x) => x.pool.contractId === entity);
    if (p) return p.venue;
  }
  if (!parsed || parsed.kind === 'token') {
    const t = found.tokens.find((x) => x.token.id === entity);
    if (t) return t.venue;
  }
  return undefined;
}
