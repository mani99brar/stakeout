// Shared by deploy.ts and wash.ts. Testnet only. A key is read at run time from the environment, or from the
// OS keyring through the repository's own reader, and is held in memory only: never printed, logged or written.
// The trader keys are derived from the deployer's key, so no trader key is ever stored anywhere.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccountId, Client, PrivateKey } from '@hiero-ledger/sdk';
import { JsonRpcProvider, Wallet, keccak256, toUtf8Bytes, concat, getBytes } from 'ethers';
import { NETWORKS } from '../../src/config.js';
import type { Signer } from '../../src/hedera.js';
import { loadKey } from '../../src/keys.js';

export const cfg = NETWORKS.testnet;
export const HERE = dirname(fileURLToPath(import.meta.url));
export const DEPLOYMENTS = join(HERE, 'deployments.json');
export const ANSWER_KEY_DIR = join(HERE, 'answer-key');
export const HBAR = 100_000_000n;

/** Accounts this simulation must never sign for or send from: the agent's and the owner's. */
export const FORBIDDEN = new Set(['0.0.11726336', '0.0.11718525']);

export const txLink = (txId: string): string => `${cfg.hashscan}/transaction/${txId}`;
export const tokenLink = (id: string): string => `${cfg.hashscan}/token/${id}`;
export const contractLink = (id: string): string => `${cfg.hashscan}/contract/${id}`;
export const accountLink = (id: string): string => `${cfg.hashscan}/account/${id}`;
export const venueId = (pool: string): string => `hedera:saucerswap-v2:${pool}`;

export function testnetOnly(): void {
  const net = process.env.STAKEOUT_NETWORK ?? 'testnet';
  if (net !== 'testnet') throw new Error(`this simulation runs on testnet only; STAKEOUT_NETWORK is ${net}`);
}

/**
 * The deployer's key: WASH_DEPLOYER_KEY in the environment (32-byte ECDSA hex), or else the keyring entry named by
 * WASH_DEPLOYER_KEYRING (default "wash-deployer-private-key").
 */
export function deployerKeyHex(): string {
  const env = process.env.WASH_DEPLOYER_KEY?.trim();
  if (env) {
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(env)) throw new Error('WASH_DEPLOYER_KEY is not a 32-byte hex ECDSA key');
    return env.replace(/^0x/, '');
  }
  return loadKey(process.env.WASH_DEPLOYER_KEYRING ?? 'wash-deployer-private-key');
}

/** Trader n's key, derived from the deployer's: the same on every machine that holds the deployer's key. */
export function traderKeyHex(deployerHex: string, n: number): string {
  return keccak256(concat([getBytes(`0x${deployerHex}`), toUtf8Bytes(`stakeout wash-volume trader ${n}`)])).slice(2);
}

export function evmAddressOf(hex: string): string {
  return new Wallet(hex).address;
}

/** Looks the account up by its EVM address; undefined while it does not exist yet. */
export async function accountIdOf(evm: string): Promise<string | undefined> {
  const res = await fetch(`${cfg.mirror}/api/v1/accounts/${evm}`);
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`mirror node answered ${res.status} for ${evm}`);
  return ((await res.json()) as { account?: string }).account;
}

/** A signer for a key whose account exists. Refuses the agent's and the owner's accounts. */
export async function signerFor(hex: string): Promise<Signer> {
  const provider = new JsonRpcProvider(cfg.jsonRpc[0], cfg.chainId, { staticNetwork: true });
  const evm = new Wallet(hex, provider);
  const accountId = await accountIdOf(evm.address);
  if (!accountId) throw new Error(`no testnet account has the key for ${evm.address} yet`);
  if (FORBIDDEN.has(accountId)) throw new Error(`refusing to use ${accountId}: it is the agent's or the owner's account`);
  const native = Client.forTestnet();
  native.setOperator(AccountId.fromString(accountId), PrivateKey.fromStringECDSA(hex));
  return { network: 'testnet', accountId, evmAddress: evm.address, native, evm };
}

export interface Deployments {
  note: string;
  network: 'testnet';
  createdAt: string;
  deployer: { account: string; link: string };
  tokens: Record<string, { id: string; symbol: string; name: string; decimals: number; link: string; createTx: string }>;
  pools: Record<string, { venue: string; contract: string; tokens: [string, string]; feePips: number; link: string; createTx: string; liquidity?: { provider: string; positionSerial?: number; txs: string[] } }>;
  liquidityProviders: string[];
  traders: { role: 'wash' | 'ordinary'; n: number; account: string; evm: string; link: string; fundTxs: string[] }[];
  saucerApiListed?: Record<string, boolean>;
}

export function readDeployments(): Deployments | undefined {
  return existsSync(DEPLOYMENTS) ? (JSON.parse(readFileSync(DEPLOYMENTS, 'utf8')) as Deployments) : undefined;
}

export function writeDeployments(d: Deployments): void {
  writeFileSync(DEPLOYMENTS, JSON.stringify(d, null, 2) + '\n');
}

/** Reads `--name value` and `--flag` arguments; refuses any it does not know, before anything is read or sent. */
export function parseArgs(known: Record<string, 'value' | 'flag'>): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const name = a.replace(/^--/, '');
    if (!a.startsWith('--') || !(name in known)) throw new Error(`unknown argument ${a}. Nothing was read or sent.`);
    out[name] = known[name] === 'flag' ? true : (args[++i] ?? '');
  }
  return out;
}

/** Parses "90s", "5m", "2h" into milliseconds. */
export function duration(text: string): number {
  const m = /^(\d+(?:\.\d+)?)(s|m|h)$/.exec(text);
  if (!m) throw new Error(`not a duration: ${text} (use e.g. 60s, 5m, 2h)`);
  return Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[m[2] as 's' | 'm' | 'h'];
}

/** A new token's smallest units for one HBAR at `perHbar` tokens per HBAR; every token here has 6 decimals. */
export const tokenUnitsPerHbar = (perHbar: number): bigint => BigInt(Math.round(perHbar * 1e6));

/** sqrt(token1/token0 in smallest units) x 2^96, with token0 WHBAR (8 decimals) and token1 the new token. */
export function sqrtPriceX96(perHbar: number): bigint {
  const x = (tokenUnitsPerHbar(perHbar) << 192n) / HBAR;
  let r = x;
  let y = (r + 1n) / 2n;
  while (y < r) [r, y] = [y, (y + x / y) / 2n];
  return r;
}
