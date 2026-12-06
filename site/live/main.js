// Live, design B: "The strip and the drawer". A strip of the agent's key fields, its pools as rows, and the ribbon
// of its day; nothing opens in place, every field opens the drawer. Reads only through the shared data layer
// (watchAgent), follows the shared network switch, and updates in place: new entries arrive calmly, and a re-read
// never closes the drawer or moves what the reader is looking at.
import { SITE, setHasIds } from '../shared/config.js';
import { currentSet, setInfo, chooseSet, mountNetworkSwitch } from '../shared/sets.js';
import { watchAgent } from '../shared/data/index.js';
import { linkPages } from '../shared/shell.js';
import { morph } from './morph.js';
import { renderView, renderLoading, renderNotStarted, renderOutage, LIST_FOLD, trialSig } from './view.js';
import { leftText } from '../shared/data/heir.js';
import { drawRibbon } from './ribbon.js';
import { contents, signature } from './drawer.js';
import { shortAgo } from './util.js';

const EVERY_MS = 45000;
const view = document.querySelector('[data-view]');
const dlg = document.querySelector('[data-drawer]');
const dTitle = dlg.querySelector('[data-drawer-title]');
const dBody = dlg.querySelector('[data-drawer-body]');
// Back and Close exist twice: in the head (wide screens) and in a foot by the thumb (phones). live.css shows one pair.
const dBacks = [...dlg.querySelectorAll('[data-drawer-back]')];
const dCloses = [...dlg.querySelectorAll('[data-drawer-close]')];
const dHead = dlg.querySelector('.lb-drawer__head');
const visible = (els) => els.find((e) => e.getClientRects().length) || els[0];
const announce = document.querySelector('[data-announce]');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

const state = { gen: 0, watch: null, data: null, mode: 'loading', freshTimer: null, fresh: new Set(), freshClear: null, trialSig: '' };
const drawer = { kind: null, arg: null, sig: '', opener: null, openerKey: null, stack: [] };
// What the reader chose on the page itself, kept across re-reads: the whole list instead of its newest rows (phones).
const ui = { listAll: false };
// Where a sheet takes the system back gesture: phones, tablets and touch screens (read when it opens, not at load).
const SHEET_MQ = '(max-width: 1179px), (hover: none)';
const PHONE_MQ = '(max-width: 760px)';
const hist = { n: 0, skip: 0, fromPop: false, then: null };

// ------------------------------------------------------------------ painting

function paint(html) {
  const out = morph(view, html);
  linkPages(view);
  return out;
}

function ribbon() {
  const el = view.querySelector('[data-ribbon]');
  if (el && state.data && state.mode === 'view') drawRibbon(el, state.data, { fresh: state.fresh });
}
// The on-chain leash demo's card, on the test network's view: its code is fetched only when its place is on the
// page, and it is drawn once per place. It stops reading by itself when its place leaves the page.
const governedDrawn = new WeakSet();
function governedCard() {
  const el = view.querySelector('[data-governed-card]');
  if (!el || governedDrawn.has(el)) return;
  governedDrawn.add(el);
  import('../governed/governed.js').then((m) => m.drawGovernedCard(el)).catch(() => { el.hidden = true; });
}
const sizer = new ResizeObserver(() => ribbon());
sizer.observe(view);

function flash(el) {
  if (reduced.matches || !el || !el.animate) return;
  const root = getComputedStyle(document.documentElement);
  const mark = root.getPropertyValue('--mark').trim();
  const ground = root.getPropertyValue('--bg-2').trim();
  if (!mark || !ground) return;
  el.animate([{ backgroundColor: `color-mix(in srgb, ${mark} 14%, ${ground})` }, { backgroundColor: ground }], { duration: 2400, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' });
}

/** True when nothing of the record could be read: one readable state with a way to try again. */
function isOutage(d) {
  if (!d) return false;
  if (d.error) return true;
  if (!d.set || !d.set.hasIds) return false;
  return ['now', 'calls', 'books', 'governance', 'timeline'].every((p) => d[p] && d[p].state === 'not-read');
}

function show(d, info) {
  state.data = d;
  view.setAttribute('aria-busy', d.phase === 'full' ? 'false' : 'true');
  if (isOutage(d)) {
    state.mode = 'outage';
    paint(renderOutage());
    return;
  }
  const first = state.mode !== 'view';
  state.mode = 'view';

  // New entries on a later read are marked for a while (a calm ring on the ribbon, a tint on the row).
  const added = (!first && info && !info.first && info.added && info.added.timeline) || [];
  for (const k of added) state.fresh.add(k);
  if (added.length) {
    clearTimeout(state.freshClear);
    state.freshClear = setTimeout(() => { state.fresh.clear(); for (const el of view.querySelectorAll('.is-new')) el.classList.remove('is-new'); }, 12000);
  }

  // A re-read that adds rows above the one being read keeps that row where it was (iOS Safari has no scroll
  // anchoring of its own; where the browser anchors, the row has not moved and nothing is done). Phones, tablets
  // and touch screens only: the desktop stays as it was.
  const keep = first || !info || info.first || !matchMedia(SHEET_MQ).matches ? null : readingPlace(true);
  const out = draw();
  if (keep) holdPlace(keep);
  refreshDrawer();

  if (first || !info || info.first) return;
  const marked = new Set();
  for (const el of out.changed) {
    if (el.hasAttribute('data-trial-left')) continue; // the time left moves with the clock alone: no news in it
    const live = el.closest('[data-live]');
    if (live && !marked.has(live)) { marked.add(live); flash(live); }
  }
  const newCalls = (info.added && info.added.calls) || [];
  if (newCalls.length && d.calls.newest) announce.textContent = `A new call reached the public log: ${d.calls.newest.title}.`;
  else if (added.length) announce.textContent = `${added.length} new ${added.length === 1 ? 'entry' : 'entries'} on the public log.`;
}

/** The page drawn from the newest data and the reader's own choices, with what is new marked. */
function draw() {
  const out = paint(renderView(state.data, ui));
  state.trialSig = trialSig(state.data);
  for (const k of state.fresh) view.querySelector(`[data-key="tl-${CSS.escape(k)}"]`)?.classList.add('is-new');
  ribbon();
  governedCard();
  tick();
  return out;
}

// ------------------------------------------------------------------ keeping the reader's place

const PLACE_SEL = '.lb-list > li, .lb-rows > li, .lb-strip > .lb-f, .lb-trial > .lb-f, .lb-leash .lb-f, .lb-dc-line > li, .lb-dc-more, .lb-dmoves, .lb-dbook, .lb-head, .lb-thead, .lb-more';
/** The part of the page the reader is on: the first row or field that reaches below the bar, or with mid, the one
 *  under a line two fifths down the screen (where the eyes are: new rows can arrive between the top and it). */
function readingPlace(mid = false) {
  if (scrollY < 1) return null;
  const barB = Math.max(0, document.querySelector('[data-site-bar]')?.getBoundingClientRect().bottom || 0);
  const line = mid ? barB + (innerHeight - barB) * 0.4 : barB + 1;
  let first = null;
  for (const el of view.querySelectorAll(PLACE_SEL)) {
    if (!el.getClientRects().length) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom <= barB + 1) continue;
    first = first || { el, top: r.top, barB };
    if (r.bottom > line) return { el, top: r.top, barB };
  }
  return first;
}
/** Scroll by however far that part moved, so it is back where the reader had it. */
function holdPlace(k, barB = k.barB) {
  if (!k || !k.el.isConnected || !k.el.getClientRects().length) return;
  const moved = k.el.getBoundingClientRect().top - (k.top + (barB - k.barB));
  if (Math.abs(moved) >= 1) window.scrollBy({ top: moved, behavior: 'instant' });
}
// Turning a phone or tablet: the row being read stays where it was (recorded as the reader scrolls).
const TOUCH = matchMedia('(hover: none)');
let place = null;
let placeQueued = false;
let lastW = innerWidth;
addEventListener('scroll', () => {
  if (placeQueued || !TOUCH.matches) return;
  placeQueued = true;
  requestAnimationFrame(() => { placeQueued = false; place = readingPlace(); });
}, { passive: true });
addEventListener('resize', () => {
  if (innerWidth === lastW) return; // a phone's address bar coming and going changes the height only
  lastW = innerWidth;
  if (!TOUCH.matches || !place) return;
  holdPlace(place, Math.max(0, document.querySelector('[data-site-bar]')?.getBoundingClientRect().bottom || 0));
});

/** The ages ("4 min ago") move on with the clock, and so do a trial's time left and its bar. */
function tick() {
  for (const el of document.querySelectorAll('[data-ago]')) {
    const t = shortAgo(el.getAttribute('data-ago'));
    if (t && el.textContent !== t) el.textContent = t;
  }
  const now = Date.now();
  for (const el of document.querySelectorAll('[data-trial-left]')) {
    const t = leftText(Date.parse(el.getAttribute('data-trial-left')) - now);
    if (el.textContent !== t) el.textContent = t;
  }
  for (const el of document.querySelectorAll('[data-trial-bar]')) {
    const a = Date.parse(el.getAttribute('data-start'));
    const b = Date.parse(el.getAttribute('data-end'));
    const w = `${(Math.max(0, Math.min(1, (now - a) / (b - a))) * 100).toFixed(1)}%`;
    const bar = el.firstElementChild;
    if (bar && bar.style.width !== w) bar.style.width = w;
  }
  // A trial also moves on with the clock alone (its run ends, its comparison falls due and passes): the page and an
  // open sheet are drawn again when it does, so the field comes or goes. When it goes, the rows below move up once;
  // on a phone or a tablet the row being read is kept where it was, as on a re-read.
  if (state.mode === 'view' && state.data && trialSig(state.data, now) !== state.trialSig) {
    const keep = scrollY > 0 && matchMedia(SHEET_MQ).matches ? readingPlace(true) : null;
    draw();
    if (keep) holdPlace(keep);
    refreshDrawer();
  } else if (dlg.open && drawer.kind === 'trial') refreshDrawer();
}
setInterval(tick, 5000);

// ------------------------------------------------------------------ the drawer

function fill(kind, arg, { keepScroll = false, scrollTo = 0 } = {}) {
  const top = dBody.scrollTop;
  const at = keepScroll ? top : scrollTo;
  // Phones, tablets and touch screens get a few sheets told for a small screen (drawer.js).
  const c = contents(kind, arg, state.data, { compact: matchMedia(SHEET_MQ).matches });
  dTitle.textContent = c.title;
  dBody.replaceChildren(...c.body);
  linkPages(dBody);
  // A chart is drawn a frame later; the place is set again after it, so a tall chart cannot cut it short.
  if (c.after) requestAnimationFrame(() => { c.after(); if (at && drawer.kind === kind && drawer.arg === arg) dBody.scrollTop = at; });
  drawer.kind = kind;
  drawer.arg = arg;
  drawer.sig = signature(kind, arg, state.data);
  for (const b of dBacks) b.hidden = drawer.stack.length === 0;
  dBody.scrollTop = at;
}

function openDrawer(kind, arg, opener) {
  if (!dlg.open) {
    drawer.stack = [];
    drawer.opener = opener || null;
    drawer.openerKey = opener ? (opener.getAttribute('data-k') || opener.closest('[data-key]')?.getAttribute('data-key') || null) : null;
    fill(kind, arg);
    dlg.showModal();
    visible(dCloses).focus({ preventScroll: true });
    // On a phone the head's Close is hidden, so the dialog's own first focus may have landed (and scrolled) in the body.
    dBody.scrollTop = 0;
    histPush();
  } else {
    drawer.stack.push([drawer.kind, drawer.arg, dBody.scrollTop]);
    fill(kind, arg);
    dTitle.setAttribute('tabindex', '-1');
    dTitle.focus({ preventScroll: true });
    histPush();
  }
}

/** One level back inside the drawer, to the place the reader had reached in it. */
function stepBack() {
  const prev = drawer.stack.pop();
  if (!prev) return;
  fill(prev[0], prev[1], { scrollTo: prev[2] || 0 });
  dTitle.setAttribute('tabindex', '-1');
  dTitle.focus({ preventScroll: true });
}

// ------------------------------------------------------------------ the system back gesture (phones and touch)
// Each level of the sheet is one history entry with the same address, so the phone's back gesture steps back inside
// the sheet and then closes it, instead of leaving the page. A close by any other way takes those entries off again.
function histPush() {
  if (!matchMedia(SHEET_MQ).matches) return;
  history.pushState({ ...(history.state || {}), lbSheet: hist.n + 1 }, '');
  hist.n += 1;
}
function histDrop() {
  if (!hist.n) return;
  const k = hist.n;
  hist.n = 0;
  hist.skip += 1;
  history.go(-k);
}
addEventListener('popstate', () => {
  if (hist.skip) {
    hist.skip -= 1;
    if (!hist.skip && hist.then) { const to = hist.then; hist.then = null; location.assign(to); }
    return;
  }
  if (!hist.n) return;
  hist.n -= 1;
  if (!dlg.open) return;
  if (drawer.stack.length && hist.n > 0) stepBack();
  else { hist.fromPop = true; dlg.close(); }
});

/** On a re-read: redraw what the drawer shows only if its own data changed, keeping the reader's place. */
function refreshDrawer() {
  if (!dlg.open || !drawer.kind) return;
  // Never pull the content from under a reader who is on a link or a button inside it.
  if (dBody.contains(document.activeElement)) return;
  const sig = signature(drawer.kind, drawer.arg, state.data);
  if (sig !== drawer.sig) fill(drawer.kind, drawer.arg, { keepScroll: true });
}

function closeDrawer() {
  if (dlg.open) dlg.close();
}

dlg.addEventListener('close', () => {
  if (hist.fromPop) hist.fromPop = false;
  if (hist.n) histDrop();
  // Back to the field that opened it, or the same field redrawn since.
  let back = drawer.opener && drawer.opener.isConnected ? drawer.opener : null;
  if (!back && drawer.openerKey) back = document.querySelector(`[data-k="${CSS.escape(drawer.openerKey)}"]`) || document.querySelector(`[data-key="${CSS.escape(drawer.openerKey)}"] [data-open], [data-key="${CSS.escape(drawer.openerKey)}"][data-open]`);
  drawer.kind = null;
  if (back) back.focus({ preventScroll: true });
});
// A click on the dim backdrop (outside the panel) closes it.
dlg.addEventListener('click', (e) => { if (e.target === dlg) closeDrawer(); });
for (const b of dCloses) b.addEventListener('click', closeDrawer);
for (const b of dBacks) {
  b.addEventListener('click', () => {
    if (hist.n > 1 && drawer.stack.length) history.back(); // the popstate steps back, so the gesture and the button agree
    else stepBack();
  });
}
// A link to another page from inside the sheet: close the sheet and take its history entries off first, so the
// back gesture on the next page returns to this page as the reader left it, not to a sheet that is gone.
dlg.addEventListener('click', (e) => {
  const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
  if (!a || !hist.n || e.defaultPrevented || a.target || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  hist.then = a.href;
  closeDrawer();
});

// The sheet on a phone also closes by pulling its head down, as phone sheets do.
let pull = null;
dHead.addEventListener('pointerdown', (e) => {
  if (!matchMedia(PHONE_MQ).matches || e.button > 0 || (e.target instanceof Element && e.target.closest('button, a'))) return;
  pull = { id: e.pointerId, y0: e.clientY, t0: e.timeStamp, dy: 0 };
  dHead.setPointerCapture(e.pointerId);
  dlg.style.transition = 'none';
});
dHead.addEventListener('pointermove', (e) => {
  if (!pull || e.pointerId !== pull.id) return;
  pull.dy = Math.max(0, e.clientY - pull.y0);
  dlg.style.transform = pull.dy ? `translateY(${pull.dy}px)` : '';
});
const endPull = (e) => {
  if (!pull || e.pointerId !== pull.id) return;
  const fast = pull.dy > 24 && pull.dy / Math.max(1, e.timeStamp - pull.t0) > 0.6;
  const shut = e.type === 'pointerup' && (pull.dy > 96 || fast);
  pull = null;
  dlg.style.transition = '';
  dlg.style.transform = '';
  if (shut) closeDrawer();
};
dHead.addEventListener('pointerup', endPull);
dHead.addEventListener('pointercancel', endPull);

// iOS shows :active (the tap feedback in live.css) only when the page listens for touches.
document.addEventListener('touchstart', () => {}, { passive: true });

// Every field, row and mark: a button with data-open (and data-arg).
document.addEventListener('click', (e) => {
  const t = e.target instanceof Element ? e.target : null;
  if (!t) return;
  const o = t.closest('[data-open]');
  if (o && (view.contains(o) || dlg.contains(o) || o.closest('.lb-top'))) {
    e.preventDefault();
    let kind = o.getAttribute('data-open');
    let arg = o.getAttribute('data-arg');
    if (kind === 'call' && !arg && state.data && state.data.calls.newest) arg = String(state.data.calls.newest.seq);
    if (state.mode === 'empty' && view.contains(o) && kind !== 'words') kind = 'wait';
    if (state.mode === 'outage' && view.contains(o) && kind !== 'words') kind = 'outage';
    openDrawer(kind, arg, o);
    return;
  }
  if (t.closest('[data-more-list]') && state.data && state.mode === 'view') {
    ui.listAll = true;
    draw();
    // The reader carries on at the first row that was folded away.
    view.querySelectorAll('.lb-list > li')[LIST_FOLD]?.querySelector('button')?.focus({ preventScroll: true });
    return;
  }
  const pick = t.closest('[data-choose-set]');
  if (pick) {
    chooseSet(pick.getAttribute('data-choose-set'));
    document.querySelector('[data-network-switch] input:checked, [data-network-switch] button, [data-network-switch] select')?.focus();
    return;
  }
  if (t.closest('[data-retry]') && state.watch) {
    state.watch.refresh();
    announce.textContent = 'Reading Hedera’s public record again.';
  }
});

// ------------------------------------------------------------------ which set, and its watch

function firstTestSet() {
  const t = SITE.networks && SITE.networks.testnet;
  return t ? t.sets.find((n) => SITE.sets[n] && setHasIds(SITE.sets[n])) : null;
}

/** While the mainnet agent has not started, look once a minute for its ids in a fresh copy of the site's config,
 *  and come alive the moment they are there (no reload needed). */
function lookForStart(name) {
  clearInterval(state.freshTimer);
  state.freshTimer = setInterval(async () => {
    if (document.hidden) return;
    const info = setInfo();
    if (!info || info.name !== name || info.started) { clearInterval(state.freshTimer); return; }
    try {
      const fresh = await import(`../shared/config.js?look=${Date.now()}`);
      const set = fresh.SITE && fresh.SITE.sets && fresh.SITE.sets[name];
      if (set && setHasIds(set)) {
        clearInterval(state.freshTimer);
        Object.assign(SITE.sets[name], set, { topics: { ...set.topics } });
        chooseSet(name, { store: false });
      }
    } catch {
      // the next look tries again
    }
  }, 60000);
}

function start() {
  const gen = ++state.gen;
  if (state.watch) state.watch.stop();
  state.watch = null;
  state.data = null;
  state.fresh.clear();
  ui.listAll = false;
  closeDrawer();
  clearInterval(state.freshTimer);
  const info = setInfo(currentSet());
  if (!info) return;

  if (!info.started) {
    state.mode = 'empty';
    view.setAttribute('aria-busy', 'false');
    paint(renderNotStarted(firstTestSet()));
    lookForStart(info.name);
    return;
  }

  state.mode = 'loading';
  view.setAttribute('aria-busy', 'true');
  paint(renderLoading());
  state.watch = watchAgent(info.name, (d, inf) => {
    if (gen !== state.gen) return; // a late answer for a set the reader has left
    try {
      show(d, inf);
    } catch (err) {
      console.error('The Live page could not draw what it read:', err);
    }
  }, { everyMs: EVERY_MS });
}

// For the page's own checks: the phase read so far, and a way to read again now.
window.stakeoutLive = {
  get phase() { return state.mode === 'view' && state.data ? state.data.phase : state.mode; },
  get mode() { return state.mode; },
  refresh() { if (state.watch) state.watch.refresh(); },
};

mountNetworkSwitch(document.querySelector('[data-network-switch]'));
document.addEventListener('stakeout:set', start);
start();
