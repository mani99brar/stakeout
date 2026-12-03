// Network constants. Each id below was checked against the mirror node on 4 Dec 2026: the tokens
// by name and decimals, the contracts by existence, and both pools by reading token0, token1, fee
// and tickSpacing from the pool itself.

export type Network = 'testnet' | 'mainnet';

export interface NetworkConfig {
  network: Network;
  chainId: number;
  jsonRpc: string[]; // Hedera JSON-RPC relays, first is primary
  mirror: string; // mirror node REST base, no trailing slash
  hashscan: string; // explorer base for links
  saucerApi: string; // SaucerSwap REST base (no key)
  tokens: {
    usdc: string; // the USDC the pool uses
    whbar: string; // SaucerSwap's wrapped-HBAR token, the pool's token1 (Hedera's own WHBAR at 0xb1F6...37Ed is a different token)
    whbarContract: string; // the contract that mints and burns that token
  };
  saucer: {
    pool: string; // the USDC/WHBAR pool: the placement whose value moves with HBAR
    poolFeePips: number; // fee tier of that pool, in hundredths of a bip (1500 = 0.15%)
    tickSpacing: number;
    stablePool?: string; // a dollar-to-dollar pool: the steady placement (mainnet only so far)
    positionManager: string; // NonfungiblePositionManager
    positionNft: string; // HTS NFT token for positions
    swapRouter: string;
    quoterV2: string;
    factory: string;
    whbarHelper?: string; // wraps/unwraps HBAR without an allowance to the WHBAR contract
  };
}

export const NETWORKS: Record<Network, NetworkConfig> = {
  mainnet: {
    network: 'mainnet',
    chainId: 295,
    jsonRpc: ['https://mainnet.hashio.io/api'],
    mirror: 'https://mainnet-public.mirrornode.hedera.com',
    hashscan: 'https://hashscan.io/mainnet',
    saucerApi: 'https://api.saucerswap.finance',
    tokens: { usdc: '0.0.456858', whbar: '0.0.1456986', whbarContract: '0.0.1456985' },
    saucer: {
      pool: '0.0.3964804',
      poolFeePips: 1500,
      tickSpacing: 30,
      stablePool: '0.0.10418141', // USDC/USDT0 0.05%
      positionManager: '0.0.4053945',
      positionNft: '0.0.4054027',
      swapRouter: '0.0.3949434',
      quoterV2: '0.0.3949424',
      factory: '0.0.3946833',
      whbarHelper: '0.0.5808826',
    },
  },
  testnet: {
    network: 'testnet',
    chainId: 296,
    jsonRpc: ['https://testnet.hashio.io/api'],
    mirror: 'https://testnet.mirrornode.hedera.com',
    hashscan: 'https://hashscan.io/testnet',
    saucerApi: 'https://test-api.saucerswap.finance',
    // SaucerSwap's own testnet USDC, not Circle's testnet USDC (no testnet pool holds Circle's).
    tokens: { usdc: '0.0.5449', whbar: '0.0.15058', whbarContract: '0.0.15057' },
    saucer: {
      pool: '0.0.9283328', // USDC/HBAR 0.30% on testnet (the 0.15% tier has no testnet pool we know of)
      poolFeePips: 3000,
      tickSpacing: 60,
      positionManager: '0.0.1308184',
      positionNft: '0.0.1310436',
      swapRouter: '0.0.1414040',
      quoterV2: '0.0.1390002',
      factory: '0.0.1197038',
      // whbarHelper: not yet found for testnet; the pool lane looks it up.
    },
  },
};

// The four words the model may answer with. Nothing else reaches the action module.
export const WORDS = ['STAY', 'PARTIAL', 'LEAVE', 'RE-ENTER'] as const;

// Design defaults. The owner's signed leash and policy override them at run time.
export const LIMITS = {
  rangePct: 10, // position spans this % either side of the entry price
  maxRecentresPerDay: 2,
  lossStopPct: 6, // book this % below its starting dollar value -> exit and sell HBAR to USDC
  slippageBps: 50, // default minimum-amount margin on every liquidity call and swap
  screenEveryMs: 5 * 60_000,
  stopSaleSlices: 4,
} as const;

export function netFromEnv(): Network {
  const n = process.env.STAKEOUT_NETWORK ?? 'testnet';
  if (n !== 'testnet' && n !== 'mainnet') throw new Error(`STAKEOUT_NETWORK must be testnet or mainnet, got ${n}`);
  return n;
}

// Hedera entity id "0.0.N" -> 20-byte long-zero EVM address (for contracts and tokens).
export function longZero(id: string): string {
  const m = /^0\.0\.(\d+)$/.exec(id);
  if (!m) throw new Error(`not a 0.0.N id: ${id}`);
  return '0x' + BigInt(m[1]!).toString(16).padStart(40, '0');
}

// HBAR has three scales. This codebase holds HBAR as tinybars (8 decimals) everywhere.
// Only the JSON-RPC wire (transaction `value`, eth_getBalance, eth_gasPrice) uses weibars (18 decimals).
export const TINYBAR_IN_WEI = 10_000_000_000n;
export const tinybarToWei = (tinybar: bigint): bigint => tinybar * TINYBAR_IN_WEI;
export const weiToTinybar = (wei: bigint): bigint => wei / TINYBAR_IN_WEI;
