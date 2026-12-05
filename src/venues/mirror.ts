// Mirror node client: REST reads and contract-call simulation, with retries for the usual public-endpoint hiccups.
import { AbiCoder } from 'ethers';
import { NETWORKS, type Network } from '../config.js';
import { CallReverted, NotFound, type CallRequest, type ChainReader } from './ports.js';

export interface MirrorOptions {
  fetchFn?: typeof fetch;
  attempts?: number; // tries per request before giving up
  pause?: (ms: number) => Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class MirrorChain implements ChainReader {
  readonly network: Network;
  private readonly base: string;
  private readonly fetchFn: typeof fetch;
  private readonly attempts: number;
  private readonly pause: (ms: number) => Promise<void>;

  constructor(network: Network, opts: MirrorOptions = {}) {
    this.network = network;
    this.base = NETWORKS[network].mirror;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.attempts = opts.attempts ?? 5;
    this.pause = opts.pause ?? sleep;
  }

  async get<T>(path: string): Promise<T> {
    if (!path.startsWith('/api/v1/')) throw new Error(`mirror path must start with /api/v1/: ${path}`);
    const res = await this.request(path, undefined);
    if (res.status === 404) throw new NotFound(path);
    if (!res.ok) throw new Error(`mirror node answered ${res.status} for ${path}`);
    return (await res.json()) as T;
  }

  async call(req: CallRequest): Promise<string> {
    const body: Record<string, unknown> = {
      block: 'latest',
      estimate: false,
      to: req.to,
      data: req.data,
      gas: req.gas ?? 3_000_000,
    };
    if (req.from) body.from = req.from;
    // The mirror node takes `value` in tinybars, unlike the JSON-RPC relay.
    if (req.valueTinybar !== undefined && req.valueTinybar > 0n) body.value = Number(req.valueTinybar);
    const res = await this.request('/api/v1/contracts/call', JSON.stringify(body));
    const text = await res.text();
    let parsed: { result?: string; _status?: { messages?: { message?: string; detail?: string; data?: string }[] } };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      throw new Error(`mirror node answered ${res.status} with a body that is not JSON`);
    }
    if (res.ok && typeof parsed.result === 'string') return parsed.result;
    const messages = parsed._status?.messages ?? [];
    const first = messages[0] ?? {};
    const data = first.data ?? '';
    const parts = [decodeRevert(data), first.detail, ...messages.map((m) => m.message)].filter(
      (part): part is string => typeof part === 'string' && part.length > 0,
    );
    throw new CallReverted([...new Set(parts)].join('; ') || `HTTP ${res.status}`, data);
  }

  private async request(path: string, body: string | undefined): Promise<Response> {
    let lastError: unknown;
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      if (attempt > 0) await this.pause(400 * 2 ** (attempt - 1));
      try {
        const res = await this.fetchFn(this.base + path, {
          method: body === undefined ? 'GET' : 'POST',
          headers: body === undefined ? undefined : { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(20_000),
        });
        // Throttling and gateway errors pass; anything else is the real answer.
        if (res.status === 429 || res.status >= 500) {
          lastError = new Error(`mirror node answered ${res.status} for ${path}`);
          continue;
        }
        return res;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`mirror node unreachable for ${path}`);
  }
}

/** Turns revert data into words where it is the standard Error(string); otherwise returns nothing. */
export function decodeRevert(data: string): string | undefined {
  if (!data.startsWith('0x08c379a0')) return undefined;
  try {
    return AbiCoder.defaultAbiCoder().decode(['string'], '0x' + data.slice(10))[0] as string;
  } catch {
    return undefined;
  }
}

/**
 * Follows the mirror node's paging links and gathers one list field across pages. An answer without that list,
 * or a list that still points to another page after `maxPages`, fails the read: a caller deciding that nothing
 * is there must never be handed a list with a hole in it.
 */
export async function getAllPages<T>(chain: ChainReader, firstPath: string, field: string, maxPages = 20): Promise<T[]> {
  const out: T[] = [];
  let path: string | null = firstPath;
  for (let page = 0; path !== null; page++) {
    if (page >= maxPages) throw new Error(`mirror node has more than ${maxPages} pages of ${field} for ${firstPath}`);
    const body: Record<string, unknown> | null = await chain.get<Record<string, unknown> | null>(path);
    const items = body?.[field];
    if (!Array.isArray(items)) throw new Error(`mirror node answered without a list of ${field} for ${path}`);
    out.push(...(items as T[]));
    const next: unknown = (body?.links as { next?: unknown } | null | undefined)?.next;
    path = typeof next === 'string' && next.length > 0 ? next : null;
  }
  return out;
}
