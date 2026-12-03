// Who signs on Arbitrum Sepolia. The key comes from the OS keyring through src/keys.ts and is held only
// inside the ethers wallet; the entry's name is given in an environment variable, never in a file.
import { getAddress, JsonRpcProvider, Wallet } from 'ethers';
import { loadKey } from '../keys.js';
import { ARBITRUM_SEPOLIA } from './config.js';
import { assertArbitrumSepolia } from './chain.js';

export async function arbitrumSepoliaProvider(rpc?: string): Promise<JsonRpcProvider> {
  const provider = new JsonRpcProvider(rpc ?? process.env.ARBITRUM_SEPOLIA_RPC ?? ARBITRUM_SEPOLIA.rpc, ARBITRUM_SEPOLIA.chainId, {
    staticNetwork: true,
  });
  await assertArbitrumSepolia(provider);
  return provider;
}

export interface Sender {
  address: string;
  wallet?: Wallet; // present only when the script was asked to send
}

/**
 * A dry run needs only an address (--from). Sending needs the keyring entry named by `keyEnv`.
 * The keyring is not touched at all unless that variable is set.
 */
export function senderFor(provider: JsonRpcProvider, opts: { send: boolean; from?: string; keyEnv: string }): Sender {
  const entry = process.env[opts.keyEnv];
  if (entry) {
    const wallet = new Wallet(loadKey(entry), provider);
    if (opts.from && getAddress(opts.from) !== wallet.address)
      throw new Error(`--from ${opts.from} is not the account of the keyring entry named by ${opts.keyEnv} (${wallet.address})`);
    return { address: wallet.address, wallet };
  }
  if (opts.send) throw new Error(`to send, set ${opts.keyEnv} to the name of the keyring entry that holds the key`);
  if (!opts.from) throw new Error(`give --from <address> for a dry run, or set ${opts.keyEnv} to a keyring entry name`);
  return { address: getAddress(opts.from) };
}
