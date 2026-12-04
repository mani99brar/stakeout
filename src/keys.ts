// Keys live in the operating system keyring and nowhere else. The process asks the keyring itself,
// holds the key in memory only, and never prints, logs or returns it to a model.
import { execFileSync } from 'node:child_process';

const SERVICE = process.env.STAKEOUT_KEYRING_SERVICE ?? 'stakeout';

/** Reads one private key (hex) from the keyring by its entry name. Throws if it is missing. */
export function loadKey(name: string): string {
  let out: string;
  try {
    out = execFileSync('secret-tool', ['lookup', 'service', SERVICE, 'key', name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    throw new Error(`keyring entry not readable: service=${SERVICE} key=${name}`);
  }
  const key = out.trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) throw new Error(`keyring entry ${name} is not a 32-byte hex key`);
  return key.startsWith('0x') ? key.slice(2) : key;
}

/** Keyring entry names for each role. Override with env on the machine that runs the agent. */
export const KEY_NAMES = {
  agent: process.env.STAKEOUT_AGENT_KEY ?? 'agent-private-key',
  // Test-only roles (testnet): a second wallet that buys a check and makes swaps so fees accrue.
  tester: process.env.STAKEOUT_TESTER_KEY ?? 'tester-private-key',
  // The owner signs the leash and the orders; the arbitrator settles disputes. Neither key is ever
  // loaded by the running agent: only the owner's own scripts read them.
  owner: process.env.STAKEOUT_OWNER_KEY ?? 'owner-private-key',
  arbitrator: process.env.STAKEOUT_ARBITRATOR_KEY ?? 'arbitrator-private-key',
} as const;
