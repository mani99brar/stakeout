// The facts a profile is scored from. Collecting them needs the network; scoring them does not.
// Keeping the two apart makes the scoring a pure function that tests can feed by hand.
import type { VenueRef } from '../types.js';
import type { KeyShape } from '../watch/hedera-key.js';
import type { OffchainItem } from '../watch/offchain.js';
import type { DayBar } from '../watch/saucerswap.js';
import type { LlamaHack, LlamaProtocol } from '../watch/sources/defillama.js';
import type { StatusIncident } from '../watch/status.js';

export const KEY_ROLES = ['admin', 'wipe', 'freeze', 'pause', 'kyc', 'supply', 'feeSchedule'] as const;
export type KeyRole = (typeof KEY_ROLES)[number];

/** What the mirror node shows about a contract that holds a key or runs a venue. */
export interface ContractFacts {
  id: string;
  url: string;
  exists: boolean; // false when the mirror node has no contract under this id
  deleted: boolean;
  adminKey: KeyShape; // the entity's own admin key; it can change the entity's settings, never its code
  selfAdmin: boolean; // the admin key is the contract itself
  proxy?: { implementation: string; changedAt: string; url: string }; // an EIP-1967 implementation slot is set
  safe?: { threshold: number; owners: number }; // answers like a Safe multisig; `owners` counts distinct addresses
  canPause: boolean; // a pause function selector appears in the bytecode
  canUpgrade: boolean; // an upgrade function selector appears in the bytecode
  /** Set when the bytecode or the proxy slot could not be read: `canPause`, `canUpgrade` and a missing `proxy` then prove nothing. */
  unread?: string;
}

export interface HolderFacts {
  key: KeyShape;
  contract?: ContractFacts; // filled when the key is a contract
}

export interface TokenFacts {
  id: string;
  symbol: string;
  name: string;
  decimals: number;
  url: string; // explorer page
  apiUrl: string; // the mirror-node record the keys were read from
  keys: Record<KeyRole, HolderFacts>;
  supplyType: 'FINITE' | 'INFINITE';
  maxSupply: bigint;
  totalSupply: bigint;
  paused: boolean;
  deleted: boolean;
  freezeDefault: boolean;
  customFees: boolean;
  dollar: boolean; // meant to be worth one US dollar
  priceUsd?: number; // from the exchange's own pools; absent when it gave none
  priceUrl: string;
  refPrice?: { priceUsd: number; url: string; at: string }; // an outside reference price, when one exists
  /** True when the reference price was asked for and the source could not be read: no reference is then not the same as none existing. */
  refPriceUnread?: boolean;
  redemption?: { rate: number; contract: string; url: string }; // staked tokens: HBAR paid per token on redemption
  daily: DayBar[]; // finished days, oldest first (close in dollars)
  dailyUrl?: string;
  protocols: LlamaProtocol[]; // the issuer's DefiLlama listings
  talkWords: string[];
}

export interface PoolFacts {
  contractId: string;
  url: string;
  feePips: number;
  lpFeeShare: number; // the part of each fee that goes to liquidity providers, 0..1
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint; // liquidity active at the current price
  /** token0 and token1 in the pool's own order. */
  reserves: { tokenId: string; amount: bigint; frozen: boolean; kycRevoked: boolean; associated: boolean }[];
  reservesUrl: string;
  daily: DayBar[];
  dailyUrl: string;
  /**
   * What the pool's own fee counters grew by over whole UTC days: the fees paid to liquidity in
   * range, per unit of liquidity, in each token's smallest unit times 2^128. Absent when the
   * pool is younger than the window or its storage could not be matched to its counters.
   */
  feeGrowth?: { from: string; to: string; days: number; token0X128: bigint; token1X128: bigint; url: string };
  contract: ContractFacts;
  factory?: { id: string; url: string; owner?: string; ownerKey: KeyShape; ownerUrl?: string };
}

export interface TalkFacts {
  hacks: LlamaHack[]; // recorded against the venue's protocol or a token issuer, joined by id
  networkHacks: LlamaHack[]; // recorded against the network itself
  news: OffchainItem[]; // negative items from the last 30 days that name the venue
  incidents: StatusIncident[]; // open status-page entries for this network
  sourcesRead: string[];
  sourcesDown: string[]; // sources that could not be read this time
}

/** An input taken from an earlier read because its source could not be read this time. */
export interface HeldInput {
  what: string; // plain words, for example "the pool's daily volume and liquidity"
  readAt: string; // when the source last gave it
  why: string; // what went wrong with the newer read
}

/** For a held token: the pool it is bought and sold through, and that pool account's state for its two tokens. */
export interface TradingPoolFacts {
  contractId: string;
  url: string;
  rows: { tokenId: string; frozen: boolean; kycRevoked: boolean; associated: boolean }[];
  rowsUrl: string;
}

export interface VenueFacts {
  venue: VenueRef;
  at: string;
  tokens: TokenFacts[];
  pool?: PoolFacts;
  tradingPool?: TradingPoolFacts; // held tokens only, when the venue names the pool it trades through
  protocols: LlamaProtocol[]; // the venue protocol's own DefiLlama listings
  talk: TalkFacts;
  hasStake: boolean;
  stakeUnknown?: boolean; // true when the caller gave no positions: hasStake is then "not checked", not "none"
  gaps: string[]; // on-chain reads that failed; each one is scored with caution and said out loud
  /** Inputs standing in from an earlier read, each within its source's stated keep time. Absent means none. */
  held?: HeldInput[];
}
