// Small helpers of the Agent page: HTML text, times, dollars, links through the shared id helpers, and the finds
// the page makes in the data layer's object. Nothing here works out a figure the layer already gives.
import { idLink, hashCopy } from '../shared/ids.js';
import { plain } from '../shared/data/index.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const ok = (part) => !!part && part.state === 'ok';
export const ucfirst = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
export const lcfirst = (s) => (s ? s[0].toLowerCase() + s.slice(1) : s);
export const NUMBERS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
export const numberWord = (n) => (n >= 0 && n < NUMBERS.length ? NUMBERS[n] : String(n));
export const times = (n) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
export const list = (items) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "5 Dec, 22:39:08 UTC" */
export const when = (iso) => plain.utcText(iso, { seconds: true }) || '';
/** "22:39 UTC" */
export const clock = (iso) => plain.utcText(iso, { date: false }) || '';
/** "22:39:08 UTC" */
export const clockS = (iso) => plain.utcText(iso, { seconds: true, date: false }) || '';
/** "5 Dec, 22:39 UTC" */
export const stamp = (iso) => plain.utcText(iso) || '';
export const day = (iso) => plain.dayText(iso) || '';
export const ms = (iso) => (iso ? Date.parse(iso) : NaN);

/** "$274.60" from a number the layer gave; null for no number. */
export const usd = (n) => (typeof n === 'number' && Number.isFinite(n) ? plain.usdText(n) : null);
/** Whole dollars stay whole ("$500"); the rest as the layer writes them. */
export const usdCap = (n) => (typeof n === 'number' && Number.isFinite(n) ? plain.usdText(n) : null);

/** "43 min ago", short, for a value that moves on with the clock. */
export function shortAgo(iso, now = Date.now()) {
  const t = ms(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  const rest = m - h * 60;
  if (h < 10) return rest ? `${h} h ${rest} min ago` : `${h} h ago`;
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** A link from the layer's Link shape, through the shared helpers: trimmed text, to HashScan, or a copy button. */
export function linkEl(net, L, text) {
  if (!L) return null;
  if (L.kind === 'hash') return hashCopy(L.id, text || 'the fingerprint');
  if (L.kind === 'message') return L.ts ? idLink(net, 'transaction', L.ts, text || L.text) : null;
  if (L.kind === 'transaction') return idLink(net, 'transaction', L.ts || L.id, text || L.text);
  return idLink(net, L.kind, L.id, text);
}
export const linkHtml = (net, L, text) => { const el = linkEl(net, L, text); return el ? el.outerHTML : ''; };

/** The word's tone, for the small square beside it. */
export const WORD_TONE = { STAY: 'stay', PARTIAL: 'partial', LEAVE: 'leave', 'RE-ENTER': 'enter' };
export const WORDS = ['STAY', 'PARTIAL', 'LEAVE', 'RE-ENTER'];
export const wordHtml = (w) => `<span class="cr-word"><i class="cr-sq" data-word="${WORD_TONE[w] || 'other'}" aria-hidden="true"></i>${esc(w)}</span>`;
export const gradeHtml = (g) => (g ? `<span class="cr-grade"><i class="cr-sw" data-grade="${esc(g)}" aria-hidden="true"></i>${esc(g)}</span>` : '');

export const CHEVRON = '<svg class="cr-chev" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="square"/></svg>';
export const SKEL = '<span class="cr-skel" aria-hidden="true"></span><span class="cr-sr">Reading</span>';

/** The record's calls by their message id, and its entries by key. */
export function index(d) {
  const calls = new Map();
  const byMsg = new Map();
  for (const c of (ok(d.calls) && d.calls.list) || []) {
    calls.set(c.seq, c);
    if (c.links && c.links.message) byMsg.set(c.links.message.id, c);
  }
  const entries = new Map(((ok(d.timeline) && d.timeline.list) || []).map((e) => [e.key, e]));
  return { calls, byMsg, entries };
}

/** The call behind a timeline entry of kind 'call', if this record has it. */
export function callOf(e, ix) {
  if (!e || e.kind !== 'call') return null;
  const m = /^call:(\d+)$/.exec(e.key || '');
  if (m && ix.calls.has(Number(m[1]))) return ix.calls.get(Number(m[1]));
  const msg = (e.links || []).find((l) => l.kind === 'message');
  return msg ? ix.byMsg.get(msg.id) || null : null;
}

/** Who wrote an entry, as a person reads it. */
export function whoText(by) {
  const s = String(by || '');
  if (/owner and arbitrator/.test(s)) return 'The owner';
  if (/owner/.test(s)) return 'The owner';
  if (/agent/.test(s)) return 'The agent';
  if (/arbitrator/.test(s)) return 'The arbitrator';
  return ucfirst(s) || 'Someone';
}

/** The heir's part of the record: its draft, its trial calls, a handover, and the owner's orders for a draft. */
export function heirOf(d) {
  const tl = (ok(d.timeline) && d.timeline.list) || [];
  const drafts = tl.filter((e) => e.kind === 'heir-candidate');
  const ghosts = tl.filter((e) => e.kind === 'ghost-call');
  const handovers = tl.filter((e) => e.kind === 'handover');
  const orders = ((ok(d.leash) && d.leash.orders) || []).filter((o) => o.what === 'draft-heir');
  const govOrders = ((ok(d.governance) && d.governance.list) || []).filter((g) => /draft a new version/i.test(g.title || ''));
  return { known: ok(d.timeline), drafts, ghosts, handovers, orders: orders.length ? orders : govOrders, draft: drafts[drafts.length - 1] || null, newestGhost: ghosts[ghosts.length - 1] || null };
}

/** The agent's own writes in time order (for the heartbeat): every entry the agent wrote, owner posts left out. */
export function agentWrites(d) {
  const tl = (ok(d.timeline) && d.timeline.list) || [];
  return tl.filter((e) => /agent/.test(String(e.by || '')) && !/owner/.test(String(e.by || '')));
}
