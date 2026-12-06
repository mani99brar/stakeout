// The Agent page, design C: the eight questions a careful reader asks, each answered first, then the record.
// The questions and every answer that comes from the product's documents are plain HTML. This file fills only the
// parts that come from the agent's public record (the shared data layer, per network and run) and the trials (the
// shared trials list, the same on every network). It reads nothing else and works nothing out beyond counting.
import { currentSet, setInfo, mountNetworkSwitch, plainDate } from '../shared/sets.js';
import { idLink, hashCopy } from '../shared/ids.js';
import { fillTerms, GLOSSARY, meaning } from '../shared/glossary.js';
import { watchAgent, plain } from '../shared/data/index.js';
import { TRIALS, TRIALS_NOTE } from '../shared/trials.js';

const READING = 'Reading its public record…';
const NUMBERS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

// ---------------------------------------------------------------- small helpers

function h(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') n.className = v;
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const k of kids.flat(Infinity)) {
    if (k === null || k === undefined || k === false || k === '') continue;
    n.append(k instanceof Node ? k : String(k));
  }
  return n;
}
const slotEl = (name) => document.querySelector(`[data-slot="${name}"]`);
function put(name, ...kids) {
  const s = slotEl(name);
  if (!s) return;
  s.replaceChildren(...kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false && k !== '').map((k) => (k instanceof Node ? k : document.createTextNode(String(k)))));
}
const p = (...kids) => h('p', null, ...kids);
const ucfirst = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const lcfirst = (s) => (s ? s[0].toLowerCase() + s.slice(1) : s);
const numberWord = (n) => (n >= 0 && n < NUMBERS.length ? NUMBERS[n] : String(n));
const times = (n) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
const list = (items) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const when = (iso) => plain.utcText(iso, { seconds: true }) || '';
const clock = (iso) => plain.utcText(iso, { seconds: true, date: false }) || '';

// ---------------------------------------------------------------- folds (phones and tablets only)
// On a phone or a touch tablet the cards, the history rows, the trials' long parts and long quoted reasons sit closed
// behind a button and open in place. agent.css shows those buttons only under FOLD_MODE; wider screens never see
// them, and their content stays open there as before. Which folds the reader opened is kept here by a stable key,
// so a fresh read of the record (which redraws the history and the exits) leaves them open.
const FOLD_MODE = '(max-width: 760px), (pointer: coarse) and (max-width: 1179px)';
const foldMode = matchMedia(FOLD_MODE);
const openFolds = new Set();
let foldSeq = 0;
const foldId = () => `ac-fold-${++foldSeq}`;
const isOpen = (key) => openFolds.has(key);
const REASON_MORE = 'Read the whole reason';
const REASON_LESS = 'Show less of it';
const CLAMP_FROM = 160; // a reason shorter than this fits in the four lines a phone shows, so it is never cut

// What the reader opened is kept for this tab, so a reload, or a Back that finds the page dropped from the browser's
// cache, brings back the same parts open and the same place on the page. Phones and tablets only.
const STORE = 'stakeout-agent-open';
const navType = (() => { try { return (performance.getEntriesByType('navigation')[0] || {}).type || ''; } catch { return ''; } })();
const saved = (() => {
  if (!foldMode.matches || (navType !== 'back_forward' && navType !== 'reload')) return null;
  try { const s = JSON.parse(sessionStorage.getItem(STORE) || 'null'); return s && typeof s === 'object' ? s : null; } catch { return null; }
})();
if (saved && Array.isArray(saved.open)) for (const k of saved.open) if (typeof k === 'string') openFolds.add(k);
const savedDetails = new Set(saved && Array.isArray(saved.details) ? saved.details : []);
let userMoved = false; // the reader scrolled or typed since the page loaded: never move the page for them after that

/** The top and bottom of the band a reader can see: under the site bar, above the pinned jump bar. */
function band() {
  const bar = document.querySelector('[data-site-bar]');
  const top = bar ? Math.max(0, bar.getBoundingClientRect().bottom) : 0;
  const j = document.querySelector('.ac-jump.is-shown');
  const jr = j ? j.getBoundingClientRect() : null;
  return { top, bottom: jr && jr.height && jr.width > innerWidth / 2 ? Math.min(innerHeight, jr.top) : innerHeight };
}
/** Scroll by `dy` at once, whatever the page's smooth scrolling says. */
function scrollNow(dy) {
  const s = document.documentElement.style;
  const prev = s.scrollBehavior;
  s.scrollBehavior = 'auto';
  window.scrollBy(0, dy);
  s.scrollBehavior = prev;
}
/** The part at the top of the reading band, as a key that survives a reload, and how far below the bar it sits. */
function anchorNow() {
  const b = band();
  const el = document.elementFromPoint(Math.round(innerWidth / 2), Math.min(innerHeight - 1, Math.round(b.top + 12)));
  if (!el || !el.closest('main')) return null;
  const fold = el.closest('[data-fold]');
  const box = fold || el.closest('main [id]');
  if (!box) return null;
  return { fold: fold ? fold.getAttribute('data-fold') : null, id: fold ? null : box.id, offset: Math.round(box.getBoundingClientRect().top - b.top) };
}
function saveState() {
  if (!foldMode.matches) return;
  try {
    sessionStorage.setItem(STORE, JSON.stringify({
      open: [...openFolds],
      details: [...document.querySelectorAll('main details[data-key][open]')].map((d) => d.getAttribute('data-key')),
      anchor: anchorNow(),
    }));
  } catch { /* storage blocked: the page still works, it only forgets */ }
}
/** After a reload or a Back without the cache: put the part that was at the top back at the top, once the record that
 *  opens above it is drawn, unless the reader has moved since. */
function restoreAnchor() {
  const a = saved && saved.anchor;
  if (!a || userMoved || !foldMode.matches) return;
  const el = a.fold ? document.querySelector(`[data-fold="${CSS.escape(a.fold)}"]`) : a.id ? document.getElementById(a.id) : null;
  if (!el || !el.getClientRects().length) return;
  const dy = el.getBoundingClientRect().top - band().top - (a.offset || 0);
  if (Math.abs(dy) >= 1) scrollNow(dy);
}

/** A reader who arrives on a link to one part of this page (#stop, from Live or from a chat) stays at that part while
 *  the record arrives and the parts above it grow. It lets go once the whole record is drawn, after 20 seconds, or as
 *  soon as the reader touches, clicks, scrolls or types. Not after a reload or a Back: the browser, and on a phone
 *  restoreAnchor, put the reader back where they were. */
let arrival = !saved && navType !== 'reload' && navType !== 'back_forward' && location.hash.length > 1
  ? { id: location.hash.slice(1), until: performance.now() + 20000 } : null;
for (const t of ['touchstart', 'wheel', 'keydown', 'pointerdown']) addEventListener(t, () => { arrival = null; }, { passive: true, capture: true });
function keepArrival(done) {
  if (!arrival) return;
  if (performance.now() > arrival.until) { arrival = null; return; }
  const el = document.getElementById(arrival.id);
  if (el && el.getClientRects().length) {
    const st = document.documentElement.style;
    const prev = st.scrollBehavior;
    st.scrollBehavior = 'auto';
    el.scrollIntoView({ block: 'start' });
    st.scrollBehavior = prev;
  }
  if (done) arrival = null;
}

/** The button that opens and closes the fold `key`; `controls` names what it shows. */
function foldButton(key, controls, cls, ...label) {
  return h('button', { type: 'button', class: `ac-fold__btn ${cls}`, 'aria-expanded': isOpen(key) ? 'true' : 'false', 'aria-controls': controls, 'data-fold-for': key }, ...label);
}

/** A reason in the agent's own words. A long one is cut to four lines on a phone, with a button to read all of it. */
function reason(text, key) {
  const bq = h('blockquote', { class: 'ac-quote' }, h('p', null, `“${text}”`));
  if (!text || text.length < CLAMP_FROM) return bq;
  const id = foldId();
  bq.id = id;
  const open = isOpen(key);
  return h('div', { class: `ac-clamp${open ? ' is-open' : ''}`, 'data-fold': key }, bq,
    foldButton(key, id, 'ac-clamp__btn', h('span', { class: 'ac-clamp__label' }, open ? REASON_LESS : REASON_MORE)));
}

function applyFold(box, open) {
  const key = box.getAttribute('data-fold');
  box.classList.toggle('is-open', open);
  if (open) openFolds.add(key); else openFolds.delete(key);
  const btn = box.querySelector(`[data-fold-for="${CSS.escape(key)}"]`);
  if (btn) {
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    const label = btn.querySelector('.ac-clamp__label');
    if (label) label.textContent = open ? REASON_LESS : REASON_MORE;
  }
  requestAnimationFrame(() => measureClamps(box));
  saveState();
}

/** Show a reason's button only where its four lines really cut it (measured once it is on screen). */
function measureClamps(root) {
  if (!foldMode.matches || !root) return;
  const all = [...(root.matches && root.matches('.ac-clamp') ? [root] : []), ...root.querySelectorAll('.ac-clamp')];
  for (const c of all) {
    if (c.classList.contains('is-open')) continue;
    const para = c.querySelector('.ac-quote > p');
    if (!para || !para.getClientRects().length) continue;
    c.toggleAttribute('data-cut', para.scrollHeight > para.clientHeight + 1);
  }
}

/** A link to a card, or to anything inside a closed part, opens what hides it first. */
function openTarget(id) {
  if (!foldMode.matches || !id) return;
  let el = null;
  try { el = document.getElementById(decodeURIComponent(id)); } catch { el = null; }
  if (!el) return;
  if (el.matches('.ac-grid > .ac-card[data-fold]') && !el.classList.contains('is-open')) applyFold(el, true);
  for (let box = el.parentElement && el.parentElement.closest('[data-fold]'); box; box = box.parentElement && box.parentElement.closest('[data-fold]')) {
    if (!box.classList.contains('is-open')) applyFold(box, true);
  }
}

/** Which control had the keyboard focus, so a redraw of its part can give it back. */
function focusKey() {
  if (!foldMode.matches) return null; // wide screens keep their own behaviour on a redraw
  const a = document.activeElement;
  if (!a || a === document.body || !a.closest('main')) return null;
  if (a.getAttribute('data-fold-for')) return `[data-fold-for="${CSS.escape(a.getAttribute('data-fold-for'))}"]`;
  const d = a.tagName === 'SUMMARY' ? a.closest('details[data-key]') : null;
  return d ? `details[data-key="${CSS.escape(d.getAttribute('data-key'))}"] > summary` : null;
}
let pendingFocus = null; // a control focused when a fresh read began (which first blanks the page's data parts)
function restoreFocus(sel) {
  if (!sel || (document.activeElement && document.activeElement !== document.body)) return;
  const el = document.querySelector(sel);
  if (el && el.getClientRects().length) { el.focus({ preventScroll: true }); pendingFocus = null; }
}

/** A link from the data layer's Link shape, through the shared id helpers (trimmed, to HashScan). */
function linkTo(net, L, text) {
  if (!L) return null;
  if (L.kind === 'hash') return hashCopy(L.id, text || 'the fingerprint');
  if (L.kind === 'message') return L.ts ? idLink(net, 'transaction', L.ts, text || L.text) : null;
  if (L.kind === 'transaction') return idLink(net, 'transaction', L.ts || L.id, text || L.text);
  return idLink(net, L.kind, L.id, text);
}

/** A part of the data object that is not ready: its plain reason, or that it is still being read. */
function notReady(part) {
  if (!part) return READING;
  if (part.state === 'loading') return 'Still being read…';
  if (part.state === 'not-read') return part.why || 'This part could not be read.';
  return null;
}

// ---------------------------------------------------------------- the per-set parts

const DATA_SLOTS = ['ix-who', 'ix-money', 'ix-history', 'who-answer', 'topic-calls', 'topic-books', 'topic-governance', 'policy', 'money-answer', 'money-proof', 'leash', 'venues', 'models', 'pairs', 'lossstop', 'exits', 'orders', 'arbitrator-seat', 'court-line', 'requests', 'history-answer', 'history'];
const HISTORY_PROOF = 'Every step is below, oldest first, with a link to its record. Times are UTC, as the network recorded them.';

function showReading() {
  for (const name of DATA_SLOTS) put(name, ['money-proof', 'lossstop', 'requests', 'court-line'].includes(name) ? '' : READING);
  put('history-proof', HISTORY_PROOF);
  hideRequests();
  const health = slotEl('health');
  if (health) health.hidden = true;
}
function hideRequests() {
  const card = document.querySelector('[data-slot-card="requests"]');
  if (card) card.hidden = true;
}

/** Mainnet before its ids are filled in: plain sentences, no request to any node. */
function showNotStarted() {
  put('ix-who', 'An AI agent with its own account on Hedera, a public network. The mainnet one has not started yet.');
  put('ix-money', 'Only what its owner signs on the public log; nothing is signed for mainnet yet.');
  put('ix-history', 'Nothing yet: the mainnet agent has not started.');
  put('who-answer', 'An AI agent with its own account on Hedera, a public network, which writes everything it says and does to three public logs. Its mainnet account and logs are named here the moment it starts.');
  for (const t of ['calls', 'books', 'governance']) put(`topic-${t}`, 'Named when the mainnet agent starts.');
  put('policy', p('No fingerprint is on the mainnet log yet.'));
  put('money-answer', 'No limits are signed for the mainnet agent yet.');
  put('money-proof', '');
  put('leash', p('No leash is signed on mainnet yet. Its limits appear here, one sentence each, once the owner signs them.'));
  put('venues', p('No venue is named on mainnet yet.'));
  put('models', p('No call is on the mainnet log yet.'));
  put('pairs', p('No money has moved on mainnet yet.'));
  put('lossstop', '');
  put('exits', p('No exit is on the mainnet log yet.'));
  put('orders', p('No order is on the mainnet log yet.'));
  put('arbitrator-seat', 'No arbitrator account is named for mainnet yet.');
  put('court-line', 'The mainnet agent has asked for nothing yet, so there is nothing to object to.');
  hideRequests();
  put('history-answer', 'Nothing yet: the mainnet agent has not written its first message.');
  put('history-proof', 'Once it starts, every step is listed here, oldest first, with a link to its record.');
  put('history', h('div', { class: 'ac-empty' },
    h('p', { class: 'ac-empty__lead' }, 'Its history starts with its first message on the public log.'),
    p('From then on, everything it does is listed here, oldest first, each step linked to its record:'),
    h('ul', { class: 'ac-list' },
      h('li', null, 'the owner’s fingerprint of the written policy and the leash he signs;'),
      h('li', null, 'every grade the agent gives a venue, and every call it makes, with its reason;'),
      h('li', null, 'every move of money, and its books, about every 55 minutes.')),
  ));
  const health = slotEl('health');
  if (health) health.hidden = true;
}

function renderWho(d, net) {
  const w = d.who;
  const wait = notReady(w);
  if (wait) {
    for (const name of ['ix-who', 'who-answer', 'topic-calls', 'topic-books', 'topic-governance']) put(name, wait);
    return;
  }
  put('ix-who', 'An AI agent with its own account on Hedera, a public network. It writes everything it says and does to three public logs.');
  put('who-answer', 'An AI agent with its own account, ', linkTo(net, w.agent), ', on Hedera, a public network. It writes everything it says and does to three public logs, and its owner, ', linkTo(net, w.owner), ', sets its limits there.');
  for (const t of ['calls', 'books', 'governance']) put(`topic-${t}`, 'Its id on Hedera: ', linkTo(net, w.topics[t]));
}

function renderPolicy(d, net) {
  const L = d.leash;
  const wait = notReady(L);
  if (wait) return put('policy', p(wait));
  const pol = L.policy;
  if (!pol) return put('policy', p(L.policyWhy || 'The owner has posted no policy fingerprint on this record.'));
  put('policy',
    p(pol.sentence),
    h('p', { class: 'ac-fact' }, 'The fingerprint: ', hashCopy(pol.hash, 'the policy fingerprint'), `, posted ${when(pol.since)} in `, linkTo(net, pol.link), '.'));
}

function renderMoney(d, net) {
  const L = d.leash;
  const wait = notReady(L);
  if (wait) {
    for (const name of ['ix-money', 'money-answer', 'leash', 'lossstop']) put(name, name === 'lossstop' ? '' : wait);
    put('money-proof', '');
    return;
  }
  const f = L.inForce;
  if (!f) {
    const why = L.sentence || 'No leash is in force on this record.';
    put('ix-money', why);
    put('money-answer', why);
    put('money-proof', '');
    put('leash', p(why));
    put('lossstop', '');
    return;
  }
  const s = f.sentences || [];
  const short = [s[0], s[4], f.exitOnly ? s[7] : null].filter(Boolean).join(' ');
  // The index line says the same in plain words, before 'venue' is explained further down.
  const places = (f.allowedVenues || []).map((v) => v.name).filter(Boolean);
  const ixMoney = [s[0], places.length ? `It may use ${places.length === 1 ? 'one place' : `${numberWord(places.length)} places`}: ${list(places)}.` : null, f.exitOnly ? 'Right now it may only take money out.' : null].filter(Boolean).join(' ');
  put('ix-money', ixMoney);
  put('money-answer', ixMoney);
  put('money-proof', `In force since ${when(f.since)}: ${f.viaText}. `, linkTo(net, f.link, `Version ${f.version} on the log`), '.');
  const older = (L.history || []).filter((v) => !(f.link && v.link && v.link.id === f.link.id));
  put('leash',
    h('ul', { class: 'ac-list ac-list--leash' }, s.map((line) => h('li', null, line))),
    L.tierSentence ? p(L.tierSentence) : null,
    f.note ? p(f.note) : null,
    older.length ? [p('Earlier versions on this record:'), h('ul', { class: 'ac-list' }, older.map((v) => h('li', null, `${v.title} `, linkTo(net, v.link))))] : null,
  );
  put('lossstop', f.lossStopPct === null || f.lossStopPct === undefined ? 'It is off on the leash in force.' : `On the leash in force it is set at ${f.lossStopPct}%.`);
}

function renderVenues(d, net) {
  const P = d.pools;
  const wait = notReady(P);
  if (wait) return put('venues', p(wait));
  if (!P.list.length) return put('venues', p(P.sentence || 'No venue is named on this record yet.'));
  put('venues', h('ul', { class: 'ac-rows ac-venues' }, P.list.map((v) => {
    const g = v.grade;
    const cap = g && g.meaning ? ucfirst(g.meaning.split(': ').slice(1).join(': ')) : null;
    return h('li', null,
      h('h4', null, v.name),
      h('p', { class: 'ac-quiet' }, v.longName, v.contract ? ['. ', v.kind === 'token' ? 'The token: ' : 'The pool: ', linkTo(net, v.contract)] : null),
      g ? p(v.gradeStory || `Grade ${g.letter}.`, cap ? ` ${cap}` : '') : p(v.gradeWhy || 'No grade is on this record.'),
      v.inLeash ? null : p(v.leashNote),
    );
  })));
}

function seqWords(seqs) {
  return seqs.length === 1 ? `Call ${seqs[0]}` : `Calls ${list(seqs.map(String))}`;
}

function renderModels(d) {
  const C = d.calls;
  const wait = notReady(C);
  if (wait) return put('models', p(wait));
  if (!C.list.length) return put('models', p(C.sentence || 'The agent has made no call on this record yet.'));
  const groups = new Map();
  for (const c of C.list) {
    const key = (c.decidedBy && c.decidedBy.text) || 'Who decided it is not stated.';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c.seq);
  }
  put('models',
    p('Who decided each call on this record:'),
    h('ul', { class: 'ac-list' }, [...groups].map(([text, seqs]) => h('li', null, `${seqWords(seqs)}: ${lcfirst(text)}`))));
}

function receiptLine(net, r) {
  const what = r.sentence || r.actionText || 'A move';
  const at = r.consensusAt ? ` at ${clock(r.consensusAt)}` : '';
  return h('p', { class: 'ac-pair__move' }, `${what.replace(/\.$/, '')}${at}. `, linkTo(net, r.link, 'The transaction'));
}

function renderPairs(d, net) {
  const C = d.calls;
  const wait = notReady(C);
  if (wait) return put('pairs', p(wait));
  const withMoves = C.list.filter((c) => c.receipts && c.receipts.length);
  if (!withMoves.length) return put('pairs', p('No money moved on this record, so there is no move to lay beside a call.'));
  put('pairs', h('ul', { class: 'ac-rows ac-pairs' }, withMoves.map((c) => h('li', null,
    h('h4', null, c.title),
    h('p', null, `On the log at ${clock(c.publishedAt)}. `, linkTo(net, c.links && c.links.message, 'The call')),
    c.receipts.map((r) => receiptLine(net, r)),
  ))));
}

function renderExits(d, net) {
  const C = d.calls;
  const wait = notReady(C);
  if (wait) return put('exits', p(wait));
  const exits = C.list.filter((c) => c.word === 'LEAVE' || c.word === 'PARTIAL');
  if (!exits.length) return put('exits', p('It made no call to take money out on this record.'));
  put('exits',
    p('Each one is the agent’s own call, with its reason as it published it.'),
    h('ul', { class: 'ac-rows ac-exits' }, exits.map((c) => h('li', { class: 'ac-exit' },
      h('div', { class: 'ac-exit__meta' },
        h('h4', null, c.title),
        p(`On the log ${when(c.publishedAt)}. `, linkTo(net, c.links && c.links.message, 'The call')),
        c.decidedBy ? p(c.decidedBy.text) : null,
        (c.receipts || []).map((r) => receiptLine(net, r))),
      reason(c.reason, `q-exit-${c.seq}`),
    ))));
}

function renderOrders(d, net) {
  const L = d.leash;
  const G = d.governance;
  const wait = notReady(L) || notReady(G);
  if (wait) return put('orders', p(wait));
  const state = L.exitOnly === true ? 'Exit-only is on: it may take money out but put none in until the owner allows it again.' : L.exitOnly === false ? 'Exit-only is off: it may put money in and take it out.' : null;
  const orders = G.list.filter((g) => /owner/.test(g.byRole || '') && g.type !== 'policy' && g.type !== 'leash');
  put('orders',
    state ? p(state) : null,
    orders.length
      ? h('ul', { class: 'ac-rows' }, orders.map((g) => h('li', null,
        h('p', { class: 'ac-strong' }, g.title),
        g.detail ? p(g.detail) : null,
        h('p', { class: 'ac-where' }, `${when(g.at)}. `, linkTo(net, g.link, 'The order on the log')))))
      : p('The owner has given no order on this record.'),
  );
}

function renderCourt(d, net) {
  const w = d.who;
  const L = d.leash;
  const G = d.governance;
  const waitWho = notReady(w);
  put('arbitrator-seat', ...(waitWho ? [waitWho] : w.arbitrator
    ? ['On this record the arbitrator’s account is ', linkTo(net, w.arbitrator), w.arbitratorNote ? `: ${lcfirst(w.arbitratorNote)}` : '.']
    : [w.arbitratorNote || 'No arbitrator account is named for this record.']));
  const wait = notReady(L);
  if (wait) return put('court-line', wait);
  const reqs = L.requests || [];
  put('court-line', reqs.length === 0
    ? 'The agent asked for no bigger leash on this record, so there was nothing to object to.'
    : `The agent asked for a bigger leash ${times(reqs.length)} on this record, listed below.`);
  const rulings = G && G.state === 'ok' ? G.list.filter((g) => g.type === 'challenge' || g.type === 'ruling') : [];
  const card = document.querySelector('[data-slot-card="requests"]');
  if (!reqs.length && !rulings.length) { if (card) card.hidden = true; return; }
  if (card) card.hidden = false;
  put('requests', h('ul', { class: 'ac-rows' },
    reqs.map((r) => h('li', null,
      h('p', { class: 'ac-strong' }, `A request made ${when(r.at)}: ${r.stateText || r.state}.`),
      r.why ? p(r.why) : null,
      r.promise ? p('Its promise: ', h('q', null, r.promise)) : null,
      (r.challenges || []).map((c) => p(`An objection: ${c.reason} `, linkTo(net, c.link, 'The objection'))),
      r.ruling ? p(r.ruling.upheld ? 'The arbitrator upheld it. ' : 'The arbitrator did not uphold it. ', r.ruling.note || '', ' ', linkTo(net, r.ruling.link, 'The ruling')) : null,
      h('p', { class: 'ac-where' }, linkTo(net, r.link, 'The request on the log')))),
    rulings.filter((g) => !reqs.some((r) => r.link && g.link && r.link.id === g.link.id)).map((g) => h('li', null,
      h('p', { class: 'ac-strong' }, g.title),
      g.detail ? p(g.detail) : null,
      h('p', { class: 'ac-where' }, `${when(g.at)}. `, linkTo(net, g.link, 'On the log')))),
  ));
}

// ---------------------------------------------------------------- the history

function who(by) {
  const s = String(by || '');
  if (/owner/.test(s)) return 'The owner';
  if (/agent/.test(s)) return 'The agent';
  if (/arbitrator/.test(s)) return 'The arbitrator';
  return ucfirst(s) || 'Someone';
}

function counts(d) {
  const tl = d.timeline.list;
  const n = (kind) => tl.filter((e) => e.kind === kind).length;
  const calls = d.calls && d.calls.state === 'ok' ? d.calls.count ?? d.calls.list.length : n('call');
  const books = d.books && d.books.state === 'ok' ? d.books.count ?? d.books.series.length : n('books');
  const ownerMsgs = d.governance && d.governance.state === 'ok' ? d.governance.list.filter((g) => /owner/.test(g.byRole || '')).length : null;
  return { grades: n('grade'), calls, moves: n('move'), books, ownerMsgs };
}

function historyAnswers(d) {
  const c = counts(d);
  const parts = [
    c.grades ? `graded a venue ${times(c.grades)}` : 'graded nothing',
    c.calls ? `made ${c.calls} call${c.calls === 1 ? '' : 's'}` : 'made no call',
    c.moves ? `moved money ${times(c.moves)}` : 'moved no money',
    c.books ? `published its books ${times(c.books)}` : 'published no books yet',
  ];
  const owner = c.ownerMsgs === null ? '' : c.ownerMsgs === 0 ? ' Its owner has written nothing to its governance topic yet.' : ` Its owner wrote ${c.ownerMsgs} message${c.ownerMsgs === 1 ? '' : 's'} to its governance topic.`;
  const longText = `On this record the agent ${list(parts)}.${owner}`;
  const shortParts = [
    c.calls ? `${numberWord(c.calls)} decision${c.calls === 1 ? '' : 's'} on where its money goes` : 'no decision on its money yet',
    c.moves ? `${numberWord(c.moves)} move${c.moves === 1 ? '' : 's'} of money` : 'no move of money',
  ];
  return { longText, shortText: `${ucfirst(list(shortParts))}, on this record.` };
}

/** The timeline in reading order, with runs of books folded into one entry and a heading at each new day. */
function storyRows(d) {
  const out = [];
  let lastDay = null;
  let run = null;
  for (const e of d.timeline.list) {
    const day = plain.dayText(e.at);
    if (day !== lastDay) { out.push({ type: 'day', day }); lastDay = day; run = null; }
    if (e.kind === 'books') {
      if (run) { run.items.push(e); continue; }
      run = { type: 'books', items: [e], key: e.key };
      out.push(run);
      continue;
    }
    run = null;
    out.push({ type: 'event', e, key: e.key });
  }
  return out;
}

function eventBody(e, d, net, callByMsg) {
  const msgId = (e.links.find((l) => l.kind === 'message') || {}).id;
  const call = e.kind === 'call' && msgId ? callByMsg.get(msgId) : null;
  const pol = d.leash && d.leash.policy;
  const inForce = d.leash && d.leash.inForce;
  const kids = [h('p', { class: 'ac-ev__title' }, e.title)];
  if (call) {
    if (call.decidedBy) kids.push(p(call.decidedBy.text));
    if (e.detail) kids.push(reason(e.detail, `q-ev-${e.key}`));
  } else if (e.kind === 'policy' && pol && pol.link && msgId === pol.link.id) {
    kids.push(p('The fingerprint: ', hashCopy(pol.hash, 'the policy fingerprint'), '.'));
  } else if (e.kind === 'leash') {
    if (inForce && inForce.link && msgId === inForce.link.id) kids.push(p('Its limits are the ones listed under ', h('a', { href: '#money' }, 'What can it do with the money?'), '.'));
    else if (e.detail) kids.push(h('details', { class: 'ac-more', 'data-key': `limits-${e.key}` }, h('summary', null, 'The limits it set'), p(e.detail)));
  } else if (e.kind === 'ghost-call') {
    // Phones and tablets: a trial call opened to a bare link read like the agent's newest call. (POLICY 6; SPEC
    // "One version of the judgement": a ghost's call is not in the record.)
    kids.push(h('p', { class: 'ac-phone' }, GHOST_CALL));
  } else if (e.detail) {
    kids.push(p(e.detail));
  }
  return kids;
}

const GHOST_CALL = 'This call is from a trial, and it is not one of the agent’s own calls. A draft new version of the agent’s judgement runs beside the live one and logs every decision it would make on the public log; no money moves on it. The agent’s own calls are the steps named Call 1, Call 2 and so on.';

/** The links of a step, with a plain line before them on phones that says where they go (wide screens: as before). */
function linksCell(links) {
  const goes = links.some((n) => n && n.tagName === 'A');
  return h('p', { class: 'ac-ev__links' }, goes ? h('span', { class: 'ac-ev__on ac-phone' }, 'On HashScan, the public explorer:') : null, links);
}

/** Phones and tablets: one closed row before the steps that says what their words mean, from the shared glossary,
 *  and what each venue named in them is, from the record. On a wide screen the cards above explain them in the open. */
const WORD_TESTS = [
  ['venue', null],
  ['grade', /\bgraded?\b/i],
  ['leash', /\bleash\b/i],
  ['STAY', /\bSTAY\b/],
  ['PARTIAL', /\bPARTIAL\b/],
  ['LEAVE', /\bLEAVE\b/],
  ['RE-ENTER', /\bRE-ENTER\b/],
  ['exit-only', /\bexit-only\b/i],
  ['books', /\bbooks\b/i],
];
function wordsRow(d) {
  const titles = d.timeline.list.map((e) => e.title || '').join('\n');
  const named = ((d.pools && d.pools.state === 'ok' && d.pools.list) || []).filter((v) => v.name && titles.includes(v.name));
  const words = WORD_TESTS.filter(([k, re]) => (re ? re.test(titles) : named.length) && GLOSSARY[k]);
  if (!words.length && !named.length) return null;
  const key = 'words-history';
  const id = foldId();
  const place = (v) => {
    const long = String(v.longName || '');
    const rest = long.startsWith(`${v.name}, `) ? long.slice(v.name.length + 2) : long;
    return h('li', null, h('dfn', null, v.name), rest ? `: ${rest}.` : '.');
  };
  return h('div', { class: `ac-words${isOpen(key) ? ' is-open' : ''}`, 'data-fold': key },
    foldButton(key, id, 'ac-words__btn', h('span', null, 'What the words in these steps mean')),
    h('div', { class: 'ac-fold__body', id },
      h('ul', { class: 'ac-list' },
        words.map(([k]) => h('li', { class: 'so-term' }, h('dfn', null, GLOSSARY[k].word), `: ${meaning(k)}.`)),
        named.map(place))));
}

/** One step of the history. Wide screens see its four cells as before; a phone sees its time, who and title as a
 *  button, and the rest (the reason, the links) opens under it. */
function historyRow(key, isNew, time, by, title, cells) {
  const id = foldId();
  return h('li', { class: `ac-ev${isNew ? ' is-new' : ''}${isOpen(key) ? ' is-open' : ''}`, 'data-fold': key },
    foldButton(key, id, 'ac-ev__btn',
      h('span', { class: 'ac-ev__btime' }, time),
      h('span', { class: 'ac-ev__bwho' }, by),
      h('span', { class: 'ac-ev__btitle' }, title)),
    h('div', { class: 'ac-fold__body', id }, cells));
}

function renderHistory(d, net, info) {
  const T = d.timeline;
  const wait = notReady(T);
  if (wait) {
    put('history-answer', wait);
    put('ix-history', wait);
    put('history', p(wait));
    return;
  }
  const { longText, shortText } = historyAnswers(d);
  put('history-answer', longText);
  put('history-proof', HISTORY_PROOF);
  put('ix-history', shortText);
  if (!T.list.length) return put('history', h('div', { class: 'ac-empty' }, h('p', { class: 'ac-empty__lead' }, 'Nothing is on this record yet.')));

  const host = slotEl('history');
  const open = new Set([...host.querySelectorAll('details[open][data-key]')].map((x) => x.getAttribute('data-key')));
  const fresh = new Set((info && !info.first && info.added && info.added.timeline) || []);
  const callByMsg = new Map(((d.calls && d.calls.list) || []).map((c) => [c.links && c.links.message && c.links.message.id, c]));

  const rows = storyRows(d).map((r) => {
    if (r.type === 'day') return h('li', { class: 'ac-day' }, h('h3', null, r.day));
    if (r.type === 'books') {
      const items = r.items;
      const first = items[0];
      const last = items[items.length - 1];
      const isNew = items.some((e) => fresh.has(e.key));
      const lines = items.map((e) => h('li', null, h('span', { class: 'ac-ev__clock' }, clock(e.at)), ` ${e.title}. `, e.links.map((l) => linkTo(net, l, 'The books'))));
      const body = items.length === 1
        ? [h('p', { class: 'ac-ev__title' }, first.title)]
        : [
          h('p', { class: 'ac-ev__title' }, `Published its books ${times(items.length)}.`),
          items.length > 3
            ? [p(`The newest, at ${clock(last.at)}: ${last.title}. `, last.links.map((l) => linkTo(net, l, 'The books'))),
              h('details', { class: 'ac-more', 'data-key': `books-${r.key}` }, h('summary', null, `All ${items.length}`), h('ul', { class: 'ac-sub' }, lines))]
            : h('ul', { class: 'ac-sub' }, lines),
        ];
      const time = items.length === 1 ? clock(first.at) : `${clock(first.at).replace(' UTC', '')} to ${clock(last.at)}`;
      return historyRow(`ev-${r.key}`, isNew, time, 'The agent', body[0].textContent, [
        h('p', { class: 'ac-ev__time' }, time),
        h('p', { class: 'ac-ev__who' }, 'The agent'),
        h('div', { class: 'ac-ev__what' }, body),
        linksCell(items.length === 1 ? first.links.map((l) => linkTo(net, l)) : [])]);
    }
    const e = r.e;
    return historyRow(`ev-${e.key}`, fresh.has(e.key), clock(e.at), who(e.by), e.title, [
      h('p', { class: 'ac-ev__time' }, clock(e.at)),
      h('p', { class: 'ac-ev__who' }, who(e.by)),
      h('div', { class: 'ac-ev__what' }, eventBody(e, d, net, callByMsg)),
      linksCell(e.links.map((l) => linkTo(net, l)))]);
  });

  put('history',
    T.complete === false ? p('Older entries are still being read.') : null,
    wordsRow(d),
    h('ol', { class: 'ac-tl' }, rows));
  for (const x of host.querySelectorAll('details[data-key]')) if (open.has(x.getAttribute('data-key'))) x.open = true;
  restoreDetails(host);
  if (fresh.size) setTimeout(() => { for (const x of host.querySelectorAll('.is-new')) x.classList.remove('is-new'); }, 8000);
}

// ---------------------------------------------------------------- one read of the record, drawn

function renderAll(d, info) {
  const net = d.set && d.set.network;
  const focused = focusKey() || pendingFocus;
  renderWho(d, net);
  renderPolicy(d, net);
  renderMoney(d, net);
  renderVenues(d, net);
  renderModels(d);
  renderPairs(d, net);
  renderExits(d, net);
  renderOrders(d, net);
  renderCourt(d, net);
  renderHistory(d, net, info);
  const health = slotEl('health');
  if (health) {
    const bad = d.health && d.health.state !== 'ok' && d.health.failureSentence;
    health.hidden = !bad;
    health.textContent = bad ? d.health.failureSentence : '';
  }
  restoreFocus(focused);
  if (d.phase === 'full') pendingFocus = null;
  requestAnimationFrame(() => measureClamps(document.querySelector('main')));
  restoreAnchor();
  // After the clamps are measured (they change heights): the part the reader was linked to goes back under the bar.
  const whole = d.phase === 'full';
  requestAnimationFrame(() => requestAnimationFrame(() => { keepArrival(false); if (whole) setTimeout(() => keepArrival(true), 400); }));
  if (d.phase === 'full') { settleHold(); if (saved) saved.anchor = null; }
  document.documentElement.setAttribute('data-read', d.phase || 'first');
}

let watch = null;
let generation = 0;
function show() {
  const name = currentSet();
  const mine = ++generation;
  pendingFocus = focusKey() || pendingFocus;
  if (watch) { watch.stop(); watch = null; }
  document.documentElement.setAttribute('data-read', 'none');
  const info = setInfo(name);
  if (!info || !info.started) {
    showNotStarted();
    restoreAnchor();
    settleHold();
    if (saved) saved.anchor = null;
    document.documentElement.setAttribute('data-read', 'full');
    return;
  }
  showReading();
  watch = watchAgent(name, (data, change) => {
    // A read started for an earlier choice can still answer after it was stopped: drop it.
    if (mine !== generation || data.setName !== currentSet()) return;
    renderAll(data, change);
  });
}

// ---------------------------------------------------------------- the trials (the same on every network)

function trialCounts() {
  const order = [];
  const byState = new Map();
  for (const t of TRIALS) {
    if (!byState.has(t.state)) { byState.set(t.state, 0); order.push(t.state); }
    byState.set(t.state, byState.get(t.state) + 1);
  }
  const phrase = { done: 'done', running: 'running now', 'being run again': 'being run again' };
  const parts = order.map((s) => {
    const n = byState.get(s);
    return `${numberWord(n)} ${n === 1 ? 'is' : 'are'} ${phrase[s] || s}`;
  });
  if (order.length === 1) {
    const n = TRIALS.length;
    const ph = phrase[order[0]] || order[0];
    return n === 1 ? `The one trial is ${ph}.` : n === 2 ? `Both trials are ${ph}.` : `All ${numberWord(n)} trials are ${ph}.`;
  }
  return `There ${TRIALS.length === 1 ? 'is one trial' : `are ${numberWord(TRIALS.length)} trials`}: ${list(parts)}.`;
}

function whenLine(t) {
  const day = t.dateText || plainDate(t.date);
  const hours = t.timeText ? (day ? lcfirst(t.timeText) : t.timeText) : '';
  return [day, hours].filter(Boolean).join(', ');
}

function recordStep(t, s, i) {
  const time = s.ts ? clock(s.ts) : s.timeText ? (/UTC/.test(s.timeText) ? s.timeText : `${s.timeText} UTC`) : '';
  return h('li', { class: 'ac-step' },
    h('p', { class: 'ac-ev__time' }, time),
    h('p', { class: 'ac-ev__who' }, ucfirst(s.who || '')),
    h('div', { class: 'ac-ev__what' },
      h('p', { class: 'ac-ev__title' }, s.title),
      s.text ? p(s.text) : null,
      s.quote ? reason(s.quote, `q-step-${t.id}-${i}`) : null),
    linksCell((s.refs || []).map((r) => idLink(t.network, r.kind, r.id, r.label))));
}

function trialCard(t) {
  const done = t.result && t.result.length;
  const setUp = t.setUp || [];
  const did = t.agentDid || [];
  const steps = (t.record && t.record.steps) || [];
  const proof = [...(t.links || []).map((l) => h('li', null, `${l.label}: `, idLink(t.network, l.kind, l.id))), ...(t.hashes || []).map((x) => h('li', null, `${x.label}: `, hashCopy(x.value, lcfirst(x.label))))];
  // A short part stays whole in one column; a long one may flow on into the next.
  const part = (title, ...body) => {
    const items = body.flat().reduce((n, b) => n + (b && b.children && b.tagName === 'UL' ? b.children.length : 1), 0);
    return h('div', { class: `ac-trial__part${items <= 4 ? ' ac-trial__part--keep' : ''}` }, h('h4', null, title), body);
  };
  const bullets = (items, cls) => h('ul', { class: `ac-list${cls ? ` ${cls}` : ''}` }, items.map((x) => h('li', null, x)));
  // On a phone the trial shows its title and its result; the rest opens under one button. Wide screens: as before.
  const key = `trial-${t.id}`;
  const restId = foldId();
  const moreId = foldId();
  const tried = part(done ? 'What was tried' : 'What is being tried', p(t.paragraph));
  return h('article', { class: `ac-card ac-trial${isOpen(key) ? ' is-open' : ''}`, id: t.id, 'data-fold': key },
    h('div', { class: 'ac-trial__head' },
      h('h3', null, t.title),
      h('p', { class: 'ac-when' }, `${t.stateText || t.state}. ${whenLine(t)}.`.replace(/\.\.$/, '.').replace(/\. \.$/, '.'))),
    // One flow in two columns, read down then across: the result first, then the limits.
    h('div', { class: 'ac-trial__body' },
      done ? part('What happened', bullets(t.result, 'ac-result')) : tried,
      foldButton(key, `${restId} ${moreId}`, 'ac-trial__btn', h('span', null, done ? 'What was tried, what it shows, what it does not' : 'What it shows, what it does not')),
      h('div', { class: 'ac-fold__body ac-trial__rest', id: restId },
        done ? tried : null,
        (t.shows || []).length ? part('What it shows', bullets(t.shows)) : null,
        (t.doesNotShow || []).length ? part('What it does not show', bullets(t.doesNotShow)) : null)),
    h('div', { class: 'ac-trial__more', id: moreId },
      setUp.length || did.length
        ? h('details', { class: 'ac-more', 'data-key': `${key}-setup` }, h('summary', null, did.length ? 'How it was set up, and what the agent did' : 'How it was set up'),
          setUp.length ? [h('h4', null, 'The set-up'), h('ul', { class: 'ac-list' }, setUp.map((x) => h('li', null, x)))] : null,
          did.length ? [h('h4', null, 'What the agent did'), h('ul', { class: 'ac-list' }, did.map((x) => h('li', null, x)))] : null,
          closeButton(did.length ? 'Close the set-up and what it did' : 'Close the set-up'))
        : null,
      steps.length
        ? h('details', { class: 'ac-more', 'data-key': `${key}-steps` }, h('summary', null, `Every step, with a link to each (${steps.length})`),
          t.record.note ? p(t.record.note) : null,
          h('ol', { class: 'ac-tl ac-tl--steps' }, steps.map((s, i) => recordStep(t, s, i))),
          closeButton(`Close the ${steps.length} steps`))
        : null,
      proof.length
        ? h('div', { class: 'ac-proofs' }, h('h4', null, 'Check it yourself'), h('ul', { class: 'ac-proofs__list' }, proof))
        : t.linksNote ? p(t.linksNote) : null,
      closeButton('Close this trial', true)));
}

/** Phones and tablets: a button at the foot of a long opened part that closes it and brings its opener back in sight,
 *  so nobody has to scroll back up past a dozen screens. Hidden on wide screens, where nothing is folded. */
function closeButton(label, trial = false) {
  return h('button', { type: 'button', class: 'ac-close', 'data-close-trial': trial }, label);
}

function renderTrials() {
  const sentence = trialCounts();
  put('ix-trials', `${sentence.replace(/\.$/, ':')} ${list(TRIALS.map((t) => lcfirst(t.title)))}.`);
  put('trials-answer', `${TRIALS_NOTE} ${sentence}`);
  put('trials', TRIALS.map(trialCard));

  // How fast the owner's order was carried out, from a finished trial whose result says so (if one does).
  put('trial-stop', '');
  put('runs-exitonly', '');
  for (const t of TRIALS) {
    if (t.state !== 'done' || !t.result) continue;
    const line = t.result.find((r) => /exit-only/i.test(r));
    if (!line) continue;
    const day = t.dateText || plainDate(t.date);
    const name = h('a', { href: `#${t.id}` }, t.title);
    put('trial-stop', `In the trial `, name, `${day ? `, of ${day},` : ','} ${lcfirst(line)}`);
    put('runs-exitonly', ' The exit-only order was carried out in the trial ', h('a', { href: `#${t.id}` }, t.title), `${day ? ` of ${day}` : ''}.`);
    break;
  }
}

// ---------------------------------------------------------------- phones and tablets: the jump bar and the folds' events

/** Move the keyboard to a question's heading after a jump, without a second scroll. */
function focusHeading(id) {
  const target = document.getElementById(id);
  const head = target && (target.querySelector('h1, h2') || target);
  if (!head) return;
  if (!head.hasAttribute('tabindex')) {
    head.setAttribute('tabindex', '-1');
    head.addEventListener('blur', () => head.removeAttribute('tabindex'), { once: true });
  }
  head.focus({ preventScroll: true });
}

/** The pinned bar names the question in view; a tap opens the eight as a sheet to jump to. Shown by agent.css only
 *  under FOLD_MODE, and only once the first screen's own list of questions has scrolled away. */
function setupJump() {
  const bar = document.querySelector('[data-jump]');
  const sheet = document.getElementById('ac-sheet');
  const index = document.querySelector('.ac-index');
  if (!bar || !sheet || !index || typeof sheet.showModal !== 'function') return;
  const btn = bar.querySelector('.ac-jump__btn');
  const nEl = bar.querySelector('[data-jump-n]');
  const qEl = bar.querySelector('[data-jump-q]');
  const sections = [...document.querySelectorAll('main > .ac-q')];
  const titles = sections.map((s) => s.querySelector('h2').textContent.trim());
  // The bar shows each question's short form, which fits a 360px phone whole; its name and the sheet keep the full one.
  const shorts = sections.map((s, i) => s.getAttribute('data-short') || titles[i]);
  const links = [...sheet.querySelectorAll('.ac-sheet__list a')];
  const siteBar = document.querySelector('[data-site-bar]');
  let current = -1;
  let ticking = false;

  const update = () => {
    ticking = false;
    if (!foldMode.matches) { bar.classList.remove('is-shown'); return; }
    const top = siteBar ? Math.max(0, siteBar.getBoundingClientRect().bottom) : 0;
    const line = top + (innerHeight - top) * 0.3;
    let cur = 0;
    sections.forEach((s, i) => { if (s.getBoundingClientRect().top <= line) cur = i; });
    bar.classList.toggle('is-shown', index.getBoundingClientRect().bottom < top + 8);
    if (cur === current) return;
    current = cur;
    nEl.textContent = `${cur + 1} of ${sections.length}`;
    qEl.textContent = shorts[cur];
    btn.setAttribute('aria-label', `Question ${cur + 1} of ${sections.length}: ${titles[cur]} Show all ${numberWord(sections.length)} questions to jump to one.`);
    links.forEach((a, i) => { if (i === cur) a.setAttribute('aria-current', 'true'); else a.removeAttribute('aria-current'); });
  };
  const soon = () => { if (!ticking) { ticking = true; requestAnimationFrame(update); } };
  addEventListener('scroll', soon, { passive: true });
  addEventListener('resize', soon);
  foldMode.addEventListener('change', () => { if (!foldMode.matches && sheet.open) sheet.close(); soon(); });
  update();

  btn.addEventListener('click', () => {
    sheet.showModal();
    btn.setAttribute('aria-expanded', 'true');
    (links[current] || links[0]).focus({ preventScroll: false });
  });
  sheet.addEventListener('close', () => btn.setAttribute('aria-expanded', 'false'));
  sheet.addEventListener('click', (ev) => {
    const r = sheet.getBoundingClientRect();
    const outside = ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
    if (outside && ev.target === sheet) { sheet.close(); return; }   // a tap on the dimmed page around it
    if (ev.target.closest('[data-sheet-close]')) { sheet.close(); return; }
    const a = ev.target.closest('a[href^="#"]');
    if (!a) return;
    ev.preventDefault();
    const id = a.getAttribute('href').slice(1);
    sheet.close();
    openTarget(id);
    const target = document.getElementById(id);
    if (!target) return;
    // A real jump, so the heading is marked as the one linked to and Back returns here; the same link twice scrolls.
    if (location.hash === `#${id}`) target.scrollIntoView({ block: 'start' });
    else location.hash = id;
    focusHeading(id);
  });
}

/** Bring `el` back under the bar when it is above the reading band (after the part below it was closed). */
function backInView(el) {
  if (!el) return;
  el.focus({ preventScroll: true });
  if (el.getBoundingClientRect().top < band().top) el.scrollIntoView({ block: 'start' });
}

function setupFolds() {
  document.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-fold-for]');
    if (btn) {
      const box = btn.closest(`[data-fold="${CSS.escape(btn.getAttribute('data-fold-for'))}"]`);
      if (box) {
        const open = !box.classList.contains('is-open');
        applyFold(box, open);
        // A reason that opens pushes its own button down: keep that button in sight, above the jump bar.
        if (open && box.classList.contains('ac-clamp') && foldMode.matches) btn.scrollIntoView({ block: 'nearest' });
      }
      return;
    }
    // The close button at the foot of a long opened part: close it and bring its opener back in sight.
    const close = ev.target.closest('.ac-close');
    if (close) {
      if (close.hasAttribute('data-close-trial')) {
        const trial = close.closest('.ac-trial');
        if (trial) { applyFold(trial, false); backInView(trial.querySelector('.ac-trial__btn')); }
      } else {
        const d = close.closest('details');
        if (d) { d.open = false; backInView(d.querySelector(':scope > summary')); }
      }
      return;
    }
    const a = ev.target.closest('main a[href^="#"]');
    if (a) openTarget(a.getAttribute('href').slice(1));
  });
  // Folded detail inside a <details> (a trial's steps) is measured when that opens; all of it again on a turn.
  document.addEventListener('toggle', (ev) => {
    if (ev.target.open) requestAnimationFrame(() => measureClamps(ev.target));
    if (ev.target.matches && ev.target.matches('details[data-key]')) saveState();
  }, true);
  // The place on the page is kept too, for a reload or a Back that finds the page dropped from the cache.
  addEventListener('pagehide', saveState);
  for (const t of ['touchstart', 'wheel', 'keydown']) addEventListener(t, () => { userMoved = true; }, { passive: true, capture: true });
  let wait = null;
  const remeasure = () => {
    clearTimeout(wait);
    wait = setTimeout(() => {
      for (const c of document.querySelectorAll('.ac-clamp:not(.is-open)')) c.removeAttribute('data-cut');
      measureClamps(document.querySelector('main'));
    }, 150);
  };
  addEventListener('resize', remeasure);
  foldMode.addEventListener('change', remeasure);
  addEventListener('hashchange', () => openTarget(location.hash.slice(1)));
  if (location.hash) openTarget(location.hash.slice(1));
}

/** A tap on Mainnet or Testnet redraws the text above the switch (shorter on mainnet, longer again as the test run's
 *  record comes back). Phones and tablets: the page is moved by the same amount, so the switch stays under the finger
 *  and a second tap on the same spot switches back. It lets go as soon as the reader touches, scrolls or types. */
let hold = null;
function settleHold(ms = 800) { if (hold) hold.until = Math.min(hold.until, performance.now() + ms); }
function setupSwitchHold() {
  let raf = 0;
  const step = () => {
    if (!hold) return;
    if (performance.now() > hold.until || !hold.el.isConnected) { hold = null; return; }
    const dy = hold.el.getBoundingClientRect().top - hold.top;
    if (Math.abs(dy) >= 1) scrollNow(dy);
    raf = requestAnimationFrame(step);
  };
  // Capture: this runs before the switch's own handler starts the redraw, so the switch is still where it was tapped.
  document.addEventListener('change', (ev) => {
    const sw = ev.target && ev.target.closest && ev.target.closest('[data-network-switch]');
    if (!sw || !foldMode.matches) return;
    hold = { el: sw, top: sw.getBoundingClientRect().top, until: performance.now() + 20000 };
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(step);
  }, true);
  for (const t of ['touchstart', 'wheel', 'keydown']) addEventListener(t, () => { hold = null; }, { passive: true, capture: true });
}

/** The trials' own <details> (the set-up, every step) reopen as the reader left them after a reload. */
function restoreDetails(scope) {
  for (const d of scope.querySelectorAll('details[data-key]')) {
    const k = d.getAttribute('data-key');
    if (savedDetails.has(k)) { d.open = true; savedDetails.delete(k); }
  }
}

// ---------------------------------------------------------------- start

function start() {
  renderTrials();
  fillTerms(document.querySelector('main'));
  for (const el of document.querySelectorAll('[data-network-switch]')) mountNetworkSwitch(el);
  setupFolds();
  setupJump();
  setupSwitchHold();
  if (saved) {
    for (const box of document.querySelectorAll('main [data-fold]')) {
      if (openFolds.has(box.getAttribute('data-fold')) && !box.classList.contains('is-open')) applyFold(box, true);
    }
    restoreDetails(document.querySelector('main'));
  }
  document.addEventListener('stakeout:set', show);
  show();
  // The bar, the notice and the switch have just been mounted above the part a link pointed at.
  for (const ms of [300, 1200]) setTimeout(() => keepArrival(false), ms);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
else start();
