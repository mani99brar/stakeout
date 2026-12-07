// Turns what a session has read into the one plain object the pages show (see README.md for every field). Pure: it
// reads no network and never throws to the caller (index.js wraps it); a part it cannot fill is marked "not read" with
// the reason.
import { reduceGovernance } from './governance.js';
import { KNOWN_POOLS, KNOWN_TOKENS, NETWORKS } from './networks.js';
import {
  actionText,
  agoText,
  CALL_KINDS,
  challengeSentence,
  dayText,
  decimalString,
  EXIT_ONLY,
  gradeMeaning,
  groupedString,
  LEASH_VIA,
  leashSentences,
  lookupText,
  priceText,
  RULES,
  shareText,
  spanText,
  tierOfTotal,
  trimmed,
  usdText,
  utcText,
  WORDS,
} from './plain.js';
import { entriesOf } from './topics.js';
import { consensusToIso, msOf } from './time.js';
import { txKey } from './chain.js';
import { buildTrials } from './heir.js';

const ID = /^\d+\.\d+\.\d+$/;

// ---------------------------------------------------------------- small makers

const part = (state, why, fields) => ({ state, why: why ?? null, ...fields });
const ok = (fields) => part('ok', null, fields);
const notRead = (why, fields) => part('not-read', why, fields);
const loading = (fields) => part('loading', 'still being read', fields);

function makeLinks(hashscan) {
  const page = (kind, id) => ({ kind, id, text: id, url: `${hashscan}/${kind}/${id}` });
  return {
    account: (id) => (ID.test(String(id || '')) ? page('account', id) : null),
    token: (id) => (ID.test(String(id || '')) ? page('token', id) : null),
    contract: (id) => (ID.test(String(id || '')) ? page('contract', id) : null),
    topic: (id) => (ID.test(String(id || '')) ? page('topic', id) : null),
    /** A transaction: by its consensus time when known (HashScan's own address for it), else by its id. */
    tx: (txId, ts = null) => ({ kind: 'transaction', id: String(txId || ts), ts: ts || null, text: ts ? `transaction of ${utcText(ts, { seconds: true })}` : trimmed(txId, 8), short: trimmed(ts || txId, 8), url: `${hashscan}/transaction/${ts || txKey(txId)}` }),
    /** One message on a topic. */
    message: (ref) => ({ kind: 'message', id: `${ref.topicId}#${ref.sequenceNumber}`, topicId: ref.topicId, seq: ref.sequenceNumber, ts: ref.ts, text: `message ${ref.sequenceNumber} on ${ref.topicId}`, url: ref.url }),
    /** A fingerprint with no explorer page: shown trimmed, copied whole. */
    hash: (value) => ({ kind: 'hash', id: String(value), text: trimmed(value), url: null, copy: true }),
  };
}

// ---------------------------------------------------------------- venues and amounts

export function parseVenue(venueId) {
  const pool = /^hedera:saucerswap-v2:(0\.0\.\d+)$/.exec(venueId);
  if (pool) return { kind: 'pool', entity: pool[1] };
  const token = /^hedera:token:(0\.0\.\d+)$/.exec(venueId);
  if (token) return { kind: 'token', entity: token[1] };
  return { kind: 'other', entity: null };
}

function makeNaming(S) {
  const network = S.set.network;
  const net = NETWORKS[network];
  const symbolOf = (id) => {
    if (id === net.whbar) return 'HBAR';
    const t = S.tokens.get(id) || KNOWN_TOKENS[network]?.[id];
    return t ? t.symbol : null;
  };
  return (venueId) => {
    const v = parseVenue(venueId);
    if (v.kind === 'pool') {
      const read = S.pools.get(v.entity);
      if (read && !read.error) return { kind: 'pool', entity: v.entity, name: read.name, longName: read.longName };
      const known = KNOWN_POOLS[network]?.[v.entity];
      const s0 = known && symbolOf(known.token0);
      const s1 = known && symbolOf(known.token1);
      if (s0 && s1) return { kind: 'pool', entity: v.entity, name: `${s0} / ${s1}`, longName: `SaucerSwap V2 ${s0}/${s1} ${(known.feePips / 10000).toFixed(2)}% pool` };
      return { kind: 'pool', entity: v.entity, name: `Pool ${v.entity}`, longName: `SaucerSwap V2 pool ${v.entity}` };
    }
    if (v.kind === 'token') {
      const s = symbolOf(v.entity);
      return { kind: 'token', entity: v.entity, name: s || `Token ${v.entity}`, longName: `${s || `Token ${v.entity}`}, a token held in the agent's own account` };
    }
    return { kind: 'other', entity: null, name: venueId, longName: `${venueId} (a kind of venue this site does not read)` };
  };
}

function makeAmounts(S) {
  const network = S.set.network;
  const net = NETWORKS[network];
  /** Dollar price of a token now: USDC is a dollar; HBAR from the reference pool; others from a pool read here. */
  const priceNow = (token) => {
    if (token === net.usdc) return { usd: 1, source: 'USDC counted as one dollar, as the agent counts it' };
    if (token === 'HBAR' || token === net.whbar) return S.hbar && !S.hbar.error ? { usd: S.hbar.usd, source: S.hbar.source } : null;
    for (const pool of S.pools.values()) {
      if (!pool || pool.error) continue;
      const i = pool.tokens[0].id === token ? 0 : pool.tokens[1].id === token ? 1 : -1;
      if (i !== -1 && pool.prices[i] !== null) return { usd: pool.prices[i], source: `${pool.tokens[i].symbol} at the price in SaucerSwap pool ${pool.poolId} at the time of reading` };
    }
    return null;
  };
  /** An amount for reading. `priced`: 'now' (today's price), 'dollar-only' (only USDC gets a dollar value), or false. */
  const amount = (token, raw, priced = 'now') => {
    const isHbar = token === 'HBAR';
    const info = isHbar ? { symbol: 'HBAR', name: 'HBAR', decimals: 8 } : token === net.whbar ? { symbol: 'HBAR', name: 'HBAR (wrapped by SaucerSwap)', decimals: 8 } : S.tokens.get(token) || KNOWN_TOKENS[network]?.[token] || null;
    const r = BigInt(raw);
    if (!info) {
      return { token, symbol: null, name: null, decimals: null, raw: r.toString(), amount: null, text: `${r} smallest units of token ${token}`, usd: null, usdText: null, priceUsd: null, priceSource: null, priceWhy: 'its decimals were not read' };
    }
    const dec = decimalString(r, info.decimals);
    let p = null;
    let priceWhy = null;
    if (priced === 'now') {
      p = priceNow(token);
      if (!p) priceWhy = 'no pool this site reads gives it a dollar price';
    } else if (priced === 'dollar-only') {
      if (token === net.usdc) p = { usd: 1, source: 'USDC counted as one dollar, as the agent counts it' };
      else priceWhy = 'its dollar price at that moment is not on the record this site reads';
    }
    const usd = p ? (Number(r) / 10 ** info.decimals) * p.usd : null;
    return {
      token,
      symbol: info.symbol,
      name: info.name,
      decimals: info.decimals,
      raw: r.toString(),
      amount: dec,
      text: `${groupedString(r, info.decimals)} ${info.symbol}`,
      usd,
      usdText: usd === null ? null : usdText(usd),
      priceUsd: p ? p.usd : null,
      priceSource: p ? p.source : null,
      priceWhy,
    };
  };
  const sumUsd = (list) => (list.length && list.every((a) => typeof a.usd === 'number') ? list.reduce((s, a) => s + a.usd, 0) : list.length === 0 ? 0 : null);
  return { amount, priceNow, sumUsd };
}

// ---------------------------------------------------------------- the build

export function build(S) {
  const net = NETWORKS[S.set.network];
  const L = makeLinks(net.hashscan);
  const venue = makeNaming(S);
  const { amount, sumUsd } = makeAmounts(S);
  const nowMs = Date.now();
  const notReadList = [];
  const note = (where, why) => notReadList.push({ part: where, why });
  const set = S.set;
  const staged = set.kind === 'staged';

  // ---- the set and who
  const setOut = {
    name: S.setName,
    label: set.label,
    runLabel: set.runLabel || set.label,
    date: set.date || null,
    network: set.network,
    networkLabel: net.label,
    kind: set.kind,
    isTest: set.network !== 'mainnet',
    ended: !!set.ended,
    hasIds: S.hasIds,
    notice: !S.hasIds
      ? set.network === 'mainnet'
        ? 'The mainnet agent has not started yet. Its record appears here the moment it does.'
        : 'This run has no ids yet.'
      : staged
        ? `${set.label}: a staged test on Hedera's test network, with test money. It is not the live agent's result.`
        : set.network === 'testnet'
          ? "The test agent on Hedera's test network, with test money. It is not the live agent's result."
          : null,
  };

  if (!S.hasIds) {
    const why = setOut.notice;
    const empty = { list: [] };
    return {
      version: 1,
      setName: S.setName,
      readAt: new Date(nowMs).toISOString(),
      phase: 'full',
      set: setOut,
      who: notRead(why, { agent: null, owner: null, arbitrator: null, topics: { calls: null, books: null, governance: null }, network: set.network, sentence: why }),
      now: notRead(why, { asOf: null, wallet: [], positions: [], placedUsd: null, idleUsd: null, totalUsd: null, lastWriteAt: null, sentence: why }),
      pools: notRead(why, empty),
      leash: notRead(why, { inForce: null, history: [], policy: null, tier: null, requests: [], orders: [] }),
      calls: notRead(why, { list: [], newest: null, count: 0, complete: false }),
      closed: notRead(why, empty),
      books: notRead(why, { series: [], newest: null, sentence: null, chart: null }),
      governance: notRead(why, empty),
      timeline: notRead(why, empty),
      heir: notRead(why, { trials: [], current: null }),
      health: { readAt: new Date(nowMs).toISOString(), requests: S.mirror ? S.mirror.stats.requests : 0, firstScreenRequests: 0, failures: 0, notRead: [{ part: 'all', why }], skipped: [], pending: 0, mirror: net.mirror, lastError: null },
    };
  }

  const arbitrator = ID.test(set.arbitrator || '') ? set.arbitrator : null;
  const who = ok({
    agent: L.account(set.agent),
    owner: L.account(set.owner),
    arbitrator: arbitrator ? L.account(arbitrator) : null,
    arbitratorNote: arbitrator
      ? arbitrator === set.owner
        ? 'On the test network the owner also holds the arbitrator’s seat.'
        : null
      : 'The arbitrator is not named yet: until it is, no ruling counts.',
    network: set.network,
    networkLabel: net.label,
    topics: { calls: L.topic(set.topics.calls), books: L.topic(set.topics.books), governance: L.topic(set.topics.governance) },
    label: set.label,
    date: set.date || null,
    sentence: `The agent is account ${set.agent} on ${net.label}. Its owner is account ${set.owner}. It writes every call to topic ${set.topics.calls}, its books to topic ${set.topics.books}, and the owner's limits and orders go on topic ${set.topics.governance}.`,
  });

  // ---- the three topics
  const ctx = { agent: set.agent, hashscan: net.hashscan, nowMs };
  const topic = {};
  const skipped = [];
  let pending = 0;
  for (const name of ['calls', 'books', 'governance']) {
    const store = S.stores[name];
    if (!store.loaded) {
      topic[name] = { entries: [], read: false, why: store.error || 'still being read' };
      continue;
    }
    const r = entriesOf(store, name, ctx);
    topic[name] = { entries: r.entries, read: true, complete: store.complete, why: store.error };
    pending += r.pending;
    for (const s of r.skipped) skipped.push({ topic: name, seq: s.ref.sequenceNumber, at: s.ref.consensusAt, payer: s.payer, why: s.why, link: L.message(s.ref) });
  }

  // ---- governance
  let gov = null;
  let govWhy = null;
  if (topic.governance.read) {
    try {
      const periodMs = Math.round((set.challengeHours ?? 4) * 3600000);
      const nowIso = S.horizon ? consensusToIso(S.horizon) : new Date(nowMs).toISOString();
      gov = reduceGovernance(
        topic.governance.entries.map((e) => ({ msg: e.msg, ref: e.ref, payer: e.payer })),
        { owner: set.owner, arbitrator: arbitrator || '0.0.0', agent: set.agent, network: set.network, topicId: set.topics.governance, challengePeriodMs: periodMs, now: nowIso },
      );
    } catch (err) {
      govWhy = `the governance rules could not be applied (${err.message})`;
    }
  } else govWhy = topic.governance.why;
  const leashNow = gov && gov.leash ? gov.leash.leash : null;

  // policy history: each counted policy message (owner-paid), oldest first
  const policies = topic.governance.entries.filter((e) => e.msg.type === 'policy' && e.payer === set.owner).map((e) => ({ hash: e.msg.hash, at: e.ref.consensusAt, ref: e.ref }));
  const policyAt = (iso) => {
    let found = null;
    for (const p of policies) if (msOf(p.at) <= msOf(iso)) found = p;
    return found;
  };

  // ---- calls topic: calls, receipts, grades, everything else
  const callItems = [];
  const bySeq = new Map();
  const orphanReceipts = [];
  const gradeEntries = [];
  const otherCalls = [];
  for (const e of topic.calls.entries) {
    const m = e.msg;
    if (m.type === 'call') {
      const item = { call: m.call, ref: e.ref, chunks: e.chunks, receipts: [] };
      callItems.push(item);
      bySeq.set(m.call.seq, item);
    } else if (m.type === 'receipt') {
      const r = { ...m, ref: e.ref };
      const owner = bySeq.get(m.callSeq);
      if (owner) owner.receipts.push(r);
      else orphanReceipts.push(r);
    } else if (m.type === 'profile') gradeEntries.push({ ...m, ref: e.ref });
    else otherCalls.push({ msg: m, ref: e.ref });
  }
  callItems.sort((a, b) => a.call.seq - b.call.seq);

  // ---- receipts, worked out from their transactions
  const receiptOut = (r, callWord) => {
    const v = venue(r.venueId);
    const rec = S.txs.get(r.txId);
    const base = {
      action: r.action,
      actionText: actionText(r.action, v.kind),
      venueId: r.venueId,
      txId: r.txId,
      consensusAt: r.consensusAt,
      staged: r.drill === true,
      link: L.tx(r.txId, rec && rec.ok ? rec.effect.ts : null),
      messageLink: L.message(r.ref),
      out: [],
      in: [],
      networkFee: null,
      pool: null,
      venueFee: null,
      usd: { out: null, in: null, complete: false, note: null },
    };
    if (!rec) return { ...base, state: S.phase === 'full' ? 'not-read' : 'loading', why: S.phase === 'full' ? S.txErrors.get(r.txId) || 'its transaction was not read' : 'still being read' };
    if (!rec.ok) return { ...base, state: 'not-read', why: `its transaction could not be read: ${rec.why}` };
    const fx = rec.effect;
    const out = [];
    const inn = [];
    if (fx.hbar < 0n) out.push(amount('HBAR', -fx.hbar, 'dollar-only'));
    if (fx.hbar > 0n) inn.push(amount('HBAR', fx.hbar, 'dollar-only'));
    for (const [token, amt] of Object.entries(fx.tokens)) {
      if (amt < 0n) out.push(amount(token, -amt, 'dollar-only'));
      else inn.push(amount(token, amt, 'dollar-only'));
    }
    let pool = null;
    let venueFee = null;
    if (fx.pool) {
      const put = [];
      const took = [];
      for (const [token, amt] of Object.entries(fx.pool.tokens)) {
        if (amt > 0n) put.push(amount(token, amt, 'dollar-only'));
        else took.push(amount(token, -amt, 'dollar-only'));
      }
      pool = { put, took };
      if (r.action === 'enter' && v.kind === 'pool' && fx.hbar < 0n) {
        const wh = fx.pool.tokens[net.whbar] && fx.pool.tokens[net.whbar] > 0n ? fx.pool.tokens[net.whbar] : 0n;
        const fee = -fx.hbar - wh;
        if (fee > 0n) venueFee = amount('HBAR', fee, 'dollar-only');
      }
    }
    const usdOut = out.filter((a) => a.usd !== null).reduce((s, a) => s + a.usd, 0);
    const usdIn = inn.filter((a) => a.usd !== null).reduce((s, a) => s + a.usd, 0);
    const complete = [...out, ...inn].every((a) => a.usd !== null);
    const positionTokens = fx.nfts.filter((n) => n.token === net.positionNft);
    // An enter that brought in no position token added to the position already open there.
    const opened = positionTokens.some((n) => n.dir === 'in');
    return {
      ...base,
      state: 'ok',
      why: null,
      out,
      in: inn,
      networkFee: amount('HBAR', fx.fee, false),
      pool,
      venueFee,
      positionTokens,
      usd: {
        out: out.some((a) => a.usd !== null) ? usdOut : null,
        in: inn.some((a) => a.usd !== null) ? usdIn : null,
        complete,
        note: complete ? null : 'Only USDC is given a dollar value here: the dollar price of the other tokens at that moment is not on the record this site reads.',
      },
      sentence: receiptSentence(r.action, v, out, inn, pool, venueFee, opened),
    };
  };

  const calls = callItems.map((item) => {
    const c = item.call;
    const v = venue(c.venueId);
    const pol = policyAt(item.ref.consensusAt);
    const by = c.decidedBy;
    return {
      seq: c.seq,
      at: c.at,
      publishedAt: item.ref.consensusAt,
      word: c.word,
      wordMeaning: WORDS[c.word],
      fractionBps: c.fractionBps ?? null,
      share: c.word === 'PARTIAL' ? shareText(c.fractionBps) : c.word === 'LEAVE' ? 'all' : null,
      venueId: c.venueId,
      venueName: v.name,
      venueLongName: v.longName,
      venueKind: v.kind,
      reason: c.reason,
      kind: c.kind,
      kindText: CALL_KINDS[c.kind],
      decidedBy:
        by.by === 'model'
          ? { by: 'model', model: by.model, rule: null, text: `Decided by the agent's model, ${by.model}, as the log names it.`, promptHash: by.promptHash, thresholdsHash: by.thresholdsHash ?? null }
          : { by: 'rule', model: null, rule: by.rule, text: `Decided by a fixed rule, not the model: ${RULES[by.rule] || by.rule}.` },
      lookups: (c.lookups || []).map((l) => ({ ...l, text: lookupText(l) })),
      lookupsDropped: (c.lookupsDropped || []).map((l) => ({ ...l, text: lookupText(l) })),
      evidence: c.evidence.map((e) => ({ what: e.what, url: e.url, at: e.at ?? null })),
      staged: c.drill === true,
      leashVersion: c.leashVersion,
      policyHash: c.policyHash,
      policyFingerprint: L.hash(c.policyHash),
      policyMatches: pol ? pol.hash === c.policyHash : null,
      expects: c.expects ?? null,
      receipts: item.receipts.map((r) => receiptOut(r, c.word)),
      title: `Call ${c.seq}: ${c.word}${c.word === 'PARTIAL' && c.fractionBps ? `, ${shareText(c.fractionBps)}` : ''}, on ${v.name}`,
      links: { message: L.message(item.ref), parts: item.chunks > 1 && item.ref.firstUrl ? [{ ...L.message(item.ref), url: item.ref.firstUrl, text: `first part of message ${item.ref.sequenceNumber}` }, L.message(item.ref)] : [L.message(item.ref)] },
    };
  });
  const callsPart = !topic.calls.read
    ? S.phase === 'first' && !S.stores.calls.error
      ? loading({ list: [], newest: null, count: 0, complete: false })
      : notRead(`the calls topic could not be read: ${topic.calls.why}`, { list: [], newest: null, count: 0, complete: false })
    : ok({
        list: calls,
        newest: calls.length ? calls[calls.length - 1] : null,
        count: calls.length,
        complete: topic.calls.complete,
        sentence: calls.length === 0 ? 'The agent has made no call yet on this record.' : null,
        orphanReceipts: orphanReceipts.map((r) => receiptOut(r, null)),
        wordsExplained: WORDS,
      });
  if (topic.calls.read && !topic.calls.complete) note('calls', 'older messages of the calls topic are still being read');

  // ---- placements from entry to exit (closed), and the open ones' start
  // An enter while a placement is open adds to it: its amounts, venue fee, link and call are kept beside the first's.
  const placements = [];
  const openBy = new Map(); // venueId -> placement
  for (const c of calls) {
    for (const r of c.receipts) {
      const v = venue(r.venueId);
      let p = openBy.get(r.venueId);
      if (r.action === 'enter') {
        if (!p) {
          p = { venueId: r.venueId, venueName: v.name, kind: v.kind, serial: null, openedAt: r.consensusAt, openedBy: callRef(c), addedBy: [], wentIn: [], wentInWhy: null, venueFees: [], entryLinks: [], legs: [], fees: [], closedAt: null, closedBy: null };
          openBy.set(r.venueId, p);
          placements.push(p);
        } else if (!(p.openedBy && p.openedBy.seq === c.seq) && !p.addedBy.some((a) => a.seq === c.seq)) p.addedBy.push(callRef(c));
        if (r.state === 'ok') {
          const into = v.kind === 'pool' && r.pool ? r.pool.put : r.out;
          // A placement first seen through an exit or a collect held money from before this record, so what went in
          // in all stays not known.
          if (p.wentIn) p.wentIn.push(...into);
          if (r.venueFee) p.venueFees.push(r.venueFee);
          const tokenIn = (r.positionTokens || []).find((n) => n.dir === 'in');
          if (tokenIn) p.serial = tokenIn.serial;
        } else p.wentInWhy = r.why;
        p.entryLinks.push(r.link);
      } else if (r.action === 'exit' || r.action === 'collect') {
        if (!p) {
          p = {
            venueId: r.venueId,
            venueName: v.name,
            kind: v.kind,
            serial: null,
            openedAt: null,
            openedBy: null,
            addedBy: [],
            wentIn: null,
            wentInWhy: 'No entry is on this record: the money was in this venue before the first call on this record.',
            venueFees: [],
            entryLinks: [],
            legs: [],
            fees: [],
            closedAt: null,
            closedBy: null,
          };
          openBy.set(r.venueId, p);
          placements.push(p);
        }
        const leg = { seq: c.seq, word: c.word, at: r.consensusAt, action: r.action, state: r.state, why: r.why, in: r.state === 'ok' ? r.in : [], out: r.state === 'ok' ? r.out : [], link: r.link };
        if (r.action === 'collect') p.fees.push(leg);
        else p.legs.push(leg);
        if (r.action === 'exit' && (c.word === 'LEAVE' || c.fractionBps === 10000)) {
          p.closedAt = r.consensusAt;
          p.closedBy = callRef(c);
          openBy.delete(r.venueId);
        }
      }
    }
  }
  const closedList = placements
    .filter((p) => p.closedAt)
    .map((p) => {
      const cameOut = mergeAmounts(p.legs.flatMap((l) => l.in), amount);
      const heldMs = p.openedAt ? msOf(p.closedAt) - msOf(p.openedAt) : null;
      return {
        venueId: p.venueId,
        venueName: p.venueName,
        kind: p.kind,
        serial: p.serial,
        openedAt: p.openedAt,
        openedBy: p.openedBy,
        addedBy: p.addedBy,
        closedAt: p.closedAt,
        closedBy: p.closedBy,
        heldMs,
        heldText: heldMs === null ? null : spanText(heldMs),
        wentIn: p.wentIn ? mergeAmounts(p.wentIn, amount) : null,
        wentInWhy: p.wentIn ? p.wentInWhy : p.wentInWhy,
        venueFee: mergeAmounts(p.venueFees, amount)[0] || null,
        cameOut,
        legs: p.legs,
        feesCollected: p.fees,
        usdIn: p.wentIn ? sumKnown(p.wentIn) : null,
        usdOut: sumKnown(cameOut),
        usdNote: 'Only USDC is counted in dollars here; HBAR and other tokens are shown as amounts.',
        sentence: closedSentence(p, cameOut),
        entryLinks: p.entryLinks,
        links: [...p.entryLinks, ...p.legs.map((l) => l.link)].filter(Boolean),
      };
    });
  const stillOpen = placements.filter((p) => !p.closedAt);

  // ---- grades
  const gradesByVenue = new Map();
  for (const g of gradeEntries) {
    const list = gradesByVenue.get(g.venueId) || [];
    list.push({ letter: g.grade, at: g.at, publishedAt: g.ref.consensusAt, staged: g.drill === true, hash: g.hash, link: L.message(g.ref), fingerprint: L.hash(g.hash) });
    gradesByVenue.set(g.venueId, list);
  }

  // ---- now: wallet and positions
  let nowPart;
  const positionsOut = [];
  if (!S.account) {
    nowPart = S.accountError
      ? notRead(`the agent's account could not be read: ${S.accountError}`, { wallet: [], positions: [] })
      : loading({ wallet: [], positions: [] });
  } else {
    const acct = S.account;
    const leashVenues = new Set(leashNow ? leashNow.allowedVenues : []);
    const tokenVenues = new Map();
    for (const id of new Set([...(leashNow ? leashNow.allowedVenues : []), ...calls.map((c) => c.venueId)])) {
      const v = parseVenue(id);
      if (v.kind === 'token') tokenVenues.set(v.entity, id);
    }
    const wallet = [];
    const hbarAmt = amount('HBAR', acct.tinybar);
    wallet.push({ ...hbarAmt, note: `${groupedString(net.feeReserveTinybar, 8)} HBAR of it is kept back to pay the network fees of leaving.` });
    for (const t of acct.tokens) {
      if (t.amount === 0n) continue;
      const info = S.tokens.get(t.token) || KNOWN_TOKENS[set.network]?.[t.token];
      if (info && info.type === 'NON_FUNGIBLE_UNIQUE') continue;
      if (tokenVenues.has(t.token)) continue; // a held-token venue counts as placed, below
      wallet.push(amount(t.token, t.amount));
    }
    // pool positions
    const tokensRead = S.positions;
    let positionsWhy = null;
    if (!tokensRead) positionsWhy = S.phase === 'first' ? 'still being read' : S.positionsError || 'the position tokens were not read';
    else {
      for (const raw of tokensRead.open) {
        const w = S.worked.get(raw.serial);
        const poolId = S.poolOfSerial.get(raw.serial);
        const pool = poolId ? S.pools.get(poolId) : null;
        const venueId = poolId ? `hedera:saucerswap-v2:${poolId}` : null;
        const placement = stillOpen.find((p) => p.venueId === venueId && (p.serial === null || p.serial === raw.serial));
        const base = {
          kind: 'pool',
          venueId,
          venueName: venueId ? venue(venueId).name : null,
          venueLongName: venueId ? venue(venueId).longName : null,
          inThisRecord: venueId ? leashVenues.has(venueId) || calls.some((c) => c.venueId === venueId) : false,
          serial: raw.serial,
          positionLink: { ...L.token(net.positionNft), id: `${net.positionNft}/${raw.serial}`, text: `position ${raw.serial}`, url: `${net.hashscan}/token/${net.positionNft}/${raw.serial}` },
          openedAt: placement ? placement.openedAt : raw.broughtInAt ? consensusToIso(raw.broughtInAt) : null,
          openedBy: placement ? placement.openedBy : null,
          addedBy: placement ? placement.addedBy : [],
          openedNote: placement ? null : 'The call that opened it is not on this record.',
        };
        if (!w || w.error || !pool || pool.error) {
          const why = (w && w.error) || (pool && pool.error) || (poolId ? 'still being read' : 'its pool could not be found');
          note(`now.positions[${raw.serial}]`, why);
          positionsOut.push({ ...base, state: 'not-read', why, amounts: [], valueUsd: null, range: null, fees: null });
          continue;
        }
        const amounts = pool.tokens.map((t, i) => amount(t.id, w.amounts[i]));
        const fees = w.fees ? pool.tokens.map((t, i) => amount(t.id, w.fees[i])) : null;
        if (!w.fees) note(`now.positions[${raw.serial}].fees`, w.feesWhy);
        const lower = pool.edge(w.tickLower);
        const upper = pool.edge(w.tickUpper);
        const lo = Math.min(lower, upper);
        const hi = Math.max(lower, upper);
        const unit = `${pool.quote.quote.symbol} per ${pool.quote.base.symbol}`;
        positionsOut.push({
          ...base,
          state: 'ok',
          why: null,
          poolName: pool.name,
          amounts,
          valueUsd: w.valueUsd,
          valueText: usdText(w.valueUsd),
          valueNote: 'The two amounts and the fees owed, at the pool’s prices now, as the agent values a position.',
          fees,
          feesUsd: fees ? sumUsd(fees) : null,
          feesFrom: w.feesFrom,
          feesWhy: w.feesWhy,
          range: {
            tickLower: w.tickLower,
            tickUpper: w.tickUpper,
            lower: lo,
            upper: hi,
            now: pool.quote.value,
            unit,
            inRange: w.inRange,
            text: `It earns fees while 1 ${pool.quote.base.symbol} costs between ${priceText(lo)} and ${priceText(hi)} ${pool.quote.quote.symbol}. Now it costs ${priceText(pool.quote.value)}, ${w.inRange ? 'inside that range' : 'outside that range, so it earns nothing until the price comes back'}.`,
          },
          sentence: `${amounts.map((a) => a.text).join(' and ')} in the ${pool.name} pool${w.valueUsd !== null ? `, worth ${usdText(w.valueUsd)} now` : ''}.`,
          links: [L.contract(pool.poolId), base.positionLink],
        });
      }
    }
    // held-token venues
    for (const [tokenId, venueId] of tokenVenues) {
      const t = acct.tokens.find((x) => x.token === tokenId);
      if (!t || t.amount === 0n) continue;
      const a = amount(tokenId, t.amount);
      const placement = stillOpen.find((p) => p.venueId === venueId);
      positionsOut.push({
        kind: 'token',
        state: 'ok',
        why: null,
        venueId,
        venueName: venue(venueId).name,
        venueLongName: venue(venueId).longName,
        inThisRecord: leashVenues.has(venueId) || calls.some((c) => c.venueId === venueId),
        serial: null,
        amounts: [a],
        valueUsd: a.usd,
        valueText: a.usdText,
        valueNote: a.usd === null ? `It has no dollar price here: ${a.priceWhy}.` : `At ${a.priceSource}.`,
        fees: null,
        range: null,
        openedAt: placement ? placement.openedAt : null,
        openedBy: placement ? placement.openedBy : null,
        addedBy: placement ? placement.addedBy : [],
        openedNote: placement && placement.openedBy ? null : 'The call that put this money in is not on this record.',
        sentence: `${a.text} held in the account${a.usd !== null ? `, worth ${usdText(a.usd)} now` : ''}.`,
        links: [L.token(tokenId)],
      });
    }
    const placedKnown = positionsWhy === null && positionsOut.every((p) => typeof p.valueUsd === 'number');
    const placedUsd = placedKnown ? positionsOut.reduce((s, p) => s + p.valueUsd, 0) : null;
    const idleUsd = sumUsd(wallet);
    const lastWrite = lastWriteOf(S, set.agent);
    const shared = S.sharedWith.length > 0;
    nowPart = part(positionsWhy && positionsWhy !== 'still being read' ? 'not-read' : positionsWhy ? 'loading' : 'ok', positionsWhy && positionsWhy !== 'still being read' ? `the positions could not be read: ${positionsWhy}` : positionsWhy, {
      asOf: acct.balanceTs ? consensusToIso(acct.balanceTs) : null,
      account: L.account(acct.account),
      sharedAccount: shared,
      accountNote: shared
        ? `This is the account as it is now. The same test account ran ${S.sharedWith.length === 1 ? 'another run' : 'other runs'} too, so what it holds now is not what it held during this run.`
        : null,
      wallet,
      positions: positionsOut,
      placedUsd,
      placedText: usdText(placedUsd),
      placedWhy: placedKnown ? null : positionsWhy || 'the dollar value of a position could not be worked out',
      idleUsd,
      idleText: usdText(idleUsd),
      idleWhy: idleUsd === null ? 'a token in the account has no dollar price here' : null,
      totalUsd: placedUsd !== null && idleUsd !== null ? placedUsd + idleUsd : null,
      totalText: placedUsd !== null && idleUsd !== null ? usdText(placedUsd + idleUsd) : null,
      feeReserve: amount('HBAR', net.feeReserveTinybar),
      closedPositionTokens: tokensRead ? tokensRead.closed.length : null,
      gifts: tokensRead ? tokensRead.gifts.map((g) => ({ serial: g.serial, from: L.account(g.payer), why: 'Someone else sent this position token to the account. The agent does not count it as its own.' })) : [],
      unreadPositionTokens: tokensRead ? tokensRead.unread : [],
      lastWriteAt: lastWrite ? lastWrite.at : null,
      lastWriteAgo: lastWrite ? agoText(lastWrite.at, nowMs) : null,
      lastWriteLink: lastWrite ? { kind: 'message', id: `${lastWrite.topic}#${lastWrite.seq}`, topicId: lastWrite.topic, seq: lastWrite.seq, ts: lastWrite.ts, text: `message ${lastWrite.seq} on ${lastWrite.topic}`, url: `${net.hashscan}/transaction/${lastWrite.ts}` } : null,
      sentence: nowSentence(positionsOut, placedUsd, idleUsd),
    });
    for (const u of tokensRead ? tokensRead.unread : []) note(`now.positionTokens[${u.serial}]`, u.why);
  }

  // ---- pools ("active pools"): every venue the leash allows, and any other venue graded or called on this record
  const venueIds = [];
  const add = (id) => {
    if (!venueIds.includes(id)) venueIds.push(id);
  };
  for (const id of leashNow ? leashNow.allowedVenues : []) add(id);
  for (const c of calls) add(c.venueId);
  for (const id of gradesByVenue.keys()) add(id);
  const poolsList = venueIds.map((venueId) => {
    const v = venue(venueId);
    const grades = gradesByVenue.get(venueId) || [];
    const newest = grades.length ? grades[grades.length - 1] : null;
    const lastCall = [...calls].reverse().find((c) => c.venueId === venueId) || null;
    const inLeash = leashNow ? leashNow.allowedVenues.includes(venueId) : false;
    const marketPoolId = v.kind === 'pool' ? v.entity : v.kind === 'token' ? S.tokenPools[v.entity] || null : null;
    const pool = marketPoolId ? S.pools.get(marketPoolId) : null;
    let market = null;
    let marketWhy = null;
    if (v.kind === 'other') marketWhy = 'only SaucerSwap V2 pools and tokens held on Hedera are read here';
    else if (!marketPoolId) marketWhy = 'the pool this token is bought and sold through is not on the public log, and the site does not name one for it';
    else if (!pool) marketWhy = S.phase === 'first' ? 'still being read' : 'not read';
    else if (pool.error) marketWhy = `its pool could not be read: ${pool.error}`;
    else {
      const reserves = pool.reserves ? pool.tokens.map((t, i) => amount(t.id, pool.reserves[i])) : null;
      const tvl = reserves ? sumUsd(reserves) : null;
      market = {
        poolId: pool.poolId,
        poolName: pool.name,
        poolLongName: pool.longName,
        poolLink: L.contract(pool.poolId),
        feePct: pool.feePips / 10000,
        feeText: `${(pool.feePips / 10000).toFixed(2)}% of each trade goes to the pool's providers`,
        price: pool.quote.value,
        priceText: pool.quote.value ? `1 ${pool.quote.base.symbol} = ${priceText(pool.quote.value)} ${pool.quote.quote.symbol}` : null,
        priceUnit: `${pool.quote.quote.symbol} per ${pool.quote.base.symbol}`,
        tick: pool.tick,
        reserves,
        reservesWhy: reserves ? null : S.phase === 'full' ? 'the pool’s balances could not be read just now' : 'still being read',
        tvlUsd: tvl,
        tvlText: usdText(tvl),
        sentence: reserves ? `The pool holds ${reserves.map((a) => a.text).join(' and ')}${tvl !== null ? `, about ${usdText(tvl)} in all` : ''}.` : null,
        tradesThrough: v.kind === 'token' ? `This token is bought and sold through pool ${pool.poolId}.` : null,
      };
    }
    if (marketWhy && marketWhy !== 'still being read') note(`pools[${venueId}].market`, marketWhy);
    const held = positionsOut.filter((p) => p.venueId === venueId);
    const heldUsd = held.length && held.every((p) => typeof p.valueUsd === 'number') ? held.reduce((s, p) => s + p.valueUsd, 0) : held.length ? null : 0;
    const tokens = v.kind === 'pool' && pool && !pool.error ? pool.tokens.map((t) => ({ id: t.id, symbol: t.symbol, name: t.name, link: L.token(t.id) })) : v.kind === 'token' ? [{ id: v.entity, symbol: venue(venueId).name, name: (S.tokens.get(v.entity) || {}).name || null, link: L.token(v.entity) }] : [];
    return {
      venueId,
      kind: v.kind,
      name: v.name,
      longName: v.longName,
      inLeash,
      leashNote: inLeash ? null : 'The leash in force does not list this venue, so no money may go in. It is shown because the agent graded it or called on it.',
      contract: v.kind === 'pool' ? L.contract(v.entity) : v.kind === 'token' ? L.token(v.entity) : null,
      tokens,
      grade: newest ? { ...newest, meaning: gradeMeaning(newest.letter, leashNow), capUsd: leashNow ? leashNow.maxUsdByGrade[newest.letter] : null } : null,
      gradeWhy: newest ? null : 'no grade for this venue is on this record yet',
      scores: null,
      scoresWhy: 'The public log carries the grade and a fingerprint of the full risk profile, not its four part scores (safety, price, profit, sentiment), so they are not shown.',
      grades,
      gradeStory: gradeStory(grades),
      lastCall: lastCall ? { seq: lastCall.seq, word: lastCall.word, share: lastCall.share, at: lastCall.at, publishedAt: lastCall.publishedAt, reason: lastCall.reason, decidedBy: lastCall.decidedBy, staged: lastCall.staged, link: lastCall.links.message } : null,
      held: held.map((p) => ({ serial: p.serial, amounts: p.amounts, valueUsd: p.valueUsd, valueText: p.valueText, inRange: p.range ? p.range.inRange : null })),
      heldUsd,
      heldSentence: held.length === 0 ? (S.account && S.positions ? 'The agent holds nothing here now.' : null) : held.map((p) => p.sentence).join(' '),
      market,
      marketWhy,
    };
  });
  const poolsPart = !topic.governance.read && !topic.calls.read ? (S.phase === 'first' ? loading({ list: [] }) : notRead('neither the leash nor the calls could be read, so the venues are not known', { list: [] })) : ok({ list: poolsList, sentence: poolsList.length === 0 ? 'No venue is named on this record yet.' : null });

  // ---- leash
  let leashPart;
  if (!gov) {
    leashPart = !topic.governance.read && S.phase === 'first' && !S.stores.governance.error ? loading({ inForce: null, history: [], requests: [], orders: [] }) : notRead(govWhy || 'the governance topic could not be read', { inForce: null, history: [], requests: [], orders: [] });
  } else {
    const nameOf = (id) => venue(id).name;
    const inForce = gov.leash
      ? {
          version: gov.leash.leash.version,
          since: gov.leash.since,
          via: gov.leash.via,
          viaText: LEASH_VIA[gov.leash.via] || gov.leash.via,
          signedBy: L.account(gov.leash.signedBy),
          signedByRole: roleOf(gov.leash.signedBy, set, arbitrator),
          link: L.message(gov.leash.logRef),
          note: gov.leash.note ?? null,
          numbers: { ...gov.leash.leash },
          allowedVenues: gov.leash.leash.allowedVenues.map((id) => ({ venueId: id, name: nameOf(id) })),
          sentences: leashSentences(gov.leash.leash, nameOf),
          exitOnly: gov.leash.leash.exitOnly,
          lossStopPct: gov.leash.leash.lossStopPct,
        }
      : null;
    const tierN = set.network === 'mainnet' && gov.leash ? tierOfTotal(gov.leash.leash.maxTotalUsd, 1) : null;
    const lastPolicy = policies.length ? policies[policies.length - 1] : null;
    const callsWithPolicy = calls.filter((c) => c.policyMatches !== null);
    const mismatched = calls.filter((c) => c.policyMatches === false);
    leashPart = ok({
      inForce,
      sentence: inForce ? null : 'No leash is in force yet: until the owner signs one, the agent may put no money anywhere.',
      history: gov.leashHistory.map((h) => ({
        version: h.leash.version,
        at: h.since,
        via: h.via,
        title: leashTitle(h, set),
        by: L.account(h.signedBy),
        byRole: roleOf(h.signedBy, set, arbitrator),
        note: h.note ?? null,
        totalUsd: h.leash.maxTotalUsd,
        exitOnly: h.leash.exitOnly,
        link: L.message(h.logRef),
      })),
      policy: lastPolicy
        ? {
            hash: lastPolicy.hash,
            fingerprint: L.hash(lastPolicy.hash),
            since: lastPolicy.at,
            link: L.message(lastPolicy.ref),
            callsMatch: callsWithPolicy.length === 0 ? null : mismatched.length === 0,
            sentence:
              callsWithPolicy.length === 0
                ? 'The owner posted the fingerprint of the written policy the agent must follow. No call has named it yet.'
                : mismatched.length === 0
                  ? `The owner posted the fingerprint of the written policy the agent must follow, and every call on this record names that same fingerprint.`
                  : `The owner posted the fingerprint of the written policy, but ${mismatched.length === 1 ? 'call' : 'calls'} ${mismatched.map((c) => c.seq).join(', ')} name${mismatched.length === 1 ? 's' : ''} a different one.`,
          }
        : null,
      policyWhy: lastPolicy ? null : 'The owner has not posted the policy’s fingerprint on this record. Until it is there, the agent puts no money in.',
      tier: tierN,
      tierWhy: tierN === null ? (set.network === 'mainnet' ? 'no leash is in force' : 'On a test network the tier ladder is scaled by a setting that is not on the public log, so no tier is stated.') : null,
      tierSentence: tierN !== null ? (tierN === 0 ? 'The leash is under the first tier of the ladder the policy publishes.' : `The leash stands on tier ${tierN} of the ladder the policy publishes ($500, $1,000, $2,500, $5,000, then doubling). The agent earns the next tier by its record.`) : null,
      exitOnly: inForce ? inForce.exitOnly : null,
      exitOnlySentence: inForce ? (inForce.exitOnly ? `Exit-only is on. ${EXIT_ONLY}` : `Exit-only is off. ${EXIT_ONLY}`) : EXIT_ONLY,
      challengeHours: set.challengeHours ?? 4,
      challengeSentence: challengeSentence(set.challengeHours ?? 4),
      requests: gov.proposals.map((p) => ({
        id: p.proposal.id,
        kind: p.proposal.kind,
        at: p.waitFrom,
        state: p.state,
        stateText: { waiting: 'waiting for objections', challenged: 'objected to; waiting for the arbitrator', 'in-force': 'in force', rejected: 'not in force' }[p.state],
        how: p.how ?? null,
        why: p.why ?? null,
        promise: p.proposal.promise ?? null,
        challengeEndsAt: p.challengeEndsAt,
        challenges: p.challenges.map((c) => ({ by: L.account(c.payer), reason: c.reason, link: L.message(c.ref) })),
        ruling: p.ruling ? { upheld: p.ruling.upheld, note: p.ruling.note, link: L.message(p.ruling.ref) } : null,
        link: L.message(p.ref),
      })),
      orders: gov.ownerOrders.map((o) => ({ what: o.what, note: o.note, at: o.ref.consensusAt, link: L.message(o.ref) })),
      notes: gov.ownerNotes.map((o) => ({ what: o.what, note: o.note, at: o.ref.consensusAt, link: L.message(o.ref) })),
      nextChangeAt: gov.nextChangeAt,
      explained: 'The leash is the set of limits the owner signs on the public log: where the agent may put money, how much, and when it must stop. The agent cannot act outside it.',
    });
  }

  // ---- books
  let booksPart;
  if (!topic.books.read) {
    booksPart = S.phase === 'first' && !S.stores.books.error ? loading({ series: [], newest: null, sentence: null, chart: null }) : notRead(`the books topic could not be read: ${topic.books.why}`, { series: [], newest: null, sentence: null, chart: null });
  } else {
    const series = topic.books.entries
      .filter((e) => e.msg.type === 'books')
      .map((e) => {
        const m = e.msg;
        const parsed = parseStatement(m.statement);
        return {
          seq: e.ref.sequenceNumber,
          at: m.at,
          publishedAt: e.ref.consensusAt,
          t: msOf(m.at),
          staged: m.drill === true,
          valueUsd: m.capital.nowUsd,
          holdUsd: m.capital.holdUsd,
          startUsd: m.capital.startUsd,
          ghostUsd: m.capital.ghostUsd,
          twinUsd: m.capital.twinUsd,
          revenueUsd: m.totals.revenueUsd,
          costUsd: m.totals.costUsd,
          profitUsd: m.totals.operatingProfitUsd,
          modelCostUsd: parsed ? parsed.modelUsd : null,
          modelCostIsEstimate: true,
          outsidePayers: parsed ? parsed.payers : null,
          poolFeesUsd: parsed ? parsed.poolFeesUsd : null,
          statement: m.statement ?? null,
          hash: m.hash,
          fingerprint: L.hash(m.hash),
          link: L.message(e.ref),
        };
      });
    const newest = series.length ? series[series.length - 1] : null;
    const values = series.flatMap((p) => [p.valueUsd, p.holdUsd]);
    booksPart = ok({
      series,
      newest,
      count: series.length,
      complete: topic.books.complete,
      sentence: newest
        ? `At ${utcText(newest.at)} the book was worth ${usdText(newest.valueUsd)}; holding what it started with would be worth ${usdText(newest.holdUsd)}. So far it has earned ${usdText(newest.revenueUsd)} and spent ${usdText(newest.costUsd)}${newest.modelCostUsd !== null ? `, of which ${usdText(newest.modelCostUsd)} is the model’s cost, an estimate` : ''}.`
        : 'No books have been published on this record yet.',
      explained: 'Every hour or so the agent publishes its books: what its money is worth, what it would be worth had it just held, and what it has earned and spent. The model’s cost is counted as a cost at list price, as an estimate, though the owner’s plan pays for it.',
      chart: series.length
        ? {
            points: series.map((p) => ({ t: p.t, at: p.at, value: p.valueUsd, hold: p.holdUsd, cost: p.costUsd, revenue: p.revenueUsd })),
            min: Math.min(...values),
            max: Math.max(...values),
            first: series[0].at,
            last: newest.at,
            lines: { value: 'what the book is worth', hold: 'what holding the starting tokens would be worth' },
          }
        : null,
    });
  }

  // ---- governance lines
  const ignoredBySeq = new Map((gov ? gov.ignored : []).map((i) => [i.ref.sequenceNumber, i.why]));
  const govLines = topic.governance.entries.map((e) => {
    const whyNot = ignoredBySeq.get(e.ref.sequenceNumber) ?? null;
    const t = govLine(e, set, arbitrator, venue, gov);
    return {
      seq: e.ref.sequenceNumber,
      at: e.ref.consensusAt,
      type: e.msg.type,
      title: t.title,
      detail: t.detail,
      by: L.account(e.payer),
      byRole: roleOf(e.payer, set, arbitrator),
      counted: whyNot === null,
      whyNotCounted: whyNot,
      staged: e.msg.drill === true,
      link: L.message(e.ref),
      target: e.msg.type === 'bypass' ? e.msg.target : null,
    };
  });
  for (const s of skipped.filter((x) => x.topic === 'governance')) {
    govLines.push({ seq: s.seq, at: s.at, type: 'unreadable', title: 'A message that is not a Stakeout message', detail: s.why, by: L.account(s.payer), byRole: roleOf(s.payer, set, arbitrator), counted: false, whyNotCounted: s.why, staged: false, link: s.link });
  }
  govLines.sort((a, b) => a.seq - b.seq);
  const governancePart = topic.governance.read
    ? ok({ list: govLines, complete: topic.governance.complete, explained: 'The governance topic is open to anyone. Only the owner’s messages set the limits and give orders, only the agent may ask for more, and only the arbitrator’s rulings count. Anything else is shown and marked as not counted.' })
    : S.phase === 'first' && !S.stores.governance.error
      ? loading({ list: [] })
      : notRead(`the governance topic could not be read: ${topic.governance.why}`, { list: [] });

  // ---- timeline
  const events = [];
  const ev = (e) => events.push(e);
  for (const g of govLines) ev({ key: `governance:${g.seq}`, at: g.at, kind: g.type === 'leash' || g.type === 'approval' ? (g.type === 'leash' ? 'leash' : 'order') : g.type, title: g.title, detail: g.detail + (g.counted ? '' : ` It did not count: ${g.whyNotCounted}`), by: g.byRole, links: [g.link], staged: g.staged });
  for (const [venueId, list] of gradesByVenue) for (const g of list) ev({ key: `grade:${g.link.seq}`, at: g.publishedAt, kind: 'grade', title: `The agent graded ${venue(venueId).name}: ${g.letter}`, detail: gradeMeaning(g.letter, leashNow), by: 'agent', links: [g.link], staged: g.staged });
  for (const c of calls) {
    ev({ key: `call:${c.seq}`, at: c.publishedAt, kind: 'call', title: c.title, detail: c.reason, by: c.decidedBy.by === 'model' ? 'agent' : 'rule', links: [c.links.message], staged: c.staged });
    for (const r of c.receipts) ev({ key: `receipt:${r.messageLink.seq}`, at: r.consensusAt, kind: 'move', title: r.sentence || `${r.actionText} (${venue(r.venueId).name})`, detail: r.state === 'ok' ? null : r.why, by: 'agent', links: [r.link, r.messageLink], staged: r.staged });
  }
  for (const p of closedList) ev({ key: `closed:${p.venueId}:${p.closedAt}`, at: p.closedAt, kind: 'closed', title: `Left ${p.venueName}${p.heldText ? ` after ${p.heldText}` : ''}`, detail: p.sentence, by: 'agent', links: p.links, staged: staged });
  if (booksPart.state === 'ok') for (const b of booksPart.series) ev({ key: `books:${b.seq}`, at: b.publishedAt, kind: 'books', title: `Books: worth ${usdText(b.valueUsd)}, spent ${usdText(b.costUsd)} so far`, detail: b.statement, by: 'agent', links: [b.link], staged: b.staged });
  for (const o of otherCalls) ev({ key: `other:${o.ref.sequenceNumber}`, at: o.ref.consensusAt, kind: o.msg.type, title: otherTitle(o.msg), detail: o.msg.what || o.msg.why || null, by: 'agent', links: [L.message(o.ref)], staged: o.msg.drill === true });
  const RANK = { policy: 0, leash: 1, order: 2, grade: 3, call: 4, move: 5, closed: 6, books: 7 };
  events.sort((a, b) => msOf(a.at) - msOf(b.at) || (RANK[a.kind] ?? 8) - (RANK[b.kind] ?? 8) || a.key.localeCompare(b.key));
  const anyRead = topic.calls.read || topic.books.read || topic.governance.read;
  const timelinePart = anyRead ? ok({ list: events, complete: ['calls', 'books', 'governance'].every((n) => !topic[n].read || topic[n].complete) }) : S.phase === 'first' ? loading({ list: [] }) : notRead('none of the three topics could be read', { list: [] });

  // ---- the heir's trials (heir.js): drafts of a new version, their ghost runs, the comparison and the handover
  let heirPart;
  if (!topic.calls.read || !gov) {
    const missing = !topic.calls.read
      ? S.stores.calls.error ? `the calls topic could not be read: ${topic.calls.why}` : null
      : S.stores.governance.error || topic.governance.read ? `the owner's orders and the proposals are not known: ${govWhy || 'the governance topic could not be read'}` : null;
    heirPart = missing ? notRead(missing, { trials: [], current: null }) : loading({ trials: [], current: null });
  } else {
    try {
      const h = buildTrials({ calls: topic.calls.entries, gov, liveCalls: calls, venue, L, nowMs });
      heirPart = ok({ ...h, complete: !!topic.calls.complete && !!topic.governance.complete, sentence: h.trials.length ? null : 'The agent has drafted no new version of its judgement on this record.' });
    } catch (err) {
      heirPart = notRead(`the trials of a new version could not be put together (${err.message})`, { trials: [], current: null });
    }
  }

  // ---- what could not be read
  for (const name of ['calls', 'books', 'governance']) if (!topic[name].read && S.phase !== 'first') note(name, topic[name].why || 'not read');
  if (S.accountError) note('now', S.accountError);
  if (S.hbar && S.hbar.error) note('prices.HBAR', S.hbar.error);
  for (const c of calls) for (const r of c.receipts) if (r.state === 'not-read') note(`calls[${c.seq}].receipts[${r.action}]`, r.why);
  for (const p of poolsList) if (p.scores === null) note(`pools[${p.venueId}].scores`, 'the four part scores are not on the public log');
  if (leashPart.state === 'ok' && leashPart.tier === null && leashPart.tierWhy) note('leash.tier', leashPart.tierWhy);
  for (const b of booksPart.series || []) if (b.modelCostUsd === null) note(`books[${b.seq}].modelCostUsd`, 'its statement does not state the model’s cost in the agent’s usual form');

  return {
    version: 1,
    setName: S.setName,
    readAt: new Date(nowMs).toISOString(),
    phase: S.phase,
    set: setOut,
    who,
    now: nowPart,
    pools: poolsPart,
    leash: leashPart,
    calls: callsPart,
    closed: callsPart.state === 'ok' ? ok({ list: closedList, sentence: closedList.length === 0 ? 'No placement has been closed on this record yet.' : null }) : part(callsPart.state, callsPart.why, { list: [] }),
    books: booksPart,
    governance: governancePart,
    timeline: timelinePart,
    heir: heirPart,
    health: {
      readAt: new Date(nowMs).toISOString(),
      requests: S.mirror.stats.requests,
      firstScreenRequests: S.firstScreenRequests,
      failures: S.mirror.stats.failures,
      lastError: S.mirror.stats.lastError,
      mirror: net.mirror,
      notRead: notReadList,
      skipped,
      pending,
      sentence: notReadList.length === 0 && skipped.length === 0 ? 'Everything on this record was read.' : null,
    },
  };
}

// ---------------------------------------------------------------- helpers

function callRef(c) {
  return { seq: c.seq, word: c.word, share: c.share, at: c.at, reason: c.reason, decidedBy: c.decidedBy.text, by: c.decidedBy.by, link: c.links.message };
}

function mergeAmounts(list, amount) {
  const sums = new Map();
  for (const a of list) {
    if (!a || a.raw === undefined) continue;
    const key = a.symbol === 'HBAR' ? 'HBAR' : a.token;
    sums.set(key, (sums.get(key) || 0n) + BigInt(a.raw));
  }
  return [...sums.entries()].map(([token, raw]) => amount(token, raw, 'dollar-only'));
}

function sumKnown(list) {
  const priced = list.filter((a) => typeof a.usd === 'number');
  return priced.length ? priced.reduce((s, a) => s + a.usd, 0) : null;
}

function receiptSentence(action, v, out, inn, pool, venueFee, opened) {
  const o = out.map((a) => a.text).join(' and ');
  const i = inn.map((a) => a.text).join(' and ');
  if (action === 'enter' && v.kind === 'pool' && pool && pool.put.length) return `Put ${pool.put.map((a) => a.text).join(' and ')} into the ${v.name} pool${venueFee ? `; the venue charged ${venueFee.text} ${opened ? 'to open the position' : 'for the addition'}` : ''}.`;
  if (action === 'exit' && v.kind === 'pool' && pool && pool.took.length) return `Took ${pool.took.map((a) => a.text).join(' and ')} out of the ${v.name} pool, fees included.`;
  if (action === 'exit' && v.kind === 'token') return `Sold ${o} for ${i}.`;
  if (action === 'enter' && v.kind === 'token') return `Bought ${i} for ${o}.`;
  if (action === 'swap') return `Swapped ${o} for ${i}.`;
  if (action === 'enter') return `Put ${o} into the ${v.name} pool.`;
  if (action === 'exit') return `Took ${i} out of the ${v.name} pool.`;
  if (action === 'collect') return `Collected ${i} in fees from the ${v.name} pool.`;
  return null;
}

function closedSentence(p, cameOut) {
  const outText = cameOut.map((a) => a.text).join(' and ');
  const inText = p.wentIn && p.wentIn.length ? mergeText(p.wentIn) : null;
  const by = p.closedBy ? `call ${p.closedBy.seq} (${p.closedBy.word})` : 'a call';
  if (!inText) return `Out by ${by}: ${outText || 'nothing'} came back. No entry for it is on this record.`;
  return `In: ${inText}. Out by ${by}: ${outText || 'nothing'}.`;
}

function mergeText(list) {
  const sums = new Map();
  for (const a of list) {
    const key = a.symbol || a.token;
    const prev = sums.get(key);
    sums.set(key, { raw: (prev ? prev.raw : 0n) + BigInt(a.raw), decimals: a.decimals, symbol: a.symbol || a.token });
  }
  return [...sums.values()].map((s) => `${groupedString(s.raw, s.decimals ?? 0)} ${s.symbol}`).join(' and ');
}

function gradeStory(grades) {
  if (grades.length === 0) return null;
  const letters = grades.map((g) => g.letter);
  const changes = [];
  for (let i = 1; i < letters.length; i++) if (letters[i] !== letters[i - 1]) changes.push(`${letters[i - 1]} to ${letters[i]} at ${utcText(grades[i].at)}`);
  const first = grades[0];
  if (changes.length === 0) return `Grade ${first.letter} since ${utcText(first.at)}${grades.length > 1 ? `, read ${grades.length} times` : ''}.`;
  return `First graded ${first.letter} at ${utcText(first.at)}; then ${changes.join('; ')}.`;
}

/** The one role a sentence names: the owner first (on testnet the owner also holds the arbitrator's seat). */
function mainRole(account, set, arbitrator) {
  if (account === set.owner) return 'owner';
  if (account === set.agent) return 'agent';
  if (arbitrator && account === arbitrator) return 'arbitrator';
  return 'someone else';
}

function roleOf(account, set, arbitrator) {
  const roles = [];
  if (account === set.owner) roles.push('owner');
  if (account === set.agent) roles.push('agent');
  if (arbitrator && account === arbitrator) roles.push('arbitrator');
  return roles.length ? roles.join(' and ') : 'someone else';
}

function leashTitle(h, set) {
  const v = h.leash.version;
  if (h.via === 'first-leash') return `The owner signed the first leash, version ${v}: at most ${usdText(h.leash.maxTotalUsd)} in all.`;
  if (h.via === 'cut') return `The leash was shortened by the ${h.signedBy === set.owner ? 'owner' : 'agent'}, version ${v}: at most ${usdText(h.leash.maxTotalUsd)} in all.`;
  if (h.via === 'exit-only') return `Exit-only was switched on, version ${v}: the agent may take money out but put none in.`;
  if (h.via === 're-arm') return `The owner allowed entries again, version ${v}.`;
  if (h.via === 'proposal') return `The agent's request for a longer leash came into force, version ${v}: at most ${usdText(h.leash.maxTotalUsd)} in all.`;
  return `The leash changed, version ${v}.`;
}

function govLine(e, set, arbitrator, venue, gov) {
  const m = e.msg;
  const who = mainRole(e.payer, set, arbitrator);
  const Who = who === 'someone else' ? `Account ${e.payer}` : `The ${who}`;
  switch (m.type) {
    case 'policy':
      return { title: `${Who} posted the fingerprint of the written policy the agent must follow.`, detail: `Fingerprint ${trimmed(m.hash)}.` };
    case 'leash':
      return { title: `${Who} signed a leash, version ${m.leash.version}: at most ${usdText(m.leash.maxTotalUsd)} in all.`, detail: leashSentences(m.leash, (id) => venue(id).name).join(' ') };
    case 'approval': {
      const what = {
        'exit-only': 'ordered exit-only: the agent may take money out but put none in',
        're-arm': 'allowed entries again',
        'step-up': 'posted a note on a step up of the leash',
        drill: 'announced a rehearsal',
        resolved: 'marked a hold as resolved',
        'draft-heir': 'asked the agent to draft a new version of its judgement',
      }[m.what];
      return { title: `${Who} ${what}.`, detail: `Note: “${m.note}”` };
    }
    case 'proposal': {
      const p = m.proposal;
      const title = p.kind === 'leash' ? `${Who} asked for a longer leash: at most ${usdText(p.body.leash.maxTotalUsd)} in all.` : p.kind === 'market-answer' ? `${Who} posted the answer of its market ${p.body.questionId}: ${p.body.answer}.` : `${Who} proposed a new version of its judgement.`;
      return { title, detail: [p.promise ? `Its promise: “${p.promise}”` : null, p.body.why ? `Why: “${p.body.why}”` : null, `Objections are open until ${utcText(p.challengeEndsAt)}.`].filter(Boolean).join(' ') };
    }
    case 'challenge':
      return { title: `${Who} objected to request ${m.proposalId}.`, detail: `Reason: “${m.reason}”` };
    case 'ruling':
      return { title: `${arbitrator && e.payer === arbitrator ? 'The arbitrator' : Who} ruled on request ${m.proposalId}: ${m.upheld ? 'it stands' : 'it does not stand'}.`, detail: `Note: “${m.note}”` };
    case 'bypass':
      if (m.target === 'ghost-run') return { title: `${Who} ended the trial run early.`, detail: `Note: “${m.note}”` };
      return { title: `${Who} ended a waiting period early for request ${m.proposalId}.`, detail: `Note: “${m.note}”` };
    default:
      return { title: `${Who} posted a ${m.type} message.`, detail: null };
  }
}

function otherTitle(m) {
  if (m.type === 'incident') return 'The agent reported an incident about itself';
  if (m.type === 'question') return 'The agent opened a market on a question it could not settle';
  if (m.type === 'answer') return `A market's answer: ${m.answer}`;
  if (m.type === 'handover') return 'A new version of the agent’s judgement took the seat';
  if (m.type === 'ghost-call') return 'A trial version of the agent made a call (no money moves)';
  if (m.type === 'heir-candidate') return 'The agent drafted a new version of its judgement';
  if (m.type === 'config') return `The agent posted the fingerprint of its ${m.what}`;
  return `A ${m.type} message`;
}

function nowSentence(positions, placedUsd, idleUsd) {
  const n = positions.length;
  const placed = n === 0 ? 'It has no money placed right now' : `It has ${placedUsd !== null ? usdText(placedUsd) : 'money'} placed in ${n === 1 ? 'one venue' : `${n} venues`}`;
  const idle = idleUsd !== null ? `${usdText(idleUsd)} waits in its account` : 'more waits in its account';
  return `${placed}, and ${idle}.`;
}

/** The hourly statement, in the exact form of the product's statementLine (src/log/books.ts). Null otherwise. */
export function parseStatement(s) {
  if (typeof s !== 'string') return null;
  const money = '(-?\\$\\d+(?:\\.\\d+)?)';
  const payers = '(\\d+) payers? who (?:is|are) not the team';
  const re = new RegExp(`^earned ${money}(?:: ${money} from ${payers} and ${money} in pool fees| from ${payers}), spent ${money}, of which model inference ${money} \\(an estimate\\)(?:; (\\d+) lines? (?:has|have) no price and counts? as zero)?$`);
  const m = re.exec(s);
  if (!m) return null;
  const n = (x) => (x === undefined ? null : Number(x.replace('$', '')));
  return {
    earnedUsd: n(m[1]),
    salesUsd: m[2] !== undefined ? n(m[2]) : n(m[1]),
    payers: Number(m[3] ?? m[5]),
    poolFeesUsd: m[4] !== undefined ? n(m[4]) : 0,
    spentUsd: n(m[6]),
    modelUsd: n(m[7]),
    unpricedLines: m[8] !== undefined ? Number(m[8]) : 0,
  };
}

function lastWriteOf(S, agent) {
  let best = null;
  for (const [name, store] of Object.entries(S.stores)) {
    for (const row of store.rows.values()) {
      if (row.payer !== agent) continue;
      if (!best || msOf(row.ts) > msOf(best.ts)) best = { ts: row.ts, topic: store.topicId, seq: row.seq, name };
    }
  }
  return best ? { ...best, at: consensusToIso(best.ts) } : null;
}

export { dayText };
