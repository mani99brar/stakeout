// The Agent page as a control room: reads the agent's public record while it is open and draws the console and the
// bays from it, a part at a time as the record arrives (a quick read, then the rest). Nothing waits for the record
// to paint: each part shows a skeleton until its data is read, and "Could not be read" if its read failed.
import { watchAgent } from '../shared/data/index.js';
import { currentSet, setInfo, mountNetworkSwitch } from '../shared/sets.js';
import { linkPages } from '../shared/shell.js';
import { mountPet } from './pet.js';
import { drawConsole, resizeConsole } from './console.js';
import * as B from './bays.js';
import { history, trials, next, TAPE } from './tape.js';
import { stopTrial } from './sheets.js';
import { setupDrawer, drawerSource, refreshDrawer, closeDrawer } from './drawer.js';
import { shortAgo } from './util.js';

const root = document.documentElement;
const $ = (s) => document.querySelector(s);
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const cur = { d: null, mode: 'loading', name: null };
let watch = null;
let pet = null;
let generation = 0;

// ------------------------------------------------------------------ keeping the reader's place

const STORE = 'stakeout-agent-place';
const navType = (() => { try { return (performance.getEntriesByType('navigation')[0] || {}).type || ''; } catch { return ''; } })();
const saved = (() => {
  if (navType !== 'reload' && navType !== 'back_forward') return null;
  try { const s = JSON.parse(sessionStorage.getItem(STORE) || 'null'); return s && typeof s.id === 'string' ? s : null; } catch { return null; }
})();
let userMoved = false;
const barBottom = () => { const b = $('[data-site-bar]'); return b ? Math.max(0, b.getBoundingClientRect().bottom) : 0; };
function scrollNow(dy) {
  const s = root.style;
  const prev = s.scrollBehavior;
  s.scrollBehavior = 'auto';
  window.scrollBy(0, dy);
  s.scrollBehavior = prev;
}
/** The part at the top of what the reader sees, and how far under the bar it sits. */
function placeNow() {
  const top = barBottom();
  let best = null;
  for (const el of document.querySelectorAll('main [data-place]')) {
    const r = el.getBoundingClientRect();
    if (!r.height) continue;
    if (r.top <= top + 24 && (!best || r.top > best.top)) best = { id: el.getAttribute('data-place'), top: r.top };
  }
  return best ? { id: best.id, offset: Math.round(best.top - top), y: Math.round(scrollY) } : { id: 'top', offset: 0, y: Math.round(scrollY) };
}
function savePlace() { try { sessionStorage.setItem(STORE, JSON.stringify(placeNow())); } catch { /* storage blocked */ } }
/** After a reload or Back: put the part that was at the top back at the top as the record fills in above it. */
function restorePlace() {
  if (!saved || userMoved) return;
  const el = document.querySelector(`main [data-place="${CSS.escape(saved.id)}"]`);
  if (!el || !el.getClientRects().length) return;
  const dy = el.getBoundingClientRect().top - barBottom() - (saved.offset || 0);
  if (Math.abs(dy) >= 1) scrollNow(dy);
}

/** A reader who arrives on a link to a part of this page (#stop, from Live) stays at that part while the record
 *  arrives above it. It lets go once the record is whole, after 20 seconds, or when the reader scrolls, taps or types. */
let arrival = !saved && navType !== 'reload' && navType !== 'back_forward' && location.hash.length > 1
  ? { id: decodeURIComponent(location.hash.slice(1)), until: performance.now() + 20000 } : null;
function keepArrival(done) {
  if (!arrival) return;
  if (performance.now() > arrival.until) { arrival = null; return; }
  const el = document.getElementById(arrival.id);
  if (el && el.getClientRects().length) {
    const dy = el.getBoundingClientRect().top - barBottom();
    if (Math.abs(dy) >= 1) scrollNow(dy);
  }
  if (done) arrival = null;
}
for (const t of ['touchstart', 'wheel', 'keydown', 'pointerdown']) {
  addEventListener(t, () => { arrival = null; userMoved = true; hold = null; }, { passive: true, capture: true });
}

/** A tap on Mainnet or Testnet redraws the page above the lower switch: keep that switch under the finger. */
let hold = null;
function setupSwitchHold() {
  const step = () => {
    if (!hold) return;
    if (performance.now() > hold.until || !hold.el.isConnected) { hold = null; return; }
    const dy = hold.el.getBoundingClientRect().top - hold.top;
    if (Math.abs(dy) >= 1) scrollNow(dy);
    requestAnimationFrame(step);
  };
  document.addEventListener('change', (ev) => {
    const sw = ev.target && ev.target.closest && ev.target.closest('[data-network-switch]');
    if (!sw) return;
    hold = { el: sw, top: sw.getBoundingClientRect().top, until: performance.now() + 20000 };
    requestAnimationFrame(step);
  }, true);
}
const settleHold = () => { if (hold) hold.until = Math.min(hold.until, performance.now() + 800); };

// ------------------------------------------------------------------ drawing

/** Put new HTML in a slot only when it changed; a field that had the focus gets it back. */
function setSlot(name, html) {
  const el = $(`[data-slot="${name}"]`);
  if (!el || el.innerHTML === html) return false;
  const a = document.activeElement;
  const k = a && el.contains(a) ? a.getAttribute('data-k') : null;
  el.innerHTML = html;
  if (k) { const again = el.querySelector(`[data-k="${CSS.escape(k)}"]`); if (again) again.focus({ preventScroll: true }); }
  return true;
}

/** Slide the call stamps that moved to their new place, so a new call is seen arriving at the end of the strip. */
function flipStamps(before) {
  if (reduced.matches || !before.size) return;
  for (const b of document.querySelectorAll('.cr-stamp')) {
    const was = before.get(b.getAttribute('data-k'));
    if (!was) continue;
    const r = b.getBoundingClientRect();
    const dx = was.left - r.left;
    const dy = was.top - r.top;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
    b.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }], { duration: 300, easing: 'cubic-bezier(0.77, 0, 0.175, 1)' });
  }
}

function loadingShape(info) {
  const L = { state: 'loading' };
  return {
    set: { name: info.name, network: info.network, networkLabel: info.network === 'mainnet' ? 'Hedera mainnet' : 'Hedera testnet', ended: false, label: info.label },
    who: L, now: L, pools: L, leash: L, calls: L, books: L, governance: L, timeline: L,
  };
}

function isOutage(d) {
  if (d.error) return true;
  return ['now', 'calls', 'books', 'governance', 'timeline'].every((k) => d[k] && d[k].state === 'not-read');
}

function drawBays(D, fresh) {
  const before = new Map([...document.querySelectorAll('.cr-stamp')].map((b) => [b.getAttribute('data-k'), b.getBoundingClientRect()]));
  setSlot('who', B.who(D));
  setSlot('money', B.money(D));
  setSlot('ladder', B.ladder(D));
  setSlot('never', B.never(D));
  setSlot('leave', B.leave(D));
  setSlot('stop', B.stop(D, stopTrial()));
  setSlot('court', B.court(D));
  setSlot('heir', B.heir(D));
  if (setSlot('history', history(D, fresh)) && fresh.size) {
    flipStamps(before);
    setTimeout(() => { for (const x of document.querySelectorAll('.cr-trow.is-new, .cr-stamps .is-new')) x.classList.remove('is-new'); }, 8000);
  }
}

function drawWaiting() {
  const field = (k, label) => `<button type="button" class="cr-f" data-open="${k}" data-k="wait-${k}"><span class="cr-f__label">${label}</span><span class="cr-f__value">Not started</span></button>`;
  for (const [slot, k, label] of [['who', 'who', 'Its account and logs'], ['money', 'placed', 'Its leash'], ['ladder', 'ladder', 'Its tier'], ['never', 'never', 'What it never does'], ['leave', 'rules', 'Rules it checks first'], ['stop', 'switch', 'The exit-only switch'], ['court', 'seat', 'The court’s account'], ['heir', 'heir', 'A draft new version'], ['history', 'tapekey', 'Its record']]) {
    setSlot(slot, `<div class="cr-fields">${field(k, label)}</div>`);
  }
}

function render(d, change) {
  const consoleEl = $('.cr-console');
  const info = setInfo(cur.name);
  if (d) {
    cur.d = d;
    cur.mode = isOutage(d) ? 'outage' : 'ok';
  }
  const D = cur.d || loadingShape(info);
  drawConsole(consoleEl, D, cur.mode);
  const fresh = new Set((change && !change.first && change.added && change.added.timeline) || []);
  drawBays(D, fresh);
  if (fresh.size && pet) pet.react();

  // The record could not be read, or a part of it: offer to read it again.
  const retry = $('[data-retry]');
  const anyBad = cur.d && ['who', 'now', 'pools', 'leash', 'calls', 'books', 'governance', 'timeline'].some((k) => cur.d[k] && cur.d[k].state === 'not-read');
  if (retry) retry.hidden = !(cur.mode === 'outage' || anyBad);
  const health = $('[data-health]');
  if (health) {
    const bad = cur.d && cur.d.health && cur.d.health.state !== 'ok' && cur.d.health.failureSentence;
    health.hidden = !bad;
    health.textContent = bad || '';
  }

  const phase = cur.d ? (cur.mode === 'outage' ? 'full' : cur.d.phase || 'first') : 'none';
  root.setAttribute('data-read', phase);
  root.setAttribute('data-mode', cur.mode);
  refreshDrawer();
  restorePlace();
  requestAnimationFrame(() => { keepArrival(false); if (phase === 'full') setTimeout(() => keepArrival(true), 400); });
  if (phase === 'full') settleHold();
}

function show() {
  const name = currentSet();
  const mine = ++generation;
  cur.name = name;
  cur.d = null;
  cur.mode = 'loading';
  if (watch) { watch.stop(); watch = null; }
  const info = setInfo(name);
  root.setAttribute('data-read', 'none');
  if (!info || !info.started) {
    cur.mode = 'waiting';
    root.setAttribute('data-mode', 'waiting');
    drawConsole($('.cr-console'), null, 'waiting');
    drawWaiting();
    root.setAttribute('data-read', 'full');
    restorePlace();
    settleHold();
    return;
  }
  render(null, null);
  watch = watchAgent(name, (data, change) => {
    // A read started for an earlier choice can still answer after it was stopped: drop it.
    if (mine !== generation || data.setName !== currentSet()) return;
    render(data, change);
  }, { everyMs: 45000 });
}

function retry() {
  if (watch && typeof watch.refresh === 'function') watch.refresh();
  else show();
}

// ------------------------------------------------------------------ start

function start() {
  pet = mountPet($('[data-face]'));
  setSlot('trials', trials());
  const nx = $('[data-slot="next"]');
  if (nx) { nx.innerHTML = next(); linkPages(nx); }
  for (const el of document.querySelectorAll('[data-network-switch]')) mountNetworkSwitch(el);
  drawerSource(() => ({ d: cur.d, mode: cur.mode }));
  setupDrawer({
    onJump(id) {
      const el = document.getElementById(id);
      if (!el) return;
      if (location.hash === `#${id}`) el.scrollIntoView({ block: 'start' });
      else location.hash = id;
      const head = el.querySelector('h2, h3') || el;
      if (!head.hasAttribute('tabindex')) head.setAttribute('tabindex', '-1');
      head.focus({ preventScroll: true });
    },
  });
  setupSwitchHold();
  document.addEventListener('click', (ev) => { if (ev.target.closest('[data-retry]')) { closeDrawer(); retry(); } });
  // The tape's fold: open or close the earlier lines in place; a redraw keeps the reader's choice.
  document.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-tape-more]');
    if (!b) return;
    TAPE.open = !TAPE.open;
    const tape = document.getElementById('cr-tape');
    if (tape) tape.classList.toggle('is-open', TAPE.open);
    b.setAttribute('aria-expanded', TAPE.open ? 'true' : 'false');
    const n = tape ? tape.querySelectorAll('.cr-trow[data-early]').length : 0;
    b.firstChild.textContent = TAPE.open ? 'Fold the earlier lines ' : `Show the ${n} earlier ${n === 1 ? 'line' : 'lines'} `;
  });
  document.addEventListener('stakeout:set', () => { closeDrawer(); show(); });

  // The ages ("12 min ago") move on with the clock; the heartbeat's window too, once a minute.
  setInterval(() => { for (const el of document.querySelectorAll('[data-ago]')) el.textContent = shortAgo(el.getAttribute('data-ago')); }, 15000);
  setInterval(() => { if (cur.mode === 'ok' || cur.mode === 'outage') drawConsole($('.cr-console'), cur.d, cur.mode); }, 60000);
  setInterval(() => { if (cur.d && cur.mode !== 'waiting') B.tickHeir(cur.d); }, 30000);

  // The drawn gauges follow the width of their instruments.
  let w = 0;
  let raf = 0;
  const ro = new ResizeObserver((entries) => {
    const nw = Math.round(entries[0].contentRect.width);
    if (nw === w) return;
    w = nw;
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => resizeConsole($('.cr-console'), cur.mode === 'waiting' ? null : cur.d || loadingShape(setInfo(cur.name)), cur.mode));
  });
  const inst = $('.cr-inst');
  if (inst) ro.observe(inst);

  addEventListener('pagehide', savePlace);
  let t = 0;
  addEventListener('scroll', () => { clearTimeout(t); t = setTimeout(savePlace, 250); }, { passive: true });
  show();
  for (const ms of [300, 1200]) setTimeout(() => keepArrival(false), ms);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
else start();

