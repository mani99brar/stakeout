// Hand-built facts for scoring tests: a healthy pool shaped like the live USDC/HBAR pool,
// with helpers to break one thing at a time.
import type { VenueRef } from '../../src/types.js';
import type { ContractFacts, HolderFacts, KeyRole, PoolFacts, TalkFacts, TokenFacts, VenueFacts } from '../../src/profile/facts.js';
import { KEY_ROLES } from '../../src/profile/facts.js';
import type { KeyShape } from '../../src/watch/hedera-key.js';
import type { DayBar } from '../../src/watch/saucerswap.js';

export const NOW = '2026-12-03T12:00:00.000Z';
export const USDC = '0.0.456858';
export const WHBAR = '0.0.1456986';
export const USDT0 = '0.0.10282787';
export const POOL = '0.0.3964804';

const ed = (n: number): KeyShape => ({ kind: 'ed25519', hex: String(n).repeat(64).slice(0, 64) });
export const multisig = (m: number, n: number): KeyShape => ({ kind: 'threshold', threshold: m, keys: Array.from({ length: n }, (_, i) => ed(i + 1)) });
export const singleKey: KeyShape = ed(7);
export const contractKey = (id: string): KeyShape => ({ kind: 'contract', id, delegatable: false });

export function contract(id: string, over: Partial<ContractFacts> = {}): ContractFacts {
  return { id, url: `https://hashscan.io/mainnet/contract/${id}`, exists: true, deleted: false, adminKey: contractKey(id), selfAdmin: true, canPause: false, canUpgrade: false, ...over };
}

export function keys(held: Partial<Record<KeyRole, HolderFacts>> = {}): Record<KeyRole, HolderFacts> {
  const out = {} as Record<KeyRole, HolderFacts>;
  for (const role of KEY_ROLES) out[role] = held[role] ?? { key: { kind: 'none' } };
  return out;
}

/** `days` finished daily bars ending the day before NOW. */
export function bars(days: number, make: (i: number) => Partial<DayBar>): DayBar[] {
  const end = Date.parse('2026-12-03T00:00:00Z');
  return Array.from({ length: days }, (_, i) => ({ day: new Date(end - (days - i) * 86_400_000).toISOString(), close: 1, volumeUsd: 0, liquidityUsd: 0, ...make(i) }));
}

export function token(id: string, symbol: string, over: Partial<TokenFacts> = {}): TokenFacts {
  return {
    id,
    symbol,
    name: symbol,
    decimals: 6,
    url: `https://hashscan.io/mainnet/token/${id}`,
    apiUrl: `https://mainnet-public.mirrornode.hedera.com/api/v1/tokens/${id}`,
    keys: keys(),
    supplyType: 'INFINITE',
    maxSupply: 0n,
    totalSupply: 1_000_000_000_000n,
    paused: false,
    deleted: false,
    freezeDefault: false,
    customFees: false,
    dollar: false,
    priceUrl: 'https://api.saucerswap.finance/tokens/',
    daily: [],
    protocols: [],
    talkWords: [],
    ...over,
  };
}

export const usdc = (over: Partial<TokenFacts> = {}): TokenFacts =>
  token(USDC, 'USDC', {
    dollar: true,
    priceUsd: 1.002,
    refPrice: { priceUsd: 0.9998, url: 'https://coins.llama.fi/prices/current/hedera:0x000000000000000000000000000000000006f89a', at: NOW },
    keys: keys({ admin: { key: multisig(2, 4) }, freeze: { key: multisig(2, 4) }, supply: { key: multisig(2, 4) } }),
    ...over,
  });

// A daily price that wobbles about 3% a day, like HBAR over November 2026.
const wobble = (i: number): number => 0.05 * (1 + 0.03 * (i % 2 === 0 ? 1 : -1));

export const whbar = (over: Partial<TokenFacts> = {}): TokenFacts =>
  token(WHBAR, 'WHBAR', {
    decimals: 8,
    priceUsd: 0.05,
    keys: keys({ supply: { key: contractKey('0.0.1456985'), contract: contract('0.0.1456985', { adminKey: { kind: 'none' }, selfAdmin: false }) } }),
    daily: bars(32, (i) => ({ close: wobble(i), volumeUsd: 700_000, liquidityUsd: 9_000_000 })),
    dailyUrl: 'https://api.saucerswap.finance/tokens/prices/0.0.1456986?interval=DAY',
    ...over,
  });

export const quietTalk = (over: Partial<TalkFacts> = {}): TalkFacts => ({ hacks: [], networkHacks: [], news: [], incidents: [], sourcesRead: ['defillama-hacks', 'hedera-status'], sourcesDown: [], ...over });

export const poolVenue: VenueRef = { id: `hedera:saucerswap-v2:${POOL}`, chain: 'hedera', network: 'mainnet', kind: 'saucerswap-v2-pool', name: 'SaucerSwap V2 USDC/HBAR 0.15%', contract: POOL, tokens: [USDC, WHBAR], exposure: 'moving' };

export function pool(over: Partial<PoolFacts> = {}): PoolFacts {
  // HBAR at $0.05: 20 HBAR per USDC, in raw units 20 * 10^8 / 10^6 = 2000, so sqrt price = sqrt(2000).
  const sqrtPriceX96 = BigInt(Math.round(Math.sqrt(2000) * 2 ** 48)) * 2n ** 48n;
  return {
    contractId: POOL,
    url: `https://hashscan.io/mainnet/contract/${POOL}`,
    feePips: 1500,
    lpFeeShare: 0.75,
    sqrtPriceX96,
    tick: 76012,
    liquidity: 376_000_000_000_000n,
    reserves: [
      { tokenId: USDC, amount: 850_000_000_000n, frozen: false, kycRevoked: false, associated: true }, // 850,000 USDC
      { tokenId: WHBAR, amount: 4_100_000_000_000_000n, frozen: false, kycRevoked: false, associated: true }, // 41,000,000 HBAR
    ],
    reservesUrl: `https://mainnet-public.mirrornode.hedera.com/api/v1/accounts/${POOL}/tokens`,
    daily: bars(32, () => ({ close: 20, volumeUsd: 800_000, liquidityUsd: 2_900_000 })),
    dailyUrl: 'https://api.saucerswap.finance/v2/pools/conversionRates/9?interval=DAY',
    contract: contract(POOL),
    factory: { id: '0.0.3946833', url: 'https://hashscan.io/mainnet/contract/0.0.3946833', owner: '0.0.1061241', ownerKey: singleKey, ownerUrl: 'https://hashscan.io/mainnet/account/0.0.1061241' },
    ...over,
  };
}

export function healthyPool(over: Partial<VenueFacts> = {}): VenueFacts {
  return { venue: poolVenue, at: NOW, tokens: [usdc(), whbar()], pool: pool(), protocols: [], talk: quietTalk(), hasStake: false, gaps: [], ...over };
}
