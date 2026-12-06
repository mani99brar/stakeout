// The Shop page: the shelf of calls, what is in stock, the agent kit and why trust it, and one panel per call.
// It follows the shared network switch: Mainnet shows the mainnet shop, Testnet the test shop. On load it asks the
// chosen shop for its own list (GET /, free and not limited) and nothing else; every other call to a shop is made
// only when the visitor asks for it, one request per click.
import { SITE } from '../../shared/config.js';
import { currentSet, setInfo, mountNetworkSwitch } from '../../shared/sets.js';
import { idLink } from '../../shared/ids.js';
import { linkPages } from '../../shared/shell.js';
import { FREE } from './samples.js';
import { ask } from './net.js';
import { makePanel } from './panel.js';
import { PRODUCTS, panelFor, priceOf, dayTime, h } from './products.js';

const shelf = document.querySelector('[data-shelf]');
const panel = makePanel(document.querySelector('[data-panel]'));

/** 'mainnet' or 'testnet', from the shared switch's choice. */
const netNow = () => (setInfo() && setInfo().network === 'testnet' ? 'testnet' : 'mainnet');
const SHOP_WORDS = { mainnet: 'the mainnet shop', testnet: 'the test shop' };

// Each shop's list, once read: { live: true, body, readAt } or { live: false, body, at, why } (the saved copy).
const lists = { mainnet: null, testnet: null };
const asking = { mainnet: null, testnet: null };

function listEntry(net) {
  return lists[net] || { live: false, body: FREE[net].list.body, at: FREE[net].list.at, why: '', pending: true };
}

/** Reads a shop's list (one GET /). Shared by the price tags, In stock now and the list's own panel. */
function readList(net) {
  if (asking[net]) return asking[net];
  asking[net] = ask(net, '/').then((a) => {
    asking[net] = null;
    if (a.kind === 'answer' && a.status === 200 && a.json && Array.isArray(a.json.venues) && a.json.price) {
      lists[net] = { live: true, body: a.json, readAt: a.at };
    } else {
      const why = a.kind === 'answer' ? `The shop answered ${a.status} instead of its list.` : a.kind === 'slow'
        ? 'The shop did not answer within 10 seconds.' : a.kind === 'busy' ? 'The shop is busy just now.' : 'The shop could not be reached just now.';
      lists[net] = { live: false, body: FREE[net].list.body, at: FREE[net].list.at, why };
    }
    if (net === netNow()) drawStock();
    if (net === netNow()) drawPrices();
    return lists[net];
  });
  return asking[net];
}

// ------------------------------------------------------------------ the shelf

const ARROW = '<svg class="sp-card__arrow" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M2.5 8h10M8.5 3.5 13 8l-4.5 4.5"/></svg>';

function drawShelf() {
  shelf.replaceChildren(...PRODUCTS.map((pr) => {
    const go = pr.kind === 'free' ? 'Try it here' : pr.kind === 'none' ? 'See why' : 'Details';
    const button = h('button', { type: 'button', class: `sp-card sp-card--${pr.kind}`, 'data-product': pr.id, 'aria-haspopup': 'dialog' },
      h('span', { class: 'sp-card__name' }, pr.name),
      h('span', { class: 'sp-card__line' }, pr.line),
      h('span', { class: 'sp-card__req' }, `${pr.method} ${pr.path}`),
      h('span', { class: 'sp-card__foot' },
        h('span', { class: 'sp-card__price' }, h('span', { class: 'sp-card__big', 'data-price': '' }), h('span', { class: 'sp-card__per', 'data-per': '' })),
        h('span', { class: 'sp-card__go' }, go)));
    button.querySelector('.sp-card__go').insertAdjacentHTML('beforeend', ARROW);
    button.addEventListener('click', () => openProduct(pr.id, button));
    return h('li', null, button);
  }));
}

/** Price tags, the offer line and the line beside the switch, for the chosen shop. Text changes in place. */
function drawPrices() {
  const net = netNow();
  const pr = priceOf(net, listEntry(net).body);
  for (const card of shelf.querySelectorAll('[data-product]')) {
    const kind = PRODUCTS.find((x) => x.id === card.dataset.product).kind;
    const big = card.querySelector('[data-price]');
    const per = card.querySelector('[data-per]');
    big.textContent = kind === 'paid' ? pr.big : kind === 'free' ? 'Free' : 'Not on sale yet';
    per.textContent = kind === 'paid' ? ' a call' : '';
  }
  const offer = document.querySelector('[data-offer]');
  if (offer) offer.textContent = net === 'mainnet'
    ? `${pr.big} a call, paid over x402, with no account`
    : `on the test shop, ${pr.big} a call, paid over x402, with no account`;
  const line = document.querySelector('[data-net-line]');
  if (line) line.textContent = net === 'mainnet' ? 'The mainnet shop: real USDC.' : 'The test shop: test HBAR, staged answers.';
}

// ------------------------------------------------------------------ in stock now, and why trust it

const KIND_WORDS = {
  'saucerswap-v2-pool': 'A SaucerSwap V2 pool',
  'token-holding': 'A token the agent would hold',
  lending: 'A lending market',
};

function drawStock() {
  const net = netNow();
  const box = document.querySelector('[data-stock]');
  const note = document.querySelector('[data-stock-note]');
  const intro = document.querySelector('[data-stock-intro]');
  intro.textContent = `The venues ${SHOP_WORDS[net]} sells reads and checks for right now. Standing alarms come with the paid read.`;
  const entry = lists[net];
  if (!entry) {
    box.setAttribute('aria-busy', 'true');
    box.replaceChildren(h('li', { class: 'sp-stock__wait' }, `Asking ${SHOP_WORDS[net]} for its list…`));
    note.textContent = '';
    return;
  }
  box.removeAttribute('aria-busy');
  const venues = Array.isArray(entry.body.venues) ? entry.body.venues : [];
  box.replaceChildren(...(venues.length ? venues.map((v) => {
    const id = String(v.id || '');
    const tail = id.split(':').pop();
    const kind = KIND_WORDS[v.kind] || 'A venue';
    const link = /^0\.0\.\d+$/.test(tail) ? idLink(net, v.kind === 'token-holding' ? 'token' : 'contract', tail) : null;
    const buy = h('button', { type: 'button', class: 'sp-stock__buy', 'data-stock-venue': id, 'aria-haspopup': 'dialog' },
      `Its risk read, ${priceOf(net, entry.body).big}`);
    buy.addEventListener('click', () => openProduct('read', buy, { venue: id, venueName: v.name || id }));
    return h('li', { class: 'sp-stock__row' },
      h('span', { class: 'sp-stock__name' }, v.name || id),
      h('span', { class: 'sp-stock__kind' }, kind, link ? [' · ', link] : null),
      buy);
  }) : [h('li', { class: 'sp-stock__wait' }, 'The list names no venue right now.')]));
  note.textContent = entry.live
    ? `Read live from ${SHOP_WORDS[net]}’s list at ${String(entry.readAt.getUTCHours()).padStart(2, '0')}:${String(entry.readAt.getUTCMinutes()).padStart(2, '0')} UTC.`
    : `${entry.why} This is the saved copy of ${dayTime(entry.at)}.`;
}

function drawTrust() {
  const net = netNow();
  const body = listEntry(net).body;
  const li = document.querySelector('[data-trust-paid]');
  if (li) li.replaceChildren('Every payment goes straight to the agent’s public account, ', idLink(net, 'account', body.payTo || setInfo().agent), '.');
  const log = document.querySelector('[data-log-link]');
  const set = SITE.sets[currentSet()];
  if (log && set && set.topics && set.topics.calls) log.replaceChildren(idLink(net, 'topic', set.topics.calls, 'The public log'));
}

// ------------------------------------------------------------------ the panel

function openProduct(id, opener, extra = {}) {
  const pr = PRODUCTS.find((x) => x.id === id);
  const net = netNow();
  panel.open({
    heading: pr.name,
    opener,
    fill: (body, gen) => {
      const ctx = {
        net,
        gen,
        list: listEntry(net).body,
        listEntry: listEntry(net),
        current: (g) => panel.current(g),
        reloadList: async () => { lists[net] = null; const e = await readList(net); return e; },
        ...extra,
      };
      body.append(...panelFor(id, ctx));
      linkPages(body);
    },
  });
}

// ------------------------------------------------------------------ start

function drawAll() {
  drawPrices();
  drawStock();
  drawTrust();
}

drawShelf();
const openList = document.querySelector('[data-open-list]');
if (openList) openList.addEventListener('click', () => openProduct('list', openList));
mountNetworkSwitch(document.querySelector('[data-network-switch]'));
drawAll();
readList(netNow());
document.addEventListener('stakeout:set', () => {
  drawAll();
  if (!lists[netNow()]) readList(netNow());
});
