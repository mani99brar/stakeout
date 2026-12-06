// The live strip: the agent's state right now as four fields (a label over a value, each one a link), from the
// shared status reader (readStatus), for the set the site shows (currentSet(): the reader's choice, else the site's
// default). Read again about once a minute while the tab is seen, and at once when the set changes. The one sentence
// that says which data this is (test run and its date, or live on mainnet) is the shared notice, filled by shell.js.
// describe() turns one status into the fields' words and is pure, so every case can be checked offline.
// A field shows a dash until its value is known; the fields never change size between loading, read and not read.

/** A short age for a field: "just now", "4 min ago", "3 h ago", "2 days ago". */
export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.floor(h / 24)} days ago`;
}

/** "17:51 UTC on 5 Dec". */
export function clock(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  const hm = d.toLocaleTimeString('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit' });
  const day = d.toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
  return `${hm} UTC on ${day}`;
}

// What each of the four words does with its money at that venue, said without an amount (the reader gives none).
const DID = {
  STAY: 'money stays in',
  PARTIAL: 'some money out',
  LEAVE: 'all money out',
  'RE-ENTER': 'money put in',
};
const TONE = { STAY: 'stay', PARTIAL: 'partial', LEAVE: 'leave', 'RE-ENTER': 'enter' };
const DASH = '–';
const symbol = (t) => (t && t.symbol ? (t.symbol === 'WHBAR' ? 'HBAR' : t.symbol) : null);

/**
 * A venue id in a field's words: { label, text }. A pool is named by its two tokens ("USDC / HBAR"), from the known
 * pools and tokens, else from the status's own name, else by its id; a held token by its symbol.
 */
export function venueWords(venueId, venueName, network, { tokens = {}, pools = {} } = {}) {
  const v = String(venueId || '');
  const known = tokens[network] || {};
  let m = v.match(/^hedera:token:(\d+\.\d+\.\d+)$/);
  if (m) return { label: 'Token', text: symbol(known[m[1]]) || m[1] };
  m = v.match(/^hedera:[a-z0-9-]+:(\d+\.\d+\.\d+)$/);
  if (m) {
    const p = (pools[network] || {})[m[1]];
    const pair = p ? [symbol(known[p.token0]), symbol(known[p.token1])] : [];
    if (pair[0] && pair[1]) return { label: 'Pool', text: `${pair[0]} / ${pair[1]}` };
    const n = String(venueName || '').match(/^SaucerSwap V2 ([^\s/]+)\/(\S+)/);
    return { label: 'Pool', text: n ? `${n[1]} / ${n[2]}` : m[1] };
  }
  return { label: 'Pool', text: venueName || DASH };
}

const blank = (label) => ({ label, value: DASH, sub: '', tone: null, out: null, title: '' });

/**
 * The four fields for one status (the shape readStatus() returns) and the set's info (setInfo()), as plain data:
 * { state: 'ok' | 'fail' | 'not-started', network, account, fields: { status, call, pool, wrote } }, each field
 * { label, value, sub, tone, out, title }. `out` is an address on the public record (the field opens it), or null
 * (the field opens Live).
 */
export function describe(s, info, { now = Date.now(), tokens = {}, pools = {} } = {}) {
  const network = (info && info.network) || (s && s.set && s.set.network) || '';
  const fields = { status: blank('Status'), call: blank('Last call'), pool: blank('Pool'), wrote: blank('Last wrote') };
  if (info && info.started === false) {
    Object.assign(fields.status, { value: 'Not started', sub: 'its test runs are on Live' });
    return { state: 'not-started', network, account: null, fields };
  }
  if (!s || !s.ok) {
    Object.assign(fields.status, { value: 'Could not be read', sub: 'trying again in a minute', title: (s && s.why) || 'The public log could not be read.' });
    return { state: 'fail', network, account: null, fields };
  }

  // Status: only what the record says. Ordered out by its owner, else which run this is.
  if (s.exitOnly === true) Object.assign(fields.status, { value: 'Ordered out', sub: 'taking money out only', tone: 'out' });
  else if (info && info.kind === 'staged') Object.assign(fields.status, { value: 'Test run', sub: info.runLabel || 'on Hedera testnet', tone: 'test' });
  else Object.assign(fields.status, { value: 'Live', sub: `on Hedera ${network || 'mainnet'}`, tone: 'live' });

  const c = s.lastCall;
  if (c) {
    const by = c.drill ? 'a drill' : c.by === 'rule' ? 'by a fixed rule' : 'by its model';
    Object.assign(fields.call, { value: c.word, sub: `${ago(c.at, now)} · ${by}`, tone: TONE[c.word] || null, out: c.url || null, title: clock(c.at) });
    const venue = venueWords(c.venueId, c.venueName, network, { tokens, pools });
    Object.assign(fields.pool, { label: venue.label, value: venue.text, sub: DID[c.word] || '' });
  } else {
    Object.assign(fields.call, { value: 'None', sub: 'among its newest messages' });
  }

  Object.assign(fields.wrote, s.lastWriteAt
    ? { value: ago(s.lastWriteAt, now), title: clock(s.lastWriteAt) }
    : { value: 'Nothing yet' });
  fields.wrote.sub = s.account ? `account ${s.account}` : 'to its public log';
  return { state: 'ok', network, account: s.account || null, fields };
}

const put = (node, text) => { if (node && node.textContent !== text) node.textContent = text; };
const attr = (node, name, value) => {
  if (value === null || value === undefined || value === '') { if (node.hasAttribute(name)) node.removeAttribute(name); }
  else if (node.getAttribute(name) !== value) node.setAttribute(name, value);
};

/**
 * Puts one status on the strip's fields. `pageHref` and `explorerUrl` are the shared helpers (../shared/pages.js,
 * ../shared/ids.js): a field opens Live, or the public record its value comes from.
 */
export function render(el, s, info, { pageHref, explorerUrl, tokens, pools, now = Date.now() } = {}) {
  const d = describe(s, info, { now, tokens, pools });
  el.dataset.state = d.state;
  // the shared notice ("Live on Hedera mainnet.") steps back where the Status field says the same
  attr(el, 'data-notice', d.fields.status.tone === 'live' || (d.state === 'not-started' && d.network === 'mainnet') ? 'off' : null);
  const live = pageHref ? pageHref('live') : null;
  if (d.state === 'ok' && d.account && explorerUrl) d.fields.wrote.out = explorerUrl(d.network, 'account', d.account);
  for (const [key, f] of Object.entries(d.fields)) {
    const a = el.querySelector(`[data-field="${key}"]`);
    if (!a) continue;
    put(a.querySelector('.fld__label'), f.label);
    put(a.querySelector('.fld__value'), f.value);
    put(a.querySelector('.fld__sub'), f.sub || ' ');
    attr(a, 'data-tone', f.tone);
    attr(a, 'title', f.title);
    attr(a, 'href', f.out || live);
    attr(a, 'target', f.out ? '_blank' : null);
    attr(a, 'rel', f.out ? 'noopener noreferrer' : null);
    attr(a, 'data-out', f.out ? 'true' : null);
    put(a.querySelector('.fld__where'), f.out ? ', on HashScan (opens in a new tab)' : ', on Live');
  }
  return d;
}

/** Reads the status of the set in use, and again about once a minute while the tab is seen; the "ago" words are
 *  kept current in between; a change of set (event "stakeout:set") reads the new one at once. */
export function startStrip(el, { readStatus, currentSet, setInfo, pageHref, explorerUrl, tokens, pools } = {}) {
  if (!el || !readStatus || !currentSet || !setInfo) return;
  let last = null, lastInfo = null, readAt = 0, busy = false, gen = 0;
  const show = () => render(el, last, lastInfo, { pageHref, explorerUrl, tokens, pools });
  const read = async () => {
    const name = currentSet();
    const info = setInfo(name);
    const mine = ++gen;
    if (info && info.started === false) { last = null; lastInfo = info; readAt = Date.now(); show(); return; }
    if (busy) return;
    busy = true;
    el.setAttribute('aria-busy', 'true');
    let s;
    try { s = await readStatus(name); } catch { s = { ok: false, why: 'The status could not be read.' }; }
    busy = false;
    el.removeAttribute('aria-busy');
    if (mine !== gen) return; // the set changed while this was read
    last = s; lastInfo = info; readAt = Date.now();
    show();
  };
  // before the first read lands: the mainnet agent's Status field will say what the shared notice says
  const first = setInfo(currentSet());
  if (first && first.kind === 'live') el.setAttribute('data-notice', 'off');
  read();
  setInterval(() => { if (!document.hidden && !(lastInfo && lastInfo.started === false)) read(); }, 60000);
  setInterval(() => { if (last && !busy) show(); }, 20000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - readAt > 60000) read(); });
  document.addEventListener('stakeout:set', () => { busy = false; read(); });
}
