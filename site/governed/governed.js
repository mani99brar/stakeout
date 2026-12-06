// The leash on-chain: a test demo in which the agent's leash and its heir handover are held by a governed account.
// Everything this page and its card show comes from record.json (beside this file) and from read-only calls to the
// JSON-RPC endpoint that record names. Nothing is signed or sent: every call is eth_call or eth_chainId.
//
//   startGovernedPage()                      draws index.html beside this file (call it once from that page)
//   drawGovernedCard(element, { root })      draws a compact card into `element`, on any page in any folder
//
// record.json and the link to this page are found from this module's own address (import.meta.url), never from
// the address of the page that imports it. No dependency, no build step: plain fetch and a tiny ABI decode.
import { shortId, hashCopy } from '../shared/ids.js';

const RECORD_URL = new URL('record.json', import.meta.url);
const PAGE_URL = new URL('./', import.meta.url);
export const POLL_MS = 25000;
const TIMEOUT_MS = 6000;

// Function selectors. On the leash book (open to anyone) and on the governed account.
const SEL = {
  leash: '0x437eea38',
  leashVersion: '0xead6efb5',
  leashSince: '0x63df70b5',
  judgement: '0xf60ef6d3',
  judgementVersion: '0x7cb3df4d',
  judgementSince: '0xa10649c4',
  holdSec: '0x7343fd51',
  getTransaction: '0x33ea3dc8',
  // On the court gate (record.court.gate), open to anyone: preview(txId) → (next, requestId, releaseTime, disputeId).
  preview: '0xc317c377',
};
// The account's request states.
const STATES = { 0: 'unknown', 1: 'pending', 2: 'running', 3: 'running', 4: 'cancelled', 5: 'completed', 6: 'failed' };
// The court gate's `next` for a request: 1 on hold with no case, 2 in court, 3 hold over and not stopped, 4 stopped.
// 0 (nothing to settle), a revert (the gate holds no role yet) or a failed read: no court state, and nothing shown.
const COURT_NEXT = { 1: 'open', 2: 'in-court', 3: 'passed', 4: 'stopped' };
// The court's own page for a case.
const caseUrl = (id) => `https://v2-testnet.kleros.builders/#/cases/${id}/overview`;

// ------------------------------------------------------------------------------------------------ the record

const HEX = /^0x[0-9a-fA-F]+$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const httpUrl = (v) => (/^https?:\/\/[^\s]+$/i.test(str(v)) ? str(v).replace(/\/+$/, '') : '');
const address = (v) => (ADDRESS.test(str(v)) ? str(v) : '');
const finite = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
/** Text from the record that the page shows: trimmed, with the page's curly apostrophe (agent's → agent’s). */
const prose = (v) => str(v).replace(/(\w)'(\w)/g, '$1’$2');
const timeOf = (v) => { const t = Date.parse(str(v)); return Number.isFinite(t) ? t : null; };

function cleanStep(s) {
  if (!s || typeof s !== 'object') return null;
  const at = Date.parse(str(s.at));
  return {
    tx: HEX.test(str(s.tx)) ? str(s.tx) : '',
    block: finite(s.block),
    at: Number.isFinite(at) ? at : null,
    status: str(s.status),
    gasUsed: finite(s.gasUsed),
    txId: finite(s.txId),
    inner: str(s.inner).toUpperCase(),
    error: str(s.error),
    note: str(s.note),
  };
}

function cleanEntries(list) {
  return (Array.isArray(list) ? list : [])
    .map((e) => (e && typeof e === 'object' ? { at: Date.parse(str(e.at)), where: str(e.where), note: prose(e.note), link: httpUrl(e.link) } : null))
    .filter((e) => e && e.note);
}
/** Optional: more of the demo's story, each item added to its group (allowed, held or refused) after the fixed ones.
 *  `leash` / `judgement`: a line for that card's history (a string; true reuses `text`). Refs are full links. */
const STORY_GROUPS = new Set(['allowed', 'held', 'refused']);
function cleanStory(list) {
  if (!Array.isArray(list)) return null;
  const line = (v, text) => (typeof v === 'string' ? prose(v) : v === true ? text : '');
  const out = list.map((s) => {
    if (!s || typeof s !== 'object' || !STORY_GROUPS.has(str(s.group)) || !prose(s.text)) return null;
    const text = prose(s.text);
    const refs = (Array.isArray(s.refs) ? s.refs : [])
      .map((r) => (r && typeof r === 'object' && httpUrl(r.link) ? { words: prose(r.words) || 'Open it', link: httpUrl(r.link) } : null))
      .filter(Boolean);
    return { at: timeOf(s.at), group: str(s.group), text, refs, leash: line(s.leash, text), judgement: line(s.judgement, text), live: s.live === true };
  }).filter(Boolean);
  // In time order; an item with no time goes last, in the record's order.
  out.sort((a, b) => (a.at === null) - (b.at === null) || (a.at !== null && b.at !== null ? a.at - b.at : 0));
  return out.length ? out : null;
}
function cleanBridge(b) {
  if (!b || typeof b !== 'object' || !Array.isArray(b.entries)) return null;
  return { network: str(b.network), topicId: str(b.topicId), topicLink: httpUrl(b.topicLink), entries: cleanEntries(b.entries) };
}
/** Optional: the court that reviews held requests. */
function cleanCourt(c) {
  if (!c || typeof c !== 'object') return null;
  return { gate: address(c.gate), court: address(c.court), intro: prose(c.intro), entries: cleanEntries(c.entries) };
}
/** Optional: the held requests to read live. Absent: the one request of step raiseOnHold. */
function cleanWatch(w) {
  if (!Array.isArray(w)) return null;
  const out = w.map((e) => {
    if (!e || typeof e !== 'object') return null;
    const txId = finite(e.txId);
    if (txId === null || txId < 0 || !Number.isInteger(txId)) return null;
    return { txId, asks: prose(e.asks), requestedAt: timeOf(e.requestedAt), tx: HEX.test(str(e.tx)) ? str(e.tx) : '', from: prose(e.from), fromLink: httpUrl(e.fromLink), decided: cleanDecided(e.decided) };
  }).filter(Boolean);
  return out.length ? out : null;
}
/** Optional, on a decided watched request: whose hand decided it (the owner or the court), and the case's page. */
function cleanDecided(d) {
  if (!d || typeof d !== 'object' || !['owner', 'court'].includes(str(d.by))) return null;
  return { by: str(d.by), link: httpUrl(d.link), caseLink: httpUrl(d.caseLink) };
}

/** The record, with every field checked: a bad or missing value becomes empty, never a broken link. */
export function cleanRecord(r) {
  const raw = r && typeof r === 'object' ? r : {};
  const steps = {};
  for (const [name, s] of Object.entries(raw.steps && typeof raw.steps === 'object' ? raw.steps : {})) {
    const c = cleanStep(s);
    if (c) steps[name] = c;
  }
  return {
    network: str(raw.network) || 'Arbitrum Sepolia',
    chainId: finite(raw.chainId),
    rpc: httpUrl(raw.rpc),
    explorer: httpUrl(raw.explorer),
    holdSeconds: finite(raw.holdSeconds),
    owner: address(raw.owner),
    agent: address(raw.agent),
    broadcaster: address(raw.broadcaster),
    recovery: address(raw.recovery),
    agentRole: HEX.test(str(raw.agentRole)) ? str(raw.agentRole) : '',
    factory: address(raw.factory),
    account: address(raw.account),
    accountBlock: finite(raw.accountBlock),
    book: address(raw.book),
    steps,
    bridge: cleanBridge(raw.bridge),
    court: cleanCourt(raw.court),
    watch: cleanWatch(raw.watch),
    story: cleanStory(raw.story),
  };
}

/** The held requests this page reads live: record.watch, or else the one request of step raiseOnHold. */
export function watchList(record) {
  if (record.watch) return record.watch;
  const s = record.steps.raiseOnHold;
  return s && s.txId !== null ? [{ txId: s.txId, asks: '', requestedAt: s.at, tx: s.tx, from: '', fromLink: '' }] : [];
}

/** Loads record.json from beside this module. */
export async function loadRecord(url = RECORD_URL) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`the record answered ${res.status}`);
  return cleanRecord(await res.json());
}

// ------------------------------------------------------------------------------------------------ ABI, by hand

function words(hex) {
  const h = str(hex).replace(/^0x/, '');
  if (!h || h.length % 64 || !/^[0-9a-fA-F]+$/.test(h)) return null;
  const out = [];
  for (let i = 0; i < h.length; i += 64) out.push(h.slice(i, i + 64));
  return out;
}
function uint(w) {
  if (typeof w !== 'string') return null;
  const b = BigInt('0x' + w);
  return b <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(b) : null;
}
const wordAddress = (w) => (typeof w === 'string' ? '0x' + w.slice(24) : '');
const pad32 = (n) => BigInt(n).toString(16).padStart(64, '0');
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** The leash's 8 words: caps in US cents, the security floor, the loss stop in basis points, the venues hash. */
function decodeLeash(w) {
  if (!w || w.length < 8) return null;
  const n = w.slice(0, 7).map(uint);
  if (n.some((x) => x === null)) return null;
  return { total: n[0], a: n[1], b: n[2], c: n[3], moving: n[4], floor: n[5], lossBps: n[6], venuesHash: '0x' + w[7] };
}

/** getTransaction(txId): word 0 the offset of the record; then its number, the end of its hold (unix seconds), its
 *  state, and the offset of its call: who asked, the target, value, gas, kind, selector, the call's own bytes. */
function decodeRequest(hex, record, txId) {
  const w = words(hex);
  if (!w || w.length < 4) return null;
  const s = uint(w[0]) / 32;
  if (!Number.isInteger(s) || s < 1 || s + 3 >= w.length) return null;
  const id = uint(w[s]);
  const release = uint(w[s + 1]);
  const code = uint(w[s + 2]);
  if (id !== txId || release === null || code === null) return null;
  let asks = null;
  let requester = '';
  try {
    const p = s + uint(w[s + 3]) / 32;
    if (Number.isInteger(p) && p + 6 < w.length) {
      requester = wordAddress(w[p]);
      const target = wordAddress(w[p + 1]);
      const e = p + uint(w[p + 6]) / 32;
      const len = Number.isInteger(e) ? uint(w[e]) : null;
      if (len === 256 && same(target, record.book) && e + 8 < w.length) asks = decodeLeash(w.slice(e + 1, e + 9));
    }
  } catch { /* the call's details are optional: the state is what matters */ }
  return { id, release: release * 1000, code, state: STATES[code] || 'unknown', requester, asks };
}

/** preview(txId) on the court gate: word 0 `next`, word 1 the string's offset (not read), word 2 the end of the
 *  hold (seconds), word 3 the case id. Anything else is no court state. */
function decodePreview(hex) {
  const w = words(hex);
  if (!w || w.length < 4) return null;
  const next = uint(w[0]);
  const disputeId = uint(w[3]);
  if (!COURT_NEXT[next] || disputeId === null) return null;
  const release = uint(w[2]);
  return { next: COURT_NEXT[next], release: release === null ? null : release * 1000, disputeId };
}

// ------------------------------------------------------------------------------------------------ JSON-RPC

async function post(url, body, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Sends the calls as one batch; an endpoint that refuses batches gets them one by one. Each answer keeps its own
 *  error, so one refused read does not blank the others. Throws only when the endpoint cannot be reached. */
async function rpcBatch(url, calls, timeoutMs = TIMEOUT_MS) {
  const body = calls.map(([method, params], i) => ({ jsonrpc: '2.0', id: i + 1, method, params }));
  const data = await post(url, body, timeoutMs);
  if (Array.isArray(data)) {
    const byId = new Map(data.map((d) => [d && d.id, d]));
    return body.map((b) => byId.get(b.id) || { error: { message: 'no answer' } });
  }
  return Promise.all(body.map((b) => post(url, b, timeoutMs).catch((e) => ({ error: { message: String(e && e.message) } }))));
}

/**
 * One live read. Never throws. { reached, ok, at, why, leash, leashVersion, leashSince (ms), judgement,
 * judgementVersion, judgementSince (ms), holdSec, request }. `ok` is true when every read answered; a null field
 * means "not read". The held request is read as the owner's address would see it (a call, not a transaction).
 */
export async function readLive(record) {
  const at = Date.now();
  if (!record.rpc || !record.book || !record.account) return { reached: false, ok: false, at, why: 'no endpoint' };
  const book = (data) => ['eth_call', [{ to: record.book, data }, 'latest']];
  const ids = record.owner ? [...new Set(watchList(record).map((e) => e.txId))] : [];
  const calls = [
    ['eth_chainId', []],
    book(SEL.leash),
    book(SEL.leashVersion),
    book(SEL.leashSince),
    book(SEL.judgement),
    book(SEL.judgementVersion),
    book(SEL.judgementSince),
    ['eth_call', [{ to: record.account, data: SEL.holdSec }, 'latest']],
  ];
  for (const id of ids) {
    calls.push(['eth_call', [{ from: record.owner, to: record.account, data: SEL.getTransaction + pad32(id) }, 'latest']]);
  }
  // The court gate's view of each watched request, when the record names a gate.
  const gate = record.court && record.court.gate ? watchList(record).map((e) => e.txId).filter((id, i, a) => a.indexOf(id) === i) : [];
  for (const id of gate) calls.push(['eth_call', [{ to: record.court.gate, data: SEL.preview + pad32(id) }, 'latest']]);
  let out;
  try {
    out = await rpcBatch(record.rpc, calls);
  } catch (e) {
    return { reached: false, ok: false, at, why: e && e.name === 'AbortError' ? 'no answer in time' : String(e && e.message) };
  }
  const result = (i) => (out[i] && typeof out[i].result === 'string' ? out[i].result : null);
  const first = (i) => { const w = words(result(i)); return w ? w[0] : null; };
  const chain = result(0) ? parseInt(result(0), 16) : null;
  if (record.chainId && chain !== null && chain !== record.chainId) {
    return { reached: true, ok: false, at, why: 'another network answered' };
  }
  const secs = (i) => { const v = uint(first(i)); return v === null ? null : v * 1000; };
  const snap = {
    leash: decodeLeash(words(result(1))),
    leashVersion: uint(first(2)),
    leashSince: secs(3),
    judgement: first(4) ? '0x' + first(4) : null,
    judgementVersion: uint(first(5)),
    judgementSince: secs(6),
    holdSec: uint(first(7)),
    requests: {},
  };
  ids.forEach((id, i) => { const d = result(8 + i) ? decodeRequest(result(8 + i), record, id) : null; if (d) snap.requests[id] = d; });
  // A gate read that reverts or fails is "no court state": it is left out, and it does not count as a missed read.
  const courtAt = 8 + ids.length;
  const court = {};
  gate.forEach((id, i) => { const d = result(courtAt + i) ? decodePreview(result(courtAt + i)) : null; if (d) court[id] = d; });
  const missing = Object.entries(snap).filter(([, v]) => v === null).map(([k]) => k);
  snap.court = court;
  const unread = ids.filter((id) => !snap.requests[id]);
  if (unread.length) missing.push(`request ${unread.join(', ')}`);
  return { reached: true, ok: missing.length === 0, at, why: missing.length ? `not read: ${missing.join(', ')}` : null, ...snap };
}

const FIELDS = ['leash', 'leashVersion', 'leashSince', 'judgement', 'judgementVersion', 'judgementSince', 'holdSec'];
/** A failed or partial read keeps the last good value of each field and of each request. */
function merge(prev, next) {
  const m = { ...next };
  // A field this read did not bring keeps its last good value, or is null ("not read"), never undefined.
  for (const k of FIELDS) m[k] = next[k] != null ? next[k] : prev && prev[k] != null ? prev[k] : null;
  m.requests = { ...(prev && prev.requests), ...(next.requests || {}) };
  // The court's state is what this read saw: an endpoint that answered without it means no court state now.
  m.court = next.reached && next.court ? next.court : (prev && prev.court) || {};
  m.lastGood = next.reached && next.ok ? next.at : prev ? prev.lastGood : null;
  return m;
}

// ------------------------------------------------------------------------------------------------ words for figures

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n) => String(n).padStart(2, '0');
const grouped = (n) => Number(n).toLocaleString('en-US');

export function usd(cents) {
  if (cents === null || cents === undefined) return 'not read';
  const whole = cents % 100 === 0;
  return '$' + (cents / 100).toLocaleString('en-US', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 });
}
const lossText = (bps) => (bps === 0 ? 'off' : `${(bps / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}%`);
export function dayText(ms) {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
export function whenText(ms, { year = false, seconds = false } = {}) {
  const d = new Date(ms);
  const day = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${year ? ' ' + d.getUTCFullYear() : ''}`;
  return `${day}, ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}${seconds ? ':' + two(d.getUTCSeconds()) : ''} UTC`;
}
const clockText = (ms) => { const d = new Date(ms); return `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} UTC`; };
/** "23 h 05 min 09 s", "41 min 09 s", "9 s"; over a day "1 d 2 h 05 min". */
export function leftText(ms, { seconds = true } = {}) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(t / 86400);
  const h = Math.floor((t % 86400) / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  if (d) return `${d} d ${h} h ${two(m)} min`;
  if (!seconds) return h ? `${h} h ${two(m)} min` : m ? `${m} min` : 'under a minute';
  if (h) return `${h} h ${two(m)} min ${two(s)} s`;
  if (m) return `${m} min ${two(s)} s`;
  return `${s} s`;
}
function agoText(ms) {
  const t = Math.floor(ms / 60000);
  if (t < 1) return 'under a minute ago';
  if (t < 60) return `${t} min ago`;
  const h = Math.floor(t / 60);
  if (h < 48) return `${h} h ${two(t % 60)} min ago`;
  return `${Math.floor(h / 24)} days ago`;
}
export function holdWords(sec) {
  if (!sec) return 'a set time';
  if (sec % 86400 === 0) return sec === 86400 ? 'one day' : `${sec / 86400} days`;
  if (sec % 3600 === 0) return sec === 3600 ? 'one hour' : `${sec / 3600} hours`;
  return `${Math.round(sec / 60)} minutes`;
}
/** The demo's date from its shown steps: "6 Dec 2026", or "6–7 Dec 2026" when it ran over two days. */
export function demoDate(record) {
  const times = Object.entries(record.steps).filter(([n, s]) => !HIDDEN.has(n) && s.at !== null).map(([, s]) => s.at)
    .concat((record.story || []).filter((s) => s.at !== null).map((s) => s.at));
  if (!times.length) return '';
  const a = new Date(Math.min(...times));
  const b = new Date(Math.max(...times));
  if (dayText(a) === dayText(b)) return dayText(a);
  if (a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth()) return `${a.getUTCDate()}–${dayText(b)}`;
  return `${dayText(a)} – ${dayText(b)}`;
}
const HIDDEN = new Set(['fundAgent', 'fundBroadcaster']);

// ------------------------------------------------------------------------------------------------ DOM helpers

function h(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'text') n.textContent = v;
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const k of kids.flat(Infinity)) if (k !== null && k !== undefined && k !== false) n.append(k);
  return n;
}
const ICONS = {
  allowed: '<path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="square"/>',
  held: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M12 7.5V12l3.2 2.4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="square"/>',
  refused: '<path d="M6.5 6.5l11 11M17.5 6.5l-11 11" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="square"/>',
  chevron: '<path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2"/>',
  next: '<path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" stroke-width="2"/>',
};
function icon(name, cls) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('focusable', 'false');
  s.setAttribute('class', cls);
  s.innerHTML = ICONS[name];
  return s;
}
/** A <details> with a plain summary at reading size; `id` keeps it open across redraws. */
function more(label, kids, keep) {
  const d = h('details', { class: 'gv-more' }, h('summary', {}, h('span', { text: label }), icon('chevron', 'gv-more__chev')), h('div', { class: 'gv-more__in' }, kids));
  if (keep) {
    d.dataset.keep = keep;
    if (openState.has(keep)) d.open = true;
    d.addEventListener('toggle', () => (d.open ? openState.add(keep) : openState.delete(keep)));
  }
  return d;
}
const openState = new Set();

/** An address or a transaction: a link to the record's explorer, or (no explorer) a button that copies it. */
function explorerRef(record, kind, value, words) {
  const v = str(value);
  if (!v) return h('span', { text: 'not recorded' });
  const what = kind === 'tx' ? 'transaction' : 'address';
  if (!record.explorer) {
    const b = hashCopy(v, words || `the ${what}`);
    return words ? h('span', { class: 'gv-ref' }, `${words} `, b) : b;
  }
  const a = h('a', {
    class: words ? 'so-id so-id--words' : 'so-id',
    href: `${record.explorer}/${kind}/${v}`,
    target: '_blank',
    rel: 'noopener noreferrer',
    title: v,
    'aria-label': `${words ? words + ': ' : ''}${what} ${v}, on the explorer (opens in a new tab)`,
    text: words || shortId(v),
  });
  return a;
}
function sentenceList(lines) {
  return h('ul', { class: 'gv-lines' }, lines.map((l) => h('li', {}, l)));
}

// ------------------------------------------------------------------------------------------------ the page: parts drawn once

const STEP_WORDS = {
  mint: 'Minted',
  book: 'Leash book set up',
  guard: 'Allowlist set',
  roles: 'Roles set',
  raiseRequested: 'The request',
  raiseCancelled: 'The cancel',
  handoverRequested: 'The proposal',
  handoverApproved: 'The early approval',
  cut: 'The cut',
  cutThatRaises: 'The “cut” that asked for more',
  rejectedTarget: 'The call to another address',
  raiseOnHold: 'The request',
  rejectedSelfApprove: 'The self-approval',
  'cancelled-7': 'The cancel',
};
const INNER_WORDS = {
  PENDING: 'put on hold',
  COMPLETED: 'carried out',
  CANCELLED: 'cancelled',
  FAILED: 'failed: the leash book refused it',
};
const ERROR_WORDS = {
  TargetNotWhitelisted: 'the address is not on the allowlist',
  NoPermission: 'that wallet may not do this',
};

const GROUPS = [
  {
    key: 'allowed',
    title: 'Allowed at once',
    line: 'A cut needs no one’s yes.',
    items: [
      { short: 'Cut its own leash in half', outcome: 'allowed', refs: [['cut', 'the cut']], text: 'The agent cut its own leash in half: $500 in all became $250, and every other cap halved with it. It ran at once, with no hold.' },
    ],
  },
  {
    key: 'held',
    title: 'Held for the owner',
    titleCourt: 'Held for review',
    line: 'Each request waits on hold; the owner decides.',
    lineCourt: 'Each request waits on hold, open to challenge. Each card says who decided it.',
    items: [
      { short: 'Asked to double its leash to $1,000', outcome: 'cancelledOwner', refs: [['raiseRequested', 'the request'], ['raiseCancelled', 'the cancel']], text: 'The agent asked to double its leash to $1,000. The request went on hold, and the owner cancelled it during the hold.' },
      { short: 'Proposed its heir', outcome: 'approvedOwner', refs: [['handoverRequested', 'the proposal'], ['handoverApproved', 'the approval']], text: 'The agent proposed its heir, a new version of its judgement. The owner approved it early with a signature, and the heir took the seat.' },
      // Read live at the top only while the page watches this request; once the owner cancelled it, it says so.
      { short: 'Asked for its $500 leash back', outcome: 'held', refs: [['raiseOnHold', 'the request']], text: 'The agent asked for its $500 leash back.', liveStep: 'raiseOnHold', liveText: ' Its state is read live below.',
        ended: { step: 'cancelled-7', outcome: 'cancelledOwner', refs: [['raiseOnHold', 'the request'], ['cancelled-7', 'the cancel']], text: 'The agent asked for its $500 leash back. The owner cancelled that request later, when a newer one had replaced it.' } },
    ],
  },
  {
    key: 'refused',
    title: 'Refused',
    line: 'The account or the leash book said no.',
    items: [
      { short: 'Signed a “cut” that asked for $1,000', outcome: 'refused', refs: [['cutThatRaises', 'the call']], text: 'The agent signed a “cut” that asked for more, $1,000. The leash book refused it, and the account marked the call failed.' },
      { short: 'Called an address off the allowlist', outcome: 'refused', refs: [['rejectedTarget', 'the call']], text: 'The agent asked the account to call an address that is not on its allowlist. The account refused the call.' },
      { short: 'Tried to approve its own request', outcome: 'refused', refs: [['rejectedSelfApprove', 'the call']], text: 'The agent tried to approve its own held request. The account refused: only the owner may approve.' },
    ],
  },
];

function stepDetail(record, name) {
  const s = record.steps[name];
  if (!s) return null;
  const facts = [];
  if (s.at !== null) facts.push(whenText(s.at, { year: true, seconds: true }));
  if (s.status === 'reverted') facts.push('the transaction was reverted');
  else if (s.status) facts.push('the transaction was mined');
  if (s.txId !== null && s.inner) facts.push(`request ${s.txId}: ${INNER_WORDS[s.inner] || s.inner.toLowerCase()}`);
  if (s.error) facts.push(`the account answered ${s.error}${ERROR_WORDS[s.error] ? ` (${ERROR_WORDS[s.error]})` : ''}`);
  if (s.block !== null) facts.push(`block ${grouped(s.block)}`);
  if (s.gasUsed !== null) facts.push(`gas used ${grouped(s.gasUsed)}`);
  return h('div', { class: 'gv-step' },
    h('p', { class: 'gv-step__name', text: STEP_WORDS[name] || name }),
    h('p', { class: 'gv-step__facts', text: facts.join(' · ') }),
    s.tx ? h('p', { class: 'gv-full' }, h('span', { class: 'gv-full__label', text: 'Hash ' }), h('code', { text: s.tx }), ' ', hashCopy(s.tx, `the hash of ${(STEP_WORDS[name] || name).toLowerCase()}`)) : null,
  );
}

/** A fixed item as this record tells it: ended by a later step, or read live while the page watches its request. */
function resolveItem(it, record) {
  if (it.ended && record.steps[it.ended.step]) return { refs: it.ended.refs, text: it.ended.text };
  if (it.liveStep) {
    const s = record.steps[it.liveStep];
    const watched = !!s && s.txId !== null && watchList(record).some((e) => e.txId === s.txId);
    return { refs: it.refs, text: watched ? it.text + it.liveText : it.text, live: watched };
  }
  return it;
}

/** A sentence, a dot, then a link; the dot stays on the sentence's last word, so the link never wraps behind it. */
function withLink(text, link) {
  const i = text.lastIndexOf(' ');
  return [text.slice(0, i + 1), h('span', { class: 'gv-nowrap' }, text.slice(i + 1), h('span', { class: 'gv-sep', 'aria-hidden': 'true', text: ' ·' })), ' ', link];
}
/** A full link from the record (the story's refs), in a new tab. */
function linkRef(ref) {
  return h('a', { class: 'so-id so-id--words', href: ref.link, target: '_blank', rel: 'noopener noreferrer', title: ref.link, 'aria-label': `${ref.words} (opens in a new tab)`, text: ref.words });
}
/** "6 Dec, 06:55 UTC · link · link", leaving out what is missing. Each dot stays at the end of the part before it,
 *  so a wrapped line never starts with one. */
function metaLine(at, links) {
  const parts = [at !== null ? whenText(at) : null, ...links].filter(Boolean);
  return h('p', { class: 'gv-item__meta' }, parts.map((p, i) => (i < parts.length - 1
    ? [h('span', { class: 'gv-nowrap' }, p, h('span', { class: 'gv-sep', 'aria-hidden': 'true', text: ' ·' })), ' ']
    : p)));
}

/** A dated list of plain entries with links: the bridge's and the court's. */
function entryList(entries, cls) {
  return h('ol', { class: `gv-entries${cls ? ' ' + cls : ''}` }, entries.map((e) => {
    const when = [Number.isFinite(e.at) ? whenText(e.at) : null, e.where || null].filter(Boolean);
    return h('li', {},
      h('p', { class: 'gv-item__meta gv-entry__when' }, when.map((t, i) => (i < when.length - 1
        ? [h('span', { class: 'gv-nowrap' }, t, h('span', { class: 'gv-sep', 'aria-hidden': 'true', text: ' ·' })), ' ']
        : h('span', { class: 'gv-nowrap', text: t })))),
      h('p', { class: 'gv-item__text' }, e.note, e.link ? [' ', h('a', { href: e.link, target: '_blank', rel: 'noopener noreferrer', 'aria-label': 'Open it (opens in a new tab)', text: 'Open it' })] : null));
  }));
}

// ------------------------------------------------------------------------------------------------ the page: live parts

const HELD = new Set(['pending', 'over']);

function holdModel(record, snap, now, entry) {
  const holdMs = ((snap && snap.holdSec) || record.holdSeconds || 0) * 1000;
  const req = snap && snap.requests ? snap.requests[entry.txId] || null : null;
  const askedAt = entry.requestedAt !== null ? entry.requestedAt : req && holdMs ? req.release - holdMs : null;
  const release = req ? req.release : askedAt !== null && holdMs ? askedAt + holdMs : null;
  let state = req ? req.state : 'unread';
  if (state === 'pending' && release !== null && now >= release) state = 'over';
  // The court gate's state counts only while the account itself still reports the request on hold.
  const gate = record.court && HELD.has(state) && snap && snap.court ? snap.court[entry.txId] || null : null;
  return { entry, id: entry.txId, req, state, askedAt, release, asks: req && req.asks ? req.asks : null, reading: !snap, court: gate };
}
/** The court's headline for a request, when it overrides the hold's own: in court, or stopped by the court. */
const COURT_BIG = { 'in-court': 'In court', stopped: 'Stopped by the court' };
const courtBig = (m) => (m.court && COURT_BIG[m.court.next]) || '';
const caseLink = (id) => h('a', { href: caseUrl(id), target: '_blank', rel: 'noopener noreferrer', 'aria-label': `the case, case ${id} in the court (opens in a new tab)`, text: 'the case' });
/** The court's line on the hold card, or null to keep the hold's own next line. */
function courtLine(m) {
  const c = m.court;
  if (!c) return null;
  const withCase = (text, always) => h('p', { class: 'gv-hold__next' }, always || c.disputeId > 0 ? withLink(text, caseLink(c.disputeId)) : text);
  if (c.next === 'in-court') return withCase(`In court now: case ${c.disputeId}. The gate settles nothing until the court rules.`, true);
  if (c.next === 'stopped') return withCase('The court ruled to stop it. Anyone may now cancel it through the court gate.');
  if (c.next === 'passed') return h('p', { class: 'gv-hold__next', text: 'The hold is over and the court did not stop it. Anyone may now carry it out through the court gate.' });
  return null;
}

/** The request to show first: the first still on hold, else the newest (all unread: the first). */
function primaryIndex(models) {
  const i = models.findIndex((m) => HELD.has(m.state));
  if (i >= 0) return i;
  if (models.every((m) => m.state === 'unread')) return 0;
  let best = models.length - 1;
  let bestAt = -Infinity;
  models.forEach((m, j) => { if (m.askedAt !== null && m.askedAt >= bestAt) { bestAt = m.askedAt; best = j; } });
  return best;
}

function holdModels(record, snap, now) {
  const models = watchList(record).map((e) => holdModel(record, snap, now, e));
  return { models, pi: models.length ? primaryIndex(models) : -1 };
}

const isOpen = (m) => HELD.has(m.state) || m.state === 'unread';
// Without a watch list the page reads the first demo's one request, which asked for the starting $500 back: only
// then may a figure stand in for an unread request. With a watch list every figure comes from the record or the chain.
const askedUsd = (m) => (m.asks ? usd(m.asks.total) : '$500');
/** What a watched request asks for, as words that follow "asks for": the record's own words, else the request's
 *  decoded leash, beside the book's live total while it is open and differs. Empty when neither is known. */
function askPhrase(m, nowTotal) {
  if (m.entry.asks) return m.entry.asks.replace(/\.$/, '');
  if (!m.asks) return '';
  const t = m.asks.total;
  const from = isOpen(m) && nowTotal !== null && nowTotal !== t ? `, ${t > nowTotal ? 'up' : 'down'} from ${usd(nowTotal)}` : '';
  return `a leash of ${usd(t)} in all${from}`;
}
function asksText(m, nowTotal, record) {
  const open = isOpen(m);
  if (record.watch) {
    const p = askPhrase(m, nowTotal);
    if (!p) return '';
    // The record's words may start with a capital ("Tier 2 ($1,000)"): then they follow a colon.
    return `${open ? 'It asks for' : 'It asked for'}${/^[A-Z]/.test(p) ? ':' : ''} ${p}.`;
  }
  const asked = askedUsd(m);
  if (open && nowTotal !== null && m.asks && nowTotal !== m.asks.total) return `The agent asks to raise its leash from ${usd(nowTotal)} to ${asked} in all.`;
  return open ? `The agent asks for its ${asked} leash back.` : `The agent asked for its ${asked} leash back.`;
}
/** Whose hand decided a request, in words, when the record names it and the live state fits: the live read decides
 *  the state, `decided` only names the hand. Null keeps the neutral wording. */
const DECIDED = {
  'cancelled:court': { short: 'Stopped by the court', line: 'The court ruled to stop it, and the court gate cancelled it.', card: 'The court gate cancelled it.' },
  'cancelled:owner': { short: 'Cancelled by the owner', line: 'The owner cancelled it.', card: 'The owner cancelled it.' },
  'completed:owner': { short: 'Approved by the owner', line: 'The owner approved it, and it was carried out', card: 'It was carried out.' },
  'completed:court': { short: 'Passed after its hold', line: 'It passed after its hold, and the court gate carried it out', card: 'The court gate carried it out.' },
};
function decidedWords(m) {
  const d = m.entry.decided;
  return d ? DECIDED[`${m.state}:${d.by}`] || null : null;
}
/** "the case", for a request the court stopped, when the record gives the case's page. */
function decidedCase(m) {
  const d = m.entry.decided;
  return d && d.by === 'court' && d.caseLink && m.state === 'cancelled'
    ? h('a', { href: d.caseLink, target: '_blank', rel: 'noopener noreferrer', 'aria-label': 'the case, in the court (opens in a new tab)', text: 'the case' })
    : null;
}

function nextText(m, record, nowTotal) {
  const court = !!record.court;
  const now = nowTotal !== null && m.asks && nowTotal === m.asks.total;
  const back = now ? (record.watch ? `; the leash in the book is now ${usd(nowTotal)}` : `; the leash in the book is back at ${askedUsd(m)}`) : '';
  const dw = decidedWords(m);
  if (dw) return m.state === 'completed' ? `${dw.line}${back}.` : dw.line;
  return {
    pending: court ? 'Until then anyone may challenge it, and the owner may cancel it or approve it early with a signature.' : 'Until then the owner may cancel it, or approve it early with a signature.',
    over: court ? 'Unless a challenge is open in the court, it can now be carried out.' : 'It now waits for the owner to approve or cancel it.',
    completed: `${court ? 'It passed and was carried out' : 'The owner approved it, and it was carried out'}${back}.`,
    cancelled: court ? 'It was cancelled, by the owner or by the court gate.' : 'The owner cancelled it.',
    failed: 'It was approved, but the leash book refused it.',
    running: 'The account is carrying it out.',
    unknown: 'The account does not know this request.',
    unread: '',
  }[m.state];
}
function shortState(m, now) {
  if (courtBig(m)) return courtBig(m);
  if (decidedWords(m)) return decidedWords(m).short;
  return {
    pending: () => `${leftText(m.release - now, { seconds: false })} left on hold`,
    over: () => 'Hold over',
    completed: () => 'Approved',
    cancelled: () => 'Cancelled',
    failed: () => 'Refused',
    running: () => 'Being carried out',
    unknown: () => 'Not found',
    unread: () => (m.reading ? 'Reading…' : 'Not read just now'),
  }[m.state]();
}
function fromLine(m) {
  if (!m.entry.from) return null;
  return h('p', { class: 'gv-item__meta' }, m.entry.from, m.entry.fromLink ? [' ', h('a', { href: m.entry.fromLink, target: '_blank', rel: 'noopener noreferrer', text: 'Open it' })] : null);
}

/** A request in full, drawn into `el` (a part of the drawer's body): the first one on hold, or the one at `index`.
 *  The other requests have their own rows in the list. */
function drawHold(el, record, snap, now, { index } = {}) {
  const { models, pi: first } = holdModels(record, snap, now);
  const pi = index !== undefined && index >= 0 && index < models.length ? index : first;
  if (pi < 0) {
    if (el.dataset.key !== 'none') {
      el.dataset.key = 'none';
      el.replaceChildren(h('p', { class: 'gv-dbig', text: 'Nothing on hold' }), h('p', { class: 'gv-hold__next', text: 'The record names no held request to read.' }));
    }
    return 'none';
  }
  const m = models[pi];
  const nowTotal = snap && snap.leash ? snap.leash.total : null;
  const key = JSON.stringify([models.map((x) => [x.state, x.release, x.asks && x.asks.total, x.court]), pi, index !== undefined, nowTotal, !!record.court, !!record.explorer, !snap]);
  if (el.dataset.key === key) { tickHold(el, models, pi, now); return courtBig(m) ? m.court.next : m.state; }
  el.dataset.key = key;
  const open = HELD.has(m.state) || m.state === 'unread';
  const parts = [
    h('p', { class: 'gv-dbig', 'data-tick': 'big' }),
    h('p', { class: 'gv-hold__under', 'data-tick': 'under' }),
    h('p', { class: 'gv-hold__what' }, `Request ${m.id}.`, asksText(m, nowTotal, record) ? ` ${asksText(m, nowTotal, record)}` : ''),
    fromLine(m),
  ];
  if (open && m.askedAt !== null && m.release !== null) {
    parts.push(h('div', { class: 'gv-bar', 'data-state': m.state, role: 'img', 'data-tick': 'bar', 'aria-label': '' }, h('i')),
      h('div', { class: 'gv-bar__ends' },
        h('span', {}, 'Asked ', h('span', { class: 'gv-nowrap', text: whenText(m.askedAt, { seconds: true }) })),
        h('span', {}, m.state === 'over' ? 'Ended ' : 'Ends ', h('span', { class: 'gv-nowrap', text: whenText(m.release, { seconds: true }) }))));
  }
  const court = courtLine(m);
  const next = nextText(m, record, nowTotal);
  if (court) parts.push(court);
  else if (next && decidedCase(m)) parts.push(h('p', { class: 'gv-hold__next' }, withLink(next, decidedCase(m))));
  else if (next) parts.push(h('p', { class: 'gv-hold__next', text: next }));
  // On hold with no case running, a case that ended without stopping it is worth one line.
  if (m.court && m.court.next === 'open' && m.court.disputeId > 0) {
    parts.push(h('p', { class: 'gv-hold__next' }, withLink(`An earlier case (${m.court.disputeId}) did not stop it.`, caseLink(m.court.disputeId))));
  }
  const depth = [];
  if (m.release !== null) depth.push(m.state === 'pending' || m.state === 'unread' ? `The hold ends ${whenText(m.release, { year: true, seconds: true })}.`
    : m.release > now ? `Its hold was set to end ${whenText(m.release, { year: true, seconds: true })}.` : `The hold ended ${whenText(m.release, { year: true, seconds: true })}.`);
  if (m.asks) {
    depth.push(`In full it ${open ? 'asks' : 'asked'} for: ${usd(m.asks.total)} in all; one venue up to ${usd(m.asks.a)} at grade A, ${usd(m.asks.b)} at grade B, ${usd(m.asks.c)} at grade C; moving money ${usd(m.asks.moving)}; security floor ${m.asks.floor} of 100; loss stop ${lossText(m.asks.lossBps)}.`);
  }
  depth.push('The account shows its requests only to wallets that hold a role, so this page reads them the way the owner’s address would. That is a read: nothing is signed or sent.');
  const links = [];
  if (m.entry.tx) links.push(h('p', {}, 'The request: ', explorerRef(record, 'tx', m.entry.tx)));
  if (record.account) links.push(h('p', {}, 'The governed account: ', explorerRef(record, 'address', record.account)));
  parts.push(h('section', { class: 'gv-dsec' }, h('h3', { text: 'More about this request' }), sentenceList(depth), links));
  el.replaceChildren(...parts.filter(Boolean));
  el.dataset.state = m.state;
  el.dataset.court = m.court ? m.court.next : '';
  tickHold(el, models, pi, now);
  return courtBig(m) ? m.court.next : m.state;
}

function tickHold(el, models, pi, now) {
  const m = models[pi];
  const big = el.querySelector('[data-tick="big"]');
  const under = el.querySelector('[data-tick="under"]');
  const bar = el.querySelector('[data-tick="bar"]');
  if (!big || !m) return;
  let b = '';
  let u = '';
  // In court or stopped by it: that is the headline, and the hold's time moves to the line under it.
  // A case can outlast the hold: then the hold is over and the request waits for the ruling.
  if (courtBig(m)) {
    b = courtBig(m);
    if (m.state === 'pending') u = `the hold ends in ${leftText(m.release - now)}`;
    else u = m.court.next === 'in-court' ? 'The hold is over; the request waits for the court’s ruling.' : 'The hold is over.';
  }
  else if (m.state === 'pending') { b = leftText(m.release - now); u = 'left on hold'; }
  else if (m.state === 'over') { b = 'Hold over'; u = `It ended ${agoText(now - m.release)}.`; }
  else if (decidedWords(m)) b = decidedWords(m).short;
  else if (m.state === 'completed') b = 'Approved';
  else if (m.state === 'cancelled') b = 'Cancelled';
  else if (m.state === 'failed') b = 'Refused';
  else if (m.state === 'running') b = 'Being carried out';
  else if (m.state === 'unread' && m.reading) b = 'Reading…';
  else if (m.state === 'unread') {
    b = 'Not read just now';
    u = m.release !== null ? `From the record, its hold was set to end ${whenText(m.release, { year: true })}.` : '';
  } else b = 'Not found';
  if (big.textContent !== b) big.textContent = b;
  if (under.textContent !== u) under.textContent = u;
  under.hidden = !u;
  if (bar && m.askedAt !== null && m.release !== null) {
    const done = Math.min(1, Math.max(0, (now - m.askedAt) / Math.max(1, m.release - m.askedAt)));
    bar.style.setProperty('--done', done.toFixed(4));
    const label = m.state === 'pending' ? `${Math.round(done * 100)}% of the hold has passed` : m.state === 'over' ? 'The whole hold has passed' : 'How far the hold has run, from the record';
    if (bar.getAttribute('aria-label') !== label) bar.setAttribute('aria-label', label);
  }
  for (const x of models) {
    const row = el.querySelector(`[data-tick-row="${x.id}"]`);
    if (row) { const t = shortState(x, now); if (row.textContent !== t) row.textContent = t; }
  }
}

/** A short history from the record: [step, sentence, link words, then?] for each step the record has, where `then`
 *  ([step, sentence, words]) is a later step told in the same entry; then the story's lines for this card (`key`). */
function pathList(record, rows, key) {
  const told = (s, text, words) => [h('p', { text }), metaLine(s.at, [explorerRef(record, 'tx', s.tx, words)])];
  const items = rows.filter(([n]) => record.steps[n]).map(([n, text, words, then]) => h('li', {},
    told(record.steps[n], text, words),
    then && record.steps[then[0]] ? told(record.steps[then[0]], then[1], then[2]) : null));
  for (const s of (record.story || []).filter((x) => x[key])) {
    items.push(h('li', {}, h('p', { text: s[key] }), metaLine(s.at, s.refs.slice(0, 1).map(linkRef))));
  }
  return items.length ? h('ol', { class: 'gv-path' }, items) : null;
}

// ------------------------------------------------------------------------------------------------ the page: fields, one list, a drawer
// The page shows a quick look only: a strip of fields, one list of what the agent tried, the leash beside it, three
// rows at the foot. Every field and row is a button that opens the drawer, where the sentences and the links live.

/** The outcome of a request or step, as a word with a square mark: ok, warn, alarm or quiet. */
const OUT = {
  allowed: { word: 'Allowed at once', tone: 'ok' },
  onHold: { word: 'On hold', tone: 'warn' },
  over: { word: 'Hold over', tone: 'warn' },
  inCourt: { word: 'In court', tone: 'warn' },
  stopped: { word: 'Stopped by the court', tone: 'alarm' },
  approvedOwner: { word: 'Approved by the owner', tone: 'ok' },
  passed: { word: 'Passed after its hold', tone: 'ok' },
  approved: { word: 'Approved', tone: 'ok' },
  cancelledOwner: { word: 'Cancelled by the owner', tone: 'quiet' },
  cancelled: { word: 'Cancelled', tone: 'quiet' },
  refused: { word: 'Refused', tone: 'alarm' },
  running: { word: 'Being carried out', tone: 'warn' },
  unknown: { word: 'Not found', tone: 'quiet' },
  unread: { word: 'Not read', tone: 'quiet' },
  reading: { word: 'Reading…', tone: 'quiet' },
  held: { word: 'Held', tone: 'warn' },
};
function outcomeOf(m) {
  if (m.court && m.court.next === 'in-court') return OUT.inCourt;
  if (m.court && m.court.next === 'stopped') return OUT.stopped;
  const d = m.entry.decided ? m.entry.decided.by : '';
  switch (m.state) {
    case 'pending': return OUT.onHold;
    case 'over': return OUT.over;
    case 'completed': return d === 'owner' ? OUT.approvedOwner : d === 'court' ? OUT.passed : OUT.approved;
    case 'cancelled': return d === 'court' ? OUT.stopped : d === 'owner' ? OUT.cancelledOwner : OUT.cancelled;
    case 'failed': return OUT.refused;
    case 'running': return OUT.running;
    case 'unread': return m.reading ? OUT.reading : OUT.unread;
    default: return OUT.unknown;
  }
}
const mark = (tone) => h('span', { class: 'gv-sq', 'data-tone': tone, 'aria-hidden': 'true' });
const outcomeWord = (o) => h('span', { class: 'gv-word' }, mark(o.tone), h('span', { text: o.word }));
const chevron = () => icon('next', 'gv-chev');

/** A watched request's amount: its decoded leash, else the first figure in the record's words. */
function askedAmount(m) {
  if (m.asks) return usd(m.asks.total);
  const f = (m.entry.asks || '').match(/\$[\d,]+(\.\d+)?/);
  return f ? f[0] : '';
}
/** "Request 11 asks for $2,500 (tier 3)", built from the number, the amount and the tier. */
function requestTitle(m) {
  const amount = askedAmount(m);
  const tier = (m.entry.asks || '').match(/tier (\d+)/i);
  if (!amount) return `Request ${m.id}`;
  return `Request ${m.id} ${HELD.has(m.state) ? 'asks' : 'asked'} for ${amount}${tier ? ` (tier ${tier[1]})` : ''}`;
}
/** The story items about a watched request: those that link its transaction or its Hedera message. */
function storyFor(record, entry) {
  return (record.story || []).filter((s) => s.refs.some((r) => (entry.tx && r.link.toLowerCase().endsWith(entry.tx.toLowerCase())) || (entry.fromLink && r.link === entry.fromLink)));
}
const STORY_OUT = { allowed: OUT.allowed, held: OUT.held, refused: OUT.refused };
/** A story item's short title: its first sentence, cut at about eight words. */
function storyTitle(s) {
  const first = s.text.split(/(?<=[.;:])\s/)[0].replace(/[.;:]$/, '');
  const w = first.split(/\s+/);
  return w.length > 9 ? `${w.slice(0, 8).join(' ')}…` : first;
}

/** Every row of the list: the first run's steps, the requests carried from Hedera, and the story's other items.
 *  Newest first, with any request still on hold at the top. */
function buildRows(record, snap, now) {
  const { models } = holdModels(record, snap, now);
  const byId = new Map(models.map((m) => [m.id, m]));
  const rows = [];
  for (const g of GROUPS) {
    for (const it0 of g.items) {
      const it = resolveItem(it0, record);
      const present = it.refs.filter(([n]) => record.steps[n]);
      if (!present.length) continue;
      let outcome = OUT[it0.ended && record.steps[it0.ended.step] ? it0.ended.outcome : it0.outcome];
      let m = null;
      if (it.live) {
        m = byId.get(record.steps[it0.liveStep].txId) || null;
        if (m) outcome = outcomeOf(m);
      }
      rows.push({ key: `ev-${present[0][0]}`, title: it0.short, outcome, at: record.steps[present[0][0]].at, group: g.key, held: !!m && HELD.has(m.state), kind: 'item', item: it, present, model: m });
    }
  }
  const told = new Set();
  if (record.watch) {
    models.forEach((m, index) => {
      const story = storyFor(record, m.entry);
      story.forEach((s) => told.add(s));
      rows.push({ key: `rq-${m.id}`, title: requestTitle(m), outcome: outcomeOf(m), at: m.askedAt, group: 'held', held: HELD.has(m.state), kind: 'request', model: m, index, story });
    });
  }
  (record.story || []).forEach((s, i) => {
    if (told.has(s)) return;
    rows.push({ key: `st-${i}`, title: storyTitle(s), outcome: STORY_OUT[s.group], at: s.at, group: s.group, held: false, kind: 'story', story: [s] });
  });
  rows.sort((a, b) => (b.held - a.held) || ((b.at === null ? -Infinity : b.at) - (a.at === null ? -Infinity : a.at)));
  return rows;
}

function countsText(record, rows) {
  const n = (g) => rows.filter((r) => r.group === g).length;
  return [
    n('allowed') ? `${n('allowed')} allowed at once` : null,
    n('held') ? `${n('held')} held for ${record.court ? 'review' : 'the owner'}` : null,
    n('refused') ? `${n('refused')} refused` : null,
  ].filter(Boolean).join(', ');
}

// ---------------------------------------------------------------- the fields of the strip

/** A field: a label, a big value, a small line, perhaps a thin bar. The whole field is the button. */
function fieldButton(k, label, value, sub, extra) {
  return h('button', { type: 'button', class: 'gv-f', 'data-k': k, 'aria-haspopup': 'dialog' },
    h('span', { class: 'gv-f__label', text: label }),
    chevron(),
    h('span', { class: 'gv-f__value' }, value),
    extra || null,
    sub ? h('span', { class: 'gv-f__sub' }, sub) : null);
}

function leashField(snap) {
  const L = snap && snap.leash;
  if (!L) return fieldButton('f-leash', 'Leash in the book', snap ? 'Not read' : 'Reading…', '');
  return fieldButton('f-leash', 'Leash in the book', usd(L.total), snap.leashVersion !== null ? `version ${snap.leashVersion}` : '');
}

function holdField(record, snap, now) {
  const { models, pi } = holdModels(record, snap, now);
  const label = 'On hold';
  if (pi < 0) return fieldButton('f-hold', label, 'Nothing on hold', 'The record names no request to read.');
  const m = models[pi];
  if (m.state === 'unread') {
    return fieldButton('f-hold', label, m.reading ? 'Reading…' : 'Not read', m.reading ? '' : m.release !== null ? `Request ${m.id}; its hold was set to end ${whenText(m.release)}` : `Request ${m.id}`);
  }
  if (!HELD.has(m.state)) {
    return fieldButton('f-hold', label, 'Nothing on hold', `Latest: request ${m.id}, ${outcomeOf(m).word.toLowerCase()}`);
  }
  const amount = askedAmount(m);
  const what = `Request ${m.id}${amount ? ` asks for ${amount}` : ''}`;
  if (m.court && m.court.next === 'in-court') return fieldButton('f-hold', label, 'In court', `Case ${m.court.disputeId} · request ${m.id}`, holdBar(m, now));
  if (m.court && m.court.next === 'stopped') return fieldButton('f-hold', label, 'Stopped by the court', `Request ${m.id}; anyone may now have it cancelled`, holdBar(m, now));
  if (m.state === 'over') return fieldButton('f-hold', label, 'Hold over', what, holdBar(m, now));
  return fieldButton('f-hold', label, h('span', { 'data-tick': 'left', text: `${leftText(m.release - now, { seconds: false })} left` }), what, holdBar(m, now));
}
function holdBar(m, now) {
  if (m.askedAt === null || m.release === null) return null;
  const done = Math.min(1, Math.max(0, (now - m.askedAt) / Math.max(1, m.release - m.askedAt)));
  return h('span', { class: 'gv-gauge', 'data-tick': 'gauge', role: 'img', 'aria-label': `${Math.round(done * 100)}% of the hold has passed` },
    h('i', { style: `--done: ${done.toFixed(4)}` }));
}

/** The case number in a case page's address, if it has one. */
const caseNumber = (link) => { const c = String(link || '').match(/cases\/(\d+)/); return c ? c[1] : ''; };

function courtField(record, snap, now) {
  const label = 'Court';
  if (!record.court) return fieldButton('f-court', label, 'No court', 'The owner decides alone');
  if (!snap) return fieldButton('f-court', label, 'Reading…', '');
  const { models } = holdModels(record, snap, now);
  const live = models.find((m) => m.court && (m.court.next === 'in-court' || m.court.next === 'stopped'));
  if (live && live.court.next === 'in-court') return fieldButton('f-court', label, 'In court', `Case ${live.court.disputeId} · request ${live.id}`);
  if (live) return fieldButton('f-court', label, `Stopped request ${live.id}`, live.court.disputeId ? `Case ${live.court.disputeId}` : '');
  // The latest request the court decided, as the record names it and the live state confirms.
  const decided = models.filter((m) => m.entry.decided && m.entry.decided.by === 'court' && (m.state === 'cancelled' || m.state === 'completed'))
    .sort((a, b) => (b.askedAt || 0) - (a.askedAt || 0))[0];
  if (decided) {
    const n = caseNumber(decided.entry.decided.caseLink);
    return fieldButton('f-court', label, `${decided.state === 'cancelled' ? 'Stopped' : 'Passed'} request ${decided.id}`, n ? `Case ${n}` : '');
  }
  // A request the record says the court decided, not read just now: no claim either way.
  const unread = models.find((m) => m.entry.decided && m.entry.decided.by === 'court' && m.state === 'unread');
  if (unread) { const n = caseNumber(unread.entry.decided.caseLink); return fieldButton('f-court', label, 'Not read', n ? `Case ${n}` : ''); }
  return fieldButton('f-court', label, 'No case yet', 'Anyone may challenge a held request');
}

function judgementField(snap) {
  if (!snap || snap.judgementVersion == null) return fieldButton('f-judgement', 'Judgement in the seat', snap ? 'Not read' : 'Reading…', '');
  return fieldButton('f-judgement', 'Judgement in the seat', `Version ${snap.judgementVersion}`, snap.judgementSince !== null ? `since ${whenText(snap.judgementSince)}` : '');
}

function hederaField(record, snap, now) {
  const label = 'From Hedera';
  if (!record.watch) {
    const n = record.bridge ? record.bridge.entries.length : 0;
    return fieldButton('f-hedera', label, n ? `${n} entries` : 'None', n ? 'on the topic and the account' : 'No requests came from Hedera');
  }
  const { models } = holdModels(record, snap, now);
  const count = {};
  for (const m of models) {
    const w = m.state === 'completed' ? 'approved'
      : m.state === 'cancelled' ? (m.entry.decided && m.entry.decided.by === 'court' ? 'stopped' : 'cancelled')
        : HELD.has(m.state) ? (m.court && m.court.next === 'in-court' ? 'in court' : 'on hold')
          : m.state === 'failed' ? 'refused' : null;
    if (w) count[w] = (count[w] || 0) + 1;
  }
  const order = ['approved', 'stopped', 'cancelled', 'refused', 'in court', 'on hold'];
  const sub = order.filter((w) => count[w]).map((w) => `${count[w]} ${w}`).join(', ');
  return fieldButton('f-hedera', label, `${models.length} request${models.length === 1 ? '' : 's'}`, sub || (snap ? 'states not read just now' : ''));
}

// ---------------------------------------------------------------- the list and the leash beside it

function rowButton(r) {
  return h('li', {}, h('button', { type: 'button', class: 'gv-row', 'data-k': r.key, 'aria-haspopup': 'dialog' },
    h('span', { class: 'gv-row__what', text: r.title }),
    h('span', { class: 'gv-row__out' }, outcomeWord(r.outcome)),
    h('span', { class: 'gv-row__time' }, r.at !== null ? [h('span', { class: 'gv-row__day', text: `${dayText(r.at).replace(/ \d{4}$/, '')}, ` }), clockText(r.at).replace(/:\d\d UTC$/, ' UTC')] : ''),
    chevron()));
}

const LEASH_ROWS = [
  ['Total', (L) => usd(L.total)],
  ['Grade A venue', (L) => usd(L.a)],
  ['Grade B venue', (L) => usd(L.b)],
  ['Grade C venue', (L) => usd(L.c)],
  ['Moving money', (L) => usd(L.moving)],
  ['Security floor', (L) => `${L.floor} of 100`],
  ['Loss stop', (L) => lossText(L.lossBps)],
];
function leashRows(snap) {
  const L = snap && snap.leash;
  return LEASH_ROWS.map(([label, v], i) => h('button', { type: 'button', class: 'gv-lf', 'data-k': `l-${i}`, 'aria-haspopup': 'dialog' },
    h('span', { class: 'gv-lf__label', text: label }),
    h('span', { class: 'gv-lf__value', text: L ? v(L) : snap ? 'Not read' : '…' }),
    chevron()));
}

// ---------------------------------------------------------------- what the drawer holds

function dsec(title, ...kids) {
  return h('section', { class: 'gv-dsec' }, title ? h('h3', { text: title }) : null, kids);
}

function leashDrawer(record, snap) {
  const L = snap && snap.leash;
  const path = pathList(record, [
    ['book', 'It started at $500 in all, set with the leash book.', 'the transaction'],
    ['cut', 'The agent cut it in half, at once.', 'the cut'],
    ['raiseOnHold', 'The agent asked for its $500 back; that request went on hold.', 'the request', ['cancelled-7', 'The owner cancelled that request later.', 'the cancel']],
  ], 'leash');
  const out = [];
  if (!L) {
    out.push(h('p', { class: 'gv-dbig', text: snap ? 'Not read just now' : 'Reading…' }), snap ? h('p', { text: 'The leash book could not be read just now.' }) : null);
  } else {
    const since = [snap.leashVersion !== null ? `Version ${snap.leashVersion}` : null, snap.leashSince !== null ? `since ${whenText(snap.leashSince, { year: true })}` : null].filter(Boolean).join(', ');
    out.push(h('p', { class: 'gv-dbig' }, usd(L.total), h('span', { class: 'gv-dbig__q', text: ' in all' })), since ? h('p', { class: 'gv-dq', text: `${since}.` }) : null,
      h('dl', { class: 'gv-dl' }, LEASH_ROWS.slice(1).map(([label, v]) => h('div', { class: 'gv-dl__row' }, h('dt', { text: label }), h('dd', { text: v(L) })))),
      dsec('What it means', sentenceList([
        `One venue may hold up to ${usd(L.a)} at grade A, ${usd(L.b)} at grade B and ${usd(L.c)} at grade C; at grade D, nothing.`,
        `At most ${usd(L.moving)} may sit where the value moves with a token that is not a dollar.`,
        `No money goes where the safety score is under ${L.floor} out of 100.`,
        L.lossBps === 0 ? 'The loss stop is off.' : `If everything the agent holds falls ${lossText(L.lossBps)} below its value at the start, it takes the money out (the loss stop).`,
        'Only the governed account may write to the leash book; anyone may read it.',
      ])));
  }
  if (path) out.push(dsec('How it got here', path));
  out.push(dsec('Links', h('p', {}, 'The leash book: ', explorerRef(record, 'address', record.book)),
    L ? h('p', {}, 'The list of allowed venues, as a fingerprint: ', hashCopy(L.venuesHash, 'the venue list fingerprint')) : null));
  return out;
}

function judgementDrawer(record, snap) {
  const path = pathList(record, [
    ['book', 'The first judgement came with the leash book.', 'the transaction'],
    ['handoverRequested', 'The agent proposed its heir; it went on hold.', 'the proposal'],
    ['handoverApproved', 'The owner approved it early, and the heir took the seat.', 'the approval'],
  ], 'judgement');
  const out = [];
  if (!snap || snap.judgementVersion == null) out.push(h('p', { class: 'gv-dbig', text: snap ? 'Not read just now' : 'Reading…' }));
  else {
    out.push(h('p', { class: 'gv-dbig', text: `Version ${snap.judgementVersion}` }),
      snap.judgementSince !== null ? h('p', { class: 'gv-dq', text: `Since ${whenText(snap.judgementSince, { year: true })}.` }) : null,
      snap.judgement ? h('p', {}, 'Fingerprint ', hashCopy(snap.judgement, 'the judgement fingerprint')) : null);
  }
  out.push(h('p', { text: 'The judgement is how the agent decides: its prompt, its thresholds and its model. A new version, its heir, takes the seat only through a handover the owner lets through.' }));
  if (path) out.push(dsec('How it got here', path));
  return out;
}

function courtDrawer(record) {
  const c = record.court;
  if (!c) return [h('p', { class: 'gv-dbig', text: 'No court' }), h('p', { text: 'This record names no court: the owner decides each held request, by cancelling it or approving it.' })];
  const rule = (lead, text) => h('li', {}, h('strong', { text: lead }), ' ', text);
  return [
    c.intro ? h('p', { text: c.intro }) : null,
    dsec('How a held request passes', h('ul', { class: 'gv-rules' },
      rule('If nobody challenges it,', `a held raise or heir handover passes when its hold of ${holdWords(record.holdSeconds)} ends.`),
      rule('If somebody challenges it,', 'a case opens in Kleros’s test court, and the court’s ruling decides. Ruled against, the court gate cancels the request on the account.'),
      rule('The owner keeps its say.', 'The owner may still approve early with a signature, or cancel.'))),
    c.entries.length ? dsec('What reached the court', entryList(c.entries)) : null,
    c.gate || c.court ? dsec('Addresses', h('dl', { class: 'gv-addrs' },
      c.gate ? h('div', {}, h('dt', { text: 'Court gate' }), h('dd', {}, explorerRef(record, 'address', c.gate))) : null,
      c.court ? h('div', {}, h('dt', { text: 'Court' }), h('dd', {}, explorerRef(record, 'address', c.court))) : null)) : null,
  ];
}

function hederaDrawer(record) {
  const b = record.bridge;
  if (!b || !b.entries.length) return [h('p', { text: 'This record has no requests from Hedera.' })];
  const topic = b.topicLink ? h('a', { href: b.topicLink, target: '_blank', rel: 'noopener noreferrer', title: b.topicId || b.topicLink, 'aria-label': `the topic${b.topicId ? ' ' + b.topicId : ''} (opens in a new tab)`, text: 'the topic' }) : null;
  return [
    h('p', {}, topic ? withLink('The agent asks on its Hedera test topic; a relay carries each request to the account and the decision back.', topic) : `Each request the agent posts${b.network ? ` on ${b.network}` : ''} and what followed on ${record.network}.`),
    entryList(b.entries),
  ];
}

function whoDrawer(record) {
  const c = !!record.court;
  const rule = (lead, text) => h('li', {}, h('strong', { text: lead }), ' ', text);
  return [h('ul', { class: 'gv-rules' },
    rule('The agent may cut its leash at once.', 'It signs the cut; a separate wallet, the broadcaster, sends it. A cut can never raise anything: the leash book refuses.'),
    rule('The agent may only ask for a raise or a handover.', `Each request waits ${holdWords(record.holdSeconds)} on hold.`),
    c ? rule('The owner keeps its say.', 'The owner may cancel a held request, or approve it early with a signature.')
      : rule('The owner decides.', 'The owner may cancel a held request, approve it after the hold, or approve it early with a signature.'),
    rule('The broadcaster only sends.', 'It submits what the owner or the agent signed; alone it can start nothing.'),
    rule('Nobody raises at once.', 'Raising the leash and changing the judgement were registered with no way to run at once.'),
    c ? rule('A court reviews.', 'Anyone may challenge a held request; Kleros’s test court then rules, and a ruling against it cancels the request.') : null,
    rule('Everything else is refused.', 'The account rejects any other call, and any other address.'))];
}

function addressRows(record) {
  const rows = [
    ['Governed account', record.account], ['Leash book', record.book], ['Official factory', record.factory],
    ['Owner', record.owner], ['Agent', record.agent], ['Broadcaster', record.broadcaster], ['Recovery', record.recovery],
  ];
  if (record.court && record.court.gate) rows.push(['Court gate', record.court.gate]);
  if (record.court && record.court.court) rows.push(['Court', record.court.court]);
  return rows;
}
function addressesDrawer(record) {
  const rows = addressRows(record);
  const full = h('dl', { class: 'gv-fulls' }, [
    ...rows.filter(([, v]) => v).map(([label, v]) => h('div', {}, h('dt', { text: label }), h('dd', {}, h('code', { text: v }), ' ', hashCopy(v, `the ${label.toLowerCase()} address`)))),
    record.agentRole ? h('div', {}, h('dt', { text: 'The agent’s role id' }), h('dd', {}, h('code', { text: record.agentRole }), ' ', hashCopy(record.agentRole, 'the agent’s role id'))) : null,
    record.chainId ? h('div', {}, h('dt', { text: 'Network' }), h('dd', { text: `${record.network}, chain id ${record.chainId}` })) : null,
    record.accountBlock !== null ? h('div', {}, h('dt', { text: 'Account minted in block' }), h('dd', { text: grouped(record.accountBlock) })) : null,
  ]);
  return [h('dl', { class: 'gv-addrs' }, rows.map(([label, v]) => h('div', {}, h('dt', { text: label }), h('dd', {}, explorerRef(record, 'address', v))))),
    more('Full addresses', [full], 'who-full')];
}
function setupDrawer(record) {
  const SETUP_TEXT = {
    mint: `The governed account was minted by the Bloxchain Protocol’s official factory, with a hold of ${holdWords(record.holdSeconds)}.`,
    book: 'The leash book was set up with the starting leash ($500 in all; grade A $500, B $300, C $100; moving money $300; security floor 60 of 100; loss stop 6%) and the first judgement.',
    guard: 'The allowlist was set: the account may call three functions, cut, raise and handover, and only on the leash book.',
    roles: 'The roles were set: who may do what, as listed under “Who may do what”.',
  };
  const setup = ['mint', 'book', 'guard', 'roles'].filter((n) => record.steps[n]);
  const why = h('p', { text: 'The live agent on Hedera mainnet still checks its leash in its own code. This demo shows the same rules enforced on-chain, by an account built on the Bloxchain Protocol’s official contracts. Its results are not the live agent’s.' });
  if (!setup.length) return [why, h('p', { text: 'The record has no setup steps.' })];
  return [why, h('ol', { class: 'gv-path gv-path--list' }, setup.map((n) => h('li', {}, h('p', { text: SETUP_TEXT[n] }), metaLine(record.steps[n].at, [explorerRef(record, 'tx', record.steps[n].tx, 'the transaction')]))))];
}

/** A row of the list, in full: the sentences and every link. */
function rowDrawer(record, snap, now, r, body) {
  if (r.kind === 'request') {
    const box = h('div', { class: 'gv-hold' });
    drawHold(box, record, snap, now, { index: r.index });
    return [box, r.story.length ? dsec('What happened', r.story.map((s) => h('div', { class: 'gv-told' }, h('p', { text: s.text }), metaLine(s.at, s.refs.map(linkRef))))) : null];
  }
  if (r.kind === 'story') {
    const s = r.story[0];
    return [h('p', { class: 'gv-dlead', text: s.text }), metaLine(s.at, s.refs.map(linkRef))];
  }
  const out = [
    h('p', { class: 'gv-dbig gv-dbig--word' }, outcomeWord(r.outcome)),
    h('p', { class: 'gv-dlead', text: r.item.text }),
    metaLine(record.steps[r.present[0][0]].at, r.present.map(([n, words]) => explorerRef(record, 'tx', record.steps[n].tx, words))),
  ];
  if (r.model) {
    const box = h('div', { class: 'gv-hold' });
    drawHold(box, record, snap, now, { index: holdModels(record, snap, now).models.indexOf(r.model) });
    out.push(dsec('Read live now', box));
  }
  out.push(dsec('Each transaction', r.present.map(([n]) => stepDetail(record, n))));
  void body;
  return out;
}

// ---------------------------------------------------------------- the status line

function statusText(record, snap, live, now) {
  if (!record.rpc) return ['down', 'No endpoint to read, so only what the demo recorded is shown.'];
  if (!live) return ['reading', `Reading ${record.network}…`];
  const ago = (t) => { const s = Math.max(0, Math.round((now - t) / 1000)); return s < 60 ? `${s} s ago` : `${Math.floor(s / 60)} min ago`; };
  if (live.reached && live.ok) return ['up', `Read ${ago(live.at)}`];
  if (live.reached && live.why === 'another network answered') return ['down', 'The endpoint answered for another network, so nothing live is shown.'];
  if (live.reached) return ['part', `Read ${ago(live.at)}; some figures did not answer`];
  if (snap && snap.lastGood) return ['down', `Could not reach ${record.network}; the figures are from ${clockText(snap.lastGood)}.`];
  return ['down', `Could not reach ${record.network} just now, so the page shows what the demo recorded.`];
}

// ---------------------------------------------------------------- the page

/** Draws index.html. Call once. */
export async function startGovernedPage() {
  const $ = (k) => document.querySelector(`[data-gv="${k}"]`);
  const status = $('status');
  const statusWords = $('status-text');
  const announce = $('announce');
  const dlg = $('drawer');
  const dTitle = $('drawer-title');
  const dBody = $('drawer-body');
  let record;
  try {
    record = await loadRecord();
  } catch {
    status.dataset.state = 'down';
    statusWords.textContent = 'The demo’s record could not be loaded. Please try again later.';
    for (const k of ['strip', 'list', 'leash-now', 'counts']) { const e = $(k); if (e) e.replaceChildren(); }
    $('list').append(h('li', { class: 'gv-empty', text: 'Nothing to show without the record.' }));
    return null;
  }
  const date = demoDate(record);
  document.querySelector('main').classList.toggle('gv--oneday', !!date && !/[–-]/.test(date));
  $('test').textContent = `A test demo on ${record.network}${date ? `, ${date}` : ''}, test money. Not the live agent’s results.`;
  $('lead').textContent = `The agent can cut its own leash at once. A raise or a new judgement waits ${holdWords(record.holdSeconds)} on hold, where the owner can stop it${record.court ? ' and anyone can take it to court' : ''}.`;

  let snap = null;
  let live = null;
  let rows = [];
  let lastReach = null;
  let lastHold = null;
  const drawer = { kind: null, arg: null, opener: null };
  const say = (text) => { announce.textContent = ''; setTimeout(() => { announce.textContent = text; }, 40); };

  // Redraws a part only when what it shows changed, and puts the focus back on the same field or row.
  const swap = (el, nodes, sig) => {
    if (el.dataset.sig === sig) return;
    el.dataset.sig = sig;
    const k = el.contains(document.activeElement) ? document.activeElement.getAttribute('data-k') : null;
    el.replaceChildren(...nodes);
    if (k) { const b = el.querySelector(`[data-k="${CSS.escape(k)}"]`); if (b) b.focus({ preventScroll: true }); }
  };
  const textSig = (nodes) => nodes.map((n) => (n ? n.textContent : '')).join('|');

  const DRAWERS = {
    leash: () => ['The leash in the book', leashDrawer(record, snap)],
    hold: () => {
      const { models, pi } = holdModels(record, snap, Date.now());
      const m = pi >= 0 ? models[pi] : null;
      const box = h('div', { class: 'gv-hold', 'data-gv': 'hold' });
      drawHold(box, record, snap, Date.now());
      return [m && (HELD.has(m.state) || m.state === 'unread') ? 'On hold now' : 'The latest request', [box]];
    },
    court: () => [record.court ? 'A court reviews held requests' : 'The court', courtDrawer(record)],
    judgement: () => ['The judgement in the seat', judgementDrawer(record, snap)],
    hedera: () => ['Requests from Hedera', hederaDrawer(record)],
    who: () => ['Who may do what', whoDrawer(record)],
    addresses: () => ['The addresses', addressesDrawer(record)],
    setup: () => ['How it was set up', setupDrawer(record)],
    row: (key) => {
      const r = rows.find((x) => x.key === key);
      if (!r) return ['Not found', [h('p', { text: 'This row is no longer on the list.' })]];
      return [r.kind === 'request' ? `Request ${r.model.id}` : r.title, rowDrawer(record, snap, Date.now(), r, dBody)];
    },
  };
  const fill = () => {
    const [title, nodes] = DRAWERS[drawer.kind](drawer.arg);
    dTitle.textContent = title;
    dBody.replaceChildren(...[nodes].flat(Infinity).filter(Boolean));
  };
  const openDrawer = (kind, arg, opener) => {
    drawer.kind = kind;
    drawer.arg = arg;
    drawer.opener = opener ? opener.getAttribute('data-k') : null;
    fill();
    if (!dlg.open) dlg.showModal();
    dBody.scrollTop = 0;
    const close = [...dlg.querySelectorAll('[data-gv="drawer-close"]')].find((b) => b.offsetParent !== null);
    if (close) close.focus({ preventScroll: true });
  };
  dlg.addEventListener('close', () => {
    drawer.kind = null;
    const back = drawer.opener ? document.querySelector(`[data-k="${CSS.escape(drawer.opener)}"]`) : null;
    if (back) back.focus({ preventScroll: true });
  });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  for (const b of dlg.querySelectorAll('[data-gv="drawer-close"]')) b.addEventListener('click', () => dlg.close());

  // Every field and row opens the drawer.
  const OPENS = { 'f-leash': 'leash', 'f-hold': 'hold', 'f-court': 'court', 'f-judgement': 'judgement', 'f-hedera': 'hedera', 'who': 'who', 'addresses': 'addresses', 'setup': 'setup' };
  document.querySelector('main').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-k]');
    if (!b || dlg.contains(b)) return;
    const k = b.getAttribute('data-k');
    if (OPENS[k]) openDrawer(OPENS[k], null, b);
    else if (k.startsWith('l-')) openDrawer('leash', null, b);
    else openDrawer('row', k, b);
  });

  const draw = () => {
    const now = Date.now();
    const [state, words] = statusText(record, snap, live, now);
    status.dataset.state = state;
    if (statusWords.textContent !== words) statusWords.textContent = words;
    const strip = [leashField(snap), holdField(record, snap, now), courtField(record, snap, now), judgementField(snap), hederaField(record, snap, now)];
    swap($('strip'), strip, textSig(strip).replace(/\d+ h \d+ min left|\d+ min left|under a minute left|\d+ d \d+ h \d+ min left/, 'T'));
    tick(now);
    rows = buildRows(record, snap, now);
    const list = rows.map(rowButton);
    swap($('list'), list, textSig(list));
    $('counts').textContent = countsText(record, rows);
    const lr = leashRows(snap);
    swap($('leash-now'), lr, textSig(lr));
    const { models, pi } = holdModels(record, snap, now);
    const m = pi >= 0 ? models[pi] : null;
    return m ? (courtBig(m) ? m.court.next : m.state) : 'none';
  };
  // Each second: the countdown and its bar, the "read … ago" line, and a drawer that shows a request.
  const tick = (now) => {
    const { models, pi } = holdModels(record, snap, now);
    const m = pi >= 0 ? models[pi] : null;
    const left = document.querySelector('[data-k="f-hold"] [data-tick="left"]');
    if (left && m && m.state === 'pending') { const t = `${leftText(m.release - now, { seconds: false })} left`; if (left.textContent !== t) left.textContent = t; }
    const gauge = document.querySelector('[data-k="f-hold"] [data-tick="gauge"]');
    if (gauge && m && m.askedAt !== null && m.release !== null) {
      const done = Math.min(1, Math.max(0, (now - m.askedAt) / Math.max(1, m.release - m.askedAt)));
      gauge.firstChild.style.setProperty('--done', done.toFixed(4));
      gauge.setAttribute('aria-label', `${Math.round(done * 100)}% of the hold has passed`);
    }
  };
  const poll = async () => {
    live = await readLive(record);
    snap = merge(snap, live);
    const holdState = draw();
    // A drawer open on live figures follows the read, unless the reader is on a link or a button inside it.
    if (dlg.open && drawer.kind && !dBody.contains(document.activeElement)) { const at = dBody.scrollTop; fill(); dBody.scrollTop = at; }
    const reach = live.reached && live.ok ? 'up' : 'down';
    if (lastReach !== null && reach !== lastReach) say(reach === 'up' ? `Reading ${record.network} again.` : `Could not reach ${record.network}.`);
    const said = { pending: 'on hold', over: 'past its hold', completed: 'approved', cancelled: 'cancelled', failed: 'refused', 'in-court': 'in court', stopped: 'stopped by the court' }[holdState];
    if (lastHold !== null && holdState !== lastHold && said) say(`The held request is now ${said}.`);
    lastReach = reach;
    if (said) lastHold = holdState;
  };
  draw();
  await poll();

  const timer = setInterval(() => { if (!document.hidden) poll(); }, POLL_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (!live || Date.now() - live.at > POLL_MS) poll();
  });
  setInterval(() => {
    if (document.hidden) return;
    const now = Date.now();
    const [state, words] = statusText(record, snap, live, now);
    status.dataset.state = state;
    if (statusWords.textContent !== words) statusWords.textContent = words;
    tick(now);
    // A minute boundary or a hold that just ended changes the strip's words: redraw it (it keys itself).
    const strip = [leashField(snap), holdField(record, snap, now), courtField(record, snap, now), judgementField(snap), hederaField(record, snap, now)];
    swap($('strip'), strip, textSig(strip).replace(/\d+ h \d+ min left|\d+ min left|under a minute left|\d+ d \d+ h \d+ min left/, 'T'));
    const box = dBody.querySelector('.gv-hold');
    if (dlg.open && box && (drawer.kind === 'hold' || drawer.kind === 'row')) {
      const r = drawer.kind === 'row' ? rows.find((x) => x.key === drawer.arg) : null;
      if (drawer.kind === 'hold') drawHold(box, record, snap, now);
      else if (r && r.kind === 'request') drawHold(box, record, snap, now, { index: r.index });
    }
  }, 1000);
  return { record, stop: () => clearInterval(timer) };
}

// ------------------------------------------------------------------------------------------------ the card, for any page

const CARD_CSS = `
.gvc { display: flex; flex-direction: column; gap: var(--space-4); padding: var(--space-5); background: var(--bg-2);
  border: 1px solid var(--line); border-radius: var(--radius); color: var(--ink); font-family: var(--font-text);
  font-size: var(--step-0); line-height: var(--lh-snug); min-width: 0; }
.gvc__title { margin: 0; font-family: var(--font-title); font-weight: var(--title-weight); letter-spacing: var(--title-tracking);
  font-size: max(17px, calc(var(--step-2) * var(--title-scale))); line-height: var(--title-lh); }
.gvc__line { margin: 0; font-size: var(--step--1); color: var(--ink-2); }
.gvc__fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr)); gap: var(--space-4) var(--space-5); margin: 0; }
.gvc__fields > div { min-width: 0; padding-top: var(--space-3); border-top: 1px solid var(--line); }
.gvc__fields dt { font-size: var(--step--1); color: var(--ink-2); margin: 0 0 var(--space-1); }
.gvc__fields dd { margin: 0; font-family: var(--font-title); font-weight: 700; font-size: max(17px, var(--step-2));
  line-height: 1.15; letter-spacing: var(--title-tracking); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.gvc__fields dd small { display: block; font-family: var(--font-text); font-weight: 400; font-size: var(--step--1);
  letter-spacing: 0; color: var(--ink-2); margin-top: var(--space-1); }
.gvc__link { align-self: flex-start; display: inline-flex; align-items: center; min-height: 44px; color: var(--accent-text);
  font-weight: 600; font-size: var(--step-0); }
`;

function cardStyles() {
  if (document.getElementById('gvc-style')) return;
  const s = document.createElement('style');
  s.id = 'gvc-style';
  s.textContent = CARD_CSS;
  document.head.append(s);
}

function cardHold(record, snap, now) {
  const { models, pi } = holdModels(record, snap, now);
  if (pi < 0) return ['Held request', 'None', ''];
  const m = models[pi];
  // With a watch list: "Request 9: a leash of $2,500 in all …", from the record or the chain, never a fixed figure.
  const phrase = record.watch ? askPhrase(m, snap && snap.leash ? snap.leash.total : null) : '';
  const label = record.watch ? `Request ${m.id}${phrase ? `: ${phrase}` : ''}` : `A raise to ${askedUsd(m)}`;
  const court = !!record.court;
  // The court gate's state, while the account still reports the request on hold.
  if (m.court && m.court.next === 'in-court') {
    return [label, 'In court', m.state === 'over' ? `The hold is over; it waits for the ruling in case ${m.court.disputeId}.` : `Case ${m.court.disputeId}. The gate settles nothing until the court rules.`];
  }
  if (m.court && m.court.next === 'stopped') return [label, 'Stopped by the court', 'Anyone may now cancel it through the court gate.'];
  if (m.court && m.court.next === 'passed') return [label, 'Hold over', 'The court did not stop it. Anyone may now carry it out through the court gate.'];
  switch (m.state) {
    case 'pending': return [label, `${leftText(m.release - now, { seconds: false })} left on hold`, `The hold ends ${whenText(m.release)}.`];
    case 'over': return [label, 'Hold over', court ? 'Unless a challenge is open, it can now be carried out.' : 'It waits for the owner to approve or cancel it.'];
    case 'completed':
    case 'cancelled':
      if (decidedWords(m)) return [label, decidedWords(m).short, decidedWords(m).card];
      if (m.state === 'cancelled') return [label, 'Cancelled', court ? 'It was cancelled.' : 'The owner cancelled it.'];
      return [label, 'Approved', court ? 'It passed and was carried out.' : 'The owner approved it.'];
    case 'failed': return [label, 'Refused', 'The leash book refused it.'];
    case 'running': return [label, 'Being carried out', ''];
    case 'unread': return [label, 'Not read just now', m.release !== null ? `Its hold was set to end ${whenText(m.release)}.` : ''];
    default: return [label, 'Not found', ''];
  }
}

/**
 * Draws a compact card into `element`: the leash the book holds now, the held request and its countdown or state,
 * and a link to this page. Works from any folder. Reads again every 25 seconds while the element is on the page.
 * `root` is accepted for the site's page contract; the card finds its data and its page from this module's address.
 * Returns { refresh(), stop() }.
 */
export async function drawGovernedCard(element, { root = '../', href } = {}) {
  void root;
  cardStyles();
  const link = href || PAGE_URL.pathname;
  const title = h('h3', { class: 'gvc__title', text: 'The leash, held on-chain' });
  const line = h('p', { class: 'gvc__line', text: 'A test demo on Arbitrum Sepolia.' });
  const totalDd = h('dd', { text: '…' });
  const holdDt = h('dt', { text: 'Held request' });
  const holdDd = h('dd', { text: '…' });
  const holdSmall = h('small');
  const fields = h('dl', { class: 'gvc__fields' },
    h('div', {}, h('dt', { text: 'The leash in the book now' }), totalDd),
    h('div', {}, holdDt, holdDd));
  const a = h('a', { class: 'gvc__link', href: link, text: 'See the on-chain demo' });
  const card = h('article', { class: 'gvc', 'aria-label': 'The leash, held on-chain: a test demo' }, title, line, fields, a);
  element.replaceChildren(card);

  let record;
  try {
    record = await loadRecord();
  } catch {
    line.textContent = 'A test demo on Arbitrum Sepolia. Its record could not be loaded just now.';
    fields.remove();
    return { refresh() {}, stop() {} };
  }
  const date = demoDate(record).replace(/ /g, '\u00a0');
  line.textContent = `A test demo on ${record.network}${date ? `, ${date}` : ''}. Read live.`;
  let snap = null;
  let live = null;
  const paint = () => {
    const L = snap && snap.leash;
    totalDd.textContent = L ? `${usd(L.total)} in all` : live ? 'Not read just now' : 'Reading…';
    const [dt, dd, small] = cardHold(record, snap, Date.now());
    holdDt.textContent = dt;
    holdDd.textContent = live ? dd : 'Reading…';
    holdSmall.textContent = small;
    if (small) holdDd.append(holdSmall);
    line.textContent = `A test demo on ${record.network}${date ? `, ${date}` : ''}. ${live && live.reached && live.ok ? 'Read live.' : live ? `Could not reach ${record.network} just now.` : 'Reading…'}`;
  };
  const refresh = async () => {
    live = await readLive(record);
    snap = merge(snap, live);
    paint();
  };
  paint();
  await refresh();
  const poll = setInterval(() => {
    if (!element.isConnected) return stop();
    if (!document.hidden) refresh();
  }, POLL_MS);
  const tick = setInterval(() => {
    if (!element.isConnected) return stop();
    if (!document.hidden) paint();
  }, 15000);
  function stop() { clearInterval(poll); clearInterval(tick); }
  return { refresh, stop };
}
