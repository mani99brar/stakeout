// JSON for the public log and the books. Plain JSON cannot carry a bigint and silently turns NaN
// into null, so an amount could be lost or changed on its way to a public record. This codec writes
// a bigint as a one-key object tagged "$bigint", refuses values JSON would change, and offers a
// canonical form (sorted keys, no spaces) so anyone can recompute a published hash from the data.
import { createHash } from 'node:crypto';

const BIGINT_TAG = '$bigint';
const BIGINT_TEXT = /^-?\d{1,78}$/; // up to 2^256, far above any token amount

function prepare(value: unknown, path: string, sortKeys: boolean): unknown {
  const where = path || 'the top level';
  if (value === null) return null;
  switch (typeof value) {
    case 'bigint':
      return { [BIGINT_TAG]: value.toString() };
    case 'number':
      if (!Number.isFinite(value)) throw new Error(`cannot encode ${value} at ${where}`);
      return value;
    case 'string':
    case 'boolean':
      return value;
    case 'undefined':
    case 'function':
    case 'symbol':
      throw new Error(`cannot encode a value of type ${typeof value} at ${where}`);
  }
  if (Array.isArray(value)) return value.map((item, i) => prepare(item, `${path}[${i}]`, sortKeys));
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`cannot encode a class instance at ${where}; pass plain data`);
  }
  const out: Record<string, unknown> = {};
  const keys = Object.keys(value as object);
  if (sortKeys) keys.sort();
  for (const key of keys) {
    const item = (value as Record<string, unknown>)[key];
    if (item === undefined) continue; // an absent optional field, as JSON.stringify treats it
    // defineProperty keeps a key named "__proto__" an ordinary key instead of changing the prototype.
    Object.defineProperty(out, key, {
      value: prepare(item, path ? `${path}.${key}` : key, sortKeys),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** Compact JSON text. Throws on NaN, Infinity, undefined inside arrays, functions and class instances. */
export function encodeJson(value: unknown): string {
  return JSON.stringify(prepare(value, '', false));
}

/** The same value always gives the same text: keys sorted at every level, no spaces. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(prepare(value, '', true));
}

/** Parses JSON text and turns each tagged bigint back into a bigint. Throws on text that is not JSON. */
export function decodeJson(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const keys = Object.keys(value);
      const tagged = (value as Record<string, unknown>)[BIGINT_TAG];
      if (keys.length === 1 && keys[0] === BIGINT_TAG && typeof tagged === 'string' && BIGINT_TEXT.test(tagged)) {
        return BigInt(tagged);
      }
    }
    return value;
  });
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** The fingerprint used wherever a message carries a "hash": sha-256 over the canonical JSON. */
export const hashOf = (value: unknown): string => sha256Hex(canonicalJson(value));
