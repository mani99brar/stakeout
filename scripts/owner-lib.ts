// Shared by the owner's own commands (scripts/owner-*.ts). These are the only scripts that may sign
// on mainnet besides the running agent, and each one asks for the same deliberate word first.
import { NETWORKS, netFromEnv, type Network } from '../src/config.js';
import { signerFromKeyring, type Signer } from '../src/hedera.js';
import { KEY_NAMES } from '../src/keys.js';
import { challengePeriodFromEnv, describeState, rolesFromEnv, type Roles } from '../src/log/cli.js';
import { HcsLog, sdkSubmitter } from '../src/log/hcs-log.js';
import { Mirror } from '../src/log/mirror.js';
import { readGovernance } from '../src/log/standing.js';
import { loadTopics } from '../src/log/topics.js';

/** The network, and on mainnet the owner's confirming word. Nothing is read from the keyring before this passes. */
export function networkConfirmed(): { network: Network; mainnet: boolean } {
  const network = netFromEnv();
  if (network === 'mainnet' && process.env.STAKEOUT_CONFIRM_MAINNET !== 'yes') {
    throw new Error('this command signs a real transaction on mainnet: set STAKEOUT_CONFIRM_MAINNET=yes beside STAKEOUT_NETWORK=mainnet to go ahead');
  }
  return { network, mainnet: network === 'mainnet' };
}

/**
 * These commands sign for real and have no options. An argument that looks like one (`--dry-run`, say) is
 * refused before any key is loaded, so nobody signs believing they were only trying.
 */
export function refuseOptions(args: readonly string[]): void {
  const option = args.find((arg) => arg.startsWith('--'));
  if (option) throw new Error(`${option}: this command takes no options and has no dry run; it signs a real message. To try a leash without signing, use: npx tsx src/run.ts --dry-run --leash <leash.json>`);
}

/** Where the topic ids are kept: the same folder the agent uses. */
export const dataDir = (): string => process.env.STAKEOUT_DATA_DIR ?? 'data';

export interface OwnerDesk {
  network: Network;
  signer: Signer;
  log: HcsLog;
  roles: Roles;
  periodMs: number;
  show(): Promise<void>; // prints what is in force, one line per item
  close(): void;
}

/** The public log as the owner writes to it. Refuses a key that is not the owner's. */
export async function ownerDesk(): Promise<OwnerDesk> {
  const { network, mainnet } = networkConfirmed();
  if (!process.env.STAKEOUT_OWNER_KEY) throw new Error("set STAKEOUT_OWNER_KEY to the keyring entry that holds the owner's key");
  const roles = rolesFromEnv(network);
  const signer = await signerFromKeyring(network, KEY_NAMES.owner);
  if (signer.accountId !== roles.owner) {
    signer.native.close();
    throw new Error(`this key controls ${signer.accountId}, but STAKEOUT_OWNER_ACCOUNT says the owner is ${roles.owner}`);
  }
  const log = new HcsLog({
    network,
    topics: loadTopics(network, process.env, dataDir()),
    mirror: new Mirror(NETWORKS[network].mirror),
    submitter: sdkSubmitter(signer, { allowMainnet: mainnet }),
  });
  const periodMs = challengePeriodFromEnv();
  return {
    network,
    signer,
    log,
    roles,
    periodMs,
    show: async () => {
      for (const line of describeState(await readGovernance(log, roles, periodMs))) console.log(line);
    },
    close: () => {
      signer.native.close();
      signer.evm.provider?.destroy();
    },
  };
}
