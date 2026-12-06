// What the data layer needs beyond the site's ids in ../config.js. The one file to edit at go-live, besides the
// mainnet ids in ../config.js:
//   1. SET_EXTRA.mainnet.arbitrator: the account whose rulings count on the mainnet governance topic. While it is
//      empty no ruling counts, and a challenged request stays challenged.
//   2. TOKEN_POOLS.mainnet: only if the mainnet leash ever lists a held token ("hedera:token:0.0.N"): the pool it
//      is bought and sold through, as the agent's own STAKEOUT_TOKEN_POOLS names it. The two mainnet venues of the
//      first night are pools, so nothing is needed for them.
//   3. SET_EXTRA[name].ended = true once a staged test's topics stop being written.
//
// Every id below was read back from the mirror node on 5 Dec 2026 (tokens by symbol, name and decimals; pools by
// token0, token1, fee and tick spacing from the pool contract itself). The check that does it is not part of the
// published site. The network constants follow the product's own src/config.ts (commit 1da2124).

export const NETWORKS = {
  mainnet: {
    name: 'mainnet',
    label: 'Hedera mainnet',
    mirror: 'https://mainnet-public.mirrornode.hedera.com',
    hashscan: 'https://hashscan.io/mainnet',
    usdc: '0.0.456858', // the USDC the pools use; the product counts it as one dollar
    whbar: '0.0.1456986', // SaucerSwap's wrapped HBAR: the HBAR side of a pool
    referencePool: '0.0.3964804', // USDC/HBAR: where HBAR's dollar price is read, as the product reads it
    positionManager: '0.0.4053945', // SaucerSwap V2 position manager
    positionNft: '0.0.4054027', // the position tokens it gives out
    factory: '0.0.3946833', // finds the pool of a position whose pool the leash does not name
    feeReserveTinybar: 500000000n, // HBAR the agent keeps out of every placement to pay for leaving (LIMITS.feeReserveTinybar)
  },
  testnet: {
    name: 'testnet',
    label: 'Hedera testnet',
    mirror: 'https://testnet.mirrornode.hedera.com',
    hashscan: 'https://hashscan.io/testnet',
    usdc: '0.0.5449', // SaucerSwap's own testnet USDC
    whbar: '0.0.15058',
    referencePool: '0.0.9283328', // USDC/HBAR 0.30% on testnet
    positionManager: '0.0.1308184',
    positionNft: '0.0.1310436',
    factory: '0.0.1197038',
    feeReserveTinybar: 500000000n,
  },
};

/** Tokens whose name, symbol and decimals never change: read once here instead of once per visit. */
export const KNOWN_TOKENS = {
  mainnet: {
    '0.0.456858': { symbol: 'USDC', name: 'USD Coin', decimals: 6, type: 'FUNGIBLE_COMMON' },
    '0.0.1456986': { symbol: 'WHBAR', name: 'Wrapped Hbar', decimals: 8, type: 'FUNGIBLE_COMMON' },
    '0.0.10282787': { symbol: 'USDT0', name: 'USDT0', decimals: 6, type: 'FUNGIBLE_COMMON' },
    '0.0.4054027': { symbol: 'SSV2-LP', name: 'SaucerSwap v2 Liquidity Position', decimals: 0, type: 'NON_FUNGIBLE_UNIQUE' },
  },
  testnet: {
    '0.0.5449': { symbol: 'USDC', name: 'USD Coin', decimals: 6, type: 'FUNGIBLE_COMMON' },
    '0.0.15058': { symbol: 'WHBAR', name: 'Wrapped Hbar', decimals: 8, type: 'FUNGIBLE_COMMON' },
    '0.0.11739876': { symbol: 'TAVO', name: 'Tavo', decimals: 6, type: 'FUNGIBLE_COMMON' },
    '0.0.11746078': { symbol: 'CRVN', name: 'Corvin', decimals: 6, type: 'FUNGIBLE_COMMON' },
    '0.0.1310436': { symbol: 'SSV2-LP', name: 'SaucerSwap v2 Liquidity Position', decimals: 0, type: 'NON_FUNGIBLE_UNIQUE' },
  },
};

/** SaucerSwap V2 pools whose fixed parts are known: token0, token1, fee (hundredths of a basis point), tick spacing. */
export const KNOWN_POOLS = {
  mainnet: {
    '0.0.3964804': { token0: '0.0.456858', token1: '0.0.1456986', feePips: 1500, tickSpacing: 30 },
    '0.0.10418141': { token0: '0.0.456858', token1: '0.0.10282787', feePips: 500, tickSpacing: 10 },
  },
  testnet: {
    '0.0.9283328': { token0: '0.0.5449', token1: '0.0.15058', feePips: 3000, tickSpacing: 60 },
    '0.0.11746080': { token0: '0.0.15058', token1: '0.0.11746078', feePips: 3000, tickSpacing: 60 },
    '0.0.11745612': { token0: '0.0.5449', token1: '0.0.11739876', feePips: 3000, tickSpacing: 60 },
  },
};

/**
 * The pool a held token is bought and sold through ("hedera:token:<id>" venues). The agent takes it from its own
 * STAKEOUT_TOKEN_POOLS setting or from SaucerSwap's list, neither of which is on the public log, so it is written
 * here. A held token missing from this table has no dollar price on the pages, and says so.
 * Testnet: TAVO trades through 0.0.11745612, the pool the agent's own calls of 5 Dec name as "the pool it trades
 * through" (calls topic 0.0.11747398, call 1).
 */
export const TOKEN_POOLS = {
  mainnet: {},
  testnet: { '0.0.11739876': '0.0.11745612' },
};

/**
 * Per set, what the governance rules need and the public ids do not say:
 * - arbitrator: the only account whose rulings count. On testnet the owner also holds the arbitrator's seat.
 * - challengeHours: how long a request for a longer leash waits for objections (four hours, POLICY.md section 5).
 * - ended: the staged test is over; its topics are no longer written.
 */
export const SET_EXTRA = {
  mainnet: { arbitrator: '', challengeHours: 4, ended: false },
  'staged-5dec': { arbitrator: '0.0.11718525', challengeHours: 4, ended: false },
  testnet: { arbitrator: '0.0.11718525', challengeHours: 4, ended: true }, // its topics stopped being written at 15:01 UTC, 5 Dec 2026
  'staged-4dec': { arbitrator: '0.0.11718525', challengeHours: 4, ended: true },
};
