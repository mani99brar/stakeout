// The one outbound read the shop makes: a JSON GET with a deadline. Tests pass their own.

export interface JsonReply {
  status: number;
  json: unknown; // undefined when the body was not JSON
}

export type GetJson = (url: string) => Promise<JsonReply>;

/** A GET that gives up after `timeoutMs` and never throws on a non-2xx status. */
export function httpGetJson(timeoutMs = 10_000): GetJson {
  return async (url) => {
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      json = undefined;
    }
    return { status: res.status, json };
  };
}

/** Reads a field of an untyped JSON value without trusting its shape. */
export function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** An integer from a JSON number or digit string, or undefined. Floats and junk are refused. */
export function asBigInt(value: unknown): bigint | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  return undefined;
}
