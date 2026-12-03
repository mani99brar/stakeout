// What the shop charges, and in which asset, on each network.
//
// Mainnet sells in USDC. Testnet sells in HBAR: Circle's test USDC only reaches accounts that
// were associated with it and funded from Circle's faucet by hand, while every test account
// already holds HBAR, so an HBAR quote is the one a fresh test buyer can pay.
import { NETWORKS, type Network } from '../config.js';

/** The x402 asset id of HBAR on Hedera. HTS tokens use their own 0.0.N id. */
export const HBAR_ASSET = '0.0.0';

export interface ShopPrice {
  asset: string; // '0.0.0' for HBAR, otherwise the HTS token id
  token: 'USDC' | 'HBAR';
  decimals: number;
  amount: bigint; // per call, in the asset's smallest unit
}

/** The CAIP-2 id x402 uses for a Hedera network. */
export function x402Network(network: Network): `hedera:${Network}` {
  return `hedera:${network}`;
}

/**
 * The price of one paid call.
 * Mainnet: 0.02 USDC. Testnet: 0.4 HBAR, about the same two cents at five cents an HBAR.
 */
export function priceFor(network: Network): ShopPrice {
  if (network === 'mainnet') {
    return { asset: NETWORKS.mainnet.tokens.usdc, token: 'USDC', decimals: 6, amount: 20_000n };
  }
  return { asset: HBAR_ASSET, token: 'HBAR', decimals: 8, amount: 40_000_000n };
}

/** "0.02 USDC" or "0.4 HBAR": exact, built from the integer amount with no float in between. */
export function formatPrice(price: ShopPrice): string {
  const base = 10n ** BigInt(price.decimals);
  const whole = price.amount / base;
  const frac = (price.amount % base).toString().padStart(price.decimals, '0').replace(/0+$/, '');
  return `${whole}${frac ? '.' + frac : ''} ${price.token}`;
}

const ENTITY_ID = /^0\.0\.[1-9]\d*$/;

/** True for a plain Hedera entity id such as 0.0.1234. An EVM address or alias is not one. */
export function isEntityId(value: string): boolean {
  return ENTITY_ID.test(value);
}
