// The page as HTML, drawn from the shared data layer's object and morphed into place (morph.js), so a re-read never
// replaces what the reader is using. Closed, every part is a field: a short label and a value, a number, a word or a
// time. Every field is a button that opens the drawer (drawer.js) for its detail. No sentence is printed here
// except the states "not started yet" and "could not be read".
import { pageHref } from '../shared/pages.js';
import { trialNow } from '../shared/data/heir.js';
import { esc, usd, shortAgo, clock, WORD_TONE, laneOf, ENTRY_NAME, index, shortTitle, trialSpan, casesText } from './util.js';
import { ribbonWindow } from './ribbon.js';

const CHEVRON = '<svg class="lb-chev" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="square"/></svg>';
const sr = (t) => `<span class="lb-sr">${esc(t)}</span>`;
const ok = (part) => part && part.state === 'ok';
// Words that differ by screen: .lb-wd shows from 1180px up (the desktop as approved), .lb-cp under it, .lb-ph on
// phones only (live.css). Both are in the markup; one is hidden.
const byScreen = (wide, compact) => (wide === compact ? esc(wide) : `<span class="lb-wd">${esc(wide)}</span><span class="lb-cp">${esc(compact)}</span>`);

/** One field of the strip: a button with a label, a value and, if any, a small picture under it. */
function field(key, open, label, value, { pic = '', tone = '', wide = false, live = true, arg = '', labelHtml = '' } = {}) {
  return `<button type="button" class="lb-f${wide ? ' lb-f--wide' : ''}" data-open="${open}"${arg ? ` data-arg="${esc(arg)}"` : ''} data-key="f-${key}"${live ? ' data-live' : ''}${tone ? ` data-tone="${tone}"` : ''}>
    <span class="lb-f__label">${labelHtml || esc(label)}</span>${CHEVRON}
    <span class="lb-f__value">${value}</span>${pic ? `\n    <span class="lb-f__pic">${pic}</span>` : ''}
  </button>`;
}

const word = (w) => `<span class="lb-word"><i class="lb-sq" data-word="${WORD_TONE[w] || 'other'}" aria-hidden="true"></i>${esc(w)}</span>`;
const gauge = (frac, label) => `<span class="lb-gauge" role="img" aria-label="${esc(label)}"><i style="width:${(Math.max(0, Math.min(1, frac || 0)) * 100).toFixed(1)}%"></i></span>`;
const ago = (iso) => `<span data-ago="${esc(iso)}">${esc(shortAgo(iso))}</span>`;

// ------------------------------------------------------------------ the strip

function strip(d) {
  const n = d.now;
  const L = d.leash;
  const inForce = ok(L) && L.inForce;
  const total = inForce ? usd(inForce.numbers.maxTotalUsd) : null;

  // 1. Alive. The layer knows the newest message as soon as the topics are read, before the account's prices, so
  // this field fills first.
  let heard;
  if ((n.state === 'ok' || n.state === 'loading') && n.lastWriteAt) heard = `<span class="lb-pulse" data-ended="${d.set.ended ? 'yes' : 'no'}" aria-hidden="true"></span>${ago(n.lastWriteAt)}`;
  else if (n.state === 'ok') heard = 'Nothing yet';
  else heard = n.state === 'loading' ? '<span class="lb-skel"></span>' : 'Not read';

  // 2. Its money
  const acct = n.state === 'ok' ? esc(n.totalText || 'Not priced') : n.state === 'loading' ? '<span class="lb-skel"></span>' : 'Not read';
  let placed = n.state === 'loading' ? '<span class="lb-skel"></span>' : 'Not read';
  let placedPic = '';
  if (n.state === 'ok') {
    placed = `${esc(n.placedText || 'Not priced')}${total ? ` <span class="lb-q">of</span> ${esc(total)}` : ''}`;
    if (inForce && typeof n.placedUsd === 'number') placedPic = gauge(n.placedUsd / inForce.numbers.maxTotalUsd, `${n.placedText} placed of ${total}`);
    else if (!inForce && ok(L)) placed = `${esc(n.placedText || '')} <span class="lb-q">no leash</span>`;
  }

  // 3. Positions
  let pos = n.state === 'loading' ? '<span class="lb-skel"></span>' : 'Not read';
  let posTone = '';
  if (n.state === 'ok') {
    const list = n.positions || [];
    if (!list.length) pos = 'None';
    else {
      const ranged = list.filter((p) => p.range);
      const out = ranged.filter((p) => !p.range.inRange).length;
      pos = `${list.length}${ranged.length ? ` <span class="lb-q">${out ? `${out} out of range` : 'all in range'}</span>` : ''}`;
      posTone = out ? 'warn' : '';
    }
  }

  // 6. The book against simply holding
  let book = d.books.state === 'loading' ? '<span class="lb-skel"></span>' : 'Not read';
  let bookPic = '';
  const nb = ok(d.books) && d.books.newest;
  if (ok(d.books) && !nb) book = 'None yet';
  if (nb) {
    const v = usd(nb.valueUsd);
    const h = usd(nb.holdUsd);
    const top = Math.max(nb.valueUsd || 0, nb.holdUsd || 0) || 1;
    book = '';
    bookPic = `<span class="lb-bars" role="img" aria-label="Book ${esc(v)}, had it simply held ${esc(h)}">
      <span class="lb-bars__row"><span class="lb-bars__name">Book</span><span class="lb-bars__track"><i style="width:${((nb.valueUsd / top) * 100).toFixed(1)}%"></i></span><span class="lb-bars__v">${esc(v)}</span></span>
      <span class="lb-bars__row lb-bars__row--hold"><span class="lb-bars__name">If held</span><span class="lb-bars__track"><i style="width:${((nb.holdUsd / top) * 100).toFixed(1)}%"></i></span><span class="lb-bars__v">${esc(h)}</span></span>
    </span>`;
  }

  // 5. The newest call
  let call = d.calls.state === 'loading' ? '<span class="lb-skel"></span>' : 'Not read';
  let callPic = '';
  const c = ok(d.calls) && d.calls.newest;
  if (ok(d.calls) && !c) call = 'None yet';
  if (c) {
    call = word(c.word);
    callPic = `<span class="lb-f__sub">${esc(c.venueName)} · ${ago(c.publishedAt || c.at)}</span>`;
  }

  return `<section class="lb-strip" data-key="strip" aria-label="The agent right now">
    ${field('heard', 'heard', 'Last heard', heard)}
    ${field('account', 'account', 'Account', acct, { labelHtml: n.sharedAccount ? byScreen('Account', 'Account now') : '' })}
    ${field('placed', 'leash', 'Placed', placed, { pic: placedPic })}
    ${field('positions', 'positions', 'Positions', pos, { tone: posTone })}
    ${field('book', 'book', 'Book vs holding', book, { pic: bookPic, wide: true })}
    ${field('call', c ? 'call' : 'calls', 'Newest call', call, { pic: callPic })}
  </section>`;
}

// ------------------------------------------------------------------ the heir on trial
// One wide field under the strip, only while the newest trial of a new version is active: its run under way, its
// comparison still due, or its handover proposed and not yet decided or carried out (trialNow's `open`). Once it is
// over (no handover, rejected, or the new version took the seat) the field is gone; the record's rows still open
// that trial's sheet. While its run is under way: the time left and a thin bar from its start to its end (main.js
// moves both on with the clock). Otherwise: where it stands, in a few words. It opens the trial's sheet (drawer.js).

/** The newest trial on the record when it is active at `nowMs`, with where it stands; else null. */
function activeTrial(H, nowMs) {
  const t = ok(H) && H.trials[0];
  if (!t) return null;
  const s = trialNow(t, nowMs);
  return s.open ? { t, s } : null;
}

/** The trial field's HTML, or '' when no trial is active. */
export function trialField(d, nowMs = Date.now()) {
  const a = activeTrial(d && d.heir, nowMs);
  if (!a) return '';
  const { t, s } = a;
  const cases = casesText(t, s);
  let value;
  let pic = '';
  if (s.state === 'running') {
    const pct = (s.fraction * 100).toFixed(1);
    value = `<span data-trial-left="${esc(t.endsAt)}">${esc(s.value)}</span>`;
    pic = `<span class="lb-tf__run">
        <span class="lb-gauge" role="img" aria-label="${esc(`Started ${clock(t.startsAt, nowMs)}, ends ${clock(t.endsAt, nowMs)}`)}" data-trial-bar data-start="${esc(t.startsAt)}" data-end="${esc(t.endsAt)}"><i style="width:${pct}%"></i></span>
        <span class="lb-tf__ends" aria-hidden="true"><span>${esc(clock(t.startsAt, nowMs))}</span><span>${esc(clock(t.endsAt, nowMs))}</span></span>
      </span>`;
  } else value = esc(s.value);
  const quiet = [s.state === 'running' ? null : trialSpan(t, s, nowMs), cases].filter(Boolean).join(' · ');
  return `<section class="lb-trial" data-key="trial" aria-label="The trial of a new version of its judgement">
    <button type="button" class="lb-f lb-tf" data-open="trial" data-arg="${esc(t.key)}" data-key="f-trial" data-live data-run="${s.state === 'running' ? 'yes' : 'no'}" data-trial-state="${esc(s.state)}">
      <span class="lb-f__label">${esc(s.label)}</span>${CHEVRON}
      <span class="lb-f__value">${value}</span>${pic}
      <span class="lb-tf__q">${esc(quiet)}</span>
    </button>
  </section>`;
}

/** Where the newest trial stands, as a key: when it changes with the clock alone (a run ends, a comparison falls
 *  due and passes), main.js draws the page again, so the field comes or goes. */
export function trialSig(d, nowMs = Date.now()) {
  const H = d && d.heir;
  const t = ok(H) && H.trials[0];
  return t ? `${t.key}:${trialNow(t, nowMs).state}` : '';
}

// ------------------------------------------------------------------ the pools

function poolRow(p, d) {
  const g = p.grade;
  const grade = g ? `<i class="lb-sw" data-grade="${esc(g.letter)}" aria-hidden="true"></i>${esc(g.letter)}` : '<span class="lb-q">None</span>';
  let placed;
  if (p.held && p.held.length) {
    const h = p.held[0];
    const one = p.held.length === 1;
    const r = h.inRange === true ? 'in range' : h.inRange === false ? 'out of range' : '';
    const pos = (d.now.positions || []).find((x) => x.venueId === p.venueId && x.range);
    let pic = '';
    if (pos) {
      const R = pos.range;
      // Where the price sits against the position's range: the band is the range, the line the price now.
      // A price far outside is drawn at the edge of the picture, with the words saying "out of range".
      const span = R.upper - R.lower;
      const lo = R.lower - span * 0.6;
      const hi = R.upper + span * 0.6;
      const at = Math.max(0, Math.min(1, (R.now - lo) / (hi - lo)));
      pic = `<span class="lb-range" data-in="${R.inRange ? 'yes' : 'no'}" role="img" aria-label="${esc(R.text)}"><i class="lb-range__band" style="left:${((0.6 / 2.2) * 100).toFixed(1)}%;width:${((1 / 2.2) * 100).toFixed(1)}%"></i><i class="lb-range__now" style="left:${(at * 100).toFixed(1)}%"></i></span>`;
    }
    placed = `${pic}<span${pic ? '' : ' class="lb-row__note"'}>${esc(one ? h.valueText || '' : `${p.held.length} positions`)}${r && one ? ` <span class="lb-q">${r}</span>` : ''}</span>`;
  } else if (!p.inLeash) {
    placed = '<span class="lb-q lb-row__note">Watched only</span>';
  } else {
    const cap = g ? usd(g.capUsd) : null;
    const frac = g && g.capUsd ? (p.heldUsd || 0) / g.capUsd : 0;
    const held = typeof p.heldUsd === 'number' ? usd(p.heldUsd) : 'Not priced';
    placed = `${cap !== null ? gauge(frac, `${held} placed of ${cap}`) : ''}<span>${esc(held)}${cap !== null ? ` <span class="lb-q">of</span> ${esc(cap)}` : ''}</span>`;
  }
  const lc = p.lastCall;
  // On a phone the columns' heads are hidden: "grade" and "placed" print before their values there (live.css shows
  // the two lb-sr words), and an empty call says so in words.
  const call = lc ? `${word(lc.word)} <span class="lb-q">${ago(lc.publishedAt || lc.at)}</span>` : `<span class="lb-q"><span class="lb-nph">None</span><span class="lb-ph">No call yet</span></span>`;
  // data-held marks a pool the agent's money is in: on a phone its amount and its call take a line each (live.css).
  return `<li data-key="pool-${esc(p.venueId)}"><button type="button" class="lb-row" data-open="pool" data-arg="${esc(p.venueId)}"${p.held && p.held.length ? ' data-held="yes"' : ''} data-live>
      <span class="lb-row__name">${esc(p.name)}</span>
      <span class="lb-row__grade">${sr('grade ')}${grade}</span>
      <span class="lb-row__placed">${sr('placed ')}${placed}</span>
      <span class="lb-row__call">${sr('newest call ')}${call}</span>
      ${CHEVRON}
    </button></li>`;
}

function pools(d) {
  const P = d.pools;
  let body;
  if (P.state === 'loading') body = '<li class="lb-row lb-row--skel"><span class="lb-skel"></span></li><li class="lb-row lb-row--skel"><span class="lb-skel"></span></li>';
  else if (P.state !== 'ok') body = `<li><button type="button" class="lb-row lb-row--note" data-open="why" data-arg="pools">Its pools could not be read ${CHEVRON}</button></li>`;
  else if (!P.list.length) body = `<li><button type="button" class="lb-row lb-row--note" data-open="why" data-arg="pools">No pool on this record yet ${CHEVRON}</button></li>`;
  else body = P.list.map((p) => poolRow(p, d)).join('');
  return `<section class="lb-pools" data-key="pools" aria-labelledby="lb-pools-h">
    <div class="lb-thead"><h2 id="lb-pools-h">Pools</h2><span aria-hidden="true">Grade</span><span aria-hidden="true">Placed</span><span aria-hidden="true">Newest call</span><button type="button" class="lb-quiet lb-words-m" data-open="words" data-key="open-words-m">What the words mean</button></div>
    <ul class="lb-rows">${body}</ul>
  </section>`;
}

// ------------------------------------------------------------------ the leash in force

function leash(d) {
  const L = d.leash;
  let rows;
  if (L.state === 'loading') rows = [field('l-total', 'leash', 'Total', '<span class="lb-skel"></span>', { live: false })];
  else if (L.state !== 'ok') rows = [field('l-total', 'leash', 'Leash', 'Not read')];
  else if (!L.inForce) rows = [field('l-total', 'leash', 'Leash', 'None signed')];
  else {
    const f = L.inForce;
    const stop = typeof f.lossStopPct === 'number' ? `${f.lossStopPct}%` : 'Off';
    rows = [
      field('l-total', 'leash', 'Total', esc(usd(f.numbers.maxTotalUsd))),
      field('l-stop', 'leash', 'Loss stop', esc(stop), { arg: 'stop' }),
      field('l-exit', 'leash', 'Exit-only', f.exitOnly ? 'On' : 'Off', { tone: f.exitOnly ? 'warn' : '', arg: 'exit' }),
    ];
  }
  return `<section class="lb-leash" data-key="leash" aria-labelledby="lb-leash-h">
    <div class="lb-thead lb-thead--leash"><h2 id="lb-leash-h">Leash</h2></div>
    <div class="lb-leash__fields">${rows.join('')}</div>
  </section>`;
}

// ------------------------------------------------------------------ the day (ribbon) and the list

function day(d) {
  const T = d.timeline;
  let inner;
  if (T.state === 'loading') inner = '<div class="lb-ribbon lb-ribbon--skel"><span class="lb-skel"></span></div>';
  else if (T.state !== 'ok') inner = `<button type="button" class="lb-row lb-row--note" data-open="why" data-arg="timeline">Its record could not be read ${CHEVRON}</button>`;
  else if (!T.list.length) inner = '<p class="lb-state">Nothing on its record yet.</p>';
  else inner = '<div class="lb-ribbon" data-ribbon data-own></div>';
  return `<section class="lb-day" data-key="day" aria-labelledby="lb-day-h">
    <div class="lb-head"><h2 id="lb-day-h">Its day</h2></div>
    ${inner}
  </section>`;
}

// ------------------------------------------------------------------ the day on a phone and a touch tablet
// The ribbon needs a wide screen and a fine pointer. On a phone the day is two short answers instead: the calls of
// the day as words on a short line, in order, each with its pool and time (each opens its call), and the book as a
// small line from its first to its newest value (it opens the book with the full chart). live.css shows this
// section in place of the ribbon under 761px, and on touch screens under 1180px.
const DAY_CALLS = 3;
/** "15:08 UTC" without the " UTC": the section's head says it once. */
const utc = (t) => String(t).replace(/ UTC$/, '');

function dayCalls(d, win, ix) {
  const calls = win.list.filter((e) => e.kind === 'call');
  if (!calls.length) return `<p class="lb-dayp__none">No call yet</p>`;
  const last = win.list[win.list.length - 1].at;
  const shown = calls.slice(-DAY_CALLS);
  const cols = shown.map((e) => {
    const c = ix.calls.get(Number((/^call:(\d+)$/.exec(e.key) || [])[1]));
    const w = c ? c.word : 'Call';
    return `<li data-key="dc-${esc(e.key)}"><button type="button" class="lb-dc" data-open="tl" data-arg="${esc(e.key)}">
        <span class="lb-dc__dot" aria-hidden="true"></span>
        <span class="lb-word lb-dc__word"><i class="lb-sq" data-word="${WORD_TONE[w] || 'other'}" aria-hidden="true"></i>${esc(w)}</span>
        ${c ? `<span class="lb-dc__venue">${sr('on ')}${esc(c.venueName)}</span>` : ''}
        <span class="lb-dc__time">${sr('at ')}${esc(utc(clock(e.at, last)))}${CHEVRON}</span>
      </button></li>`;
  }).join('');
  const earlier = calls.length - shown.length;
  return `<ol class="lb-dc-line" style="--n:${shown.length}" aria-label="Its calls of the day, in order">${cols}</ol>${earlier > 0 ? `
    <button type="button" class="lb-dc-more" data-open="calls" data-key="dc-more">${earlier} earlier ${earlier === 1 ? 'call' : 'calls'} ${CHEVRON}</button>` : ''}`;
}

/** The day's moves in one row: how many, and when the newest was. One move opens itself; more open their list. */
function dayMoves(d, win) {
  const moves = win.list.filter((e) => e.kind === 'move');
  const last = win.list[win.list.length - 1].at;
  if (!moves.length) {
    return `<button type="button" class="lb-dbook lb-dmoves" data-open="moves" data-key="dmoves"><span class="lb-dbook__name">Moves</span><span class="lb-q">None</span>${CHEVRON}</button>`;
  }
  const newest = moves[moves.length - 1];
  const one = moves.length === 1;
  return `<button type="button" class="lb-dbook lb-dmoves" data-open="${one ? 'tl' : 'moves'}"${one ? ` data-arg="${esc(newest.key)}"` : ''} data-key="dmoves">
      <span class="lb-dbook__name">Moves</span>
      <span class="lb-dmoves__n">${moves.length}</span>
      <span class="lb-dbook__when">${sr(one ? 'move, at ' : 'moves, the newest at ')}<span class="lb-dmoves__w" aria-hidden="true">${one ? 'at' : 'newest'} </span>${esc(utc(clock(newest.at, last)))}</span>
      ${CHEVRON}
    </button>`;
}

function dayBook(d, win) {
  const B = d.books;
  if (B.state === 'loading') return '<div class="lb-dbook lb-dbook--skel" data-key="dbook"><span class="lb-skel"></span></div>';
  if (B.state !== 'ok' || !B.newest) return `<button type="button" class="lb-dbook" data-open="book" data-key="dbook"><span class="lb-dbook__name">Book</span><span class="lb-q">${B.state === 'ok' ? 'None yet' : 'Not read'}</span>${CHEVRON}</button>`;
  const all = ((B.chart && B.chart.points) || []).filter((p) => typeof p.value === 'number');
  // The books of the same last 24 hours (a point's time is when the agent wrote them, a little before the log's).
  const pts = all.filter((p) => p.t >= win.t1 - 24 * 3600 * 1000);
  const list = pts.length ? pts : all.slice(-1);
  const to = list[list.length - 1];
  const from = list[0];
  const last = to.at;
  const toText = usd(to.value);
  const fromText = usd(from.value);
  if (list.length < 2) {
    return `<button type="button" class="lb-dbook lb-dbook--one" data-open="book" data-key="dbook">
      <span class="lb-dbook__name">Book</span><span class="lb-dbook__to">${esc(toText)}</span><span class="lb-dbook__when">${sr('at ')}${esc(utc(clock(to.at, last)))}</span>${CHEVRON}
    </button>`;
  }
  // A step line in a 100 by 24 box, stretched to the row: each value holds until the next set of books.
  const t0 = from.t;
  const span = Math.max(1, to.t - t0);
  const vals = list.map((p) => p.value);
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const Y = (v) => (hi > lo ? 21 - ((v - lo) / (hi - lo)) * 18 : 12);
  const X = (t) => ((t - t0) / span) * 100;
  let path = '';
  list.forEach((p, i) => { path += i ? `H${X(p.t).toFixed(2)}V${Y(p.value).toFixed(2)}` : `M0,${Y(p.value).toFixed(2)}`; });
  path += 'H100';
  return `<button type="button" class="lb-dbook" data-open="book" data-key="dbook">
      <span class="lb-dbook__name">Book</span>
      <span class="lb-dbook__from">${sr('from ')}${esc(fromText)}${sr(` at ${clock(from.at, last)}`)}</span>
      <svg class="lb-dbook__line" viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden="true" focusable="false"><path d="${path}"/></svg>
      <span class="lb-dbook__to">${sr('to ')}${esc(toText)}${sr(` at ${clock(to.at, last)}`)}</span>
      ${CHEVRON}
    </button>`;
}

function dayPhone(d) {
  const T = d.timeline;
  let inner;
  if (T.state === 'loading') inner = '<div class="lb-dayp__box lb-dayp__box--skel"><span class="lb-skel"></span></div>';
  else if (T.state !== 'ok') inner = `<button type="button" class="lb-row lb-row--note" data-open="why" data-arg="timeline">Its record could not be read ${CHEVRON}</button>`;
  else if (!T.list.length) inner = '<p class="lb-state">Nothing on its record yet.</p>';
  else {
    const win = ribbonWindow(d);
    inner = win ? `<div class="lb-dayp__box">${dayCalls(d, win, index(d))}${dayMoves(d, win)}${dayBook(d, win)}</div>` : '<p class="lb-state">Nothing on its record yet.</p>';
  }
  return `<section class="lb-dayp" data-key="dayp" aria-labelledby="lb-dayp-h">
    <div class="lb-head"><h2 id="lb-dayp-h">Its day</h2>${T.state === 'ok' && T.list.length ? '<span class="lb-head__q lb-head__end">times in UTC</span>' : ''}</div>
    ${inner}
  </section>`;
}

const LIST_MAX = 24;
/** On a phone the list shows its newest rows and a button for the rest (live.css folds rows after this many). */
export const LIST_FOLD = 6;
function history(d, ui = {}) {
  const T = d.timeline;
  if (!ok(T) || !T.list.length) return '';
  const ix = index(d);
  const last = T.list[T.list.length - 1].at;
  // Newest first; a run of books one after another is one row that opens the run.
  const groups = [];
  for (const e of T.list.slice().reverse()) {
    const g = groups[groups.length - 1];
    if (g && e.kind === 'books' && g.kind === 'books') g.items.push(e);
    else groups.push({ kind: e.kind, items: [e] });
  }
  const rows = groups.slice(0, LIST_MAX).map(({ items }) => {
    const e = items[0];
    const lane = laneOf(e.kind);
    const c = e.kind === 'call' ? ix.calls.get(Number((/^call:(\d+)$/.exec(e.key) || [])[1])) : null;
    const many = items.length > 1;
    // Under 1180px a row names its entry in a few words ("Trial call", "Book $8.34"); the layer's sentence is in its
    // sheet. From 1180px up the row keeps the sentence, as approved.
    const before = many ? ` <span class="lb-q">and ${items.length - 1} before</span>` : '';
    const short = c ? null : shortTitle(e, d, ix);
    const what = c ? `${word(c.word)} <span>${esc(c.venueName)}</span>`
      : short && short !== e.title ? `<span class="lb-wd">${esc(e.title)}${before}</span><span class="lb-cp">${esc(short)}${before}</span>`
        : `<span>${esc(e.title)}${before}</span>`;
    return `<li data-key="tl-${esc(e.key)}"><button type="button" class="lb-li" data-open="${many ? 'cluster' : 'tl'}" data-arg="${esc(items.map((x) => x.key).reverse().join('|'))}">
      <span class="lb-li__time">${esc(clock(e.at, last))}</span>
      <span class="lb-li__kind"><i class="lb-mark" data-lane="${lane}" aria-hidden="true"></i>${esc(ENTRY_NAME[lane])}</span>
      <span class="lb-li__what">${what}</span>
      ${CHEVRON}
    </button></li>`;
  }).join('');
  const more = groups.length > LIST_MAX ? `<a class="lb-quiet lb-head__end" href="${esc(pageHref('agent'))}#history">All ${T.list.length} on the Agent page</a>` : `<a class="lb-quiet lb-head__end" href="${esc(pageHref('agent'))}#history">Told in order on the Agent page</a>`;
  const count = Math.min(groups.length, LIST_MAX);
  const rest = ui.listAll ? 0 : count - LIST_FOLD;
  return `<section class="lb-hist" data-key="hist" aria-labelledby="lb-hist-h">
    <div class="lb-head"><h2 id="lb-hist-h">Its record, newest first</h2>${more}</div>
    <ol class="lb-list" data-all="${rest > 0 ? 'no' : 'yes'}">${rows}</ol>${rest > 0 ? `
    <button type="button" class="lb-more" data-more-list data-key="list-more">Show ${rest} earlier</button>` : ''}
  </section>`;
}

// ------------------------------------------------------------------ the whole page, and its states

export function renderView(d, ui = {}) {
  return `<div class="lb-page" data-key="page">
    ${strip(d)}
    ${trialField(d)}
    <div class="lb-mid" data-key="mid">${pools(d)}${leash(d)}</div>
    ${governedSlot(d)}
    ${day(d)}
    ${dayPhone(d)}
    ${history(d, ui)}
  </div>`;
}

/** The place for the on-chain leash demo's card. It is a test demo, so only the test network's view carries it.
 *  The card draws itself and reads by itself (data-own: a redraw of the page leaves it alone). */
function governedSlot(d) {
  return d.set && d.set.network === 'testnet' ? '<div class="lb-gov" data-key="governed" data-governed-card data-own></div>' : '';
}

const EMPTY = { state: 'loading' };
export function renderLoading() {
  const d = { set: {}, now: EMPTY, leash: EMPTY, books: EMPTY, calls: EMPTY, pools: EMPTY, timeline: EMPTY };
  return `<div class="lb-page" data-key="page">${strip(d)}<div class="lb-mid" data-key="mid">${pools(d)}${leash(d)}</div>${day(d)}${dayPhone(d)}</div>`;
}

function stateStrip(value, open) {
  return `<section class="lb-strip lb-strip--state" data-key="strip" aria-label="The agent right now">
    ${field('heard', open, 'Last heard', value.heard)}
    ${field('account', open, 'Account', value.rest)}
    ${field('placed', open, 'Placed', value.rest, { pic: gauge(0, value.rest) })}
    ${field('positions', open, 'Positions', value.rest)}
    ${field('book', open, 'Book vs holding', value.rest, { wide: true })}
    ${field('call', open, 'Newest call', value.rest)}
  </section>`;
}

/** "What the words mean" on a phone's waiting and outage pages: the top row there holds only the network switch,
 *  so the switch never moves when the state changes under it. */
const WORDS_PHONE = '<button type="button" class="lb-quiet lb-words-m" data-open="words" data-key="open-words-s">What the words mean</button>';

/** An empty ribbon: the lanes the day will fill, drawn quietly beside a state. */
const GHOST = `<div class="lb-ghost" aria-hidden="true">${['Calls', 'Moves', 'Books', 'Owner'].map((n) => `<span class="lb-ghost__lane">${n}</span>`).join('')}<span class="lb-ghost__axis"></span></div>`;

/** Mainnet before the agent starts: the same fields, waiting. */
export function renderNotStarted(testSet) {
  return `<div class="lb-page lb-page--state" data-key="page-wait">
    ${stateStrip({ heard: '<span class="lb-pulse" data-ended="wait" aria-hidden="true"></span>Not started', rest: '<span class="lb-q">Not yet</span>' }, 'wait')}
    <section class="lb-state-card lb-state-card--wait" data-key="wait" aria-labelledby="lb-wait-h">
      <div class="lb-state-card__words">
        <h2 id="lb-wait-h">The mainnet agent has not started yet.</h2>
        <p>This page fills in by itself the moment it does.</p>
        <div class="lb-state-card__do">
          ${testSet ? `<button type="button" class="lb-btn" data-choose-set="${esc(testSet)}">Watch the test agent</button>` : ''}
          <button type="button" class="lb-quiet" data-open="wait">What will show here</button>
          ${WORDS_PHONE}
        </div>
      </div>
      ${GHOST}
    </section>
  </div>`;
}

/** The mirror node did not answer: a readable page and a way to try again. */
export function renderOutage() {
  return `<div class="lb-page lb-page--state" data-key="page-out">
    ${stateStrip({ heard: 'Not read', rest: '<span class="lb-q">Not read</span>' }, 'outage')}
    <section class="lb-state-card" data-key="out" aria-labelledby="lb-out-h">
      <div class="lb-state-card__words">
        <h2 id="lb-out-h">Hedera’s public record could not be read.</h2>
        <p>The page tries again by itself every 45 seconds.</p>
        <div class="lb-state-card__do"><button type="button" class="lb-btn" data-retry>Try again now</button>${WORDS_PHONE}</div>
      </div>
      ${GHOST}
    </section>
  </div>`;
}
