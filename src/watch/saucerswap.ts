// Reads SaucerSwap's public REST API (no key). The Http layer keeps calls at least two seconds
// apart and caches them, so listing pools and tokens costs two requests every few minutes.
import { NETWORKS, type Network } from '../config.js';
import type { Http } from './http.js';

export interface SaucerTokenInfo {
  id: string;
  name: string;
  symbol: string;
  decimals: number;
  priceUsd: number;
  dueDiligenceComplete?: boolean | number;
  inV2Pools?: boolean;
}

export interface SaucerPool {
  id: number; // the API's own pool number, used by its history endpoints
  contractId: string; // 0.0.N of the pool contract
  tokenA: SaucerTokenInfo;
  tokenB: SaucerTokenInfo;
  amountA: string;
  amountB: string;
  fee: number; // hundredths of a bip: 1500 = 0.15%
  sqrtRatioX96: string;
  tickCurrent: number;
  liquidity: string;
}

/** One finished UTC day. */
export interface DayBar {
  day: string; // ISO time the day starts
  close: number; // pools: token1 per token0 in whole-token terms; tokens: US dollars
  volumeUsd: number;
  liquidityUsd: number;
}

interface RawPoolBar {
  timestampSeconds: number;
  startTimestampSeconds: number;
  close: number;
  volumeUsd: string;
  tvlUsd: string;
}
interface RawTokenBar {
  timestampSeconds: number;
  startTimestampSeconds: number;
  closeUsd: number;
  volumeUsd: string;
  liquidityUsd: string;
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

export class Saucer {
  readonly base: string;

  constructor(
    readonly http: Http,
    readonly network: Network,
    private readonly now: () => number = Date.now,
  ) {
    this.base = NETWORKS[network].saucerApi;
  }

  poolsUrl(): string {
    return `${this.base}/v2/pools/`;
  }
  tokensUrl(): string {
    return `${this.base}/tokens/`;
  }

  v2Pools(): Promise<SaucerPool[]> {
    return this.http.getJson<SaucerPool[]>(this.poolsUrl());
  }

  tokens(): Promise<SaucerTokenInfo[]> {
    return this.http.getJson<SaucerTokenInfo[]>(this.tokensUrl());
  }

  poolDailyUrl(poolId: number, days: number): string {
    const { from, to } = this.window(days);
    return `${this.base}/v2/pools/conversionRates/${poolId}?from=${from}&to=${to}&interval=DAY`;
  }
  tokenDailyUrl(tokenId: string, days: number): string {
    const { from, to } = this.window(days);
    return `${this.base}/tokens/prices/${tokenId}?from=${from}&to=${to}&interval=DAY`;
  }

  /** Finished daily bars for one pool, oldest first. The day still running is left out. */
  async poolDaily(poolId: number, days: number): Promise<DayBar[]> {
    const raw = await this.http.getJson<RawPoolBar[]>(this.poolDailyUrl(poolId, days), { ttlMs: 30 * 60_000 });
    return this.finished(raw).map((b) => ({ day: iso(b.startTimestampSeconds), close: num(b.close), volumeUsd: num(b.volumeUsd), liquidityUsd: num(b.tvlUsd) }));
  }

  /** Finished daily bars for one token, oldest first. */
  async tokenDaily(tokenId: string, days: number): Promise<DayBar[]> {
    const raw = await this.http.getJson<RawTokenBar[]>(this.tokenDailyUrl(tokenId, days), { ttlMs: 30 * 60_000 });
    return this.finished(raw).map((b) => ({ day: iso(b.startTimestampSeconds), close: num(b.closeUsd), volumeUsd: num(b.volumeUsd), liquidityUsd: num(b.liquidityUsd) }));
  }

  // The window is cut to whole UTC days so that every call inside one day asks the same URL
  // (and hits the cache) instead of a new one each second.
  private window(days: number): { from: number; to: number } {
    const to = Math.floor(this.now() / 86_400_000) * 86_400 + 86_400;
    return { from: to - (days + 2) * 86_400, to };
  }

  // The API stamps a bar with the time it ends; `startTimestampSeconds` is the day it covers.
  private finished<T extends { timestampSeconds: number; startTimestampSeconds: number }>(raw: T[]): T[] {
    const nowSec = this.now() / 1000;
    return [...raw].filter((b) => b.startTimestampSeconds + 86_400 <= nowSec).sort((a, b) => a.startTimestampSeconds - b.startTimestampSeconds);
  }
}

const iso = (sec: number): string => new Date(sec * 1000).toISOString();
