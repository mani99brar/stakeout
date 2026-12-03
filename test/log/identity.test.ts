import { SigningKey } from 'ethers';
import { describe, expect, it } from 'vitest';
import {
  agentUaid,
  buildProfile,
  didKeyFromSecp256k1,
  hcs1Decode,
  hcs1Encode,
  profileMemo,
  profileTopicFromMemo,
  readIdentity,
  secp256k1FromDidKey,
  uaidForDid,
} from '../../src/log/identity.js';
import { Mirror } from '../../src/log/mirror.js';
import { FakeHedera } from './fake-hedera.js';
import { AGENT, STRANGER } from './helpers.js';

// The secp256k1 example from the did:key method specification: a published key pair, not a secret.
const SPEC_PRIVATE = '0x9085d2bef69286a6cbb51623c8fa258629945cd55ca705cc4e66700396894e0c';
const SPEC_DID = 'did:key:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme';
const PUBLIC_KEY = new SigningKey(SPEC_PRIVATE).compressedPublicKey.slice(2);
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

describe('the universal agent id', () => {
  it('derives the did:key the specification gives for its example key', () => {
    expect(didKeyFromSecp256k1(PUBLIC_KEY)).toBe(SPEC_DID);
    expect(didKeyFromSecp256k1(`0x${PUBLIC_KEY}`)).toBe(SPEC_DID);
    expect(secp256k1FromDidKey(SPEC_DID)).toBe(PUBLIC_KEY);
  });

  it('refuses anything that is not a compressed secp256k1 key', () => {
    expect(() => didKeyFromSecp256k1('00'.repeat(33))).toThrow();
    expect(() => didKeyFromSecp256k1('02'.repeat(32))).toThrow();
    expect(secp256k1FromDidKey('did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK')).toBeNull(); // an ed25519 key
    expect(secp256k1FromDidKey('did:web:example.org')).toBeNull();
  });

  it('wraps the DID with the routing parameters in the order the standard fixes', () => {
    expect(agentUaid('testnet', '0.0.123456', PUBLIC_KEY)).toBe(
      'uaid:did:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme;uid=0;registry=self;nativeId=hedera:testnet:0.0.123456',
    );
    expect(uaidForDid(SPEC_DID, { uid: 'bot', registry: 'self', proto: 'rest', nativeId: 'hedera:mainnet:0.0.9', domain: 'example.org' })).toBe(
      'uaid:did:zQ3shokFTS3brHcDQrn82RUDfCZESWL1ZdCEJwekUDPQiYBme;uid=bot;registry=self;proto=rest;nativeId=hedera:mainnet:0.0.9;domain=example.org',
    );
  });

  it('drops a DID’s own parameters and refuses parameters that would break the format', () => {
    expect(uaidForDid('did:key:zABC;service=x?y#z', { nativeId: 'hedera:testnet:0.0.1' })).toBe('uaid:did:zABC;uid=0;nativeId=hedera:testnet:0.0.1');
    expect(() => uaidForDid(SPEC_DID, { nativeId: 'a;b' })).toThrow();
    expect(() => uaidForDid('not a did', { nativeId: 'x' })).toThrow();
  });
});

describe('the profile', () => {
  const uaid = agentUaid('testnet', AGENT, PUBLIC_KEY);

  it('has every field HCS-11 requires of an AI agent', () => {
    const profile = buildProfile({ displayName: 'Stakeout', uaid, bio: 'A security agent.', model: 'claude' });
    expect(profile).toMatchObject({ version: '1.0', type: 1, display_name: 'Stakeout', uaid });
    expect(profile.aiAgent).toEqual({ type: 1, capabilities: [7, 9, 10, 13], model: 'claude' });
  });

  it('needs a name, a model and a UAID', () => {
    expect(() => buildProfile({ displayName: ' ', uaid, bio: '', model: 'claude' })).toThrow();
    expect(() => buildProfile({ displayName: 'Stakeout', uaid: 'did:key:z1', bio: '', model: 'claude' })).toThrow(/UAID/);
  });

  it('is pointed to by the account memo', () => {
    expect(profileMemo('0.0.8768762')).toBe('hcs-11:hcs://1/0.0.8768762');
    expect(profileTopicFromMemo('hcs-11:hcs://1/0.0.8768762')).toBe('0.0.8768762');
    expect(profileTopicFromMemo('hcs-11:ipfs://Qm')).toBeNull();
    expect(profileTopicFromMemo('')).toBeNull();
  });
});

describe('a file on a topic', () => {
  it('goes in as chunks that each fit one transaction and comes back identical', () => {
    const file = utf8(JSON.stringify({ text: Array.from({ length: 400 }, (_v, i) => `line ${i * 7919}`) }));
    const { memo, messages } = hcs1Encode(file, 'application/json');
    expect(memo).toMatch(/^[0-9a-f]{64}:zstd:base64$/);
    expect(messages.length).toBeGreaterThan(1);
    expect(messages.every((m) => utf8(m).length <= 1024)).toBe(true);
    expect(JSON.parse(messages[0]!).c).toMatch(/^data:application\/json;base64,/);
    const shuffled = [...messages].reverse(); // the order of arrival does not matter
    const { file: back, mimeType } = hcs1Decode(memo, shuffled);
    expect(Buffer.from(file).equals(back)).toBe(true);
    expect(mimeType).toBe('application/json');
  });

  it('is refused when it does not match the hash in the memo', () => {
    const { memo, messages } = hcs1Encode(utf8('{"a":1}'), 'application/json');
    const other = hcs1Encode(utf8('{"a":2}'), 'application/json');
    expect(() => hcs1Decode(memo, other.messages)).toThrow(/does not match the hash/);
    expect(() => hcs1Decode('not-a-memo', messages)).toThrow(/memo/);
    expect(() => hcs1Decode(memo, [])).toThrow(/data URL/);
  });

  it('reports a missing chunk and ignores messages that are not chunks', () => {
    const file = utf8('x'.repeat(10) + Array.from({ length: 600 }, (_v, i) => i * 104729).join(','));
    const { memo, messages } = hcs1Encode(file, 'text/plain');
    expect(messages.length).toBeGreaterThan(2);
    expect(() => hcs1Decode(memo, [messages[0]!, messages[2]!])).toThrow(/chunk 1 is missing/);
    expect(hcs1Decode(memo, ['hello', '{"o":"x"}', ...messages]).file.equals(Buffer.from(file))).toBe(true);
  });
});

describe('reading an identity back from public records', () => {
  const TOPIC = '0.0.700';

  function publish(overrides: { adminKey?: string; submitHolder?: string; uaidAccount?: string; uaidKey?: string } = {}) {
    const hedera = new FakeHedera();
    hedera.accounts.set(AGENT, { memo: profileMemo(TOPIC), key: PUBLIC_KEY });
    hedera.accounts.set(STRANGER, { memo: '', key: '03' + 'ab'.repeat(32) });
    const profile = buildProfile({
      displayName: 'Stakeout',
      uaid: agentUaid('testnet', overrides.uaidAccount ?? AGENT, overrides.uaidKey ?? PUBLIC_KEY),
      bio: 'A security agent.',
      model: 'claude',
    });
    const { memo, messages } = hcs1Encode(utf8(JSON.stringify(profile)), 'application/json');
    hedera.createTopic(TOPIC, overrides.submitHolder ?? AGENT, { memo, ...(overrides.adminKey ? { adminKey: overrides.adminKey } : {}) });
    for (const message of messages) hedera.submit(overrides.submitHolder ?? AGENT, TOPIC, utf8(message));
    return { hedera, mirror: new Mirror('https://mirror.test', { fetch: hedera.fetch, retryDelayMs: 1 }), profile };
  }

  it('follows memo, topic, profile and key, and passes when every link holds', async () => {
    const { mirror, profile } = publish();
    const identity = await readIdentity(mirror, 'testnet', AGENT);
    expect(identity.ok).toBe(true);
    expect(identity.topicId).toBe(TOPIC);
    expect(identity.profile).toEqual(profile);
    expect(identity.checks).toHaveLength(6);
  });

  it('fails when the UAID carries someone else’s key', async () => {
    const other = new SigningKey('0x' + '11'.repeat(32)).compressedPublicKey.slice(2);
    const identity = await readIdentity(publish({ uaidKey: other }).mirror, 'testnet', AGENT);
    expect(identity.ok).toBe(false);
    expect(identity.checks.find((c) => c.name.includes('account key'))?.ok).toBe(false);
  });

  it('fails when the UAID names another account, or the topic can still be changed', async () => {
    expect((await readIdentity(publish({ uaidAccount: '0.0.9' }).mirror, 'testnet', AGENT)).ok).toBe(false);
    expect((await readIdentity(publish({ adminKey: PUBLIC_KEY }).mirror, 'testnet', AGENT)).ok).toBe(false);
  });

  it('does not accept a profile written by another account', async () => {
    const { mirror } = publish({ submitHolder: STRANGER });
    await expect(readIdentity(mirror, 'testnet', AGENT)).rejects.toThrow(/data URL/);
  });

  it('says so when the account has no profile pointer', async () => {
    const { hedera, mirror } = publish();
    hedera.accounts.set(AGENT, { memo: '', key: PUBLIC_KEY });
    await expect(readIdentity(mirror, 'testnet', AGENT)).rejects.toThrow(/no HCS-11 profile pointer/);
  });
});
