// The shared data layer: loadAgent(setName) reads one set's public record and returns one plain object;
// watchAgent(setName, onChange) keeps it fresh. See README.md for every field. Neither ever throws to the page.
import { SITE } from '../config.js';
import { build } from './build.js';
import { readAccount, readHorizon, readTxRecords, tokenInfo, txEffect } from './chain.js';
import { makeMirror } from './mirror.js';
import { NETWORKS, SET_EXTRA, TOKEN_POOLS } from './networks.js';
import { poolOfPosition, poolReserves, readHbarUsd, readPool } from './pools.js';
import { readPositionTokens, workOut } from './positions.js';
import { TopicStore } from './topics.js';

export { parseStatement } from './build.js';
export * as plain from './plain.js';

const ID = /^\d+\.\d+\.\d+$/;
const MORE_EVERY_MS = 90 * 1000; // holdings, pools and prices are read again at most this often by a watcher
const RECEIPTS_PER_PASS = 40;
const OLDER_PAGES_PER_PASS = 20;

const errText = (err) => String((err && err.message) || err || 'an unknown error');

/** True when a set has every id it needs (agent, owner, three topics): the same test as ../config.js makes. */
export function setHasIds(set) {
  return !!set && [set.agent, set.owner, set.topics && set.topics.calls, set.topics && set.topics.books, set.topics && set.topics.governance].every((x) => ID.test(String(x || '')));
}

/** The set names a page may offer, by network, in the site's own order. */
export function setNames() {
  return SITE.networks ? SITE.networks : { mainnet: { label: 'Mainnet', sets: ['mainnet'] }, testnet: { label: 'Testnet', sets: Object.keys(SITE.sets).filter((n) => n !== 'mainnet') } };
}

// ---------------------------------------------------------------- a session: what one page view has read

export function openSession(setName, { mirror = null, block = 'latest' } = {}) {
  const base = SITE.sets[setName];
  const extra = SET_EXTRA[setName] || {};
  const set = base
    ? { ...base, arbitrator: base.arbitrator || extra.arbitrator || '', challengeHours: base.challengeHours ?? extra.challengeHours ?? 4, ended: base.ended ?? extra.ended ?? false }
    : { label: `Unknown set “${setName}”`, network: 'testnet', kind: 'staged', agent: '', owner: '', topics: { calls: '', books: '', governance: '' }, challengeHours: 4 };
  if (!NETWORKS[set.network]) set.network = 'testnet';
  const net = NETWORKS[set.network];
  const m = mirror || makeMirror(net.mirror, { block });
  const hasIds = !!base && setHasIds(set);
  const sharedWith = Object.entries(SITE.sets)
    .filter(([name, s]) => name !== setName && s && s.agent && s.agent === set.agent)
    .map(([name]) => name);
  return {
    setName,
    set,
    hasIds,
    unknownSet: !base,
    mirror: m,
    stores: {
      calls: new TopicStore(m, set.topics.calls),
      books: new TopicStore(m, set.topics.books),
      governance: new TopicStore(m, set.topics.governance),
    },
    account: null,
    accountError: null,
    positions: null,
    positionsError: null,
    worked: new Map(),
    poolOfSerial: new Map(),
    pools: new Map(),
    hbar: null,
    tokens: new Map(),
    txs: new Map(),
    txErrors: new Map(),
    horizon: null,
    phase: 'first',
    firstScreenRequests: 0,
    requestsByPhase: {},
    tokenPools: TOKEN_POOLS[set.network] || {},
    sharedWith,
    lastMoreAt: 0,
    lastFailure: null,
  };
}

const safeBuild = (S) => {
  try {
    const data = build(S);
    data.health.requestsByPhase = { ...S.requestsByPhase };
    const hhmm = S.lastFailure ? new Date(S.lastFailure.at).toISOString().slice(11, 16) : null;
    // stale: a later read failed, so what is shown is from the read before; partial: some reads failed on the way.
    data.health.state = S.lastFailure && S.readWhole ? 'stale' : S.lastFailure || data.health.failures > 0 ? 'partial' : 'ok';
    data.health.failureSentence =
      data.health.state === 'stale'
        ? `The mirror node did not answer every read at ${hhmm} UTC (${S.lastFailure.why}). What is shown was read before.`
        : S.lastFailure
          ? `The mirror node did not answer every read at ${hhmm} UTC (${S.lastFailure.why}). The parts it left out say so.`
          : null;
    if (S.unknownSet) data.set.notice = `There is no set named “${S.setName}” on this site.`;
    return data;
  } catch (err) {
    return {
      version: 1,
      setName: S.setName,
      readAt: new Date().toISOString(),
      phase: S.phase,
      set: { name: S.setName, label: S.set.label, network: S.set.network, kind: S.set.kind, isTest: S.set.network !== 'mainnet', hasIds: S.hasIds, notice: null },
      error: `the record could not be put together: ${errText(err)}`,
      health: { readAt: new Date().toISOString(), requests: S.mirror.stats.requests, notRead: [{ part: 'all', why: errText(err) }], skipped: [], state: 'error' },
    };
  }
};

// ---------------------------------------------------------------- the reading steps

async function step(S, where, fn) {
  try {
    return await fn();
  } catch (err) {
    S.lastFailure = { at: Date.now(), why: errText(err), where };
    return undefined;
  }
}

async function readTopics(S) {
  let added = 0;
  await Promise.all(
    Object.values(S.stores).map(async (store) => {
      try {
        added += await store.refresh();
        store.error = null;
      } catch (err) {
        store.error = errText(err);
        S.lastFailure = { at: Date.now(), why: store.error, where: 'topics' };
      }
    }),
  );
  return added;
}

async function readAccountStep(S) {
  try {
    S.account = await readAccount(S.mirror, S.set.agent);
    S.accountError = null;
  } catch (err) {
    if (!S.account) S.accountError = errText(err);
    S.lastFailure = { at: Date.now(), why: errText(err), where: 'account' };
  }
}

/** Holdings, pools and prices. */
async function readMore(S) {
  const net = NETWORKS[S.set.network];
  const draft = safeBuild(S);
  const venueIds = draft.pools && Array.isArray(draft.pools.list) ? draft.pools.list.map((p) => p.venueId) : [];
  const poolIds = new Set();
  for (const id of venueIds) {
    const pool = /^hedera:saucerswap-v2:(0\.0\.\d+)$/.exec(id);
    const token = /^hedera:token:(0\.0\.\d+)$/.exec(id);
    if (pool) poolIds.add(pool[1]);
    if (token && S.tokenPools[token[1]]) poolIds.add(S.tokenPools[token[1]]);
  }
  // Token names for what the account holds and what the venues name.
  const wanted = new Set();
  for (const t of S.account ? S.account.tokens : []) if (t.amount > 0n) wanted.add(t.token);
  for (const id of venueIds) {
    const token = /^hedera:token:(0\.0\.\d+)$/.exec(id);
    if (token) wanted.add(token[1]);
  }
  await Promise.all(
    [...wanted].map((id) =>
      step(S, 'tokens', async () => {
        S.tokens.set(id, await tokenInfo(S.mirror, S.set.network, id));
      }),
    ),
  );
  // HBAR's dollar price, then each pool.
  await step(S, 'prices', async () => {
    try {
      S.hbar = await readHbarUsd(S.mirror, S.set.network);
    } catch (err) {
      if (!S.hbar || S.hbar.error) S.hbar = { error: `HBAR's dollar price could not be read (${errText(err)})` };
      throw err;
    }
  });
  const hbarUsd = S.hbar && !S.hbar.error ? S.hbar.usd : null;
  // Pools' reserves are read in the last phase (readHistory), to keep the first screen light; a fresh read keeps
  // the reserves read before until then.
  const readOne = async (poolId) => {
    try {
      const prev = S.pools.get(poolId);
      const fresh = await readPool(S.mirror, S.set.network, poolId, { hbarUsd, reserves: false });
      if (prev && !prev.error && prev.reserves) {
        fresh.reserves = prev.reserves;
        fresh.reservesAt = prev.reservesAt;
      }
      S.pools.set(poolId, fresh);
    } catch (err) {
      if (!S.pools.get(poolId) || S.pools.get(poolId).error) S.pools.set(poolId, { error: errText(err) });
      S.lastFailure = { at: Date.now(), why: errText(err), where: `pool ${poolId}` };
    }
  };
  await Promise.all([...poolIds].map(readOne));
  // Positions, when the account holds any position token.
  const holdsPositions = S.account && S.account.tokens.some((t) => t.token === net.positionNft && t.amount > 0n);
  if (S.account && !holdsPositions) {
    S.positions = { serials: [], open: [], closed: [], gifts: [], unread: [] };
    S.positionsError = null;
  } else if (S.account) {
    try {
      S.positions = await readPositionTokens(S.mirror, S.set.network, S.set.agent);
      S.positionsError = null;
      for (const raw of S.positions.open) {
        try {
          let poolId = S.poolOfSerial.get(raw.serial);
          if (!poolId) {
            for (const [id, p] of S.pools) if (p && !p.error && p.tokens[0].id === raw.token0 && p.tokens[1].id === raw.token1 && p.feePips === raw.feePips) poolId = id;
            if (!poolId) poolId = await poolOfPosition(S.mirror, S.set.network, raw.token0, raw.token1, raw.feePips);
            if (!poolId) throw new Error('the position names a pool the factory does not know');
            S.poolOfSerial.set(raw.serial, poolId);
          }
          if (!S.pools.get(poolId) || S.pools.get(poolId).error) await readOne(poolId);
          const pool = S.pools.get(poolId);
          if (pool.error) throw new Error(pool.error);
          S.worked.set(raw.serial, await workOut(S.mirror, S.set.network, raw, pool, S.account.evmAddress));
        } catch (err) {
          S.worked.set(raw.serial, { error: errText(err) });
        }
      }
    } catch (err) {
      if (!S.positions) S.positionsError = errText(err);
      S.lastFailure = { at: Date.now(), why: errText(err), where: 'positions' };
    }
  }
  // The governance rules' clock: the mirror node's own newest time, read only while a request waits.
  const waiting = draft.leash && Array.isArray(draft.leash.requests) && draft.leash.requests.some((r) => r.state === 'waiting' || r.state === 'challenged');
  if (waiting) await step(S, 'horizon', async () => (S.horizon = await readHorizon(S.mirror)));
  S.lastMoreAt = Date.now();
}

/** Older topic pages, and what each receipt's transaction moved. */
async function readHistory(S) {
  const net = NETWORKS[S.set.network];
  let pages = 0;
  for (const store of Object.values(S.stores)) {
    while (store.loaded && store.olderLink && pages < OLDER_PAGES_PER_PASS) {
      const done = await step(S, 'older pages', () => store.older());
      if (done === undefined) break;
      pages += 1;
    }
  }
  const draft = safeBuild(S);
  const receipts = [];
  if (draft.calls && Array.isArray(draft.calls.list)) for (const c of draft.calls.list) for (const r of c.receipts) receipts.push(r);
  if (draft.calls && Array.isArray(draft.calls.orphanReceipts)) receipts.push(...draft.calls.orphanReceipts);
  let n = 0;
  for (const r of receipts) {
    const known = S.txs.get(r.txId);
    if (known && !known.retry) continue;
    if (n >= RECEIPTS_PER_PASS) break;
    n += 1;
    const venuePool = (() => {
      const pool = /^hedera:saucerswap-v2:(0\.0\.\d+)$/.exec(r.venueId);
      const token = /^hedera:token:(0\.0\.\d+)$/.exec(r.venueId);
      if (pool) return pool[1];
      if (token) return S.tokenPools[token[1]] || null;
      return null;
    })();
    try {
      const rec = await readTxRecords(S.mirror, r.txId);
      if (!rec.ok) {
        S.txs.set(r.txId, { ok: false, why: rec.why, retry: rec.retry });
        continue;
      }
      const fx = txEffect(rec.records, S.set.agent, venuePool);
      S.txs.set(r.txId, fx);
    } catch (err) {
      S.txErrors.set(r.txId, `its transaction could not be read just now (${errText(err)})`);
      S.lastFailure = { at: Date.now(), why: errText(err), where: 'receipts' };
    }
  }
  // Each pool's reserves, when not read since the pools were last read.
  await Promise.all(
    [...S.pools.entries()]
      .filter(([, p]) => p && !p.error && (!p.reserves || !p.reservesAt || p.reservesAt < S.lastMoreAt))
      .map(([id, p]) =>
        step(S, `reserves of pool ${id}`, async () => {
          p.reserves = await poolReserves(S.mirror, id, p.tokens[0].id, p.tokens[1].id);
          p.reservesAt = Date.now();
        }),
      ),
  );
  // Names and decimals of what moved.
  const wanted = new Set();
  for (const fx of S.txs.values()) if (fx && fx.ok) for (const t of [...Object.keys(fx.effect.tokens), ...Object.keys(fx.effect.pool ? fx.effect.pool.tokens : {})]) if (!S.tokens.has(t)) wanted.add(t);
  await Promise.all([...wanted].map((id) => step(S, 'tokens', async () => S.tokens.set(id, await tokenInfo(S.mirror, S.set.network, id)))));
  void net;
}

async function runAll(S, onProgress) {
  const emit = (data) => {
    if (typeof onProgress === 'function') {
      try {
        onProgress(data);
      } catch {}
    }
  };
  if (!S.hasIds) {
    S.phase = 'full';
    return safeBuild(S);
  }
  S.phase = 'first';
  await Promise.all([readTopics(S), readAccountStep(S)]);
  S.requestsByPhase.first = S.mirror.stats.requests;
  emit(safeBuild(S));
  S.phase = 'more';
  await readMore(S);
  S.requestsByPhase.more = S.mirror.stats.requests;
  S.firstScreenRequests = S.mirror.stats.requests;
  emit(safeBuild(S));
  await readHistory(S);
  S.phase = 'full';
  S.requestsByPhase.full = S.mirror.stats.requests;
  if (S.lastFailure && Date.now() - S.lastFailure.at > 60000) S.lastFailure = null;
  const data = safeBuild(S);
  S.readWhole = true; // a later failed read now means what is shown is from before
  return data;
}

/**
 * Reads one set's public record and returns the whole object (README.md). Never throws.
 * opts.onProgress(data): called with the object as the first parts arrive (topics and account; then holdings and
 * pools), before the receipts' transactions are read. Parts not read yet have state 'loading'.
 */
export async function loadAgent(setName, opts = {}) {
  let S;
  try {
    S = openSession(setName, opts);
    S.lastFailure = null;
    const data = await runAll(S, opts.onProgress);
    if (opts.keepSession) Object.defineProperty(data, '__session', { value: S, enumerable: false });
    return data;
  } catch (err) {
    return S ? safeBuild(S) : { version: 1, setName, readAt: new Date().toISOString(), error: errText(err), health: { state: 'error', notRead: [{ part: 'all', why: errText(err) }] } };
  }
}

// ---------------------------------------------------------------- watching

const PARTS = ['who', 'now', 'pools', 'leash', 'calls', 'closed', 'books', 'governance', 'timeline', 'health'];
const VOLATILE = new Set(['readAt', 'lastWriteAgo', 'requests', 'requestsByPhase', 'firstScreenRequests', 'failures']);
const fingerprint = (value) => JSON.stringify(value, (k, v) => (VOLATILE.has(k) ? undefined : v));

function keysOf(data) {
  return {
    calls: new Set((data.calls?.list || []).map((c) => c.seq)),
    timeline: new Set((data.timeline?.list || []).map((e) => e.key)),
    books: new Set((data.books?.series || []).map((b) => b.seq)),
    governance: new Set((data.governance?.list || []).map((g) => g.seq)),
  };
}

/**
 * Keeps one set's record fresh: reads it whole once, then every `everyMs` (45 s unless set) what is new, pausing
 * while the tab is hidden. onChange(data, { changed, added, first, phase }) is called only when something changed
 * or the reading moved on a phase ('first' -> 'more' -> 'full'): `changed` names the parts that differ from the last
 * call (it may be empty when only the phase moved), `added` lists the new items by key
 * ({ calls: [seq], timeline: [key], books: [seq], governance: [seq] }). Returns { stop(), refresh(), data }.
 */
export function watchAgent(setName, onChange, { everyMs = 45000, mirror = null } = {}) {
  const S = openSession(setName, { mirror });
  let last = null;
  let lastPrints = {};
  let timer = null;
  let stopped = false;
  let busy = false;
  let dueWhenVisible = false;
  const hidden = () => typeof document !== 'undefined' && document.hidden;

  const emit = (data, first = false) => {
    const prints = {};
    for (const p of PARTS) prints[p] = fingerprint(data[p]);
    const changed = PARTS.filter((p) => prints[p] !== lastPrints[p] && p !== 'health');
    const added = { calls: [], timeline: [], books: [], governance: [] };
    if (last) {
      const before = keysOf(last);
      const after = keysOf(data);
      for (const k of Object.keys(added)) for (const key of after[k]) if (!before[k].has(key)) added[k].push(key);
    }
    const healthChanged = prints.health !== lastPrints.health;
    const isFirst = last === null;
    const phaseMoved = !isFirst && last.phase !== data.phase;
    last = data;
    lastPrints = prints;
    if (first || isFirst || phaseMoved || changed.length > 0 || healthChanged) {
      try {
        onChange(data, { changed: healthChanged ? [...changed, 'health'] : changed, added, first: isFirst, phase: data.phase });
      } catch {}
    }
  };

  const schedule = () => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(tick, everyMs);
  };
  const tick = () => {
    if (stopped) return;
    if (hidden()) {
      dueWhenVisible = true;
      return;
    }
    cycle();
  };

  async function cycle(first = false) {
    if (busy || stopped) return;
    busy = true;
    try {
      if (first) {
        let firstEmit = true;
        const data = await runAll(S, (partial) => {
          emit(partial, firstEmit);
          firstEmit = false;
        });
        emit(data);
      } else if (S.hasIds) {
        S.lastFailure = null;
        const added = await readTopics(S);
        await readAccountStep(S);
        if (added > 0 || Date.now() - S.lastMoreAt >= MORE_EVERY_MS) await readMore(S);
        await readHistory(S);
        emit(safeBuild(S));
      }
    } catch {
      // every step records its own failure; nothing reaches the page
    } finally {
      busy = false;
      schedule();
    }
  }

  const onVisible = () => {
    if (!hidden() && dueWhenVisible) {
      dueWhenVisible = false;
      cycle();
    }
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
  cycle(true);

  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
    },
    refresh() {
      clearTimeout(timer);
      return cycle();
    },
    get data() {
      return last;
    },
  };
}
