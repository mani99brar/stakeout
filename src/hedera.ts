// One place that turns a key into a signer, for both of Hedera's doors:
// the native API (HCS topics, transfers, x402) and the EVM relay (SaucerSwap contracts).
import { AccountId, Client, PrivateKey } from '@hiero-ledger/sdk';
import { JsonRpcProvider, Wallet } from 'ethers';
import { NETWORKS, type Network } from './config.js';
import { loadKey } from './keys.js';

export interface Signer {
  network: Network;
  accountId: string; // 0.0.N
  evmAddress: string; // 0x..., the ECDSA alias
  native: Client; // native API client with this account as payer
  evm: Wallet; // EVM wallet on the JSON-RPC relay
}

/** Looks an account up on the mirror node by EVM address. */
export async function accountIdFor(network: Network, evmAddress: string): Promise<string> {
  const res = await fetch(`${NETWORKS[network].mirror}/api/v1/accounts/${evmAddress}`);
  if (!res.ok) throw new Error(`mirror node has no account for ${evmAddress} on ${network} (${res.status})`);
  const body = (await res.json()) as { account?: string };
  if (!body.account) throw new Error(`mirror node returned no account id for ${evmAddress}`);
  return body.account;
}

export async function signerFromKeyring(network: Network, keyName: string): Promise<Signer> {
  const hex = loadKey(keyName);
  const cfg = NETWORKS[network];
  const provider = new JsonRpcProvider(cfg.jsonRpc[0], cfg.chainId, { staticNetwork: true });
  const evm = new Wallet(hex, provider);
  const accountId = await accountIdFor(network, evm.address);
  const native = network === 'mainnet' ? Client.forMainnet() : Client.forTestnet();
  native.setOperator(AccountId.fromString(accountId), PrivateKey.fromStringECDSA(hex));
  return { network, accountId, evmAddress: evm.address, native, evm };
}
