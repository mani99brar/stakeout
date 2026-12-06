// The bays below the console, as HTML drawn from the data layer's object. Closed, every part is a field: a label and
// a value, a word, a number or a time, with a drawn reading where one helps. Every field opens the drawer for its
// detail. The only words printed here are the states "still being read", "could not be read" and "not started".
import { esc, usd, usdCap, stamp, wordHtml, gradeHtml, CHEVRON, SKEL, heirOf, plural, linkHtml } from './util.js';
import { stopReading, SWITCH } from './console.js';
import { NEVER, LEAVE, LADDER } from './copy.js';
import { trialWhere } from './tape.js';
import { trialNow } from '../shared/data/heir.js';

const unread = '<span class="cr-unread">Could not be read</span>';
const state = (part) => (!part || part.state === 'loading' ? 'loading' : part.state === 'ok' ? 'ok' : 'not-read');
const pend = (part) => (state(part) === 'loading' ? SKEL : unread);

/** A field: a button with a label, a value and, if any, a drawn reading and a short line under it. */
export function field(k, open, label, value, { arg = '', sub = '', pic = '', tone = '', cls = '' } = {}) {
  return `<button type="button" class="cr-f${cls ? ` ${cls}` : ''}" data-open="${esc(open)}"${arg !== '' ? ` data-arg="${esc(arg)}"` : ''} data-k="${esc(k)}"${tone ? ` data-tone="${tone}"` : ''}>
    <span class="cr-f__label">${label}</span>${CHEVRON}
    <span class="cr-f__value">${value}</span>${pic ? `<span class="cr-f__pic">${pic}</span>` : ''}${sub ? `<span class="cr-f__sub">${sub}</span>` : ''}
  </button>`;
}
/** A readout that opens nothing: a label and a value. */
const ro = (label, value) => `<div class="cr-ro"><dt>${label}</dt><dd>${value}</dd></div>`;
/** A bar of `frac` with its reading printed beside it, never alone. */
const bar = (frac, tone = '') => `<span class="cr-meter"${tone ? ` data-tone="${tone}"` : ''} aria-hidden="true"><i style="width:${(Math.max(0, Math.min(1, frac || 0)) * 100).toFixed(1)}%"></i></span>`;
const LOCK = '<svg class="cr-lock" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M7 11V8a5 5 0 0 1 10 0v3" fill="none" stroke="currentColor" stroke-width="2"/><rect x="5" y="11" width="14" height="10" fill="currentColor"/></svg>';
const TOGGLE_OFF = '<svg class="cr-toggle" viewBox="0 0 44 24" aria-hidden="true" focusable="false"><rect x="1" y="1" width="42" height="22" rx="0" fill="none" stroke="currentColor" stroke-width="2"/><rect x="5" y="5" width="14" height="14" fill="currentColor"/></svg>';

// ------------------------------------------------------------------ who it is, and its written policy

export function who(d) {
  const net = d.set && d.set.network;
  const w = d.who;
  const L = d.leash;
  const rows = [];
  if (state(w) !== 'ok') {
    for (const k of ['Agent', 'Owner', 'Calls topic', 'Books topic', 'Governance topic']) rows.push(ro(k, pend(w)));
  } else {
    rows.push(ro('Agent', linkHtml(net, w.agent)), ro('Owner', linkHtml(net, w.owner)));
    rows.push(ro('Calls topic', linkHtml(net, w.topics.calls)), ro('Books topic', linkHtml(net, w.topics.books)), ro('Governance topic', linkHtml(net, w.topics.governance)));
  }
  rows.push(ro('Network', esc((d.set && d.set.networkLabel) || '—')));
  let pol;
  if (state(L) !== 'ok') pol = { fp: pend(L), match: pend(L), since: pend(L) };
  else if (!L.policy) pol = { fp: 'None posted', match: '—', since: '—' };
  else {
    const p = L.policy;
    pol = {
      fp: linkHtml(net, p.fingerprint, 'the policy fingerprint'),
      match: p.callsMatch === true ? '<span class="cr-ok">Yes</span>' : p.callsMatch === false ? '<span class="cr-alarm">Not every call</span>' : 'No call yet',
      since: `${esc(stamp(p.since))} ${linkHtml(net, p.link, 'on the log')}`,
    };
  }
  return `<div class="cr-who">
    <div class="cr-plate">
      <dl class="cr-plate__rows">${rows.join('')}</dl>
      <button type="button" class="cr-more" data-open="who" data-k="who-more">What these are ${CHEVRON}</button>
    </div>
    <div class="cr-plate cr-plate--policy" id="policy" data-place="policy">
      <h3 class="cr-plate__h">Its written policy</h3>
      <dl class="cr-plate__rows">
        ${ro('Fingerprint', pol.fp)}
        ${ro('Named by every call', pol.match)}
        ${ro('Posted', pol.since)}
      </dl>
      <button type="button" class="cr-more" data-open="policy" data-k="policy-more">What the fingerprint does ${CHEVRON}</button>
    </div>
  </div>`;
}

// ------------------------------------------------------------------ the money

function venueRow(v, d) {
  const g = v.grade;
  const shared = d.now && d.now.sharedAccount;
  let placed;
  if (!v.inLeash) placed = '<span class="cr-q">Watched only</span>';
  else if (d.now && d.now.state === 'loading') placed = SKEL;
  else if (d.now && d.now.state !== 'ok') placed = unread;
  else if (shared) placed = `${esc(usd(v.heldUsd || 0) || '—')} <span class="cr-q">now, shared account</span>`;
  else if (!g) placed = `${esc(usd(v.heldUsd) || 'Not priced')} <span class="cr-q">no grade</span>`;
  else {
    const held = typeof v.heldUsd === 'number' ? v.heldUsd : null;
    const cap = g.capUsd;
    placed = `${cap > 0 ? bar(held === null ? 0 : held / cap, held > cap ? 'alarm' : '') : ''}<span class="cr-vrow__n">${esc(held === null ? 'Not priced' : usd(held))} <span class="cr-q">of</span> ${esc(usdCap(cap))}</span>`;
  }
  const lc = v.lastCall;
  return `<li data-key="venue-${esc(v.venueId)}"><button type="button" class="cr-vrow" data-open="venue" data-arg="${esc(v.venueId)}" data-k="venue-${esc(v.venueId)}">
    <span class="cr-vrow__name">${esc(v.name)}</span>
    <span class="cr-vrow__grade"><span class="cr-sr">grade </span>${g ? gradeHtml(g.letter) : '<span class="cr-q">None</span>'}</span>
    <span class="cr-vrow__placed"><span class="cr-sr">placed </span>${placed}</span>
    <span class="cr-vrow__call"><span class="cr-sr">newest call </span>${lc ? `${wordHtml(lc.word)}` : '<span class="cr-q">No call</span>'}</span>
    ${CHEVRON}
  </button></li>`;
}

export function money(d) {
  const P = d.pools;
  const L = d.leash;
  let venues;
  if (state(P) !== 'ok') venues = `<li><span class="cr-vrow cr-vrow--state">${pend(P)}</span></li>`;
  else if (!P.list.length) venues = '<li><span class="cr-vrow cr-vrow--state">No venue on this record yet</span></li>';
  else venues = P.list.map((v) => venueRow(v, d)).join('');
  let limits;
  if (state(L) !== 'ok') limits = ['In all', 'Moving money', 'Safety floor', 'Paid data', 'Loss stop', 'Signed'].map((k, i) => field(`lim-${i}`, 'limits', esc(k), pend(L))).join('');
  else if (!L.inForce) limits = field('lim-none', 'limits', 'Leash', 'None in force');
  else {
    const f = L.inForce;
    const nb = f.numbers;
    limits = [
      field('lim-total', 'limits', 'In all', esc(usdCap(nb.maxTotalUsd)), { arg: 'total' }),
      field('lim-moving', 'limits', 'Moving money', `<span class="cr-q">up to</span> ${esc(usdCap(nb.maxMovingUsd))}`, { arg: 'moving' }),
      field('lim-floor', 'limits', 'Safety floor', `${esc(nb.securityFloor)} <span class="cr-q">of 100</span>`, { arg: 'floor' }),
      field('lim-data', 'limits', 'Paid data', nb.dataBudgetUsdPerDay > 0 ? `${esc(usdCap(nb.dataBudgetUsdPerDay))} <span class="cr-q">a day</span>` : 'None', { arg: 'data' }),
      field('lim-stop', 'limits', 'Loss stop', typeof f.lossStopPct === 'number' ? `${esc(f.lossStopPct)}%` : 'Off', { arg: 'stop' }),
      field('lim-since', 'limits', 'Signed', `${esc(stamp(f.since))}`, { arg: 'since', sub: `Version ${esc(f.version)}` }),
    ].join('');
  }
  return `<div class="cr-money">
    <div class="cr-venues">
      <div class="cr-thead" aria-hidden="true"><span>Venue</span><span>Grade</span><span>Placed, against its grade’s cap</span><span>Newest call</span></div>
      <ul class="cr-vlist">${venues}</ul>
      <div class="cr-row2">
        ${field('words', 'words', 'Its four words', ['STAY', 'PARTIAL', 'LEAVE', 'RE-ENTER'].map(wordHtml).join(' '), { cls: 'cr-f--words' })}
        ${field('code', 'code', 'What moves the money', 'Code, never the model')}
      </div>
    </div>
    <div class="cr-limits">${limits}</div>
  </div>`;
}

// ------------------------------------------------------------------ the ladder

export function ladder(d) {
  const L = d.leash;
  const tier = state(L) === 'ok' ? L.tier : null;
  const testnet = d.set && d.set.network === 'testnet';
  const rungs = LADDER.rungs.map((r) => {
    const here = tier === r.tier;
    const next = typeof tier === 'number' && r.tier === tier + 1;
    const tag = here ? 'In force' : next ? 'Next' : typeof tier === 'number' && r.tier < tier ? 'Climbed' : 'Locked';
    return `<li class="cr-rung" data-here="${here ? 'yes' : 'no'}" data-next="${next ? 'yes' : 'no'}">
      <span class="cr-rung__tier">Tier ${r.tier}</span>
      <span class="cr-rung__usd">${esc(usdCap(r.usd))}</span>
      <span class="cr-rung__opens">${esc(r.opens)}${r.tier === 5 ? '<span class="cr-q">; each later tier doubles, with no ceiling</span>' : ''}</span>
      ${testnet ? '' : `<span class="cr-rung__tag">${esc(tag)}</span>`}
    </li>`;
  }).join('');
  const tierValue = state(L) !== 'ok' ? pend(L) : typeof tier === 'number' ? `Tier ${esc(tier)}` : testnet ? 'Not stated on testnet' : 'Not stated';
  const reqs = state(L) === 'ok' ? L.requests || [] : null;
  const nb = state(d.books) === 'ok' ? d.books.newest : null;
  const cuts = state(L) === 'ok' ? (L.history || []).filter((h) => h.via !== 'first-leash' && h.via !== 're-arm') : null;
  const readings = {
    hold: nb ? `${esc(usd(nb.valueUsd))} <span class="cr-q">vs</span> ${esc(usd(nb.holdUsd))} <span class="cr-q">held</span>` : pend(d.books),
    net: nb ? `${esc(usd(nb.poolFeesUsd || 0))} <span class="cr-q">pool fees booked</span>` : pend(d.books),
    clean: cuts === null ? pend(L) : cuts.length ? `${plural(cuts.length, 'leash change')} <span class="cr-q">after the first</span>` : 'None on the log',
  };
  const subs = { hold: nb ? `Books of ${esc(stamp(nb.at))}` : '', net: nb ? 'Since its first books' : '', clean: 'Cuts to its leash' };
  const tests = LADDER.tests.map((t) => field(`test-${t.k}`, 'ladder', esc(t.name), readings[t.k], { arg: t.k, sub: subs[t.k], cls: 'cr-f--test' })).join('');
  return `<div class="cr-ladder">
    <ol class="cr-rungs" aria-label="The tiers of its leash">${rungs}</ol>
    <div class="cr-ladder__side">
      ${field('tier', 'ladder', 'Its tier now', tierValue, { sub: reqs ? (reqs.length ? `${plural(reqs.length, 'request')} for more on this record` : 'No request for the next yet') : '' })}
      <p class="cr-side-h">Its own three tests for the next tier</p>
      <div class="cr-tests">${tests}</div>
    </div>
  </div>`;
}

// ------------------------------------------------------------------ locked for good

export function never(d) {
  const net = d.set && d.set.network;
  const locks = NEVER.locks.map((l) => `<li><button type="button" class="cr-lockf" data-open="never" data-arg="${esc(l.k)}" data-k="never-${esc(l.k)}">
      <span class="cr-lockf__icons">${TOGGLE_OFF}${LOCK}</span>
      <span class="cr-lockf__name">${esc(l.name)}</span>
    </button></li>`).join('');
  const C = d.calls;
  let pairs;
  if (state(C) !== 'ok') pairs = `<p class="cr-state">${pend(C)}</p>`;
  else {
    const rows = [];
    for (const c of C.list) {
      for (const r of c.receipts || []) {
        const callT = Date.parse(c.publishedAt);
        const moveT = Date.parse(r.consensusAt);
        if (!Number.isFinite(callT) || !Number.isFinite(moveT)) continue;
        const s = Math.round((moveT - callT) / 1000);
        rows.push({ c, r, s });
      }
    }
    if (!rows.length) pairs = '<p class="cr-state">No money moved on this record</p>';
    else {
      const max = Math.max(60, ...rows.map((x) => Math.abs(x.s)));
      pairs = `<ol class="cr-lag">${rows.map(({ c, r, s }) => `<li class="cr-lag__row" data-late="${s < 0 ? 'yes' : 'no'}">
          <span class="cr-lag__what">Call ${esc(c.seq)} <span class="cr-q">then</span> ${esc((r.actionText || 'a move').toLowerCase())}</span>
          ${bar(Math.abs(s) / max, s < 0 ? 'alarm' : '')}
          <span class="cr-lag__s">${s < 0 ? `<span class="cr-alarm">${Math.abs(s)} s before</span>` : `${s} s after`}</span>
        </li>`).join('')}</ol>`;
    }
  }
  return `<div class="cr-never">
    <ul class="cr-locks" aria-label="What it never does">${locks}</ul>
    <div class="cr-panel cr-panel--lag">
      <h3 class="cr-panel__h">Words before money, on this record</h3>
      ${pairs}
      <button type="button" class="cr-more" data-open="pairs" data-k="pairs-more">Each move beside its call ${CHEVRON}</button>
    </div>
  </div>`;
}

// ------------------------------------------------------------------ what makes it pull out

/** The plain rules' readings now, each from the record. */
export function breakerReadings(d) {
  const L = d.leash;
  const n = d.now;
  const out = {};
  const s = stopReading(d);
  out.stop = s.state === 'ok' ? { v: `Armed, ${esc(usd(Math.max(0, s.room)))} of room`, tone: s.room <= 0 ? 'alarm' : 'ok' }
    : s.state === 'off' ? { v: 'Off', tone: '' } : s.state === 'no-books' ? { v: `Set at ${esc(s.pct)}%`, tone: 'ok' }
      : s.state === 'none' ? { v: 'No leash', tone: '' } : { v: s.state === 'loading' ? SKEL : unread, tone: '' };
  if (!n || n.state !== 'ok') out.range = out.caps = out.listed = { v: n && n.state === 'loading' ? SKEL : unread, tone: '' };
  else {
    const ranged = (n.positions || []).filter((p) => p.range);
    const outOf = ranged.filter((p) => !p.range.inRange).length;
    out.range = !ranged.length ? { v: 'No pool position now', tone: '' } : outOf ? { v: `${outOf} out of range`, tone: 'alarm' } : { v: 'In range', tone: 'ok' };
    if (n.sharedAccount) out.caps = { v: 'Not gauged: shared test account', tone: '' };
    else if (state(L) !== 'ok' || !L.inForce || state(d.pools) !== 'ok') out.caps = { v: state(L) === 'loading' || state(d.pools) === 'loading' ? SKEL : 'Not stated', tone: '' };
    else {
      const over = d.pools.list.filter((v) => v.grade && typeof v.heldUsd === 'number' && v.heldUsd > v.grade.capUsd + 0.005);
      const totalOver = typeof n.placedUsd === 'number' && n.placedUsd > L.inForce.numbers.maxTotalUsd + 0.005;
      out.caps = over.length || totalOver ? { v: 'Above a cap', tone: 'alarm' } : { v: 'Within its caps', tone: 'ok' };
    }
    const held = state(d.pools) === 'ok' ? d.pools.list.filter((v) => (v.held || []).length) : [];
    out.listed = !held.length ? { v: 'Nothing placed now', tone: '' } : held.every((v) => v.inLeash) ? { v: 'Listed', tone: 'ok' } : { v: 'Not listed', tone: 'alarm' };
  }
  out.exit = state(L) !== 'ok' ? { v: pend(L), tone: '' } : L.exitOnly === true ? { v: 'On', tone: 'warn' } : L.exitOnly === false ? { v: 'Off', tone: '' } : { v: 'Not stated', tone: '' };
  return out;
}

export function leave(d) {
  const r = breakerReadings(d);
  const names = { stop: 'Loss stop', range: 'Price leaves the range', listed: 'Venue still on the leash', caps: 'Placed above a cap', exit: 'Owner’s exit-only order' };
  const breakers = Object.keys(names).map((k) => `<li>${field(`rule-${k}`, 'rules', `<span class="cr-lampdot" data-tone="${r[k].tone}" aria-hidden="true"></span>${esc(names[k])}`, r[k].v, { arg: k, cls: 'cr-f--breaker' })}</li>`).join('');
  const C = d.calls;
  const safety = state(C) === 'ok' ? C.list.filter((c) => c.word === 'LEAVE' && c.kind === 'security').length : null;
  const records = LEAVE.records.map((x) => `<li class="cr-watch"><span class="cr-lampdot" aria-hidden="true"></span>${esc(x.name)}</li>`).join('');
  let exits;
  if (state(C) !== 'ok') exits = `<li><span class="cr-vrow cr-vrow--state">${pend(C)}</span></li>`;
  else {
    const list = C.list.filter((c) => c.word === 'LEAVE' || c.word === 'PARTIAL');
    exits = list.length ? list.map((c) => `<li><button type="button" class="cr-erow" data-open="call" data-arg="${esc(c.seq)}" data-k="exit-${esc(c.seq)}">
        ${wordHtml(c.word)}<span class="cr-erow__v">${esc(c.venueName)}</span><span class="cr-erow__by">${c.decidedBy && c.decidedBy.by === 'rule' ? 'A plain rule' : 'Its model'}</span><span class="cr-erow__t">${esc(stamp(c.publishedAt))}</span>${CHEVRON}
      </button></li>`).join('') : '<li><span class="cr-vrow cr-vrow--state">None on this record</span></li>';
  }
  return `<div class="cr-leave">
    <div class="cr-panel">
      <h3 class="cr-panel__h">Rules it checks first, every round</h3>
      <ul class="cr-breakers">${breakers}</ul>
    </div>
    <div class="cr-leave__side">
      ${field('records', 'records', 'Records it watches for', safety === null ? pend(C) : safety ? `${safety} <span class="cr-q">${safety === 1 ? 'LEAVE' : 'LEAVEs'} for a safety reason</span>` : 'None seen', { pic: `<ul class="cr-watches">${records}</ul>` })}
      ${field('always', 'always', 'Taking money out', 'Always runs')}
      <div class="cr-panel cr-panel--exits">
        <h3 class="cr-panel__h">Its exits on this record</h3>
        <ul class="cr-elist">${exits}</ul>
      </div>
    </div>
  </div>`;
}

// ------------------------------------------------------------------ the switch



export function stop(d, trial) {
  const L = d.leash;
  const w = d.who;
  const pos = state(L) !== 'ok' ? 'unknown' : L.exitOnly === true ? 'on' : L.exitOnly === false ? 'off' : 'unknown';
  const position = state(L) !== 'ok' ? pend(L) : pos === 'on' ? '<span class="cr-warn">On</span>' : pos === 'off' ? 'Off' : 'Not stated';
  const ownerOrders = state(d.governance) === 'ok' ? d.governance.list.filter((g) => /owner/.test(g.byRole || '') && g.type !== 'policy' && g.type !== 'leash') : null;
  return `<div class="cr-stop">
    <button type="button" class="cr-switchbox" data-open="switch" data-k="stop-switch" aria-label="The exit-only switch: what throwing it does">
      <span class="cr-switchbox__g" data-pos="${pos}">${SWITCH('cr-bigswitch')}</span>
    </button>
    <div class="cr-fields">
      ${field('stop-pos', 'switch', 'Position now', position)}
      ${field('stop-held', 'owner', 'Who can throw it', 'Its owner', { sub: state(w) === 'ok' ? `Account ${esc(w.owner.text)}` : '&nbsp;' })}
      ${field('stop-how', 'owner', 'How', 'One public order', { sub: 'On the governance topic' })}
      ${field('stop-then', 'switch', 'Carried out', 'At its next round', { sub: 'Within five minutes' })}
      ${field('stop-trial', trial ? 'trial' : 'switch', 'Shown in a trial', trial ? esc(trial.title) : 'None yet', { arg: trial ? trial.id : '', sub: trial ? esc(trialWhere(trial)) : '' })}
      ${field('stop-orders', 'orders', 'His orders on this record', ownerOrders === null ? pend(d.governance) : ownerOrders.length ? `${ownerOrders.length}` : 'None', { sub: ownerOrders && ownerOrders.length ? `Newest ${esc(stamp(ownerOrders[ownerOrders.length - 1].at))}` : '' })}
      ${field('stop-anyone', 'anyone', 'Anyone else', 'Can read, object, go to court', { sub: 'Never change its limits' })}
    </div>
  </div>`;
}

// ------------------------------------------------------------------ the court

const KEYS = `<svg class="cr-keys" viewBox="0 0 240 140" aria-hidden="true" focusable="false">
  <g class="k-slot k-slot--owner"><rect x="16" y="16" width="96" height="96"/><circle cx="64" cy="56" r="12"/><rect x="59" y="62" width="10" height="26"/></g>
  <g class="k-slot k-slot--court"><rect x="128" y="16" width="96" height="96"/><circle cx="176" cy="56" r="12"/><rect x="171" y="62" width="10" height="26"/></g>
  <text class="k-txt" x="64" y="134" text-anchor="middle">owner</text>
  <text class="k-txt" x="176" y="134" text-anchor="middle">court</text>
</svg>`;

export function court(d) {
  const w = d.who;
  const L = d.leash;
  const G = d.governance;
  const seat = state(w) !== 'ok' ? 'unknown' : w.arbitrator ? 'named' : 'empty';
  const reqs = state(L) === 'ok' ? L.requests || [] : null;
  const challenges = state(G) === 'ok' ? G.list.filter((g) => g.type === 'challenge').length : null;
  const rulings = state(G) === 'ok' ? G.list.filter((g) => g.type === 'ruling').length : null;
  const seatValue = state(w) !== 'ok' ? pend(w) : w.arbitrator ? esc(w.arbitrator.text) : 'Not named yet';
  return `<div class="cr-court">
    <button type="button" class="cr-keysbox" data-open="seat" data-k="court-keys" aria-label="The court’s seat: who holds it">
      <span class="cr-keysbox__g" data-seat="${seat}">${KEYS}</span>
    </button>
    <div class="cr-fields">
      ${field('court-seat', 'seat', 'The court’s account', seatValue, { sub: state(w) === 'ok' && w.arbitrator && w.arbitratorNote ? 'The owner holds it on testnet' : state(w) === 'ok' && !w.arbitrator ? 'No ruling counts until then' : '' })}
      ${field('court-reqs', 'requests', 'Asked for a longer leash', reqs === null ? pend(L) : reqs.length ? `${reqs.length}` : 'Never', { sub: 'On this record' })}
      ${field('court-chal', 'requests', 'Objections, rulings', challenges === null ? pend(G) : `${challenges} <span class="cr-q">and</span> ${rulings}`, { sub: 'On this record' })}
      ${field('court-live', 'today', 'Run on a live network', 'Not yet', { sub: 'Tried only on a copy' })}
      ${field('court-case', 'case', 'How a case runs', 'Six steps', { sub: 'From request to ruling' })}
      ${field('court-cost', 'costs', 'What a ruling costs it', 'Its bond, one tier', { sub: 'If it broke its promise' })}
      ${field('court-qs', 'questions', 'What it can be taken to court for', 'Five questions', { sub: 'Each settled from public records' })}
    </div>
  </div>`;
}

// ------------------------------------------------------------------ the heir

const PAIR = `<svg class="cr-pair" viewBox="0 0 200 92" aria-hidden="true" focusable="false">
  <rect class="p-seat" x="20" y="16" width="60" height="60"/>
  <path class="p-heir" d="M120 16h60v60h-60zM135 31v30h30V31z" fill-rule="evenodd"/>
</svg>`;

export function heir(d) {
  const h = heirOf(d);
  const T = d.timeline;
  const st = state(T);
  const drafted = st !== 'ok' ? pend(T) : h.draft ? esc(stamp(h.draft.at)) : 'None on this record';
  const ordered = st !== 'ok' ? pend(T) : h.orders.length ? `Yes, ${esc(stamp(h.orders[h.orders.length - 1].at))}` : 'No order on this record';
  const trials = st !== 'ok' ? pend(T) : h.ghosts.length ? `${h.ghosts.length}` : 'None';
  const run = trialRun(d);
  let ticks = '';
  if (st === 'ok' && h.ghosts.length) {
    const t0 = Date.parse(h.draft ? h.draft.at : h.ghosts[0].at);
    const t1 = Math.max(Date.parse(h.ghosts[h.ghosts.length - 1].at), t0 + 1);
    ticks = `<span class="cr-ticks" aria-hidden="true">${h.ghosts.map((g) => `<i style="left:${(((Date.parse(g.at) - t0) / (t1 - t0)) * 96 + 2).toFixed(1)}%"></i>`).join('')}</span>`;
  }
  return `<div class="cr-heir">
    <button type="button" class="cr-pairbox" data-open="heir" data-k="heir-pair" data-lit="${h.drafts.length ? 'yes' : 'no'}" aria-label="The agent in its seat and the heir: how a new version takes over">
      ${PAIR}
      <span class="cr-pairbox__cap"><span>In the seat</span><span>Heir</span></span>
    </button>
    <div class="cr-fields">
      ${field('heir-draft', 'heir', 'Draft of a new version', drafted)}
      ${field('heir-order', 'heir', 'Ordered by the owner', ordered)}
      ${field('heir-trials', 'heir', 'Trial calls, no money moves', trials, { arg: 'trials', pic: ticks, sub: h.newestGhost ? `Newest ${esc(stamp(h.newestGhost.at))}` : '' })}
      ${field('heir-run', 'heir', 'Its trial run', run.value, { arg: 'run', pic: run.pic, sub: run.sub })}
    </div>
  </div>`;
}

/** The newest trial of a new version and where it stands now (the data layer's `heir` part and its clock). */
export function newestTrial(d) {
  const H = d.heir;
  return H && H.state === 'ok' && H.trials && H.trials.length ? H.trials[0] : null;
}
function trialRun(d, now = Date.now()) {
  const H = d.heir;
  if (!H || H.state !== 'ok') return { value: pend(H), pic: '', sub: '' };
  const t = newestTrial(d);
  if (!t) return { value: 'None on this record', pic: '', sub: '' };
  const n = trialNow(t, now);
  const pic = n.fraction !== null ? `<span class="cr-runbar">${bar(n.fraction)}</span>` : '';
  const sub = n.state === 'running' ? `Ends ${esc(stamp(t.endsAt))}${t.startExact ? '' : ', about'}`
    : n.dueBy ? `Comparison by ${esc(stamp(n.dueBy))}`
    : n.settledAt ? esc(stamp(n.settledAt)) : '';
  return { value: esc(n.value), pic, sub };
}
/** Moves the trial run's reading on without a new read: the time left and its bar. */
export function tickHeir(d) {
  const el = document.querySelector('main [data-k="heir-run"]');
  if (!el || !d || !d.heir || d.heir.state !== 'ok') return;
  const r = trialRun(d);
  const v = el.querySelector('.cr-f__value');
  if (v && v.innerHTML !== r.value) v.innerHTML = r.value;
  const i = el.querySelector('.cr-runbar .cr-meter > i');
  const m = r.pic.match(/width:([\d.]+)%/);
  if (i && m) i.style.width = `${m[1]}%`;
  const sub = el.querySelector('.cr-f__sub');
  if (sub && r.sub && sub.innerHTML !== r.sub) sub.innerHTML = r.sub;
}

