// The wallets, the network and the record of the real run on Arbitrum Sepolia (a test network), for every
// script here that signs.
//
// The three keys come from the operating system keyring through the repository's own loader (set
// STAKEOUT_KEYRING_SERVICE as for every other script here). The recovery wallet never signs, so only its
// address is asked for. Nothing about a key is printed or written.
//
//   GOVERNED_OWNER_KEY=<keyring entry> GOVERNED_AGENT_KEY=<keyring entry>
//   GOVERNED_BROADCASTER_KEY=<keyring entry> GOVERNED_RECOVERY_ADDRESS=<address>
//   ARBITRUM_SEPOLIA_RPC_URL=<endpoint>   (optional)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, getAddress, http, isAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { arbitrumSepolia } from 'viem/chains';
import { loadKey } from '../../../src/keys.js';
import type { Ctx, Party, RunRecord } from './flow.js';
import { AGENT_ROLE, HOLD_SECONDS } from './values.js';

const need = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`set ${name}`);
  return value;
};

/**
 * The name of a keyring entry, from an environment variable. A key pasted there by mistake is refused before
 * anything could print it or pass it on: a name is letters, digits, dots, dashes and underscores only, and
 * never holds 64 hex digits in a row, whatever surrounds them (quotes, spaces, a line break).
 */
export function keyringEntry(variable: string): string {
  const value = (process.env[variable] ?? '').trim();
  if (!value) throw new Error(`set ${variable} to the name of a keyring entry`);
  if (/[0-9a-fA-F]{64}/.test(value) || !/^[A-Za-z0-9._-]{1,128}$/.test(value)) throw new Error(`${variable} must be the name of a keyring entry, not a key`);
  return value;
}

/**
 * The endpoint of the real run: https and a host with a name. A local copy of the network reports the same
 * chain id, so the real keys must never reach one, however its address is spelled (127.0.0.1, 0, a plain
 * number, ::1, localhost). Rehearsals have their own keys and their own context.
 */
export function publicEndpoint(rpc: string): string {
  let url: URL;
  try {
    url = new URL(rpc);
  } catch {
    throw new Error('ARBITRUM_SEPOLIA_RPC_URL is not a URL');
  }
  const host = url.hostname;
  const named = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(host);
  if (url.protocol !== 'https:' || !named || /(^|\.)(localhost|local|internal|lan|home|test)$/i.test(host)) {
    throw new Error('the real run talks to a public https endpoint only, never a local node; use the rehearsal');
  }
  return rpc;
}

export const RECORD_FILE = fileURLToPath(new URL('../../deployments/arbitrum-sepolia.json', import.meta.url));

export async function liveContext(): Promise<Ctx> {
  const rpc = publicEndpoint(process.env.ARBITRUM_SEPOLIA_RPC_URL ?? 'https://sepolia-rollup.arbitrum.io/rpc');
  const chain = arbitrumSepolia;
  const transport = http(rpc);
  const publicClient = createPublicClient({ chain, transport });
  // Test network only: every script here refuses any other chain.
  if ((await publicClient.getChainId()) !== arbitrumSepolia.id) throw new Error('this endpoint is not Arbitrum Sepolia');

  const party = (keyringEntry: string): Party => {
    const account = privateKeyToAccount(`0x${loadKey(keyringEntry)}` as Hex);
    return { address: account.address, wallet: createWalletClient({ account, chain, transport }) };
  };
  const owner = party(keyringEntry('GOVERNED_OWNER_KEY'));
  const agent = party(keyringEntry('GOVERNED_AGENT_KEY'));
  const broadcaster = party(keyringEntry('GOVERNED_BROADCASTER_KEY'));
  const recoveryInput = need('GOVERNED_RECOVERY_ADDRESS');
  if (!isAddress(recoveryInput)) throw new Error('GOVERNED_RECOVERY_ADDRESS is not an address');
  const recovery = getAddress(recoveryInput);
  if (new Set([owner.address, agent.address, broadcaster.address, recovery]).size !== 4) throw new Error('the four wallets must differ');

  let record: RunRecord;
  if (existsSync(RECORD_FILE)) {
    record = JSON.parse(readFileSync(RECORD_FILE, 'utf8')) as RunRecord;
    if (record.owner !== owner.address || record.agent !== agent.address || record.broadcaster !== broadcaster.address || record.recovery !== recovery) {
      throw new Error('the record on disk belongs to other wallets');
    }
  } else {
    mkdirSync(fileURLToPath(new URL('../../deployments/', import.meta.url)), { recursive: true });
    record = {
      network: 'Arbitrum Sepolia',
      chainId: arbitrumSepolia.id,
      explorer: 'https://sepolia.arbiscan.io',
      holdSeconds: Number(HOLD_SECONDS),
      owner: owner.address,
      agent: agent.address,
      broadcaster: broadcaster.address,
      recovery,
      agentRole: AGENT_ROLE,
      steps: {},
    };
  }

  return {
    chain,
    publicClient,
    owner,
    agent,
    broadcaster,
    recovery,
    record,
    save: () => writeFileSync(RECORD_FILE, `${JSON.stringify(record, null, 2)}\n`),
    say: (line) => console.log(line),
  };
}
