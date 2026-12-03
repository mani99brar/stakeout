// Connections to Base. Reads need only a public endpoint. The wallet is the agent's own key from the
// OS keyring: the same key that signs on Hedera, so its Base address equals its Hedera EVM address.
import { JsonRpcProvider, Wallet } from 'ethers';
import { KEY_NAMES, loadKey } from '../../keys.js';
import { BASE } from './addresses.js';

/**
 * A provider for Base mainnet (or a local fork of it, by URL).
 * - The chain id is checked against the endpoint rather than taken on trust, so an endpoint for another
 *   chain fails instead of answering.
 * - ethers normally repeats the answer to an identical request for a quarter of a second. That is switched
 *   off: a balance read just after a transaction must show the chain as it is, not as it was.
 */
export function baseProvider(url: string = process.env.STAKEOUT_BASE_RPC ?? BASE.rpc[0]): JsonRpcProvider {
  return new JsonRpcProvider(url, BASE.chainId, { cacheTimeout: -1 });
}

/** The agent's wallet on Base. The key is read from the keyring and held in memory only. */
export function baseWalletFromKeyring(provider: JsonRpcProvider, keyName: string = KEY_NAMES.agent): Wallet {
  return new Wallet(loadKey(keyName), provider);
}
