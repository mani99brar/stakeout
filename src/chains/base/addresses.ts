// Base mainnet addresses for the Aave V3 USDC market. Each one comes from a primary source and is
// checked against the chain itself by `verifyDeployment()` in aave-usdc.ts before any money moves.
//
// Aave: the official address book, library AaveV3Base
//   https://github.com/bgd-labs/aave-address-book/blob/main/src/AaveV3Base.sol
//   (POOL, POOL_ADDRESSES_PROVIDER, AAVE_PROTOCOL_DATA_PROVIDER, ORACLE, USDC_UNDERLYING, USDC_A_TOKEN)
// USDC: Circle's list of native USDC contracts, row "Base"
//   https://developers.circle.com/stablecoins/usdc-contract-addresses
// Read from both sources on 4 Dec 2026.

export const BASE = {
  chainId: 8453n,
  /** Free public endpoints, for reads. Override with STAKEOUT_BASE_RPC. */
  rpc: ['https://base-rpc.publicnode.com', 'https://base.drpc.org', 'https://mainnet.base.org'],
  explorer: 'https://basescan.org',
  /** The label this codebase uses for Base's native coin in a TokenAmount. */
  nativeCoin: 'ETH',
} as const;

export const AAVE_V3_BASE = {
  /** Registry that names the pool, the data provider and the oracle. Used only to cross-check the three below. */
  addressesProvider: '0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D',
  /** The pool: the only contract that ever receives an allowance or a transaction from this adapter. */
  pool: '0xA238Dd80C259a72e81d7e4664a9801593F98d1c5',
  /** Read-only helper for reserve totals, flags and caps. */
  dataProvider: '0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A',
  /** Aave's price oracle. Prices are dollars with 8 decimals. */
  oracle: '0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156',
  /** aBasUSDC: the interest-bearing receipt for supplied USDC. It also holds the reserve's USDC. */
  aUsdc: '0x4e65fE4DbA92790696d040ac24Aa414708F5c0AB',
} as const;

/** Native USDC on Base, issued by Circle (6 decimals). Not USDbC, the older bridged token. */
export const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
export const USDC_DECIMALS = 6;

export const VENUE_ID = 'base:aave-v3:USDC';
