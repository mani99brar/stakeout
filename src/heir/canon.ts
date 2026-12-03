// One way to turn a value into bytes, so that a fingerprint means the same thing to everyone who checks it.
// Keys are sorted, bigint amounts are written as { "$bigint": "123" }, and anything JSON cannot carry is refused.
import { createHash } from 'node:crypto';

type Plain = null | boolean | number | string | Plain[] | { [key: string]: Plain };

function toPlain(value: unknown, path: string): Plain {
  if (value === null) return null;
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return value;
    case 'number':
      if (!Number.isFinite(value)) throw new Error(`cannot fingerprint a non-finite number at ${path}`);
      return value;
    case 'bigint':
      return { $bigint: value.toString() };
    case 'object': {
      if (Array.isArray(value)) return value.map((item, i) => toPlain(item, `${path}[${i}]`));
      const proto = Object.getPrototypeOf(value) as unknown;
      if (proto !== Object.prototype && proto !== null) throw new Error(`cannot fingerprint a class instance at ${path}`);
      const out: { [key: string]: Plain } = {};
      for (const key of Object.keys(value).sort()) {
        const item = (value as Record<string, unknown>)[key];
        if (item === undefined) continue; // an absent optional field and an undefined one are the same thing
        out[key] = toPlain(item, `${path}.${key}`);
      }
      return out;
    }
    default:
      throw new Error(`cannot fingerprint a ${typeof value} at ${path}`);
  }
}

/** Canonical JSON: sorted keys, no spaces, bigint as { "$bigint": "..." }. */
export function canonical(value: unknown): string {
  return JSON.stringify(toPlain(value, '$'));
}

/** Reads canonical JSON back, turning { "$bigint": "..." } into a bigint again. */
export function fromCanonical(text: string): unknown {
  return JSON.parse(text, (_key, item: unknown) => {
    if (item !== null && typeof item === 'object' && !Array.isArray(item)) {
      const keys = Object.keys(item);
      const big = (item as { $bigint?: unknown }).$bigint;
      if (keys.length === 1 && typeof big === 'string' && /^-?\d+$/.test(big)) return BigInt(big);
    }
    return item;
  });
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** sha-256 of the canonical JSON of a value. */
export function hashOf(value: unknown): string {
  return sha256Hex(canonical(value));
}
