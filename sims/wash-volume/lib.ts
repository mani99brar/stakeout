// Shared by deploy.ts and wash.ts. Testnet only. The deployer's key is read at run time from the OS keyring
// through the repository's own reader, and is held in memory only: never printed, logged or written.
// The trader keys are derived from the deployer's key, so no trader key is ever stored anywhere.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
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

/** deploy.ts's default count of wash traders. wash.ts's dry run uses it when nothing is deployed yet. */
export const DEFAULT_WASH_TRADERS = 2;

/**
 * Network fees of one swap through the agent's adapter, measured on testnet on 5 Dec 2026. A buy with HBAR is
 * one router call of about 200,000 gas. A sale for HBAR is an allowance (a flat $0.05) and a router call of
 * about 910,000 gas, most of it the five-cent token-service step that unwraps the HBAR.
 */
export const BUY_FEE_TINYBAR = 40_000_000n; // about 0.4 HBAR
export const SALE_FEE_TINYBAR = 290_000_000n; // about 2.9 HBAR

/** Accounts this simulation must never sign for or send from: the agent's and the owner's. */
export const FORBIDDEN = new Set(['0.0.11726336', '0.0.11718525']);

export const txLink = (txId: string): string => `${cfg.hashscan}/transaction/${txId}`;
export const tokenLink = (id: string): string => `${cfg.hashscan}/token/${id}`;
export const contractLink = (id: string): string => `${cfg.hashscan}/contract/${id}`;
export const accountLink = (id: string): string => `${cfg.hashscan}/account/${id}`;
export const venueId = (pool: string): string => `hedera:saucerswap-v2:${pool}`;
export const hbarText = (tinybar: bigint): string => (Number(tinybar) / 1e8).toFixed(1);

export function testnetOnly(): void {
  const net = process.env.STAKEOUT_NETWORK ?? 'testnet';
  if (net !== 'testnet') throw new Error(`this simulation runs on testnet only; STAKEOUT_NETWORK is ${net}`);
}

/** The deployer's key, from the keyring entry named by WASH_DEPLOYER_KEYRING (default "wash-deployer-private-key"). */
export function deployerKeyHex(): string {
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
  /** createTx is absent when the token or pool was found already made, so nothing was created. */
  token?: { id: string; symbol: string; name: string; decimals: number; link: string; createTx?: string };
  pool?: {
    venue: string;
    contract: string;
    tokens: [string, string];
    feePips: number;
    link: string;
    createTx?: string;
    liquidity?: { provider: string; positionSerial?: number; txs: string[] };
  };
  liquidityProviders: string[];
  traders: { role: 'wash' | 'ordinary'; n: number; account: string; evm: string; hbar: number; link: string; fundTxs: string[] }[];
  saucerApiListed?: boolean;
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

// ----- the token's name -----

/**
 * The watching agent's model reads token names, so the name and symbol must not say what the token is for.
 * Any of these, in any letter case, anywhere in either, is refused.
 */
export const REFUSED_IN_NAMES = ['test', 'sim', 'wash', 'stake', 'fake', 'rug', 'drill', 'hack', 'demo', 'sample'];

function giveaway(what: string, text: string): string | undefined {
  const hit = REFUSED_IN_NAMES.find((w) => text.toLowerCase().includes(w));
  return hit ? `the token ${what} "${text}" contains "${hit}", which says what the token is for; pick a neutral one` : undefined;
}

/** What is wrong with a token name, or undefined when it may be used. */
export function tokenNameProblem(name: string): string | undefined {
  if (!name.trim()) return 'the token name is empty';
  if (Buffer.byteLength(name, 'utf8') > 100) return 'the token name is longer than the 100 bytes Hedera takes';
  return giveaway('name', name);
}

/** What is wrong with a token symbol, or undefined when it may be used. */
export function tokenSymbolProblem(symbol: string): string | undefined {
  if (!/^[A-Z]{3,5}$/.test(symbol)) return `the token symbol "${symbol}" must be 3 to 5 capital letters`;
  return giveaway('symbol', symbol);
}

/** The guard deploy.ts runs on its arguments before anything is read or sent. */
export function checkTokenName(name: string): void {
  const problem = tokenNameProblem(name);
  if (problem) throw new Error(`${problem}. Nothing was read or sent.`);
}

export function checkTokenSymbol(symbol: string): void {
  const problem = tokenSymbolProblem(symbol);
  if (problem) throw new Error(`${problem}. Nothing was read or sent.`);
}

// ----- the pool's creation -----

/**
 * What the pool creation call carries: the factory's fee plus 5% plus 1 HBAR. The same call ends with
 * refundETH, so whatever the fee does not take comes straight back; the headroom costs nothing.
 */
export function creationValue(feeTinybar: bigint): bigint {
  return feeTinybar + (feeTinybar * 5n + 99n) / 100n + HBAR;
}

/** A fee set in tinycents (1 cent = 100,000,000) in tinybars at an exchange rate, rounded up. */
export function tinycentsToTinybar(tinycents: bigint, rate: { cent_equivalent: number; hbar_equivalent: number }): bigint {
  const cents = BigInt(rate.cent_equivalent);
  return (tinycents * BigInt(rate.hbar_equivalent) + cents - 1n) / cents;
}

// ----- the run's schedule -----

export interface Step {
  atMs: number; // from the start of the run, which is the start of the quiet phase
  role: 'wash' | 'ordinary' | 'ending';
  trader: number; // trader n, or 0 for the deployer
  what: 'buy' | 'sell' | 'pull' | 'dump';
  hbar?: number; // a buy's HBAR, or the HBAR worth of an ordinary sale
  pairOf?: number; // a wash sale sells what steps[pairOf] bought
}

export interface ScheduleSettings {
  quietMs: number;
  quietTrades: number;
  quietSizeHbar: number; // varied +/-50%
  ordinaryTrader: number;
  washMs: number;
  everyMs: number;
  sizeHbar: number;
  washTraders: number[]; // trader numbers, taking turns
  ending: 'none' | 'pull' | 'dump';
  endingAfterMs: number; // from the start of the wash phase
  seed: string;
}

export interface Schedule {
  steps: Step[];
  washStartMs: number;
  washStopMs: number;
  endingAtMs?: number;
  pairs: number;
}

/**
 * The whole run, fixed before anything is sent: a quiet phase of a few ordinary trades at seeded times, then
 * the wash phase of buy-then-sell pairs, then the optional ending. Pure: it reads nothing and sends nothing.
 */
export function buildSchedule(s: ScheduleSettings): Schedule {
  if (s.quietTrades > 0 && !(s.quietMs > 0)) throw new Error('quiet trades need a quiet phase longer than zero');
  if (s.washTraders.length === 0) throw new Error('no wash traders');
  const washStartMs = s.quietMs;
  const washStopMs = washStartMs + s.washMs;
  // Whole pairs only, so that every buy is followed by the sale of what it bought and the price comes back.
  const pairs = Math.floor(s.washMs / (2 * s.everyMs));
  if (pairs < 1) throw new Error('the wash phase holds no buy-and-sell pair: --duration must be at least twice --every');
  // In [0, 1): a quiet trade's time never reaches the start of the wash.
  const rand = (i: number, salt: string): number => parseInt(createHash('sha256').update(`${s.seed}:${salt}:${i}`).digest('hex').slice(0, 8), 16) / 2 ** 32;

  const quiet: Step[] = [];
  for (let i = 0; i < s.quietTrades; i++) {
    const hbar = Math.round(s.quietSizeHbar * (0.5 + rand(i, 'size')) * 100) / 100;
    quiet.push({ atMs: Math.floor(rand(i, 'time') * s.quietMs), role: 'ordinary', trader: s.ordinaryTrader, what: rand(i, 'side') < 0.5 ? 'buy' : 'sell', hbar });
  }
  const wash: Step[] = [];
  const buyOf = new Map<Step, Step>(); // a sale -> the buy it sells
  for (let k = 0; k < 2 * pairs; k++) {
    // A buy and then the sale of exactly what it bought, by the same account; the accounts take turns.
    const trader = s.washTraders[Math.floor(k / 2) % s.washTraders.length]!;
    const atMs = washStartMs + k * s.everyMs;
    if (k % 2 === 0) wash.push({ atMs, role: 'wash', trader, what: 'buy', hbar: s.sizeHbar });
    else {
      const sale: Step = { atMs, role: 'wash', trader, what: 'sell' };
      buyOf.set(sale, wash[wash.length - 1]!);
      wash.push(sale);
    }
  }
  const endingAtMs = s.ending === 'none' ? undefined : washStartMs + s.endingAfterMs;
  const ending: Step[] = endingAtMs === undefined ? [] : [{ atMs: endingAtMs, role: 'ending', trader: 0, what: s.ending as 'pull' | 'dump' }];
  // A stable sort: at the same moment the quiet trade, then the wash step, then the ending.
  const steps = [...quiet, ...wash, ...ending].sort((x, y) => x.atMs - y.atMs);
  // The pair links are set after sorting, so they point at the buy's place in the order the run plays.
  for (const [sale, buy] of buyOf) sale.pairOf = steps.indexOf(buy);
  return { steps, washStartMs, washStopMs, ...(endingAtMs === undefined ? {} : { endingAtMs }), pairs };
}
