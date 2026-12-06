// The tape: everything the agent's record holds, told in order (oldest first), a day at a time, with a run of books
// one after another folded into one line. Above it, a strip of its calls as stamps, which grows when a new call
// lands. Every line opens its drawer; its link goes straight to the public explorer. Then the test certificates.
import { esc, ok, usd, clock, day, stamp, wordHtml, CHEVRON, SKEL, whoText, index, callOf, linkHtml, plural, numberWord, lcfirst, list } from './util.js';
import { TRIALS, TRIALS_NOTE } from '../shared/trials.js';
import { NEXT } from './copy.js';
import { plainDate } from '../shared/sets.js';

const unread = '<span class="cr-unread">Could not be read</span>';

/** The record's lines: days, single entries, and runs of books. */
export function tapeRows(d) {
  const out = [];
  let lastDay = null;
  let run = null;
  for (const e of d.timeline.list) {
    const dd = day(e.at);
    if (dd !== lastDay) { out.push({ type: 'day', day: dd }); lastDay = dd; run = null; }
    if (e.kind === 'books') {
      if (run) { run.items.push(e); continue; }
      run = { type: 'books', items: [e] };
      out.push(run);
      continue;
    }
    run = null;
    out.push({ type: 'event', e });
  }
  return out;
}

const SHORT = {
  policy: 'Posted the fingerprint of its policy',
  'ghost-call': 'Trial call, no money moves',
  'heir-candidate': 'Drafted a new version of its judgement',
  handover: 'A new version took the seat',
};

function what(e, ix) {
  const c = callOf(e, ix);
  if (c) return `${wordHtml(c.word)} <span class="cr-tw__v">${esc(c.venueName)}</span> <span class="cr-q">call ${esc(c.seq)}${c.staged ? ', a drill' : ''}</span>`;
  return esc(SHORT[e.kind] || e.title);
}

const MARK = { call: 'call', move: 'move', books: 'books', grade: 'grade', 'ghost-call': 'trial', 'heir-candidate': 'trial', handover: 'trial', closed: 'move' };
const mark = (kind, by) => `<i class="cr-tm" data-m="${MARK[kind] || (/owner/.test(String(by)) ? 'owner' : 'other')}" aria-hidden="true"></i>`;

function counts(d) {
  const tl = d.timeline.list;
  const n = (k) => tl.filter((e) => e.kind === k).length;
  return {
    calls: ok(d.calls) ? d.calls.count ?? d.calls.list.length : n('call'),
    moves: n('move'),
    books: ok(d.books) ? d.books.count ?? d.books.series.length : n('books'),
    grades: n('grade'),
    owner: ok(d.governance) ? d.governance.list.filter((g) => /owner/.test(g.byRole || '')).length : null,
    trials: n('ghost-call'),
  };
}

/** How many of the newest lines the tape shows before the fold, and whether the reader opened it. */
const TAPE_SHOWN = 12;
export const TAPE = { open: false };

export function history(d, fresh = new Set()) {
  const T = d.timeline;
  if (!T || T.state !== 'ok') {
    const v = !T || T.state === 'loading' ? SKEL : unread;
    return `<div class="cr-hist"><dl class="cr-counts">${['Calls', 'Moves of money', 'Books', 'Grades given', 'Owner’s messages'].map((k) => `<div class="cr-ro"><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl>
      ${T && T.state === 'not-read' ? `<button type="button" class="cr-more" data-open="why" data-arg="timeline" data-k="why-timeline">Why it could not be read ${CHEVRON}</button>` : '<div class="cr-tape cr-tape--skel"><span class="cr-skel"></span><span class="cr-skel"></span><span class="cr-skel"></span></div>'}</div>`;
  }
  const net = d.set.network;
  const ix = index(d);
  const c = counts(d);
  const countRows = [['Calls', c.calls], ['Moves of money', c.moves], ['Books', c.books], ['Grades given', c.grades], ['Owner’s messages', c.owner === null ? '—' : c.owner]];
  if (c.trials) countRows.push(['Trial calls', c.trials]);
  const calls = (ok(d.calls) && d.calls.list) || [];
  const stamps = calls.length
    ? `<ol class="cr-stamps" aria-label="Its calls, in order">${calls.map((x, i) => `<li${fresh.has(`call:${x.seq}`) ? ' class="is-new"' : ''}><button type="button" class="cr-stamp" data-open="call" data-arg="${esc(x.seq)}" data-k="stamp-${esc(x.seq)}"${i === calls.length - 1 ? ' data-newest="yes"' : ''}>${wordHtml(x.word)}<span class="cr-stamp__n">${esc(x.seq)}</span></button></li>`).join('')}</ol>`
    : '<p class="cr-state">No call on this record yet</p>';
  let rows = '';
  let more = '';
  if (!T.list.length) rows = '<li class="cr-tday"><p class="cr-state">Nothing is on this record yet</p></li>';
  else {
    const all = tapeRows(d);
    // The newest lines show; the earlier ones fold behind one button, so the page does not grow with every hour.
    const lines = all.filter((r) => r.type !== 'day').length;
    const early = Math.max(0, lines - TAPE_SHOWN);
    let seen = 0;
    const isEarly = all.map((r) => (r.type === 'day' ? false : seen++ < early));
    // A day heading folds with its lines when every line under it is early.
    all.forEach((r, i) => {
      if (r.type !== 'day') return;
      let j = i + 1;
      let anyLate = false;
      while (j < all.length && all[j].type !== 'day') { if (!isEarly[j]) anyLate = true; j++; }
      isEarly[i] = !anyLate;
    });
    const tag = (i) => (isEarly[i] ? ' data-early' : '');
    if (early) more = `<button type="button" class="cr-more cr-tapemore" data-tape-more data-k="tape-more" aria-expanded="${TAPE.open ? 'true' : 'false'}" aria-controls="cr-tape">${TAPE.open ? 'Fold the earlier lines' : `Show the ${esc(early)} earlier ${early === 1 ? 'line' : 'lines'}`} ${CHEVRON}</button>`;
    rows = all.map((r, i) => {
      if (r.type === 'day') return `<li class="cr-tday"${tag(i)}><h3>${esc(r.day)}</h3></li>`;
      if (r.type === 'books') {
        const items = r.items;
        const first = items[0];
        const last = items[items.length - 1];
        const isNew = items.some((e) => fresh.has(e.key));
        const nb = ok(d.books) ? d.books.series.find((b) => `books:${b.seq}` === last.key) : null;
        const label = items.length === 1 ? esc(first.title) : `Published its books ${esc(items.length)} times${nb ? ` <span class="cr-q">newest worth</span> ${esc(usd(nb.valueUsd))}` : ''}`;
        const time = items.length === 1 ? clock(first.at) : `${clock(first.at).replace(' UTC', '')} to ${clock(last.at)}`;
        return `<li class="cr-trow${isNew ? ' is-new' : ''}" data-key="tl-${esc(first.key)}"${tag(i)}><button type="button" class="cr-tw" data-open="tl" data-arg="${esc(items.map((e) => e.key).join('|'))}" data-k="tl-${esc(first.key)}">
          <span class="cr-tw__t">${esc(time)}</span><span class="cr-tw__who">${mark('books')}The agent</span><span class="cr-tw__what">${label}</span>${CHEVRON}
        </button><span class="cr-tw__link">${linkHtml(net, (last.links || [])[0], 'on HashScan')}</span></li>`;
      }
      const e = r.e;
      return `<li class="cr-trow${fresh.has(e.key) ? ' is-new' : ''}" data-key="tl-${esc(e.key)}"${tag(i)}><button type="button" class="cr-tw" data-open="tl" data-arg="${esc(e.key)}" data-k="tl-${esc(e.key)}">
          <span class="cr-tw__t">${esc(clock(e.at))}</span><span class="cr-tw__who">${mark(e.kind, e.by)}${esc(whoText(e.by))}</span><span class="cr-tw__what">${what(e, ix)}</span>${CHEVRON}
        </button><span class="cr-tw__link">${linkHtml(net, (e.links || [])[0], 'on HashScan')}</span></li>`;
    }).join('');
  }
  return `<div class="cr-hist">
    <dl class="cr-counts">${countRows.map(([k, v]) => `<div class="cr-ro"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
    <div class="cr-stampbar"><h3 class="cr-panel__h">Its calls, in order</h3>${stamps}</div>
    <div class="cr-tapehead"><span>Time, UTC</span><span>Who</span><span>What</span><button type="button" class="cr-more cr-more--inline" data-open="tapekey" data-k="tape-key">What the marks mean ${CHEVRON}</button></div>
    ${T.complete === false ? '<p class="cr-state">Older entries are still being read</p>' : ''}
    ${more}
    <ol class="cr-tape${TAPE.open ? ' is-open' : ''}" id="cr-tape">${rows}</ol>
  </div>`;
}

// ------------------------------------------------------------------ the trials, as test certificates

export function trialWhere(t) {
  if (!t.network) return ['Replay of recorded mainnet data', t.dateText || plainDate(t.date)].filter(Boolean).join(' · ');
  return ['Staged test', `Hedera ${t.network}`, t.dateText || plainDate(t.date), t.timeText || ''].filter(Boolean).join(' · ');
}

export function trialCounts() {
  const order = [];
  const byState = new Map();
  for (const t of TRIALS) {
    if (!byState.has(t.state)) { byState.set(t.state, 0); order.push(t.state); }
    byState.set(t.state, byState.get(t.state) + 1);
  }
  const phrase = { done: 'done', running: 'running now', 'being run again': 'being run again' };
  if (order.length === 1) {
    const n = TRIALS.length;
    const ph = phrase[order[0]] || order[0];
    return n === 1 ? `The one trial is ${ph}.` : n === 2 ? `Both trials are ${ph}.` : `All ${numberWord(n)} trials are ${ph}.`;
  }
  const parts = order.map((s) => { const n = byState.get(s); return `${numberWord(n)} ${n === 1 ? 'is' : 'are'} ${phrase[s] || s}`; });
  return `There ${TRIALS.length === 1 ? 'is one trial' : `are ${numberWord(TRIALS.length)} trials`}: ${list(parts)}.`;
}

export function trials() {
  return `<p class="cr-note">${esc(TRIALS_NOTE)}</p>
  <ul class="cr-certs">${TRIALS.map((t) => {
    const steps = t.record && t.record.steps ? t.record.steps.length : 0;
    return `<li class="cr-certli" id="${esc(t.id)}" data-place="${esc(t.id)}"><button type="button" class="cr-cert" data-open="trial" data-arg="${esc(t.id)}" data-k="trial-${esc(t.id)}">
      <span class="cr-cert__title">${esc(t.title)}</span>
      <span class="cr-cert__where">${esc(trialWhere(t))}</span>
      <span class="cr-cert__foot"><span class="cr-cert__state" data-state="${esc(t.state)}"><i aria-hidden="true"></i>${esc(t.stateText || t.state)}</span><span class="cr-q">${steps ? `${plural(steps, 'step')} linked` : 'Nothing to link'}</span>${CHEVRON}</span>
    </button></li>`;
  }).join('')}</ul>`;
}

export function next() {
  return NEXT.map((n) => `<a class="cr-nextlink" data-page-link="${esc(n.page)}"><span class="cr-nextlink__q">${esc(n.q)}${CHEVRON}</span><span class="cr-nextlink__a">${esc(n.a)}</span></a>`).join('');
}

export { lcfirst, stamp };
