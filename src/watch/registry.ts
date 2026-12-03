// The few facts no public API states in a form code can trust: which token ids are dollar
// tokens, which token redeems against a contract, and which names the news uses for an issuer.
// Tokens are always matched by id, never by symbol: anyone can create a token called "USDC".
import type { Network } from '../config.js';

export interface KnownToken {
  symbol: string;
  dollar?: true; // meant to be worth one US dollar
  /** A staked or wrapped token that a contract redeems at a rate anyone can read. */
  redemption?: { contract: string; call: string; rateDecimals: number; against: 'HBAR' };
  /** Lower-case names to look for in public talk about this token's issuer. */
  talk?: string[];
  /** DefiLlama protocol slugs for the issuer, when its listing does not carry this token's address. */
  llamaSlugs?: string[];
}

const MAINNET: Record<string, KnownToken> = {
  '0.0.456858': { symbol: 'USDC', dollar: true },
  '0.0.10282787': { symbol: 'USDT0', dollar: true, talk: ['usdt0'] },
  '0.0.10285486': { symbol: 'USDC.axl', dollar: true, talk: ['axelar'] },
  // Bridged dollar tokens whose bridge shut on 31 May 2026. They are listed as dollar tokens on
  // purpose: the peg check is what shows they no longer hold a dollar.
  '0.0.1055459': { symbol: 'USDC[hts]', dollar: true, talk: ['hashport'] },
  '0.0.1055472': { symbol: 'USDT[hts]', dollar: true, talk: ['hashport'] },
  '0.0.1456986': { symbol: 'WHBAR' },
  '0.0.834116': {
    symbol: 'HBARX',
    redemption: { contract: '0.0.1412503', call: 'getExchangeRate()', rateDecimals: 8, against: 'HBAR' },
    talk: ['hbarx', 'stader'],
    llamaSlugs: ['stader'],
  },
  '0.0.731861': { symbol: 'SAUCE', talk: ['saucerswap'] },
  '0.0.8279134': { symbol: 'BONZO', talk: ['bonzo'] },
};

const TESTNET: Record<string, KnownToken> = {
  '0.0.5449': { symbol: 'USDC', dollar: true },
  '0.0.15058': { symbol: 'WHBAR' },
};

export function knownToken(network: Network, tokenId: string): KnownToken | undefined {
  return (network === 'mainnet' ? MAINNET : TESTNET)[tokenId];
}

export function isDollarToken(network: Network, tokenId: string): boolean {
  return knownToken(network, tokenId)?.dollar === true;
}

/**
 * The venue protocol itself, for joins against DefiLlama and for reading the news. Only the V2
 * listing is named: V1 is other contracts, and a hack there reaches a V2 profile as history
 * through the shared parent, never as a hack of the venue itself.
 */
export const SAUCERSWAP_V2 = { name: 'SaucerSwap V2', llamaSlugs: ['saucerswap-v2'], talk: ['saucerswap'] } as const;

/** Names the news uses for the network a venue runs on. */
export const NETWORK_TALK = ['hedera'] as const;
