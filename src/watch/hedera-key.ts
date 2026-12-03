// Reads the key shapes the mirror node returns for tokens, contracts and accounts, so a profile
// can say who holds a power: nobody, one key, m-of-n keys, or a contract.
//
// The mirror node gives simple keys as { _type: 'ED25519' | 'ECDSA_SECP256K1', key: hex } and
// everything else as { _type: 'ProtobufEncoded', key: hex } holding Hedera's `Key` message:
//   1 contractID, 2 ed25519, 5 thresholdKey { 1 threshold, 2 keys }, 6 keyList { 1 keys },
//   7 ECDSA_secp256k1, 8 delegatable_contract_id.

export type KeyShape =
  | { kind: 'none' }
  | { kind: 'ed25519' | 'ecdsa'; hex: string }
  | { kind: 'contract'; id: string; delegatable: boolean }
  | { kind: 'threshold'; threshold: number; keys: KeyShape[] }
  | { kind: 'list'; keys: KeyShape[] } // every key must sign
  | { kind: 'unknown'; raw: string };

export interface MirrorKey {
  _type: string;
  key: string;
}

class Reader {
  pos = 0;
  constructor(readonly buf: Uint8Array) {}
  get done(): boolean {
    return this.pos >= this.buf.length;
  }
  varint(): bigint {
    let shift = 0n;
    let out = 0n;
    for (;;) {
      const b = this.buf[this.pos++];
      if (b === undefined) throw new Error('key bytes end inside a number');
      out |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return out;
      shift += 7n;
      if (shift > 63n) throw new Error('number too long');
    }
  }
  bytes(): Uint8Array {
    const len = Number(this.varint());
    const end = this.pos + len;
    if (end > this.buf.length) throw new Error('key bytes end inside a field');
    const out = this.buf.subarray(this.pos, end);
    this.pos = end;
    return out;
  }
  /** Reads one field and returns its number with either a varint or a byte string. */
  field(): { no: number; num?: bigint; bytes?: Uint8Array } {
    const tag = Number(this.varint());
    const no = tag >> 3;
    const wire = tag & 7;
    if (wire === 0) return { no, num: this.varint() };
    if (wire === 2) return { no, bytes: this.bytes() };
    throw new Error(`unexpected wire type ${wire}`);
  }
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

function decodeContractId(buf: Uint8Array): string {
  const r = new Reader(buf);
  let shard = 0n;
  let realm = 0n;
  let num: bigint | undefined;
  let evm: string | undefined;
  while (!r.done) {
    const f = r.field();
    if (f.no === 1 && f.num !== undefined) shard = f.num;
    else if (f.no === 2 && f.num !== undefined) realm = f.num;
    else if (f.no === 3 && f.num !== undefined) num = f.num;
    else if (f.no === 4 && f.bytes) evm = `0x${hex(f.bytes)}`;
  }
  if (num !== undefined) return `${shard}.${realm}.${num}`;
  if (evm) return evm;
  throw new Error('contract id without a number');
}

function decodeKeyList(buf: Uint8Array): KeyShape[] {
  const r = new Reader(buf);
  const keys: KeyShape[] = [];
  while (!r.done) {
    const f = r.field();
    if (f.no === 1 && f.bytes) keys.push(decodeKeyMessage(f.bytes));
  }
  return keys;
}

function decodeKeyMessage(buf: Uint8Array): KeyShape {
  const r = new Reader(buf);
  if (r.done) return { kind: 'list', keys: [] };
  const f = r.field();
  if (!f.bytes) throw new Error('key field is not a byte string');
  switch (f.no) {
    case 1:
      return { kind: 'contract', id: decodeContractId(f.bytes), delegatable: false };
    case 8:
      return { kind: 'contract', id: decodeContractId(f.bytes), delegatable: true };
    case 2:
      return { kind: 'ed25519', hex: hex(f.bytes) };
    case 7:
      return { kind: 'ecdsa', hex: hex(f.bytes) };
    case 6:
      return { kind: 'list', keys: decodeKeyList(f.bytes) };
    case 5: {
      const t = new Reader(f.bytes);
      let threshold = 0;
      let keys: KeyShape[] = [];
      while (!t.done) {
        const g = t.field();
        if (g.no === 1 && g.num !== undefined) threshold = Number(g.num);
        else if (g.no === 2 && g.bytes) keys = decodeKeyList(g.bytes);
      }
      return { kind: 'threshold', threshold, keys };
    }
    default:
      throw new Error(`key kind ${f.no} is not handled`);
  }
}

/** Never throws: a key it cannot read comes back as `unknown`, which scoring treats with caution. */
export function decodeMirrorKey(k: MirrorKey | null | undefined): KeyShape {
  if (!k) return { kind: 'none' };
  if (k._type === 'ED25519') return { kind: 'ed25519', hex: k.key };
  if (k._type === 'ECDSA_SECP256K1') return { kind: 'ecdsa', hex: k.key };
  if (k._type === 'ProtobufEncoded' && /^([0-9a-f]{2})+$/i.test(k.key)) {
    try {
      return decodeKeyMessage(Buffer.from(k.key, 'hex'));
    } catch {
      return { kind: 'unknown', raw: k.key };
    }
  }
  return { kind: 'unknown', raw: k.key };
}

export function describeKey(k: KeyShape): string {
  switch (k.kind) {
    case 'none':
      return 'no key';
    case 'ed25519':
      return `one ED25519 key (${k.hex.slice(0, 8)}…)`;
    case 'ecdsa':
      return `one ECDSA key (${k.hex.slice(0, 8)}…)`;
    case 'contract':
      return `contract ${k.id}`;
    case 'threshold':
      return `${k.threshold}-of-${k.keys.length} keys`;
    case 'list':
      return k.keys.length === 1 ? describeKey(k.keys[0]!) : `all ${k.keys.length} of ${k.keys.length} keys`;
    case 'unknown':
      return 'a key in a format this reader does not know';
  }
}

/** True when two shapes name the same holder. Used to tell a real key change from a routine update. */
export function sameKey(a: KeyShape, b: KeyShape): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The fewest separate signers that can use the key; 0 for no key. Nested keys are followed: a
 * list needs every member, a threshold key needs its cheapest `threshold` members, so a 1-of-1
 * wrapped around a 3-of-5 still counts as three.
 */
export function signersNeeded(k: KeyShape): number {
  switch (k.kind) {
    case 'none':
      return 0;
    case 'threshold': {
      const cheapest = k.keys.map(signersNeeded).sort((a, b) => a - b).slice(0, Math.max(1, k.threshold));
      return Math.max(1, cheapest.reduce((a, b) => a + b, 0));
    }
    case 'list':
      return Math.max(1, k.keys.map(signersNeeded).reduce((a, b) => a + b, 0));
    default:
      return 1;
  }
}
