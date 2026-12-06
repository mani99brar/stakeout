// Which data the reader is looking at: the chosen set, one plain sentence that says so, and the Mainnet / Testnet
// switch. The sets themselves (ids, labels, dates) are in config.js.
//
//   currentSet()              the set name in use: ?set= in the address, else the reader's stored choice, else
//                             SITE.defaultSet (mainnet once its ids are filled in, the newest staged test until then).
//                             A stored test run counts as Testnet: the newest run, never an older one.
//   chooseSet(name)           makes it the choice, keeps it for every page, fires document event "stakeout:set"
//   noticeText(name?)         the one sentence: test run and its date, or mainnet not started, or live on mainnet
//   fillNotices(scope?)       fills every <p data-data-notice></p>; shell.js does it on load and on every change
//   mountNetworkSwitch(el)    puts the switch in el: a small two-part pill, Mainnet | Testnet, like a wallet's
//                             chain switch. Testnet always means the newest test run.
import { SITE, setHasIds } from './config.js';

const KEY = 'stakeout-set';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const known = (name) => typeof name === 'string' && Object.prototype.hasOwnProperty.call(SITE.sets, name);
/** The test runs in config order (newest first); the first one is what Testnet means. */
const testSets = () => ((SITE.networks.testnet && SITE.networks.testnet.sets) || []).filter(known);

/** '2026-12-05' -> '5 Dec 2026' ('' for no date). */
export function plainDate(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : '';
}

/** The set in use: ?set=<name> (shown, not stored), else the stored choice, else SITE.defaultSet. The stored choice
 *  is a network: a stored test run (an older one included, kept from the days of the run chooser) reads as Testnet,
 *  which is the newest run. Only ?set= shows an older run. */
export function currentSet() {
  let q = null;
  try { q = new URLSearchParams(location.search).get('set'); } catch { /* no address */ }
  if (known(q)) return q;
  let s = null;
  try { s = localStorage.getItem(KEY); } catch { /* storage blocked */ }
  if (known(s)) return SITE.sets[s].network === 'testnet' ? (testSets()[0] || s) : s;
  return SITE.defaultSet;
}

/** { name, network, label, runLabel, date, kind, ...ids, started } for a set name (the current one by default). */
export function setInfo(name = currentSet()) {
  const set = SITE.sets[name];
  return set ? { name, ...set, started: setHasIds(set) } : null;
}

/** Makes `name` the reader's choice on every page, updates a ?set= already in the address, and fires
 *  "stakeout:set" on document with detail { set, network }. Returns the name, or null for an unknown one. */
export function chooseSet(name, { store = true } = {}) {
  if (!known(name)) return null;
  if (store) { try { localStorage.setItem(KEY, name); } catch { /* the choice holds for this page */ } }
  try {
    const u = new URL(location.href);
    if (u.searchParams.has('set')) { u.searchParams.set('set', name); history.replaceState(history.state, '', u); }
  } catch { /* no address to update */ }
  document.dispatchEvent(new CustomEvent('stakeout:set', { detail: { set: name, network: SITE.sets[name].network } }));
  return name;
}

/** The one sentence that says what data the reader is looking at. */
export function noticeText(name = currentSet()) {
  const set = SITE.sets[name];
  if (!set) return '';
  if (set.network === 'mainnet') return setHasIds(set) ? 'Live on Hedera mainnet.' : 'The mainnet agent has not started yet.';
  const day = plainDate(set.date);
  return `You are looking at a test run on Hedera testnet${day ? ` from ${day}` : ''}, with test money.`;
}

/** Fills every <p data-data-notice> in scope with noticeText(). data-data-notice="<set name>" pins one set. */
export function fillNotices(scope = document) {
  for (const p of scope.querySelectorAll('[data-data-notice]')) {
    const pinned = p.getAttribute('data-data-notice');
    p.classList.add('so-notice');
    p.textContent = noticeText(known(pinned) ? pinned : currentSet());
  }
}

/** The set a network stands for: the newest run for Testnet, the network's first known set otherwise. */
function setFor(network) {
  if (network === 'testnet') return testSets()[0] || null;
  const net = SITE.networks[network];
  return (net && net.sets.find(known)) || null;
}

/** The dot of a chosen part: 'test' (Testnet), 'live' (Mainnet with its ids) or 'idle' (Mainnet not started). */
function dotOf(network) {
  if (network === 'testnet') return 'test';
  const name = setFor(network);
  return name && setHasIds(SITE.sets[name]) ? 'live' : 'idle';
}

let mounted = 0;
const mounts = new WeakMap(); // el -> the AbortController of its document listener, so a second mount replaces the first
/**
 * mountNetworkSwitch(el) fills el with the switch and returns el: a small two-part pill, Mainnet | Testnet, like a
 * wallet's chain switch (44px tall, about 200px wide, never full width). The part in use is tinted and its dot is
 * filled: amber for Testnet, green for Mainnet once it runs, grey before it starts. Native radio buttons: Tab
 * reaches the pill, arrow keys or a click or tap change it. Testnet always means the newest test run (an older run
 * shows only through ?set= in the address). A change calls chooseSet(), so the notice and every other switch on the
 * page follow, and the page re-reads its data on "stakeout:set".
 */
export function mountNetworkSwitch(el) {
  if (!el) return el;
  if (mounts.has(el)) mounts.get(el).abort();
  const off = new AbortController();
  mounts.set(el, off);
  const n = ++mounted;
  const nets = Object.keys(SITE.networks).filter((k) => setFor(k));

  el.classList.add('so-switch');
  el.innerHTML = '';
  const group = document.createElement('fieldset');
  group.className = 'so-switch__row';
  group.innerHTML = '<legend class="so-switch__q">Show the agent on</legend>';
  const seg = document.createElement('div');
  seg.className = 'so-switch__seg';
  for (const k of nets) {
    const id = `so-net-${n}-${k}`;
    const label = document.createElement('label');
    label.className = 'so-switch__opt';
    label.setAttribute('for', id);
    label.innerHTML = `<input type="radio" id="${id}" name="so-net-${n}" value="${k}"><span class="so-switch__part"><span class="so-switch__dot" aria-hidden="true"></span><span class="so-switch__word"></span></span>`;
    label.querySelector('.so-switch__word').textContent = SITE.networks[k].label;
    seg.append(label);
  }
  group.append(seg);
  el.append(group);

  const show = () => {
    const set = SITE.sets[currentSet()];
    const network = set ? set.network : null;
    el.dataset.network = network || '';
    for (const i of seg.querySelectorAll('input')) {
      i.checked = i.value === network;
      i.parentElement.querySelector('.so-switch__dot').dataset.dot = dotOf(i.value);
    }
  };
  seg.addEventListener('change', (e) => {
    const pick = setFor(e.target.value);
    if (pick) chooseSet(pick);
  });
  document.addEventListener('stakeout:set', show, { signal: off.signal });
  show();
  return el;
}
