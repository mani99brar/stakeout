// Small helpers shared by the page's own files. No figure is worked out here: amounts, values and sentences come
// from the shared data layer; this only formats a number the layer gives as a number, re-words a time as it ages,
// and finds things in the object by their ids.
import { plain } from '../shared/data/index.js';
import { TRIALS } from '../shared/trials.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** A dollar figure the layer gives as a number, in the layer's own words ("$10", "$8.34"). */
export const usd = (n) => (typeof n === 'number' && Number.isFinite(n) ? plain.usdText(n) : null);

/** A short age for a field: "just now", "4 min ago", "3 h ago", "2 days ago". */
export function shortAgo(iso, nowMs = Date.now()) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const s = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** "18:48 UTC", with the day when it is not the day of `ref`. */
export function clock(iso, ref) {
  const sameDay = ref && plain.dayText(iso) === plain.dayText(ref);
  return plain.utcText(iso, { date: !sameDay });
}

/** The tone of a call word: the colour of its small mark (the word itself is always printed in ink). */
export const WORD_TONE = { STAY: 'stay', PARTIAL: 'partial', LEAVE: 'leave', 'RE-ENTER': 'enter' };

/** The lane of a timeline entry on the day's ribbon and its short name in the list. */
export function laneOf(kind) {
  if (kind === 'call') return 'calls';
  if (kind === 'move' || kind === 'closed') return 'moves';
  if (kind === 'books') return 'books';
  if (kind === 'grade') return 'grades';
  if (['policy', 'leash', 'order', 'approval', 'proposal', 'challenge', 'ruling', 'bypass', 'note'].includes(kind)) return 'owner';
  if (/heir|ghost|trial/.test(kind)) return 'trial';
  return 'other';
}
export const LANE_NAME = { calls: 'Calls', moves: 'Moves', books: 'Books', owner: 'Owner', trial: 'Trial', grades: 'Grade', other: 'Other' };
/** The same, for one entry in the list. */
export const ENTRY_NAME = { calls: 'Call', moves: 'Move', books: 'Books', owner: 'Owner', trial: 'Trial', grades: 'Grade', other: 'Other' };

/** Trims the long ids the log writes inside evidence lines ("0.0.11717771-1796484353-884950305"). */
export function trimIds(text) {
  return String(text || '')
    .replace(/\b(\d+\.\d+\.\d+)[-@](\d{10})[-.](\d{9})\b/g, (_, acct, secs, nanos) => `${acct}@${secs.slice(0, 4)}…${nanos.slice(-4)}`)
    .replace(/\b(\d{10})\.(\d{9})\b/g, (_, secs, nanos) => `${secs.slice(0, 4)}…${nanos.slice(-4)}`)
    .replace(/\b([0-9a-f]{12})[0-9a-f]{20,}([0-9a-f]{4})\b/gi, '$1…$2');
}

/** Lookups in the object by the ids the timeline carries. */
export function index(d) {
  const calls = new Map();
  const receipts = new Map();
  for (const c of (d.calls && d.calls.list) || []) {
    calls.set(c.seq, c);
    for (const r of c.receipts || []) if (r.messageLink) receipts.set(r.messageLink.id, { receipt: r, call: c });
  }
  const books = new Map(((d.books && d.books.series) || []).map((p) => [p.link && p.link.id, p]));
  const gov = new Map(((d.governance && d.governance.list) || []).map((g) => [g.link && g.link.id, g]));
  const tl = new Map(((d.timeline && d.timeline.list) || []).map((e) => [e.key, e]));
  return { calls, receipts, books, gov, tl };
}

/** The message link of a timeline entry, if it has one. */
export const msgOf = (e) => (e.links || []).find((l) => l.kind === 'message') || null;

// Short names for the record's rows on a phone or a tablet, and the titles of their sheets there. The layer's own
// sentence (e.title) is kept for the sheet's body. Words only, or a figure the layer gives as a number.
const ORDER_NAME = { 'exit-only': 'Exit-only ordered', 're-arm': 'Entries allowed again', 'step-up': 'Note on a step up', drill: 'Rehearsal announced', resolved: 'Hold resolved', 'draft-heir': 'New version asked for' };
const KIND_NAME = {
  policy: 'Policy posted', proposal: 'Request posted', challenge: 'Objection', ruling: 'Ruling', bypass: 'Wait ended early',
  incident: 'Incident reported', question: 'Market opened', handover: 'New version took the seat', 'ghost-call': 'Trial call',
  'heir-candidate': 'New version drafted', config: 'Fingerprint posted', unreadable: 'Not a Stakeout message',
};
/** A short name for a timeline entry ("Book $8.34", "Trial call", "Leash v1 · $10"); its title when there is none. */
export function shortTitle(e, d, ix = index(d)) {
  const id = msgOf(e)?.id;
  const same = (x) => x && x.link && x.link.id === id;
  if (e.kind === 'books') { const b = id && ix.books.get(id); return b && typeof b.valueUsd === 'number' ? `Book ${usd(b.valueUsd)}` : 'Books'; }
  if (e.kind === 'grade') {
    for (const p of (d.pools && d.pools.list) || []) { const g = (p.grades || []).find(same); if (g) return `${p.name}: grade ${g.letter}`; }
    return e.title;
  }
  if (e.kind === 'leash') { const v = ((d.leash && d.leash.history) || []).find(same); return v ? `Leash v${v.version}${usd(v.totalUsd) ? ` · ${usd(v.totalUsd)}` : ''}` : 'Leash signed'; }
  if (e.kind === 'order') { const o = [...((d.leash && d.leash.orders) || []), ...((d.leash && d.leash.notes) || [])].find(same); return (o && ORDER_NAME[o.what]) || 'Owner’s order'; }
  if (e.kind === 'bypass') { const g = id && ix.gov.get(id); if (g && g.target === 'ghost-run') return 'Trial ended early'; }
  return KIND_NAME[e.kind] || e.title;
}

// ------------------------------------------------------------------ the heir's trial (the layer's part `heir`)

/** "06:11 to 06:21 UTC", or "5 Dec, 18:09 to 6 Dec, 00:09 UTC" when the run was not all today: its span. */
export function trialSpan(t, s, nowMs = Date.now()) {
  const end = t.endedEarly ? t.endedEarly.at : t.endsAt;
  const today = (iso) => plain.dayText(iso) === plain.dayText(nowMs);
  const date = !(today(t.startsAt) && today(end));
  return `${plain.utcText(t.startsAt, { date }).replace(/ UTC$/, '')} to ${plain.utcText(end, { date })}`;
}

/** "No case yet", "3 cases", "3 cases, 1 differs": how many cases the run has on the log. */
export function casesText(t, s) {
  const n = t.cases.length;
  if (!n) return s && s.state === 'running' ? 'No case yet' : 'No case';
  const k = t.cases.filter((c) => c.differ === true).length;
  return `${n}\u00a0${n === 1 ? 'case' : 'cases'}${k ? `, ${k}\u00a0${k === 1 ? 'differs' : 'differ'}` : ''}`;
}

/** The trial a record entry belongs to (its draft, a case, the owner's order or early end), or null. */
export function trialOfEntry(d, e) {
  const H = d && d.heir;
  if (!H || H.state !== 'ok' || !e) return null;
  const id = msgOf(e)?.id;
  if (!id) return null;
  return H.trials.find((t) => t.drafted.link.id === id || (t.order && t.order.link.id === id) || (t.endedEarly && t.endedEarly.link.id === id) || (t.proposal && t.proposal.link.id === id) || (t.handover && t.handover.link.id === id) || t.cases.some((c) => c.next.link.id === id)) || null;
}

/** The call a timeline entry of kind "call" is (its key is "call:<seq>"). */
export function callOfEntry(d, e, ix = index(d)) {
  const m = /^call:(\d+)$/.exec(e.key || '');
  return m ? ix.calls.get(Number(m[1])) || null : null;
}

/** The trial on the Agent page that ran on this record: the one whose set-up names this record's calls topic.
 *  Returns { id, title } or null. Its result is what the books of a staged run show. */
export function trialOfRecord(d) {
  const topic = d && d.who && d.who.topics && d.who.topics.calls && d.who.topics.calls.id;
  if (!topic) return null;
  const t = TRIALS.find((x) => x.network === (d.set && d.set.network) && [...(x.setUp || []), x.paragraph || ''].join(' ').includes(topic));
  return t ? { id: t.id, title: t.title } : null;
}
