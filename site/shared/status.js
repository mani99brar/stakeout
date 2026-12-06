// readStatus(setName): a small, honest snapshot of the agent for the homepage's live strip, read from Hedera's
// public mirror node (no key, no server of ours). It never throws: anything that fails is reported in `why`.
//
// What it reads, in one round of parallel requests (each with its own time limit, no retries):
//   the newest messages of the calls topic, the newest message of the books topic, the newest messages of the
//   governance topic, the agent account's balances, and the tokens the agent account holds (symbols, decimals).
// The message shapes follow the product's own log code: each message is JSON with "v": 1 and a "type"; a message
// longer than 1024 bytes arrives as several rows (chunks) that are put back together before it is read; who sent a
// message is the account that paid for it, never a name inside it; a message that cannot be read is skipped.
import { SITE } from './config.js';

const MIRROR = { mainnet: 'https://mainnet-public.mirrornode.hedera.com', testnet: 'https://testnet.mirrornode.hedera.com' };
const HASHSCAN = { mainnet: 'https://hashscan.io/mainnet', testnet: 'https://hashscan.io/testnet' };
const WORDS = ['STAY', 'PARTIAL', 'LEAVE', 'RE-ENTER'];
const ID = /^\d+\.\d+\.\d+$/;
const TS = /^\d{1,12}\.\d{9}$/;
const MAX_CHUNKS = 64;
const CALL_ROWS = 25; // newest rows of the calls topic looked at for the last call
const GOV_ROWS = 50; // newest rows of the governance topic looked at for the exit-only switch

// Venue names for the pools named in the product's network settings (the product builds a pool's name as
// "SaucerSwap V2 <token>/<token> <fee>"). A venue not listed here gets venueName null.
const VENUE_NAMES = {
  testnet: { 'hedera:saucerswap-v2:0.0.9283328': 'SaucerSwap V2 USDC/HBAR 0.30%' },
  mainnet: {}, // filled in at go-live, from the venues the mainnet leash names
};

/** hashscanLink('testnet', 'account', '0.0.123') -> the explorer page. kind: account, topic, token, transaction. */
export function hashscanLink(network, kind, id) {
  return HASHSCAN[network] ? `${HASHSCAN[network]}/${kind}/${id}` : null;
}

/** "1796381287.481408258" -> "2026-12-04T10:48:07.481Z" (milliseconds kept). */
function tsToIso(ts) {
  if (typeof ts !== 'string' || !TS.test(ts)) return null;
  const [s, n] = ts.split('.');
  const d = new Date(Number(s) * 1000 + Math.floor(Number(n) / 1e6));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

async function getOnce(url, ms) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = setTimeout(() => ctrl && ctrl.abort(), ms);
  try {
    const res = await fetch(url, ctrl ? { signal: ctrl.signal } : {});
    if (!res.ok) throw new Error(`answered ${res.status}`);
    return await res.json();
  } catch (e) {
    throw new Error(e && e.name === 'AbortError' ? `no answer within ${Math.max(1, Math.round(ms / 1000))} second${Math.max(1, Math.round(ms / 1000)) === 1 ? '' : 's'}` : (e && e.message) || 'no answer');
  } finally {
    clearTimeout(timer);
  }
}

/** The mirror node is slow at times: a read that fails or runs out of time gets one more try before it counts. */
async function getJson(url, ms) {
  try { return await getOnce(url, ms); } catch { return getOnce(url, ms); }
}

function b64bytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Rows (any order) -> whole messages, newest first: { seq, ts, payer, value } where value is the parsed JSON, or
 * null when the bytes are not UTF-8 JSON. A chunked message counts only when every chunk 1..total is in the rows
 * and each was paid for by the account named in the first chunk's transaction id; anything else is left out.
 */
function assemble(rows) {
  const whole = [];
  const groups = new Map();
  const seen = new Set();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r.message !== 'string' || !Number.isSafeInteger(r.sequence_number) || !TS.test(String(r.consensus_timestamp)) || !ID.test(String(r.payer_account_id))) continue;
    if (seen.has(r.sequence_number)) continue;
    seen.add(r.sequence_number);
    const c = r.chunk_info;
    if (!c || (c.total === 1 && c.number === 1)) {
      whole.push({ seq: r.sequence_number, ts: r.consensus_timestamp, payer: r.payer_account_id, parts: [r.message] });
      continue;
    }
    const first = c.initial_transaction_id;
    if (!first || !Number.isInteger(c.total) || !Number.isInteger(c.number) || c.total > MAX_CHUNKS || c.number < 1 || c.number > c.total || first.account_id !== r.payer_account_id) continue;
    const key = `${first.account_id}@${first.transaction_valid_start}/${first.nonce ?? 0}/${first.scheduled === true}/${c.total}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  for (const group of groups.values()) {
    const total = group[0].chunk_info.total;
    const byNumber = new Map();
    for (const r of group) if (!byNumber.has(r.chunk_info.number)) byNumber.set(r.chunk_info.number, r);
    if (byNumber.size !== total) continue; // cut off at the edge of what was read, or a stray chunk
    let last = group[0];
    const parts = [];
    for (let n = 1; n <= total; n++) {
      const r = byNumber.get(n);
      parts.push(r.message);
      if (r.sequence_number > last.sequence_number) last = r;
    }
    whole.push({ seq: last.sequence_number, ts: last.consensus_timestamp, payer: last.payer_account_id, parts });
  }
  const out = whole.map((m) => {
    let value = null;
    try {
      const chunks = m.parts.map(b64bytes); // bytes first: a character may straddle two chunks
      const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
      let at = 0;
      for (const c of chunks) { bytes.set(c, at); at += c.length; }
      value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch { value = null; }
    return { seq: m.seq, ts: m.ts, payer: m.payer, value };
  });
  return out.sort((a, b) => b.seq - a.seq);
}

const isMsg = (v, type) => v !== null && typeof v === 'object' && v.v === 1 && v.type === type;

function lastCallFrom(messages, agent, network) {
  for (const m of messages) {
    if (m.payer !== agent || !isMsg(m.value, 'call')) continue;
    const c = m.value.call;
    if (!c || typeof c !== 'object' || !WORDS.includes(c.word) || typeof c.venueId !== 'string' || !c.decidedBy) continue;
    const by = c.decidedBy.by === 'model' ? 'model' : c.decidedBy.by === 'rule' ? 'rule' : null;
    if (!by) continue;
    return {
      word: c.word,
      venueId: c.venueId,
      venueName: (VENUE_NAMES[network] || {})[c.venueId] || null,
      by,
      rule: by === 'rule' && typeof c.decidedBy.rule === 'string' ? c.decidedBy.rule : null,
      drill: c.drill === true,
      at: tsToIso(m.ts),
      url: `${HASHSCAN[network]}/transaction/${m.ts}`,
    };
  }
  return null;
}

/**
 * The exit-only switch, from the newest governance messages back. Under the product's rules (src/log/governance.ts)
 * only the owner's "re-arm" turns the switch off; the owner's "exit-only" order, or a leash message from the owner
 * or the agent that sets exitOnly, turns it on. A leash message without it decides nothing, so the walk goes on.
 * Reaching message 1 with a leash seen and nothing that turned it on gives false. Otherwise the answer is unknown
 * (null): no leash yet, a window that does not reach the start, or a newer request by proposal that would set it.
 */
function exitOnlyFrom(messages, rowsReachStart, set) {
  let leashSeen = false;
  for (const m of messages) {
    const v = m.value;
    const fromOwner = m.payer === set.owner;
    if (fromOwner && isMsg(v, 'approval')) {
      if (v.what === 're-arm') return false;
      if (v.what === 'exit-only') return true;
    }
    if (isMsg(v, 'leash') && v.leash && v.leash.network === set.network && (fromOwner || m.payer === set.agent)) {
      if (v.leash.exitOnly === true) return true;
      leashSeen = true;
    }
    if (isMsg(v, 'proposal') && m.payer === set.agent && v.proposal && v.proposal.body && v.proposal.body.kind === 'leash' && v.proposal.body.leash && v.proposal.body.leash.exitOnly === true) {
      return null;
    }
  }
  return rowsReachStart && leashSeen ? false : null;
}

/** "3368256", 6 -> "3.368256"; trailing zeros dropped. */
function units(raw, decimals) {
  let n;
  try { n = BigInt(String(raw)); } catch { return null; }
  const neg = n < 0n;
  if (neg) n = -n;
  const d = Number.isInteger(decimals) && decimals > 0 ? decimals : 0;
  const s = n.toString().padStart(d + 1, '0');
  const whole = s.slice(0, s.length - d);
  const frac = d ? s.slice(s.length - d).replace(/0+$/, '') : '';
  return (neg ? '-' : '') + whole + (frac ? '.' + frac : '');
}

function holdingsFrom(account, tokens) {
  const out = [];
  const bal = account && account.balance;
  if (bal && bal.balance !== undefined && bal.balance !== null) {
    out.push({ token: 'HBAR', symbol: 'HBAR', name: 'HBAR', amount: units(bal.balance, 8), nft: false });
  }
  const meta = new Map();
  for (const t of (tokens && Array.isArray(tokens.tokens) ? tokens.tokens : [])) if (t && ID.test(String(t.token_id))) meta.set(t.token_id, t);
  for (const t of (bal && Array.isArray(bal.tokens) ? bal.tokens : [])) {
    if (!t || !ID.test(String(t.token_id)) || !t.balance) continue;
    const m = meta.get(t.token_id);
    // Without the token's decimals an amount cannot be told right, so the token is left out (HBAR stays).
    if (!m || m.decimals === undefined || m.decimals === null || !Number.isInteger(Number(m.decimals))) continue;
    const nft = m.type === 'NON_FUNGIBLE_UNIQUE';
    out.push({
      token: t.token_id,
      symbol: (typeof m.symbol === 'string' && m.symbol) || t.token_id,
      name: (typeof m.name === 'string' && m.name) || null,
      amount: units(t.balance, nft ? 0 : Number(m.decimals)),
      nft,
    });
  }
  return out;
}

/**
 * readStatus(setName = SITE.defaultSet, { timeoutMs = 9000 } = {}) -> Promise of plain data, never a rejection
 * (timeoutMs is the limit for one try of one read; each read gets two tries):
 * { ok, why, set: { name, label, network, kind }, account, lastWriteAt,
 *   lastCall: { word, venueId, venueName, by, rule, drill, at, url } | null,
 *   exitOnly: true | false | null, holdings: [{ token, symbol, name, amount, nft }] }
 */
export async function readStatus(setName, { timeoutMs = 9000 } = {}) {
  const name = setName || SITE.defaultSet;
  const set = SITE.sets[name];
  const out = {
    ok: false,
    why: '',
    set: set ? { name, label: set.label, network: set.network, kind: set.kind } : { name, label: '', network: '', kind: '' },
    account: set && ID.test(set.agent) ? set.agent : null,
    lastWriteAt: null,
    lastCall: null,
    exitOnly: null,
    holdings: [],
  };
  try {
    if (!set) { out.why = `There is no set named "${name}".`; return out; }
    const base = MIRROR[set.network];
    const t = set.topics || {};
    if (!base) { out.why = `Unknown network "${set.network}".`; return out; }
    if (![set.agent, set.owner, t.calls, t.books, t.governance].every((x) => ID.test(String(x)))) {
      out.why = `Nothing is published for ${set.label} yet.`;
      return out;
    }
    const api = `${base}/api/v1`;
    const reads = await Promise.allSettled([
      getJson(`${api}/topics/${t.calls}/messages?limit=${CALL_ROWS}&order=desc`, timeoutMs),
      getJson(`${api}/topics/${t.books}/messages?limit=1&order=desc`, timeoutMs),
      getJson(`${api}/topics/${t.governance}/messages?limit=${GOV_ROWS}&order=desc`, timeoutMs),
      getJson(`${api}/accounts/${set.agent}?limit=1&transactions=false`, timeoutMs),
      getJson(`${api}/tokens?account.id=${set.agent}&limit=100`, timeoutMs),
    ]);
    const [calls, books, gov, account, tokens] = reads.map((r) => (r.status === 'fulfilled' ? r.value : null));
    const failed = [];
    const names = ['the calls topic', 'the books topic', 'the governance topic', 'the agent account', 'the agent\'s tokens'];
    reads.forEach((r, i) => { if (r.status !== 'fulfilled') failed.push(`${names[i]} (${r.reason && r.reason.message})`); });

    // The calls and books topics take messages from the agent only, so their newest row is the agent's last write.
    const writes = [];
    for (const body of [calls, books]) {
      for (const r of (body && Array.isArray(body.messages) ? body.messages : [])) {
        if (r && r.payer_account_id === set.agent && TS.test(String(r.consensus_timestamp))) writes.push(r.consensus_timestamp);
      }
    }
    if (writes.length) out.lastWriteAt = tsToIso(writes.sort((a, b) => Number(b.split('.')[0]) - Number(a.split('.')[0]) || Number(b.split('.')[1]) - Number(a.split('.')[1]))[0]);

    if (calls) out.lastCall = lastCallFrom(assemble(calls.messages), set.agent, set.network);
    if (gov) {
      const rows = Array.isArray(gov.messages) ? gov.messages : [];
      const reachesStart = rows.length < GOV_ROWS || rows.some((r) => r && r.sequence_number === 1);
      out.exitOnly = exitOnlyFrom(assemble(rows), reachesStart, set);
    }
    if (account) out.holdings = holdingsFrom(account, tokens);

    out.ok = failed.length === 0;
    out.why = failed.length === reads.length
      ? `The mirror node did not answer (${reads[0].reason && reads[0].reason.message}).`
      : failed.length ? `The mirror node did not answer for ${failed.join(', ')}.` : '';
    return out;
  } catch (e) {
    out.ok = false;
    out.why = `The status could not be read (${(e && e.message) || 'unknown error'}).`;
    return out;
  }
}
