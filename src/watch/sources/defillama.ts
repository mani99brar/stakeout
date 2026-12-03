// DefiLlama's free API: the hacks list, the protocol list, fee totals and reference prices.
// The per-protocol history endpoint is tens of megabytes for a large protocol, so everything
// here is built from the list endpoints, fetched at most once an hour.
import { longZero } from '../../config.js';
import type { Http } from '../http.js';
import type { OffchainItem, OffchainSource } from '../offchain.js';

export interface LlamaHack {
  date: number; // unix seconds
  name: string;
  classification: string | null;
  technique: string | null;
  amount: number | null;
  chain: string[] | null;
  defillamaId: string | number | null;
  parentProtocolId?: string | null;
  description?: string | null;
}

export interface LlamaProtocol {
  id: string;
  name: string;
  slug: string;
  address: string | null;
  category: string | null;
  chains: string[];
  audits: string | null;
  listedAt?: number;
  parentProtocol?: string;
  tvl: number | null;
  change_1d: number | null;
  change_7d: number | null;
  chainTvls?: Record<string, number>;
}

export const HACKS_URL = 'https://api.llama.fi/hacks';
export const HACKS_PAGE = 'https://defillama.com/hacks';
export const PROTOCOLS_URL = 'https://api.llama.fi/protocols';
export const protocolPage = (slug: string): string => `https://defillama.com/protocol/${slug}`;

export class DefiLlama {
  constructor(readonly http: Http) {}

  hacks(): Promise<LlamaHack[]> {
    return this.http.getJson<LlamaHack[]>(HACKS_URL);
  }

  /** Every listed protocol with its current locked value. About 10 MB; cached for six hours. */
  protocols(): Promise<LlamaProtocol[]> {
    return this.http.getJson<LlamaProtocol[]>(PROTOCOLS_URL, { ttlMs: 6 * 60 * 60_000 });
  }

  feesUrl(slug: string): string {
    return `https://api.llama.fi/summary/fees/${slug}?dataType=dailyFees&excludeTotalDataChart=true&excludeTotalDataChartBreakdown=true`;
  }
  /** Fees users paid the protocol over the last 7 days, or undefined when DefiLlama tracks none. */
  async fees7d(slug: string): Promise<number | undefined> {
    try {
      const body = await this.http.getJson<{ total7d?: number | null }>(this.feesUrl(slug));
      return typeof body.total7d === 'number' ? body.total7d : undefined;
    } catch {
      return undefined;
    }
  }

  priceUrl(tokenIds: string[]): string {
    return `https://coins.llama.fi/prices/current/${tokenIds.map((id) => `hedera:${longZero(id)}`).join(',')}`;
  }
  /** Reference dollar prices for Hedera tokens. A token DefiLlama does not price is simply absent. */
  async hederaPrices(tokenIds: string[]): Promise<Map<string, { price: number; at: string; confidence: number }>> {
    const out = new Map<string, { price: number; at: string; confidence: number }>();
    if (tokenIds.length === 0) return out;
    const body = await this.http.getJson<{ coins: Record<string, { price: number; timestamp: number; confidence?: number }> }>(this.priceUrl(tokenIds), { ttlMs: 5 * 60_000 });
    for (const id of tokenIds) {
      const row = body.coins[`hedera:${longZero(id)}`];
      if (row && Number.isFinite(row.price) && row.price > 0) out.set(id, { price: row.price, at: new Date(row.timestamp * 1000).toISOString(), confidence: row.confidence ?? 0 });
    }
    return out;
  }
}

/** Protocols whose DefiLlama listing carries this Hedera token as its address. */
export function protocolsForToken(protocols: LlamaProtocol[], tokenId: string, extraSlugs: readonly string[] = []): LlamaProtocol[] {
  const wanted = new Set([`hedera:${tokenId}`, `hedera:${longZero(tokenId)}`]);
  return protocols.filter((p) => (p.address && wanted.has(p.address.toLowerCase())) || extraSlugs.includes(p.slug));
}

/** Hacks recorded against any of the given protocols, joined by DefiLlama's ids, never by name. */
export function hacksFor(hacks: LlamaHack[], protocols: LlamaProtocol[]): LlamaHack[] {
  const ids = new Set(protocols.map((p) => String(p.id)));
  const parents = new Set(protocols.map((p) => p.parentProtocol).filter((p): p is string => !!p));
  return hacks.filter((h) => (h.defillamaId != null && ids.has(String(h.defillamaId))) || (h.parentProtocolId != null && parents.has(h.parentProtocolId)));
}

/** Hacks recorded against a network itself (no protocol id, named after the chain). */
export function networkHacks(hacks: LlamaHack[], chainName: string): LlamaHack[] {
  return hacks.filter((h) => h.defillamaId == null && h.name.toLowerCase() === chainName.toLowerCase() && (h.chain ?? []).includes(chainName));
}

export const hackDay = (h: LlamaHack): string => new Date(h.date * 1000).toISOString().slice(0, 10);

/** The hacks list as an off-chain source, for the talk watcher. */
export class DefiLlamaHacks implements OffchainSource {
  readonly name = 'defillama-hacks';
  readonly paid = false;
  readonly home = HACKS_PAGE;
  constructor(private readonly llama: DefiLlama) {}

  async items(): Promise<OffchainItem[]> {
    return (await this.llama.hacks()).map((h) => ({
      id: `${h.date}:${h.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      source: this.name,
      at: new Date(h.date * 1000).toISOString(),
      title: `${h.name} hack${h.amount ? `, $${Math.round(h.amount).toLocaleString('en-US')}` : ''}`,
      url: HACKS_PAGE,
      text: `${h.name} ${h.classification ?? ''} ${h.technique ?? ''} ${h.description ?? ''} exploit`,
      ...(h.amount ? { amountUsd: h.amount } : {}),
      ...(h.defillamaId != null ? { protocolId: String(h.defillamaId) } : {}),
      ...(h.parentProtocolId ? { parentProtocolId: h.parentProtocolId } : {}),
      chains: h.chain ?? [],
    }));
  }
}
