// The agent's on-chain identity, by three Hedera community standards used together:
//
//   HCS-11  the account's memo points to a profile:  hcs-11:hcs://1/<topic id>
//   HCS-1   the profile is a small JSON file stored on that topic (compressed, base64, hash in the memo)
//   HCS-14  the profile names the agent by a universal agent id (UAID) that wraps a DID
//
// The DID is a did:key made from the account's own public key, so it costs nothing, needs no
// registry, and anyone can check it against the key the network holds for the account. The whole
// identity is three native transactions (create a topic, one message, one account update) and works
// the same on testnet and mainnet. An ERC-8004 registration was the alternative; its registry is
// deployed on Hedera testnet but not on Hedera mainnet, and one registration costs more gas than
// all three of these together (the identity script prints both figures).
import { zstdCompressSync, zstdDecompressSync, constants as zlib } from 'node:zlib';
import { decodeBase58, encodeBase58, getBytes, toBeArray } from 'ethers';
import type { Network } from '../config.js';
import { sha256Hex } from './codec.js';
import type { Mirror } from './mirror.js';

// ---------- HCS-14: the universal agent id ----------

/** did:key for a compressed secp256k1 public key (33 bytes, hex). Multicodec 0xe7, base58btc. */
export function didKeyFromSecp256k1(compressedPublicKeyHex: string): string {
  const key = getBytes(compressedPublicKeyHex.startsWith('0x') ? compressedPublicKeyHex : `0x${compressedPublicKeyHex}`);
  if (key.length !== 33 || (key[0] !== 0x02 && key[0] !== 0x03)) throw new Error('expected a compressed secp256k1 public key (33 bytes)');
  return `did:key:z${encodeBase58(new Uint8Array([0xe7, 0x01, ...key]))}`;
}

/** The public key inside a secp256k1 did:key, as hex, or null when the text is not one. */
export function secp256k1FromDidKey(did: string): string | null {
  const m = /^did:key:z([1-9A-HJ-NP-Za-km-z]+)$/.exec(did);
  if (!m) return null;
  const bytes = toBeArray(decodeBase58(m[1]!));
  if (bytes.length !== 35 || bytes[0] !== 0xe7 || bytes[1] !== 0x01) return null;
  return Buffer.from(bytes.slice(2)).toString('hex');
}

/**
 * A UAID that targets an existing DID: uaid:did:<the DID's own identifier>;uid=..;registry=..;nativeId=..
 * The parameter order is fixed by the standard. `nativeId` is the account in CAIP-10 form.
 */
export function uaidForDid(did: string, params: { uid?: string; registry?: string; proto?: string; nativeId: string; domain?: string }): string {
  const m = /^did:[a-z0-9]+:([^;?#]+)/.exec(did);
  if (!m) throw new Error(`not a DID: ${did}`);
  const parts = [`uid=${params.uid ?? '0'}`];
  if (params.registry) parts.push(`registry=${params.registry}`);
  if (params.proto) parts.push(`proto=${params.proto}`);
  parts.push(`nativeId=${params.nativeId}`);
  if (params.domain) parts.push(`domain=${params.domain}`);
  for (const part of parts) if (/[;\s]/.test(part.slice(part.indexOf('=') + 1))) throw new Error(`a UAID parameter may not contain ";" or spaces: ${part}`);
  return `uaid:did:${m[1]};${parts.join(';')}`;
}

export const nativeIdFor = (network: Network, accountId: string): string => `hedera:${network}:${accountId}`;

/** The agent's UAID, derived from nothing but its account id and its public key. */
export function agentUaid(network: Network, accountId: string, compressedPublicKeyHex: string): string {
  return uaidForDid(didKeyFromSecp256k1(compressedPublicKeyHex), { uid: '0', registry: 'self', nativeId: nativeIdFor(network, accountId) });
}

// ---------- HCS-11: the profile ----------

/** HCS-11 capability numbers this agent claims. */
export const CAPABILITIES = { knowledgeRetrieval: 7, marketIntelligence: 9, transactionAnalytics: 10, securityMonitoring: 13 } as const;

export interface AgentProfile {
  version: '1.0';
  type: 1; // an AI agent
  display_name: string;
  uaid: string;
  alias?: string;
  bio?: string;
  aiAgent: { type: 0 | 1; capabilities: number[]; model: string; creator?: string }; // type 1 = acts by itself
  properties?: Record<string, unknown>;
}

export function buildProfile(input: {
  displayName: string;
  uaid: string;
  bio: string;
  model: string;
  creator?: string;
  properties?: Record<string, unknown>;
}): AgentProfile {
  if (!input.displayName.trim() || !input.model.trim()) throw new Error('a profile needs a display name and a model');
  if (!input.uaid.startsWith('uaid:did:') && !input.uaid.startsWith('uaid:aid:')) throw new Error('a profile needs an HCS-14 UAID');
  return {
    version: '1.0',
    type: 1,
    display_name: input.displayName,
    uaid: input.uaid,
    bio: input.bio,
    aiAgent: {
      type: 1,
      capabilities: Object.values(CAPABILITIES).sort((a, b) => a - b),
      model: input.model,
      ...(input.creator ? { creator: input.creator } : {}),
    },
    ...(input.properties ? { properties: input.properties } : {}),
  };
}

export const PROFILE_MEMO_PREFIX = 'hcs-11:';
export const profileMemo = (topicId: string): string => `${PROFILE_MEMO_PREFIX}hcs://1/${topicId}`;

/** The topic an account memo points to, or null when the memo is not an HCS-11 pointer to an HCS-1 file. */
export function profileTopicFromMemo(memo: string): string | null {
  return /^hcs-11:hcs:\/\/1\/(\d+\.\d+\.\d+)$/.exec(memo)?.[1] ?? null;
}

// ---------- HCS-1: a file on a topic ----------

const HCS1_CONTENT_CHARS = 990; // keeps {"o":n,"c":"..."} within one 1024-byte transaction

/**
 * Prepares a file for an HCS-1 topic: the topic memo "<sha-256 of the file>:zstd:base64", and the
 * messages {"o": index, "c": piece}, where the pieces join into a data URL of the compressed file.
 */
export function hcs1Encode(file: Uint8Array, mimeType: string): { memo: string; messages: string[] } {
  const compressed = zstdCompressSync(file, { params: { [zlib.ZSTD_c_compressionLevel]: 10 } });
  const content = `data:${mimeType};base64,${compressed.toString('base64')}`;
  const messages: string[] = [];
  for (let offset = 0, index = 0; offset < content.length; offset += HCS1_CONTENT_CHARS, index++) {
    messages.push(JSON.stringify({ o: index, c: content.slice(offset, offset + HCS1_CONTENT_CHARS) }));
  }
  return { memo: `${sha256Hex(file)}:zstd:base64`, messages };
}

/** Rebuilds an HCS-1 file from its topic memo and messages, and checks it against the hash in the memo. */
export function hcs1Decode(memo: string, messages: readonly string[]): { file: Buffer; mimeType: string } {
  const m = /^([0-9a-f]{64}):zstd:base64$/.exec(memo);
  if (!m) throw new Error(`not an HCS-1 topic memo this reader supports: ${memo}`);
  const pieces = new Map<number, string>();
  for (const message of messages) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      continue; // anything that is not a chunk is not part of the file
    }
    const { o, c } = (parsed ?? {}) as { o?: unknown; c?: unknown };
    if (typeof o === 'number' && Number.isSafeInteger(o) && o >= 0 && typeof c === 'string' && !pieces.has(o)) pieces.set(o, c);
  }
  let content = '';
  for (let index = 0; index < pieces.size; index++) {
    const piece = pieces.get(index);
    if (piece === undefined) throw new Error(`HCS-1 chunk ${index} is missing`);
    content += piece;
  }
  const head = /^data:([^;,]+);base64,/.exec(content);
  if (!head) throw new Error('the HCS-1 file does not start with a data URL prefix');
  const file = zstdDecompressSync(Buffer.from(content.slice(head[0].length), 'base64'));
  if (sha256Hex(file) !== m[1]) throw new Error('the HCS-1 file does not match the hash in its topic memo');
  return { file, mimeType: head[1]! };
}

// ---------- reading an identity back, from public records only ----------

export interface IdentityCheck {
  accountId: string;
  memo: string;
  topicId: string;
  profile: AgentProfile;
  checks: { name: string; ok: boolean; detail: string }[];
  ok: boolean;
}

/**
 * Follows the trail anyone can follow: account memo -> profile topic -> profile -> UAID -> public
 * key, and checks each link. The last check ties the identity to the account: the key inside the
 * UAID must be the key the network holds for that account.
 */
export async function readIdentity(mirror: Mirror, network: Network, accountId: string): Promise<IdentityCheck> {
  const account = (await mirror.get(`/api/v1/accounts/${accountId}`)) as { memo?: string; key?: { _type?: string; key?: string } };
  const memo = account.memo ?? '';
  const topicId = profileTopicFromMemo(memo);
  if (!topicId) throw new Error(`account ${accountId} has no HCS-11 profile pointer in its memo (memo: "${memo}")`);
  const topic = (await mirror.get(`/api/v1/topics/${topicId}`)) as { memo?: string; admin_key?: unknown; submit_key?: { key?: string } | null };
  const rows = await mirror.topicRows(topicId);
  const accountKey = account.key?.key ?? '';
  // Only what the account itself wrote counts as the file, whatever the topic's submit key allows.
  const own = rows.filter((row) => row.payer_account_id === accountId);
  const { file } = hcs1Decode(topic.memo ?? '', own.map((row) => Buffer.from(row.message, 'base64').toString('utf8')));
  const profile = JSON.parse(file.toString('utf8')) as AgentProfile;

  const uaid = typeof profile.uaid === 'string' ? profile.uaid : '';
  const did = /^uaid:did:([^;]+);/.exec(uaid);
  const keyInUaid = did ? secp256k1FromDidKey(`did:key:${did[1]}`) : null;
  const checks = [
    { name: 'the topic cannot be deleted or changed', ok: topic.admin_key === null || topic.admin_key === undefined, detail: 'no admin key' },
    { name: 'only the account can write the profile', ok: topic.submit_key?.key === accountKey && accountKey !== '', detail: 'the submit key is the account key' },
    { name: 'the file matches the hash in the topic memo', ok: true, detail: topic.memo ?? '' },
    { name: 'the profile is an HCS-11 AI agent profile', ok: profile.type === 1 && typeof profile.display_name === 'string' && typeof profile.version === 'string', detail: `${profile.display_name} v${profile.version}` },
    { name: 'the UAID names this account', ok: uaid.split(';').includes(`nativeId=${nativeIdFor(network, accountId)}`), detail: uaid },
    { name: 'the key in the UAID is the account key', ok: keyInUaid !== null && keyInUaid === accountKey.toLowerCase(), detail: keyInUaid ?? 'no did:key in the UAID' },
  ];
  return { accountId, memo, topicId, profile, checks, ok: checks.every((c) => c.ok) };
}
