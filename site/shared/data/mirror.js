// Reading Hedera's public mirror node, gently. Reads are free, but the public node limits how often one caller may
// ask, so this layer asks little:
// - at most three requests in flight at once, the rest wait their turn;
// - a time limit on every request (12 s), and one retry after a pause on a busy, failing or silent answer;
// - an answer that cannot change (a token's decimals, a finished transaction, a pool's fixed parts) is kept for the
//   whole page view, and an answer that can change is kept for a short while (`ttlMs`), so two parts of one page
//   asking the same thing cost one request;
// - paging follows the node's own `links.next`, one page at a time.
// A failed read raises a MirrorError with a plain message; callers turn it into a "not read" reason.

export class MirrorError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'MirrorError';
    this.status = status;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** What a request was for, in words, for an error a page may show ("the account 0.0.11726336"). */
function what(path) {
  const m = /^\/api\/v1\/(topics|accounts|tokens|transactions|contracts|blocks)(?:\/([^/?]+))?/.exec(path) || [];
  if (m[1] === 'topics') return `topic ${m[2]}`;
  if (m[1] === 'accounts') return `account ${m[2]}`;
  if (m[1] === 'tokens') return `token ${m[2]}`;
  if (m[1] === 'transactions') return 'a transaction';
  if (m[1] === 'contracts') return m[2] === 'call' ? 'a read of a contract' : `contract ${m[2]}`;
  if (m[1] === 'blocks') return 'the newest block';
  return 'a record';
}

export function makeMirror(base, { timeoutMs = 12000, retryMs = 1200, maxInFlight = 3, block = 'latest' } = {}) {
  const root = base.replace(/\/+$/, '');
  const stats = { requests: 0, failures: 0, retries: 0, reverts: 0, cached: 0, lastError: null, lastOkAt: null };
  const cache = new Map(); // key -> { at, ttl, promise }
  let inFlight = 0;
  const queue = [];

  const acquire = () =>
    new Promise((resolve) => {
      if (inFlight < maxInFlight) {
        inFlight += 1;
        resolve();
      } else queue.push(resolve);
    });
  const release = () => {
    const next = queue.shift();
    if (next) next();
    else inFlight -= 1;
  };

  async function once(path, init) {
    await acquire();
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    stats.requests += 1;
    try {
      const res = await fetch(root + path, { ...init, ...(ctrl ? { signal: ctrl.signal } : {}), credentials: 'omit', cache: 'no-store' });
      let body = null;
      try {
        body = await res.json();
      } catch {
        if (res.ok) return { ok: false, retry: true, error: Object.assign(new MirrorError(`the mirror node's answer for ${what(path)} could not be read`), { path }) };
      }
      if (res.ok) return { ok: true, body };
      const detail = body && body._status && Array.isArray(body._status.messages) ? body._status.messages.map((m) => m && (m.detail || m.message)).filter(Boolean).join('; ') : '';
      const plainStatus = res.status === 429 ? 'is busy and asked to be asked less often' : res.status === 404 ? 'does not have it' : res.status >= 500 ? `had an error (${res.status})` : `refused the request (${res.status}${detail ? `: ${detail}` : ''})`;
      const error = new MirrorError(`the mirror node ${plainStatus}, for ${what(path)}`, res.status);
      error.body = body;
      error.path = path;
      return { ok: false, retry: res.status === 429 || res.status >= 500, error };
    } catch (err) {
      const aborted = err && err.name === 'AbortError';
      const error = new MirrorError(aborted ? `the mirror node gave no answer within ${Math.round(timeoutMs / 1000)} seconds, for ${what(path)}` : `the mirror node could not be reached, for ${what(path)}`);
      error.path = path;
      return { ok: false, retry: true, error };
    } finally {
      if (timer) clearTimeout(timer);
      release();
    }
  }

  async function request(path, init) {
    if (!path.startsWith('/api/v1/')) throw new MirrorError(`refusing to read outside the mirror node's API: ${path}`);
    let result = await once(path, init);
    if (!result.ok && result.retry) {
      stats.retries += 1;
      await sleep(retryMs);
      result = await once(path, init);
    }
    if (!result.ok && path === '/api/v1/contracts/call' && result.error.status === 400) {
      // A contract call the node refuses (it would revert) is an answer, not a failure: the callers fall back.
      stats.reverts += 1;
      throw result.error;
    }
    if (!result.ok) {
      stats.failures += 1;
      stats.lastError = result.error.message;
      throw result.error;
    }
    stats.lastOkAt = Date.now();
    return result.body;
  }

  /** A GET kept for `ttlMs` (Infinity: for the page view). A failed read is not kept. */
  function cached(key, ttlMs, make) {
    const hit = cache.get(key);
    const now = Date.now();
    if (hit && now - hit.at < hit.ttl) {
      stats.cached += 1;
      return hit.promise;
    }
    const promise = make();
    cache.set(key, { at: now, ttl: ttlMs, promise });
    promise.catch(() => {
      if (cache.get(key)?.promise === promise) cache.delete(key);
    });
    return promise;
  }

  return {
    base: root,
    stats,
    block,
    /** GET. `ttlMs` 0 asks every time. */
    get: (path, { ttlMs = 0 } = {}) => (ttlMs > 0 ? cached(`GET ${path}`, ttlMs, () => request(path, { method: 'GET' })) : request(path, { method: 'GET' })),
    /**
     * A read-only contract call through the node's simulation endpoint. Returns the 0x result. A revert raises a
     * MirrorError whose `reverted` is true. `block` pins the state read ('latest' unless the mirror was made with
     * another, as the proof scripts do).
     */
    call: (to, data, { ttlMs = 0, from = null, atBlock = null } = {}) => {
      const blk = atBlock ?? block;
      const body = { to, data, block: typeof blk === 'number' ? String(blk) : blk, estimate: false, gas: 3000000, ...(from ? { from } : {}) };
      const run = async () => {
        try {
          const out = await request('/api/v1/contracts/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
          if (!out || typeof out.result !== 'string' || !/^0x[0-9a-fA-F]*$/.test(out.result)) throw new MirrorError('the contract call gave no result');
          return out.result;
        } catch (err) {
          if (err instanceof MirrorError && err.status === 400) err.reverted = true;
          throw err;
        }
      };
      return ttlMs > 0 ? cached(`CALL ${JSON.stringify(body)}`, ttlMs, run) : run();
    },
  };
}

/** The address a mirror-node answer points to for its next page, or null at the end. */
export function nextLink(body) {
  const next = body && body.links && body.links.next;
  return typeof next === 'string' && next.startsWith('/api/v1/') ? next : null;
}

/** Follows paging links and gathers one list field. More pages than `maxPages` fails the read: a list is never cut. */
export async function allPages(mirror, firstPath, field, { maxPages = 10, ttlMs = 0 } = {}) {
  const out = [];
  let path = firstPath;
  for (let page = 0; path; page++) {
    if (page >= maxPages) throw new MirrorError(`more than ${maxPages} pages of ${field} for ${firstPath}`);
    const body = await mirror.get(path, { ttlMs });
    const items = body && body[field];
    if (!Array.isArray(items)) throw new MirrorError(`the mirror node answered without a list of ${field} for ${path}`);
    out.push(...items);
    path = nextLink(body);
  }
  return out;
}
