// The six calls on the shelf, and what each one's panel holds, in this order: what it answers, its price, the exact
// request, a real answer (live for the free ones, saved for the paid ones, labelled with its shop and date), how to
// read it, how to buy it, and what a turned-away request looks like. Built as DOM; text from a shop is set as text.
import { idLink } from '../../shared/ids.js';
import { FREE, PAID } from './samples.js';
import { SHOPS, ask, termsOf, cleanTerms, money, WAIT_MS, XRAY_WAIT_MS, HEDERA_ID } from './net.js';

export const PRODUCTS = [
  { id: 'read', kind: 'paid', name: 'A venue’s risk read', method: 'GET', path: '/read/:venueId',
    line: 'The grade, four scores, the evidence and any standing alarm for one pool or token.' },
  { id: 'check', kind: 'paid', name: 'A check before you deposit', method: 'POST', path: '/check',
    line: 'Yes or no to putting a sum into one venue now, with every reason.' },
  { id: 'scan', kind: 'paid', name: 'A token’s key scan', method: 'GET', path: '/scan/token/:tokenId',
    line: 'Who can freeze, wipe, mint or pause a Hedera token, and what changed in 7 days.' },
  { id: 'xray', kind: 'free', name: 'An account’s X-ray', method: 'GET', path: '/xray/:accountId',
    line: 'Any account’s SaucerSwap positions, and who controls the tokens in them.' },
  { id: 'list', kind: 'free', name: 'The shop’s own list', method: 'GET', path: '/',
    line: 'Every call, the price, the account that is paid, and the venues in stock.' },
  { id: 'external', kind: 'none', name: 'Reads on other chains', method: 'GET', path: '/read/external/:protocol',
    line: 'Grades for a protocol outside Hedera, once the agent grades one.' },
];

const KIT = 'https://stakeout-rho.vercel.app/skill/stakeout-shop/';
const NET_WORDS = { mainnet: 'Hedera mainnet', testnet: 'Hedera testnet' };

// ------------------------------------------------------------------ building blocks

export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) {
    if (k === null || k === undefined || k === false || k === '') continue;
    el.append(k instanceof Node ? k : String(k));
  }
  return el;
}
const isAttrs = (a) => a && typeof a === 'object' && !(a instanceof Node) && !Array.isArray(a);
const p = (a, ...k) => (isAttrs(a) ? h('p', a, ...k) : h('p', null, a, ...k));
const code = (t) => h('code', null, t);
const sec = (title, ...kids) => h('section', { class: 'sp-sec' }, h('h3', null, title), ...kids);

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const two = (n) => String(n).padStart(2, '0');
/** '2026-12-06T07:18:03Z' -> '6 Dec 2026 at 07:18 UTC' */
export function dayTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} at ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
}
/** A Date -> '14:02 UTC' */
export const clock = (d) => `${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;

/** The price of one paid call on a shop, from its list: { big: '0.02 USDC', amount, decimals, token, asset }. */
export function priceOf(net, list) {
  const pr = (list && list.price) || FREE[net].list.body.price;
  const value = money(pr.amount, pr.decimals) || pr.display || '';
  return { big: `${value} ${net === 'testnet' ? 'test ' : ''}${pr.token || ''}`.trim(), amount: pr.amount, decimals: pr.decimals, token: pr.token, asset: pr.asset };
}

/** A code block with a Copy button. */
function codeBlock(text, label) {
  const pre = h('pre', { class: 'sp-code', tabindex: '0', 'aria-label': label }, text);
  const word = h('span', null, 'Copy');
  const status = h('span', { class: 'sp-sr', role: 'status' });
  let timer = 0;
  const button = h('button', {
    type: 'button', class: 'sp-copy', 'aria-label': `Copy: ${label}`,
    onclick: async () => {
      let ok = false;
      try { await navigator.clipboard.writeText(text); ok = true; } catch {
        const range = document.createRange();
        range.selectNodeContents(pre);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      word.textContent = ok ? 'Copied' : 'Selected';
      status.textContent = ok ? 'Copied to the clipboard.' : 'Selected: copy it with your keyboard.';
      clearTimeout(timer);
      timer = setTimeout(() => { word.textContent = 'Copy'; status.textContent = ''; }, 2000);
    },
  }, word);
  return h('div', { class: 'sp-codewrap' }, pre, button, status);
}

// ------------------------------------------------------------------ JSON, shortened for reading

const ONE_LINE = 64;
/** Pretty JSON. With `cut`, arrays show their first `cut.items` entries and a count of the rest, and long strings
 *  end in an ellipsis; small objects and lists of plain values sit on one line. */
export function pretty(v, cut = null, ind = '') {
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    if (v.every((x) => x === null || typeof x !== 'object')) {
      const flat = `[${v.map((x) => pretty(x, cut)).join(', ')}]`;
      if (flat.length <= ONE_LINE) return flat;
    }
    const n = cut ? Math.min(v.length, cut.items) : v.length;
    const inner = `${ind}  `;
    const parts = v.slice(0, n).map((x) => inner + pretty(x, cut, inner));
    if (n < v.length) parts.push(`${inner}… ${v.length - n} more`);
    return `[\n${parts.join(',\n')}\n${ind}]`;
  }
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (!keys.length) return '{}';
    if (keys.every((k) => v[k] === null || typeof v[k] !== 'object')) {
      const flat = `{ ${keys.map((k) => `${JSON.stringify(k)}: ${pretty(v[k], cut)}`).join(', ')} }`;
      if (flat.length + ind.length <= ONE_LINE) return flat;
    }
    const inner = `${ind}  `;
    return `{\n${keys.map((k) => `${inner}${JSON.stringify(k)}: ${pretty(v[k], cut, inner)}`).join(',\n')}\n${ind}}`;
  }
  if (typeof v === 'string' && cut && v.length > cut.chars) {
    const head = v.slice(0, cut.chars);
    const at = head.lastIndexOf(' ');
    return JSON.stringify(`${at > cut.chars * 0.6 ? head.slice(0, at) : head}…`);
  }
  return JSON.stringify(v);
}
const CUT = { items: 2, chars: 120 };

/** The answer, shortened, and the whole of it behind an expand (drawn when opened). */
function answerBlock(obj, label) {
  const short = pretty(obj, CUT);
  const whole = pretty(obj);
  const parts = [h('pre', { class: 'sp-code sp-code--json', tabindex: '0', 'aria-label': `${label}, shortened` }, short)];
  if (whole !== short) {
    const body = h('div', { class: 'sp-more-body' });
    const d = h('details', { class: 'sp-details' }, h('summary', null, 'Show the whole answer'), body);
    d.addEventListener('toggle', () => {
      if (d.open && !body.firstChild) body.append(h('pre', { class: 'sp-code sp-code--json', tabindex: '0', 'aria-label': `${label}, whole` }, whole));
    });
    parts.push(d);
  }
  return h('div', { class: 'sp-answer' }, parts);
}

/** A plain list of the few fields that matter: field name in data type, its meaning after it. */
const fields = (rows) => h('dl', { class: 'sp-fields' }, rows.map(([k, v]) => h('div', null, h('dt', null, code(k)), h('dd', null, v))));

// ------------------------------------------------------------------ the parts every panel shares

function venueFor(list, net) {
  const venues = (list && Array.isArray(list.venues) ? list.venues : FREE[net].list.body.venues) || [];
  return (venues.find((v) => /^hedera:saucerswap-v2:/.test(v.id)) || venues[0] || {}).id || 'hedera:saucerswap-v2:0.0.3964804';
}
const scanToken = (net) => (net === 'mainnet' ? '0.0.456858' : '0.0.11739876');

function payToOf(ctx) {
  return (ctx.list && ctx.list.payTo) || FREE[ctx.net].list.body.payTo;
}

/** The price of a paid call, and a button that asks the shop for its live terms. */
function paidPrice(ctx, req) {
  const pr = priceOf(ctx.net, ctx.list);
  const out = h('div', { class: 'sp-live', 'aria-live': 'polite' });
  const button = h('button', { type: 'button', class: 'sp-btn', 'data-live-price': '' }, 'See the live price');
  button.addEventListener('click', () => livePrice(ctx, button, out, req));
  return h('div', { class: 'sp-price' },
    h('p', { class: 'sp-price__big' }, pr.big, h('span', { class: 'sp-price__per' }, ' a call')),
    p('Paid to the agent’s own account ', idLink(ctx.net, 'account', payToOf(ctx)), ` on ${NET_WORDS[ctx.net]}, before the answer is served. `,
      ctx.net === 'mainnet' ? 'Your client pays it; this page never does.' : 'Test HBAR has no value.'),
    h('div', { class: 'sp-price__do' }, button),
    out);
}

/** The words for a call that did not come back with an answer. */
function trouble(a) {
  if (a.kind === 'busy') return 'The shop is busy: free lookups are limited to 30 a minute, shared by every visitor. Try again in a minute.';
  if (a.kind === 'down') return 'The shop could not be reached just now. Try again in a moment.';
  if (a.kind === 'slow') return `The shop did not answer within ${(a.waited || WAIT_MS) / 1000} seconds. Try again in a moment.`;
  const word = a.json && typeof a.json.error === 'string' ? `: ${a.json.error}` : '';
  return `The shop answered ${a.status}${word}.`;
}

/** Asks the shop once, without paying, and shows the terms of its 402: price, token, network, the account paid. */
async function livePrice(ctx, button, out, req) {
  const gen = ctx.gen;
  button.disabled = true;
  out.replaceChildren(p({ class: 'sp-wait' }, 'Asking the shop for its price…'));
  const still = setTimeout(() => { if (ctx.current(gen)) out.replaceChildren(p({ class: 'sp-wait' }, 'Still asking the shop…')); }, 3000);
  const a = await ask(ctx.net, req.path, req.opts);
  clearTimeout(still);
  if (!ctx.current(gen)) return;
  button.disabled = false;
  button.textContent = 'Ask again';
  const terms = a.kind === 'answer' && a.status === 402 ? termsOf(a) : null;
  if (terms) {
    out.replaceChildren(termsView(ctx, terms, `The shop answered 402 Payment required at ${clock(a.at)} with these terms. Nothing was paid.`));
    return;
  }
  const saved = FREE[ctx.net].terms;
  out.replaceChildren(p({ class: 'sp-trouble' }, trouble(a)),
    termsView(ctx, cleanTerms(saved.body), `The saved terms of ${dayTime(saved.at)}:`));
}

function termsView(ctx, terms, heading) {
  const t = terms.accepts.find((x) => x.network === `hedera:${ctx.net}`) || terms.accepts[0];
  const pr = priceOf(ctx.net, ctx.list);
  let token = null;
  let decimals = null;
  if (t.asset === '0.0.0') { token = 'HBAR'; decimals = 8; } else if (t.asset === pr.asset) { token = pr.token; decimals = pr.decimals; }
  const value = token ? `${money(t.amount, decimals)} ${ctx.net === 'testnet' && token === 'HBAR' ? 'test ' : ''}${token}` : `${t.amount} of the smallest unit`;
  const listed = payToOf(ctx);
  const same = t.payTo === listed;
  return h('div', { class: 'sp-terms' },
    p({ class: 'sp-terms__head' }, heading),
    h('dl', { class: 'sp-terms__dl' },
      h('div', null, h('dt', null, 'Price'), h('dd', null, h('strong', null, value), token ? ` (${t.amount} in its smallest unit)` : '')),
      h('div', null, h('dt', null, 'Token'), h('dd', null, t.asset === '0.0.0' ? 'HBAR, Hedera’s own coin' : [token || 'token', ', ', idLink(ctx.net, 'token', t.asset)])),
      h('div', null, h('dt', null, 'Network'), h('dd', null, t.network)),
      h('div', null, h('dt', null, 'Paid to'), h('dd', null, idLink(ctx.net, 'account', t.payTo),
        same ? ', the account the shop’s list names' : ': not the account the shop’s list names, so a careful client would not pay')),
      t.feePayer ? h('div', null, h('dt', null, 'Network fee'), h('dd', null, 'paid by ', idLink(ctx.net, 'account', t.feePayer), ', the service that settles the payment')) : null));
}

function requestBlock(ctx, method, path, body) {
  const url = SHOPS[ctx.net] + path;
  const text = body ? `${method} ${url}\ncontent-type: application/json\n\n${JSON.stringify(body)}` : `${method} ${url}`;
  return codeBlock(text, 'The request');
}

function buyBlock(ctx, words, note) {
  const pr = priceOf(ctx.net, ctx.list);
  const extra = ctx.net === 'mainnet' ? ` --network mainnet --max ${pr.amount}` : '';
  const cmd = `node buy.mjs ${words}${extra}`;
  const text = `# What it would pay; signs nothing\n${cmd} --dry-run\n# Pays ${pr.big} and prints the answer\n${cmd}`;
  return [
    p('The client asks, gets 402 with the price, checks it against the shop’s list, pays, and asks again with the proof. One payment buys one answer.'),
    codeBlock(text, 'Buy it with the client'),
    p(h('a', { class: 'sp-go', href: `${KIT}buy.mjs` }, 'buy.mjs'), ' is the one client, in the agent kit. It reads the paying account and its key from the environment, never from the command line; ',
      h('a', { class: 'sp-go', href: `${KIT}SKILL.md` }, 'the skill'), ' says how.',
      ctx.net === 'mainnet' ? ' On mainnet the account must hold USDC and be associated with it.' : ''),
    note ? p(note) : null,
    installDetails(),
  ];
}

function installDetails() {
  const text = `mkdir stakeout-shop && cd stakeout-shop\ncurl -fsSO ${KIT}buy.mjs\ncurl -fsSO ${KIT}package.json\nnpm install --ignore-scripts`;
  return h('details', { class: 'sp-details' }, h('summary', null, 'Install the client (Node 20 or later)'), h('div', { class: 'sp-more-body' }, codeBlock(text, 'Install the client')));
}

function turnedAway(ctx, id, extra = []) {
  const list = FREE[ctx.net].errors[id] || [];
  const shop = ctx.net === 'mainnet' ? 'the mainnet shop' : 'the test shop';
  const day = list.length ? dayTime(list[0].at).replace(/ at .*/, '') : '';
  return h('details', { class: 'sp-details' },
    h('summary', null, 'What a turned-away request looks like'),
    h('div', { class: 'sp-more-body' },
      p(`Answers ${shop} gave on ${day}. Each comes before any price is asked, so nothing is charged.`),
      list.map((e) => h('div', { class: 'sp-refused' },
        p(h('span', { class: 'sp-ask' }, e.ask), ` (${e.why}): `, h('strong', null, String(e.status))),
        h('pre', { class: 'sp-code sp-code--json', tabindex: '0', 'aria-label': `The answer, ${e.status}` }, pretty(e.body)))),
      extra));
}

const PAID_AFTER = () => p('Two answers can follow a payment that did go through: 402 ', code('payment_not_settled'), ' and 500 ', code('internal_error'),
  ' (described in the shop’s code, not seen live). After either, look at the paying account on HashScan before paying again.');

function savedPaid(ctx, sample, words) {
  const day = dayTime(sample.at);
  const lead = ctx.net === 'mainnet'
    ? `The team has made no paid call to the mainnet shop, so this ${words.what} was bought from the test shop on ${day}`
    : `Bought from this test shop on ${day}`;
  return [p({ class: 'sp-label' }, `${lead}${words.how}`), answerBlock(sample.body, words.label)];
}

// ------------------------------------------------------------------ each call

const BUILD = {
  read(ctx) {
    const venue = ctx.venue || venueFor(ctx.list, ctx.net);
    return [
      p({ class: 'sp-lead' }, 'What one venue is worth to the agent’s own money: its grade from A to D, four scores, the findings with links to public records, and any alarm that stands. Ask it before money goes into a pool or a token, or to watch one you are in.'),
      paidPrice(ctx, { path: `/read/${venue}` }),
      sec('The request', requestBlock(ctx, 'GET', `/read/${venue}`), p(ctx.venueName ? `For ${ctx.venueName}. The venue ids come from the shop’s list: see In stock now.` : 'The venue id comes from the shop’s list: see In stock now.')),
      sec('A real answer', savedPaid(ctx, PAID.read, {
        what: 'read', label: 'A read bought on the test shop',
        how: ', during a staged test: its drill field says the grade and scores were set for the rehearsal, not earned. One alarm stood.',
      })),
      sec('How to read it', fields([
        ['grade', 'A to D, the letter the agent’s own money follows. At A it may hold its whole limit there, at B 60%, at C 20%, at D nothing. Any blocking finding makes it D.'],
        ['scores', 'security, price, profit and sentiment, each from 0 (worst) to 100 (best).'],
        ['alarms', 'the alarms of the agent’s watchers that stand for this venue now, each with the time it stops standing. An empty list means none stands.'],
        ['hasStake', 'true only when the agent’s own money is in this venue now.'],
        ['drill', 'test shop only: the grade and scores were set for a labelled rehearsal. Treat them as staged, never as a judgement of the venue.'],
      ])),
      sec('How to buy it', buyBlock(ctx, `read ${venue}`)),
      turnedAway(ctx, 'read', [PAID_AFTER()]),
    ];
  },

  check(ctx) {
    const venue = venueFor(ctx.list, ctx.net);
    const body = { venueId: venue, amountUsd: 100 };
    return [
      p({ class: 'sp-lead' }, 'Yes or no to putting a sum of dollars into one venue now, with the reasons. Six fixed rules decide, not a model. Ask it right before a deposit.'),
      paidPrice(ctx, { path: '/check', opts: { method: 'POST', body } }),
      sec('The request', requestBlock(ctx, 'POST', '/check', body), p(code('amountUsd'), ' is a number of dollars above 0, sent as a number, not as text.')),
      sec('A real answer', savedPaid(ctx, PAID.check, {
        what: 'check', label: 'A check bought on the test shop',
        how: `, during a staged test. It answered no, because an alarm stood. At ${dayTime(PAID.checkYes.at).replace(/.* at /, '')}, before the alarm, the same check had answered yes with all six rules passed.`,
      })),
      sec('How to read it', fields([
        ['answer', 'yes only when all six rules passed; otherwise no.'],
        ['checks', 'the six rules, each with pass true or false: the grade is not D, security is at or above the floor, no finding is blocking, nothing is paused now, no alarm stands, and your sum is at most 20% of the money in the venue.'],
        ['reasons', 'on a no, each failed rule and each standing alarm; then cautions, to read even on a yes.'],
        ['drill', 'test shop only: the grade behind the answer was set for a rehearsal.'],
      ])),
      sec('How to buy it', buyBlock(ctx, `check ${venue} 100`)),
      turnedAway(ctx, 'check', [PAID_AFTER()]),
    ];
  },

  scan(ctx) {
    const token = scanToken(ctx.net);
    return [
      p({ class: 'sp-lead' }, 'Who holds each key of a Hedera token: who can freeze, wipe, mint or pause it, demand approval to hold it, change its fees or replace those keys, with its supply, its fees and what changed in 7 days. Ask it before you hold or accept any token.'),
      paidPrice(ctx, { path: `/scan/token/${token}` }),
      sec('The request', requestBlock(ctx, 'GET', `/scan/token/${token}`),
        p(ctx.net === 'mainnet' ? 'Any token id on Hedera mainnet, listed or not; 0.0.456858 is USDC.' : 'Any token id on Hedera testnet, listed or not.')),
      sec('A real answer', savedPaid(ctx, PAID.scan, {
        what: 'scan', label: 'A scan bought on the test shop',
        how: ': a real scan of TAVO, a token on Hedera testnet.',
      })),
      sec('How to read it', fields([
        ['token', 'who holds each power: canFreeze, canWipe, canMint, canPause, canGrantKyc, canChangeFees and admin. “nobody” means nobody can, ever.'],
        ['findings', 'each power rated none, low, medium or high; blocking when the token is deleted or paused now.'],
        ['changedLately', 'its keys and supply against 7 days ago; a key marked weaker: true got weaker.'],
        ['at', 'when the token was looked up: up to 10 minutes old, as scans are kept for 10 minutes.'],
      ])),
      sec('How to buy it', buyBlock(ctx, `scan ${token}`, 'Scans share one limit of 30 a minute with every other caller, unpaid asks included; a paid scan uses two.')),
      turnedAway(ctx, 'scan', [PAID_AFTER()]),
    ];
  },

  external(ctx) {
    const pr = priceOf(ctx.net, ctx.list);
    const saved = FREE[ctx.net].errors.external[0];
    const out = h('div', { class: 'sp-live', 'aria-live': 'polite' });
    const button = h('button', { type: 'button', class: 'sp-btn', 'data-live-ask': '' }, 'Ask the shop now');
    button.addEventListener('click', () => askOnce(ctx, button, out, '/read/external/aave-v3', saved));
    const shop = ctx.net === 'mainnet' ? 'the mainnet shop' : 'the test shop';
    return [
      p({ class: 'sp-lead' }, 'Risk reads for one protocol on a chain other than Hedera, such as aave-v3 on Base. Nothing is on sale yet: the agent grades venues on Hedera only, so neither shop lists one.'),
      h('div', { class: 'sp-price' },
        h('p', { class: 'sp-price__big sp-price__big--none' }, 'Not on sale yet'),
        p(`Once a venue outside Hedera is listed, it would cost ${pr.big} a call. Today the shop turns every protocol away with 404 before any price, and nothing is charged.`),
        h('div', { class: 'sp-price__do' }, button),
        out),
      sec('The request', requestBlock(ctx, 'GET', '/read/external/aave-v3')),
      sec('A real answer', p({ class: 'sp-label' }, `What ${shop} answered on ${dayTime(saved.at)}: 404.`), answerBlock(saved.body, 'The saved answer')),
      sec('How to read it', p('When a protocol goes on sale, the answer holds one full venue read for each of its venues, the same as a read on Hedera, and a note on whether the agent has money in any of them. That shape is from the shop’s code; it has not been seen live.')),
      sec('With the client', codeBlock(`node buy.mjs external aave-v3 --dry-run${ctx.net === 'mainnet' ? ` --network mainnet --max ${pr.amount}` : ''}`, 'Ask with the client'),
        p('Today this prints the 404, and nothing is signed or charged.')),
    ];
  },

  xray(ctx) {
    const saved = FREE[ctx.net].xray;
    const own = payToOf(ctx);
    const inputId = `sp-xray-${ctx.gen}`;
    const hintId = `${inputId}-hint`;
    const input = h('input', { id: inputId, class: 'sp-input', type: 'text', inputmode: 'decimal', autocomplete: 'off', spellcheck: 'false', value: own, 'aria-describedby': hintId });
    const button = h('button', { type: 'submit', class: 'sp-btn', 'data-xray-go': '' }, 'Look it up');
    const hint = p({ class: 'sp-hint', id: hintId }, 'An account id looks like 0.0.1234. The shop’s own account is filled in.');
    const req = requestBlock(ctx, 'GET', `/xray/${own}`);
    const out = h('div', { class: 'sp-live sp-xray', 'aria-live': 'polite' });
    out.append(...xraySaved(ctx, saved, `Saved answer of ${ctx.net === 'mainnet' ? 'the mainnet shop' : 'the test shop'} for its own account, ${dayTime(saved.at)}. Look it up to see it now.`));
    input.addEventListener('input', () => {
      const id = input.value.trim();
      req.querySelector('pre').textContent = `GET ${SHOPS[ctx.net]}/xray/${id || '0.0.N'}`;
    });
    const form = h('form', { class: 'sp-try', novalidate: true },
      h('label', { for: inputId }, 'A Hedera account'),
      h('div', { class: 'sp-try__row' }, input, button), hint);
    form.addEventListener('submit', (e) => { e.preventDefault(); xrayLookup(ctx, input, button, hint, out); });
    return [
      p({ class: 'sp-lead' }, 'Any Hedera account’s SaucerSwap positions, and for every token in them who can freeze, wipe, mint or pause it. Free, on the network of the shop you chose.'),
      h('div', { class: 'sp-price' }, h('p', { class: 'sp-price__big' }, 'Free'), p('Up to 30 lookups a minute, shared by every visitor and every agent.')),
      sec('Try it', form, req, out),
      sec('How to read it', fields([
        ['positions', 'SaucerSwap V2 positions and V1 liquidity tokens held in the account itself, up to 40; not farms, vaults or auto pools.'],
        ['tokens', 'every token in those positions, with who holds each power over it, as in the key scan.'],
        ['notes', 'what the X-ray covers, and a line when it found nothing.'],
      ])),
      sec('With the client', codeBlock(`node buy.mjs xray ${own}${ctx.net === 'mainnet' ? ' --network mainnet' : ''}`, 'The X-ray with the client'), p('Free: nothing is signed or paid.')),
      turnedAway(ctx, 'xray', [p('Past 30 lookups in a minute every caller gets 429 ', code('{"error":"too_many_requests","retryAfterSeconds":60}'), ' and nothing is charged (described in the shop’s code, not triggered on purpose).')]),
    ];
  },

  list(ctx) {
    const out = h('div', { class: 'sp-live', 'aria-live': 'polite' });
    const button = h('button', { type: 'button', class: 'sp-btn sp-btn--quiet', 'data-list-again': '' }, 'Read it again');
    const draw = (entry, why) => {
      const shop = ctx.net === 'mainnet' ? 'the mainnet shop' : 'the test shop';
      const label = entry.live ? `Live from ${shop}, read at ${clock(entry.readAt)}.` : `Saved copy of ${shop}’s list, ${dayTime(entry.at)}.`;
      out.replaceChildren(why ? p({ class: 'sp-trouble' }, why) : null, p({ class: 'sp-label' }, label), answerBlock(entry.body, 'The shop’s list'));
    };
    button.addEventListener('click', async () => {
      const gen = ctx.gen;
      button.disabled = true;
      const entry = await ctx.reloadList();
      if (!ctx.current(gen)) return;
      button.disabled = false;
      draw(entry, entry.live ? '' : entry.why);
    });
    const now = ctx.listEntry;
    draw(now, now.live ? '' : now.why);
    return [
      p({ class: 'sp-lead' }, 'What the shop sells, the price, the network, the account every payment goes to, and the venues in stock. Read it first: the venue ids for the paid calls come from it, and a careful client checks that every price it is asked to pay goes to the account named here.'),
      h('div', { class: 'sp-price' }, h('p', { class: 'sp-price__big' }, 'Free'), p('Not limited. This page reads it once when it loads.')),
      sec('The request', requestBlock(ctx, 'GET', '/')),
      sec('The answer', out, h('div', { class: 'sp-price__do' }, button)),
      sec('How to read it', fields([
        ['payTo', 'the only account any payment goes to: the agent’s own.'],
        ['price', 'per call. amount is in the token’s smallest unit; display says it in plain words.'],
        ['paid, free', 'every call with its path and price.'],
        ['venues', 'what is in stock: the ids the paid calls take. It changes with the agent’s rounds, so read it fresh.'],
        ['fields', 'the shop’s own words for the alarms and, on the test shop, the drill field.'],
      ])),
      sec('With the client', codeBlock(`node buy.mjs list${ctx.net === 'mainnet' ? ' --network mainnet' : ''}`, 'The list with the client'), p('Free: nothing is signed or paid.')),
    ];
  },
};

/** The panel's content for one call. ctx: { net, list, listEntry, gen, current(gen), reloadList() } */
export function panelFor(id, ctx) {
  return BUILD[id](ctx);
}

// ------------------------------------------------------------------ live asks of the free and not-for-sale calls

async function askOnce(ctx, button, out, path, saved) {
  const gen = ctx.gen;
  button.disabled = true;
  out.replaceChildren(p({ class: 'sp-wait' }, 'Asking the shop…'));
  const a = await ask(ctx.net, path);
  if (!ctx.current(gen)) return;
  button.disabled = false;
  button.textContent = 'Ask again';
  if (a.kind === 'answer') {
    const terms = a.status === 402 ? termsOf(a) : null;
    if (terms) { out.replaceChildren(termsView(ctx, terms, `The shop answered 402 Payment required at ${clock(a.at)}: it is on sale now. Nothing was paid.`)); return; }
    const words = a.status === 404 ? ': nothing is on sale, and nothing was charged' : '';
    out.replaceChildren(p({ class: 'sp-label' }, `The shop answered ${a.status} at ${clock(a.at)}${words}.`), a.json ? answerBlock(a.json, 'The live answer') : null);
    return;
  }
  out.replaceChildren(p({ class: 'sp-trouble' }, trouble(a)), p({ class: 'sp-label' }, `The saved answer of ${dayTime(saved.at)}: ${saved.status}.`), answerBlock(saved.body, 'The saved answer'));
}

async function xrayLookup(ctx, input, button, hint, out) {
  const id = input.value.trim();
  if (!HEDERA_ID.test(id)) {
    hint.textContent = 'That is not an account id. One looks like 0.0.1234: three numbers with dots between them. Nothing was sent.';
    hint.classList.add('is-wrong');
    input.setAttribute('aria-invalid', 'true');
    input.focus();
    return;
  }
  hint.textContent = 'An account id looks like 0.0.1234. The shop’s own account is filled in.';
  hint.classList.remove('is-wrong');
  input.removeAttribute('aria-invalid');
  const gen = ctx.gen;
  button.disabled = true;
  out.setAttribute('aria-busy', 'true');
  out.replaceChildren(p({ class: 'sp-wait' }, `Asking the shop about ${id}…`));
  const still = setTimeout(() => { if (ctx.current(gen)) out.replaceChildren(p({ class: 'sp-wait' }, `Still asking the shop about ${id}…`)); }, 3000);
  const a = await ask(ctx.net, `/xray/${id}`, { wait: XRAY_WAIT_MS });
  clearTimeout(still);
  if (!ctx.current(gen)) return;
  button.disabled = false;
  out.removeAttribute('aria-busy');
  const saved = FREE[ctx.net].xray;
  const shop = ctx.net === 'mainnet' ? 'the mainnet shop' : 'the test shop';
  if (a.kind === 'answer' && a.status === 200 && a.json && a.json.kind === 'xray') {
    out.replaceChildren(...xrayView(ctx, a.json, `Live answer of ${shop} for ${id}, at ${clock(a.at)}.`));
    return;
  }
  if (a.kind === 'answer' && a.status >= 400 && a.status < 500 && a.status !== 429) {
    const msg = a.json && typeof a.json.error === 'string' ? a.json.error : `answer ${a.status}`;
    out.replaceChildren(p({ class: 'sp-trouble' }, `The shop answered ${a.status}: ${msg}. Nothing is charged for an X-ray.`));
    return;
  }
  out.replaceChildren(p({ class: 'sp-trouble' }, trouble(a)),
    ...xraySaved(ctx, saved, `Below is the saved answer of ${shop} for its own account, ${dayTime(saved.at)}.`));
}

function xraySaved(ctx, saved, label) {
  return xrayView(ctx, saved.body, label);
}

// ------------------------------------------------------------------ the X-ray, readable

const POWERS = [
  ['canFreeze', 'freeze a balance'],
  ['canWipe', 'wipe tokens from an account'],
  ['canMint', 'mint or burn'],
  ['canPause', 'pause every transfer'],
  ['canGrantKyc', 'require approval to hold it'],
  ['canChangeFees', 'change its fees'],
  ['admin', 'replace its keys or delete it'],
];
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const andList = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} or ${xs[xs.length - 1]}`);
const andAll = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

function xrayView(ctx, x, label) {
  const tokens = Array.isArray(x.tokens) ? x.tokens : [];
  const positions = Array.isArray(x.positions) ? x.positions : [];
  const sym = (id) => { const t = tokens.find((k) => k.id === id); return (t && (t.symbol || t.name)) || id; };
  const parts = [p({ class: 'sp-label' }, label)];
  if (!positions.length) {
    parts.push(h('p', { class: 'sp-xray__big' }, 'No SaucerSwap position'));
    parts.push(p(ctx.net === 'testnet'
      ? 'On the test network the X-ray finds none for any account: SaucerSwap’s test service lists no positions, even for accounts that hold position tokens. Switch to Mainnet to see a filled one.'
      : 'This account holds no SaucerSwap position in the account itself.'));
  } else {
    parts.push(h('p', { class: 'sp-xray__big' }, positions.length === 1 ? '1 SaucerSwap position' : `${positions.length} SaucerSwap positions`));
    parts.push(h('ul', { class: 'sp-xray__list' }, positions.map((ps) => {
      const pair = (ps.tokens || []).map(sym).join(' / ');
      const fee = typeof ps.feePips === 'number' ? `, fee ${ps.feePips / 10000}%` : '';
      const kind = ps.kind === 'saucerswap-v1' ? 'SaucerSwap V1' : 'SaucerSwap V2';
      const hold = ps.holding || {};
      const link = ps.url && /^https:\/\/hashscan\.io\//.test(ps.url)
        ? h('a', { class: 'sp-go', href: ps.url, target: '_blank', rel: 'noopener noreferrer' }, hold.serial !== undefined ? `position ${hold.token} #${hold.serial}` : `liquidity token ${hold.token}`)
        : null;
      return h('li', null, h('strong', null, `${kind}: ${pair}${fee}`), link ? [', held as ', link] : null);
    })));
    for (const t of tokens) {
      const byWho = new Map();
      const nobody = [];
      for (const [k, words] of POWERS) {
        const holder = t[k];
        if (!holder || holder.held === false) nobody.push(words);
        else { const who = holder.by || 'a key'; byWho.set(who, [...(byWho.get(who) || []), words]); }
      }
      parts.push(h('div', { class: 'sp-xray__token' },
        h('p', { class: 'sp-xray__name' }, h('strong', null, `${t.name || t.symbol || t.id}${t.symbol && t.name ? ` (${t.symbol})` : ''}`), ' ', idLink(ctx.net, 'token', t.id)),
        h('ul', { class: 'sp-xray__powers' },
          [...byWho].map(([who, what]) => h('li', null, `${cap(who)} can ${andAll(what)}.`)),
          nobody.length ? h('li', { class: 'sp-xray__none' }, `Nobody can ${andList(nobody)}.`) : null,
          h('li', { class: t.pausedNow ? 'sp-xray__paused' : 'sp-xray__none' }, t.pausedNow ? 'It is paused now.' : 'It is not paused now.'))));
    }
  }
  const raw = h('div', { class: 'sp-more-body' });
  const d = h('details', { class: 'sp-details' }, h('summary', null, 'Show the raw answer'), raw);
  d.addEventListener('toggle', () => { if (d.open && !raw.firstChild) raw.append(h('pre', { class: 'sp-code sp-code--json', tabindex: '0', 'aria-label': 'The raw answer' }, pretty(x))); });
  parts.push(d);
  return parts;
}
