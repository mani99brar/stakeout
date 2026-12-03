// Reads who holds a token's keys from what the mirror node returns.
//
// The mirror node gives each key as { _type, key }. A single key comes as ED25519 or
// ECDSA_SECP256K1 with the public key in hex. Anything else (a contract, a list of keys, or
// "m of n" keys) comes as ProtobufEncoded: the hex of a Hedera `Key` message, decoded here.
import { asString, field } from './http.js';

export type KeyHolder =
  | { held: false; by: 'nobody' }
  | { held: true; kind: 'single-key'; by: string; algorithm: string; publicKey: string }
  | { held: true; kind: 'contract'; by: string; contract: string }
  | { held: true; kind: 'threshold'; by: string; needed: number; of: number }
  | { held: true; kind: 'key-list'; by: string; of: number }
  | { held: true; kind: 'unknown'; by: string; raw: string };

const NOBODY: KeyHolder = { held: false, by: 'nobody' };

/** Describes one key field of a mirror-node token (freeze_key, wipe_key, supply_key ...). */
export function describeKey(key: unknown): KeyHolder {
  // The mirror node writes a key that was never set as an explicit null. A field that is not
  // there at all means the record is incomplete, which is not the same as nobody holding the key.
  if (key === null) return NOBODY;
  if (key === undefined) return { held: true, kind: 'unknown', by: 'a key the record did not show', raw: '' };
  const type = asString(field(key, '_type'));
  const hex = asString(field(key, 'key'));
  if (!type || !hex || !/^([0-9a-fA-F]{2})*$/.test(hex)) return { held: true, kind: 'unknown', by: 'a key that could not be read', raw: JSON.stringify(key) };
  if (type === 'ED25519' || type === 'ECDSA_SECP256K1') {
    return { held: true, kind: 'single-key', by: `one ${type} key`, algorithm: type, publicKey: hex };
  }
  try {
    return describeProto(Buffer.from(hex, 'hex')) ?? { held: true, kind: 'unknown', by: 'a key that could not be read', raw: hex };
  } catch {
    return { held: true, kind: 'unknown', by: 'a key that could not be read', raw: hex };
  }
}

// ---------- a minimal protobuf reader for the Hedera `Key` message ----------
// Key:          1 contractID, 2 ed25519, 5 thresholdKey, 6 keyList, 7 ECDSA_secp256k1, 8 delegatable_contract_id
// ContractID:   1 shard, 2 realm, then either 3 num or 4 evm_address (20 bytes)
// ThresholdKey: 1 threshold, 2 keys (a KeyList)
// KeyList:      1 keys (repeated Key)

interface Field {
  number: number;
  varint?: bigint;
  bytes?: Buffer;
}

function readFields(buf: Buffer): Field[] {
  const out: Field[] = [];
  let pos = 0;
  const varint = (): bigint => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (pos >= buf.length || shift > 63n) throw new Error('bad varint');
      const byte = buf[pos++]!;
      value |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return value;
    }
  };
  while (pos < buf.length) {
    const tag = varint();
    const number = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) {
      out.push({ number, varint: varint() });
    } else if (wire === 2) {
      const length = Number(varint());
      if (pos + length > buf.length) throw new Error('bad length');
      out.push({ number, bytes: buf.subarray(pos, pos + length) });
      pos += length;
    } else {
      throw new Error(`unsupported wire type ${wire}`);
    }
  }
  return out;
}

function contractId(buf: Buffer): string {
  const fields = readFields(buf);
  // A contract can be named by its EVM address instead of its number.
  const evmAddress = fields.find((f) => f.number === 4)?.bytes;
  if (evmAddress) return '0x' + evmAddress.toString('hex');
  const part = (n: number): bigint => fields.find((f) => f.number === n)?.varint ?? 0n;
  return `${part(1)}.${part(2)}.${part(3)}`;
}

function countKeys(keyList: Buffer): number {
  return readFields(keyList).filter((f) => f.number === 1 && f.bytes).length;
}

function describeProto(buf: Buffer): KeyHolder | undefined {
  const fields = readFields(buf);
  const first = fields[0];
  if (fields.length !== 1 || !first?.bytes) return undefined;
  const body = first.bytes;
  switch (first.number) {
    case 1:
    case 8: {
      const id = contractId(body);
      return { held: true, kind: 'contract', by: `contract ${id}`, contract: id };
    }
    case 2:
      return { held: true, kind: 'single-key', by: 'one ED25519 key', algorithm: 'ED25519', publicKey: body.toString('hex') };
    case 7:
      return { held: true, kind: 'single-key', by: 'one ECDSA_SECP256K1 key', algorithm: 'ECDSA_SECP256K1', publicKey: body.toString('hex') };
    case 5: {
      const inner = readFields(body);
      const needed = Number(inner.find((f) => f.number === 1)?.varint ?? 0n);
      const list = inner.find((f) => f.number === 2)?.bytes;
      const of = list ? countKeys(list) : 0;
      return { held: true, kind: 'threshold', by: `any ${needed} of ${of} keys`, needed, of };
    }
    case 6: {
      const of = countKeys(body);
      return { held: true, kind: 'key-list', by: `all ${of} keys of a list, signing together`, of };
    }
    default:
      return undefined;
  }
}
