// One door to every public API the watchers and profiles read. It is gentle by construction:
// requests to one host run one at a time with a minimum gap, answers are cached in memory and
// (optionally) on disk, and a busy or failing server is retried a few times with a growing wait.
// When a server still cannot be read, the last answer it gave is used for a stated time and the
// reader is told so (`heldNow`): an outage must not look like a change in the facts.
// Nothing here signs or sends a transaction; a POST is only ever a read-only contract call.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly body: string,
    readonly retryAfterMs?: number, // what a busy server asked for, when it said
  ) {
    super(`HTTP ${status} from ${url}`);
  }
}

export interface HostRule {
  minGapMs: number; // the shortest time between two requests to this host
  ttlMs: number; // how long an answer is reused when the caller does not say
  keepMs?: number; // how long the last answer stands in for a server that cannot be read; absent = never
}

/** Host name suffix -> rule. The first matching suffix wins. */
export const DEFAULT_HOST_RULES: [string, HostRule][] = [
  // The public mirror node allows 50 requests a second per address; we stay under 10.
  // On-chain state can change in seconds, so an old mirror-node answer is kept only briefly.
  ['mirrornode.hedera.com', { minGapMs: 110, ttlMs: 30_000, keepMs: 15 * 60_000 }],
  // SaucerSwap's API is free and keyless; at least 2 seconds between calls.
  ['saucerswap.finance', { minGapMs: 2_100, ttlMs: 5 * 60_000, keepMs: 6 * 60 * 60_000 }],
  ['llama.fi', { minGapMs: 500, ttlMs: 60 * 60_000, keepMs: 24 * 60 * 60_000 }],
  ['status.hedera.com', { minGapMs: 1_000, ttlMs: 60_000, keepMs: 60 * 60_000 }],
];
const FALLBACK_RULE: HostRule = { minGapMs: 1_000, ttlMs: 10 * 60_000, keepMs: 6 * 60 * 60_000 };
const MAX_MEMORY_ENTRIES = 500;
const MAX_RETRY_WAIT_MS = 30_000; // the longest Retry-After this reader will sit out inside one request
const QUIET_AFTER_FAILURE_MS = 2 * 60_000; // a URL that just failed is not asked again for this long
const MAX_QUIET_MS = 15 * 60_000; // the longest a host is left alone after it answered 429

export interface HttpOptions {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  cacheDir?: string | null; // null = memory only
  hostRules?: [string, HostRule][];
  retries?: number;
  timeoutMs?: number;
}

export interface RequestOptions {
  ttlMs?: number; // 0 = always ask the server
  keepMs?: number; // overrides the host's rule; 0 = never use an old answer for a server that cannot be read
}

/** An answer that is standing in for a server that could not be read. */
export interface HeldAnswer {
  url: string;
  fetchedAt: number; // when the server last gave it, epoch milliseconds
  servedAt: number; // when it was last given out in place of a fresh answer, epoch milliseconds
  why: string; // what went wrong with the newer read
}

interface CacheEntry {
  at: number;
  text: string;
}

/**
 * JSON.parse that keeps large integers exact. Mirror-node balances are bare JSON numbers and a
 * busy pool's balance is close to 2^53, so anything past the safe range comes back as a bigint.
 */
export function parseJson<T = unknown>(text: string): T {
  const reviver = function (this: unknown, _key: string, value: unknown, context?: { source?: string }): unknown {
    if (typeof value === 'number' && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source)) {
      return BigInt(context.source);
    }
    return value;
  };
  return JSON.parse(text, reviver as (key: string, value: unknown) => unknown) as T;
}

/** A whole number from an API field that may be a number, a bigint or a decimal string. */
export function toBig(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return BigInt(v);
  throw new Error(`not a whole number: ${String(v)}`);
}

export class Http {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly cacheDir: string | null;
  private readonly rules: [string, HostRule][];
  private readonly retries: number;
  private readonly timeoutMs: number;
  private readonly memory = new Map<string, CacheEntry>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly lastStart = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<string>>();
  private readonly held = new Map<string, HeldAnswer>();
  private readonly failedAt = new Map<string, { at: number; why: string }>();
  private readonly quietUntil = new Map<string, number>(); // host -> when a 429 lets us ask again
  /** Requests that reached the network, per host. Tests and the grade script read it. */
  readonly sent = new Map<string, number>();

  constructor(opts: HttpOptions = {}) {
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.cacheDir = opts.cacheDir ?? null;
    this.rules = opts.hostRules ?? DEFAULT_HOST_RULES;
    this.retries = opts.retries ?? 3;
    this.timeoutMs = opts.timeoutMs ?? 45_000;
    if (this.cacheDir) mkdirSync(this.cacheDir, { recursive: true });
  }

  /** The time by this reader's own clock, so that code built on it keeps one clock. */
  clock(): number {
    return this.now();
  }

  ruleFor(url: string): HostRule {
    const host = new URL(url).hostname;
    for (const [suffix, rule] of this.rules) if (host === suffix || host.endsWith(`.${suffix}`) || host.endsWith(suffix)) return rule;
    return FALLBACK_RULE;
  }

  async getText(url: string, opts: RequestOptions = {}): Promise<string> {
    return this.request(url, undefined, opts);
  }

  async getJson<T = unknown>(url: string, opts: RequestOptions = {}): Promise<T> {
    return parseJson<T>(await this.request(url, undefined, opts));
  }

  /** A read made with POST (the mirror node's contract-call simulation). Cached like a GET. */
  async postJson<T = unknown>(url: string, body: unknown, opts: RequestOptions = {}): Promise<T> {
    return parseJson<T>(await this.request(url, JSON.stringify(body), opts));
  }

  /**
   * Answers now in use that are older than their reuse time, because the server could not be read
   * when they were asked for again. An entry leaves this list when the server answers. With
   * `since`, only the answers given out at or after that time (by this reader's clock): a read
   * that began then names what stood in for it, and not what stood in for an earlier read.
   */
  heldNow(since = -Infinity): HeldAnswer[] {
    return [...this.held.values()].filter((h) => h.servedAt >= since);
  }

  private async request(url: string, body: string | undefined, opts: RequestOptions): Promise<string> {
    const rule = this.ruleFor(url);
    const ttl = opts.ttlMs ?? rule.ttlMs;
    // A request that asks for a fresh answer every time keeps nothing, so nothing can stand in for it.
    const keep = ttl > 0 ? Math.max(opts.keepMs ?? rule.keepMs ?? 0, 0) : 0;
    const key = createHash('sha256').update(url).update('\n').update(body ?? '').digest('hex');
    const cached = ttl > 0 ? this.readCache(key, ttl) : undefined;
    if (cached !== undefined) return cached.text;
    const running = this.inFlight.get(key);
    if (running) return running;

    const host = new URL(url).hostname;
    const hold = (why: string): string | undefined => {
      const old = keep > 0 ? this.readCache(key, keep) : undefined;
      if (!old) {
        this.held.delete(key);
        return undefined;
      }
      this.held.set(key, { url, fetchedAt: old.at, servedAt: this.now(), why });
      return old.text;
    };
    // HTTP 429 means wait: the whole host is left alone until the time it asked for has passed.
    const quiet = this.quietUntil.get(host) ?? 0;
    if (this.now() < quiet) {
      const old = hold('the server asked for a pause (HTTP 429)');
      if (old !== undefined) return old;
      throw new HttpError(429, url, 'waiting out a pause the server asked for', quiet - this.now());
    }
    // A URL that failed a moment ago is not hammered while its last answer can stand in.
    const failed = this.failedAt.get(key);
    if (failed && this.now() - failed.at < QUIET_AFTER_FAILURE_MS) {
      const old = hold(failed.why);
      if (old !== undefined) return old;
    }

    const p = this.throttled(url, body, rule).then(
      (text) => {
        // A poll for "what is new" asks a fresh URL every time; keeping those would grow without limit.
        if (ttl > 0) this.writeCache(key, text);
        this.held.delete(key);
        this.failedAt.delete(key);
        return text;
      },
      (err: unknown) => {
        // An answer such as 404 is the server speaking, not the server missing: it is passed on as it is.
        const unavailable = !(err instanceof HttpError) || err.status === 429 || err.status >= 500;
        if (err instanceof HttpError && err.status === 429) {
          this.quietUntil.set(host, this.now() + Math.min(Math.max(err.retryAfterMs ?? 0, 60_000), MAX_QUIET_MS));
        }
        if (!unavailable) throw err;
        const why = err instanceof HttpError ? `HTTP ${err.status}` : 'no answer';
        const old = hold(why);
        if (old === undefined) throw err;
        this.failedAt.set(key, { at: this.now(), why });
        return old;
      },
    );
    this.inFlight.set(key, p);
    try {
      return await p;
    } finally {
      this.inFlight.delete(key);
    }
  }

  // One request at a time per host, each starting at least minGapMs after the one before.
  private throttled(url: string, body: string | undefined, rule: HostRule): Promise<string> {
    const host = new URL(url).hostname;
    const prev = this.queues.get(host) ?? Promise.resolve();
    const run = prev.then(
      () => this.attempt(url, body, rule, host),
      () => this.attempt(url, body, rule, host),
    );
    this.queues.set(host, run.catch(() => undefined));
    return run;
  }

  private async attempt(url: string, body: string | undefined, rule: HostRule, host: string): Promise<string> {
    for (let tryNo = 0; ; tryNo++) {
      const wait = (this.lastStart.get(host) ?? -Infinity) + rule.minGapMs - this.now();
      if (wait > 0) await this.sleep(wait);
      this.lastStart.set(host, this.now());
      this.sent.set(host, (this.sent.get(host) ?? 0) + 1);
      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { accept: 'application/json, application/xml, text/xml, */*', 'user-agent': 'stakeout-reader/0.1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          ...(body === undefined ? {} : { body }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        if (tryNo >= this.retries) throw new Error(`no answer from ${url}: ${(err as Error).message}`);
        await this.sleep(1_000 * 2 ** tryNo);
        continue;
      }
      if (res.ok) return res.text();
      const text = await res.text().catch(() => '');
      const busy = res.status === 429 || res.status >= 500;
      const retryAfter = Number(res.headers.get('retry-after'));
      if (!busy || tryNo >= this.retries) throw new HttpError(res.status, url, text.slice(0, 500), Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : undefined);
      // A server that asks for a long wait is left for a later poll: waiting here would hold back
      // every other read on this host, and the signals of the watchers that already finished.
      if (Number.isFinite(retryAfter) && retryAfter * 1_000 > MAX_RETRY_WAIT_MS) throw new HttpError(res.status, url, text.slice(0, 500), retryAfter * 1_000);
      await this.sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1_000 : 1_000 * 2 ** tryNo);
    }
  }

  /** The cached answer for a key when it is younger than `maxAgeMs`. */
  private readCache(key: string, maxAgeMs: number): CacheEntry | undefined {
    const now = this.now();
    const mem = this.memory.get(key);
    if (mem && now - mem.at < maxAgeMs) return mem;
    if (!this.cacheDir) return undefined;
    try {
      const entry = JSON.parse(readFileSync(join(this.cacheDir, `${key}.json`), 'utf8')) as CacheEntry;
      if (typeof entry.at === 'number' && typeof entry.text === 'string' && now - entry.at < maxAgeMs) {
        // A newer answer in memory is never replaced by an older one from disk.
        if (!mem || entry.at > mem.at) this.memory.set(key, entry);
        return entry;
      }
    } catch {
      // no file, or an unreadable one: ask the server
    }
    return undefined;
  }

  private writeCache(key: string, text: string): void {
    const entry: CacheEntry = { at: this.now(), text };
    this.memory.delete(key);
    this.memory.set(key, entry);
    // Oldest answers go first once the memory cache is full.
    for (const old of this.memory.keys()) {
      if (this.memory.size <= MAX_MEMORY_ENTRIES) break;
      this.memory.delete(old);
    }
    if (!this.cacheDir) return;
    try {
      const file = join(this.cacheDir, `${key}.json`);
      writeFileSync(`${file}.tmp`, JSON.stringify(entry));
      renameSync(`${file}.tmp`, file);
    } catch {
      // a cache that cannot be written is only slower
    }
  }
}
