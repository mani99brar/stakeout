import { describe, expect, it } from 'vitest';
import { decodeMirrorKey, describeKey, sameKey, signersNeeded } from '../../src/watch/hedera-key.js';
import { contractKeyOf, KEYS } from './fake.js';

describe('decodeMirrorKey', () => {
  it('reads a contract key', () => {
    expect(decodeMirrorKey(KEYS.safeContract)).toEqual({ kind: 'contract', id: '0.0.9938995', delegatable: false });
    expect(decodeMirrorKey(KEYS.poolSelf)).toEqual({ kind: 'contract', id: '0.0.3964804', delegatable: false });
    expect(decodeMirrorKey(KEYS.whbarContract)).toEqual({ kind: 'contract', id: '0.0.1456985', delegatable: false });
    expect(contractKeyOf('0.0.9938995')).toEqual(KEYS.safeContract); // the test encoder agrees with a real record
  });

  it('reads threshold keys with their counts', () => {
    const usdc = decodeMirrorKey(KEYS.twoOfFour);
    expect(usdc.kind).toBe('threshold');
    if (usdc.kind !== 'threshold') throw new Error('unreachable');
    expect(usdc.threshold).toBe(2);
    expect(usdc.keys).toHaveLength(4);
    expect(usdc.keys[0]).toEqual({ kind: 'ed25519', hex: '24699ed6c6ac0abfeefd95e88fe2b732a37caf3f59f56320032b858c0846269e' });
    expect(describeKey(usdc)).toBe('2-of-4 keys');
    expect(describeKey(decodeMirrorKey(KEYS.threeOfFive))).toBe('3-of-5 keys');
    expect(signersNeeded(decodeMirrorKey(KEYS.threeOfFive))).toBe(3);
  });

  it('reads simple keys and the absence of a key', () => {
    expect(decodeMirrorKey(KEYS.single)).toEqual({ kind: 'ed25519', hex: KEYS.single.key });
    expect(decodeMirrorKey(null)).toEqual({ kind: 'none' });
    expect(signersNeeded({ kind: 'none' })).toBe(0);
  });

  it('never throws on bytes it cannot read', () => {
    expect(decodeMirrorKey({ _type: 'ProtobufEncoded', key: 'ffff' }).kind).toBe('unknown');
    expect(decodeMirrorKey({ _type: 'ProtobufEncoded', key: '0a05' }).kind).toBe('unknown');
    expect(decodeMirrorKey({ _type: 'Mystery', key: '00' }).kind).toBe('unknown');
  });

  it('tells a changed key from the same key', () => {
    expect(sameKey(decodeMirrorKey(KEYS.twoOfFour), decodeMirrorKey(KEYS.twoOfFour))).toBe(true);
    expect(sameKey(decodeMirrorKey(KEYS.twoOfFour), decodeMirrorKey(KEYS.threeOfFive))).toBe(false);
  });

  it('counts signers through nested keys', () => {
    const threeOfFive = decodeMirrorKey(KEYS.threeOfFive);
    const single = decodeMirrorKey(KEYS.single);
    // A 1-of-1 wrapped around a 3-of-5 still needs three signers; replacing it with one key is weaker.
    expect(signersNeeded({ kind: 'threshold', threshold: 1, keys: [threeOfFive] })).toBe(3);
    expect(signersNeeded({ kind: 'list', keys: [threeOfFive] })).toBe(3);
    expect(signersNeeded({ kind: 'list', keys: [threeOfFive, single] })).toBe(4);
    // 1-of-2 where one side is a single key: the single key is the cheapest way in.
    expect(signersNeeded({ kind: 'threshold', threshold: 1, keys: [threeOfFive, single] })).toBe(1);
    expect(signersNeeded(single)).toBe(1);
  });
});
