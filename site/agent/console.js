// The console: the first screen. The agent's character and its heir with four readouts, and six instruments, each a
// label, a value and a drawn gauge whose reading is printed beside it. Each instrument is a button that opens its
// drawer. A gauge moves only when the record changes (a short settle as a value arrives); nothing on it moves for show.
import { trialNow } from '../shared/data/heir.js';
import { esc, ok, usd, usdCap, shortAgo, clock, stamp, wordHtml, WORDS, WORD_TONE, CHEVRON, SKEL, heirOf, agentWrites, plural, ms } from './util.js';
import { moodOf, heirMood, petOf } from './pet.js';

const NS = 'http://www.w3.org/2000/svg';
const unread = (why) => `<span class="cr-unread">Could not be read</span>${why ? `<span class="cr-sr"> ${esc(why)}</span>` : ''}`;

// ------------------------------------------------------------------ helpers the drawers share

/** The loss stop as the agent measures it, from its newest published books: the book against its value when the
 *  leash was signed (the start figure of each books). The line itself is the one figure this page works out: start less the leash's percent. */
export function stopReading(d) {
  const L = d.leash;
  const B = d.books;
  if (!ok(L) || !ok(B)) return { state: !L || L.state === 'loading' || !B || B.state === 'loading' ? 'loading' : 'not-read', why: (L && L.why) || (B && B.why) };
  const f = L.inForce;
  if (!f) return { state: 'none' };
  const pct = f.lossStopPct;
  const nb = B.newest;
  if (pct === null || pct === undefined) return { state: 'off', pct: null, book: nb };
  if (!nb || typeof nb.valueUsd !== 'number' || typeof nb.startUsd !== 'number' || !(nb.startUsd > 0)) return { state: 'no-books', pct };
  const line = Math.round(nb.startUsd * (1 - pct / 100) * 100) / 100;
  const room = nb.valueUsd - line;
  const downPct = ((nb.startUsd - nb.valueUsd) / nb.startUsd) * 100;
  return { state: 'ok', pct, book: nb, start: nb.startUsd, value: nb.valueUsd, line, room, downPct, at: nb.at };
}

/** Calls by who decided them: each model the log names, and the plain rules. */
export function deciders(d) {
  const C = d.calls;
  const rows = new Map();
  for (const c of (ok(C) && C.list) || []) {
    const by = c.decidedBy || {};
    const key = by.by === 'rule' ? 'rule' : by.model ? `model:${by.model}` : 'model:?';
    const name = by.by === 'rule' ? 'A plain rule' : by.model || 'A model the log does not name';
    if (!rows.has(key)) rows.set(key, { key, name, rule: by.by === 'rule', seqs: [] });
    rows.get(key).seqs.push(c.seq);
  }
  const list = [...rows.values()].sort((a, b) => (a.rule - b.rule) || b.seqs.length - a.seqs.length);
  if (ok(C) && !list.some((r) => r.rule)) list.push({ key: 'rule', name: 'A plain rule', rule: true, seqs: [] });
  return list;
}

/** Calls by word, in the policy's order. */
export function wordCounts(d) {
  const out = Object.fromEntries(WORDS.map((w) => [w, 0]));
  for (const c of (ok(d.calls) && d.calls.list) || []) if (c.word in out) out[c.word] += 1;
  return out;
}

/** The window the heartbeat draws: 12 hours to now, or to the newest write of a record that has gone quiet. */
export function beatWindow(d, now = Date.now()) {
  const writes = agentWrites(d);
  const newest = writes.length ? ms(writes[writes.length - 1].at) : NaN;
  const span = 12 * 3600 * 1000;
  const toNow = !Number.isFinite(newest) || now - newest < span - 3600 * 1000;
  const t1 = toNow ? now : newest + 3600 * 1000;
  return { t0: t1 - span, t1, toNow, writes: writes.filter((e) => ms(e.at) >= t1 - span && ms(e.at) <= t1) };
}

/** How the character looks, from the record alone: its mood (pet.js) and its heir (null when there is none). The
 *  page's own states map onto its moods: not started, still reading (the log not read yet), and not read (the record,
 *  or both its account and its log, could not be read). */
export function petLook(d, mode, now = Date.now()) {
  if (mode === 'waiting') return { mood: moodOf(d || {}, 'empty', now), heir: null };
  if (!d || mode === 'loading') return { mood: moodOf(null, 'loading', now), heir: null };
  if (mode === 'outage' || (d.now && d.now.state === 'not-read' && d.timeline && d.timeline.state === 'not-read')) return { mood: moodOf(d, 'outage', now), heir: null };
  if (!ok(d.timeline) && d.timeline && d.timeline.state === 'loading') return { mood: moodOf(null, 'loading', now), heir: null };
  return { mood: moodOf(d, 'view', now), heir: heirMood(d) };
}

/** The look in words, for the button's label and the head of its drawer. */
export function petWords(look) {
  const m = look.mood;
  const line = m.line ? `${m.line}${/[.…]$/.test(m.line) ? '' : '.'}` : '';
  return [`${m.title}.`, line, look.heir ? 'Its heir stands beside it: a draft new version of its judgement is on the record.' : null].filter(Boolean);
}

// ------------------------------------------------------------------ the readouts beside the character

export function readouts(d, mode) {
  const rows = [];
  const net = d && d.set ? d.set.networkLabel : null;
  if (mode === 'waiting') {
    rows.push(['Watching', esc(net || 'Hedera mainnet')], ['First entry', 'Not started'], ['Tier', '—'], ['Heir', 'None']);
  } else if (!d || mode === 'loading') {
    rows.push(['Watching', esc(net || '—')], ['First entry', SKEL], ['Tier', SKEL], ['Heir', SKEL]);
  } else {
    const T = d.timeline;
    const first = ok(T) && T.list.length ? T.list[0] : null;
    const since = first ? `<span data-since>${esc(stamp(first.at))}</span>` : ok(T) ? 'Nothing yet' : T && T.state === 'loading' ? SKEL : unread(T && T.why);
    const L = d.leash;
    const tier = ok(L) ? (typeof L.tier === 'number' ? `Tier ${esc(L.tier)}` : 'Not stated') : L && L.state === 'loading' ? SKEL : unread(L && L.why);
    const h = heirOf(d);
    const run = d.heir && d.heir.state === 'ok' && d.heir.trials && d.heir.trials[0] ? trialNow(d.heir.trials[0], Date.now()) : null;
    const heir = !h.known ? (T && T.state === 'loading' ? SKEL : unread()) : h.handovers.length ? 'Took the seat' : run && run.state === 'running' ? `On trial, ${esc(run.value)}` : h.drafts.length ? `Drafted ${esc(stamp(h.draft.at))}` : 'None drafted';
    rows.push(['Watching', esc(net || '—')], ['First entry', since], ['Tier', tier], ['Heir', heir]);
  }
  return rows.map(([k, v]) => `<div class="cr-ro"><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('');
}

// ------------------------------------------------------------------ instrument 1: the leash used (an arc dial)

function dialModel(d) {
  const L = d.leash;
  const n = d.now;
  if (!ok(L)) return { state: L && L.state === 'not-read' ? 'not-read' : 'loading', why: L && L.why };
  const f = L.inForce;
  if (!f) return { state: 'none', why: L.sentence };
  const total = f.numbers.maxTotalUsd;
  const caps = Object.entries(f.numbers.maxUsdByGrade || {}).filter(([g, v]) => g !== 'D' && v > 0 && v < total).map(([g, v]) => ({ g, v }));
  const m = { state: 'ok', total, caps, placed: null, shared: false, nowState: n ? n.state : 'loading', why: n && n.why };
  if (n && n.state === 'ok') {
    m.shared = !!n.sharedAccount;
    m.placed = typeof n.placedUsd === 'number' ? n.placedUsd : null;
    m.placedText = n.placedText;
  }
  return m;
}

function arcPath(cx, cy, r, a0, a1) {
  const p = (a) => [cx + r * Math.cos(a), cy - r * Math.sin(a)];
  const [x0, y0] = p(a0);
  const [x1, y1] = p(a1);
  return `M${x0.toFixed(2)},${y0.toFixed(2)} A${r},${r} 0 0 1 ${x1.toFixed(2)},${y1.toFixed(2)}`;
}

/** Draws the dial's fixed parts for its width; the needle and the fill are set by setDial. */
function drawDial(box, m) {
  const W = Math.max(200, Math.round(box.clientWidth || 280));
  const H = 150;
  const sig = `${W}|${m.state}|${m.total}|${m.caps.map((c) => c.g + c.v).join(',')}`;
  if (box.dataset.sig === sig && box.querySelector('svg')) return { svg: box.querySelector('svg'), fresh: false };
  box.dataset.sig = sig;
  const cx = W / 2;
  const cy = H - 24;
  // Room for the cap labels at the sides and over the top of the arc.
  const r = Math.max(36, Math.min(W / 2 - 72, cy - 40));
  const parts = [];
  parts.push(`<path class="g-track" d="${arcPath(cx, cy, r, Math.PI, 0)}"/>`);
  parts.push(`<path class="g-fill" d="${arcPath(cx, cy, r, Math.PI, 0)}" pathLength="100" stroke-dasharray="0 100"/>`);
  for (const c of m.caps) {
    const a = Math.PI - (c.v / m.total) * Math.PI;
    const ci = Math.cos(a);
    const si = Math.sin(a);
    parts.push(`<line class="g-cap" x1="${(cx + (r - 12) * ci).toFixed(1)}" y1="${(cy - (r - 12) * si).toFixed(1)}" x2="${(cx + (r + 12) * ci).toFixed(1)}" y2="${(cy - (r + 12) * si).toFixed(1)}"/>`);
    const lx = cx + (r + 18) * ci;
    const ly = cy - (r + 18) * si + (si > 0.8 ? -4 : 6);
    parts.push(`<text class="g-lab" x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${ci < -0.2 ? 'end' : ci > 0.2 ? 'start' : 'middle'}">${esc(c.g)} ${esc(usdCap(c.v))}</text>`);
  }
  // The scale is printed only when the leash is read: no made-up end figure while it is not.
  if (m.state === 'ok') {
    parts.push(`<text class="g-lab g-lab--end" x="${(cx - r).toFixed(1)}" y="${cy + 22}" text-anchor="middle">$0</text>`);
    parts.push(`<text class="g-lab g-lab--end" x="${(cx + r).toFixed(1)}" y="${cy + 22}" text-anchor="middle">${esc(usdCap(m.total))}</text>`);
  }
  parts.push(`<g class="g-needle" style="transform-origin:${cx}px ${cy}px;transform:rotate(0deg)"><line x1="${cx}" y1="${cy}" x2="${(cx - r + 6).toFixed(1)}" y2="${cy}"/><circle cx="${cx}" cy="${cy}" r="7"/></g>`);
  box.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true" focusable="false">${parts.join('')}</svg>`;
  return { svg: box.querySelector('svg'), fresh: true };
}

function setDial(box, m) {
  const { svg, fresh } = drawDial(box, m);
  if (!svg) return;
  // A redraw for a new width shows the reading at once; a reading that arrives settles from where it was.
  const still = fresh && box.dataset.still === '1';
  delete box.dataset.still;
  if (still) svg.classList.add('is-still');
  else if (fresh) getComputedStyle(svg.querySelector('.g-needle')).transform;
  const frac = m.state === 'ok' && !m.shared && typeof m.placed === 'number' ? Math.max(0, Math.min(1, m.placed / m.total)) : null;
  svg.dataset.over = m.placed > m.total ? 'yes' : 'no';
  svg.querySelector('.g-fill').setAttribute('stroke-dasharray', `${frac === null ? 0 : (frac * 100).toFixed(2)} 100`);
  const needle = svg.querySelector('.g-needle');
  needle.style.opacity = frac === null ? '0' : '1';
  needle.style.transform = `rotate(${frac === null ? 0 : (frac * 180).toFixed(2)}deg)`;
  if (still) requestAnimationFrame(() => requestAnimationFrame(() => svg.classList.remove('is-still')));
}

function dialText(m) {
  if (m.state === 'loading') return { value: SKEL, sub: '&nbsp;' };
  if (m.state === 'not-read') return { value: unread(m.why), sub: '&nbsp;' };
  if (m.state === 'none') return { value: 'No leash', sub: 'None in force on this record' };
  const of = `<span class="cr-q">of</span> ${esc(usdCap(m.total))}`;
  if (m.nowState === 'loading') return { value: `${SKEL} ${of}`, sub: 'Placed, against its leash' };
  if (m.nowState !== 'ok') return { value: `${unread(m.why)}`, sub: `Its leash: ${esc(usdCap(m.total))} in all` };
  if (m.shared) return { value: `${esc(m.placedText || '—')} <span class="cr-q">placed now</span>`, sub: 'Shared test account: not gauged' };
  if (m.placed === null) return { value: `<span class="cr-q">Not priced</span> ${of}`, sub: 'Placed, against its leash' };
  return { value: `${esc(m.placedText)} ${of}`, sub: m.placed > m.total ? '<span class="cr-alarm">Over its leash</span>' : 'Placed, against its leash' };
}

// ------------------------------------------------------------------ instrument 2: room before the loss stop

function drawStop(box, s) {
  const W = Math.max(200, Math.round(box.clientWidth || 280));
  const H = 104;
  const pad = 8;
  const y = 46;
  const parts = [`<line class="g-axis" x1="${pad}" y1="${y}" x2="${W - pad}" y2="${y}"/>`];
  if (s.state === 'ok') {
    // The scale: from a little under the stop line to a little over the higher of the start and the book.
    const top = Math.max(s.start, s.value);
    const lo = s.line - (top - s.line) * 0.12;
    const hi = top + (top - s.line) * 0.12;
    const X = (v) => pad + ((v - lo) / (hi - lo)) * (W - pad * 2);
    const xl = X(s.line);
    const xs = X(s.start);
    const xb = X(Math.max(lo, Math.min(hi, s.value)));
    parts.push(`<rect class="g-room" x="${Math.min(xl, xb).toFixed(1)}" y="${y - 9}" width="${Math.abs(xb - xl).toFixed(1)}" height="18"/>`);
    parts.push(`<line class="g-stopline" x1="${xl.toFixed(1)}" y1="${y - 26}" x2="${xl.toFixed(1)}" y2="${y + 22}"/>`);
    parts.push(`<text class="g-lab g-lab--alarm" x="${xl.toFixed(1)}" y="${y + 30}" text-anchor="start">stop ${esc(usd(s.line))}</text>`);
    parts.push(`<line class="g-start" x1="${xs.toFixed(1)}" y1="${y - 14}" x2="${xs.toFixed(1)}" y2="${y + 14}"/>`);
    parts.push(`<text class="g-lab g-lab--start" x="${xs.toFixed(1)}" y="${y + 30}" text-anchor="end">start ${esc(usd(s.start))}</text>`);
    parts.push(`<g class="g-mark" style="transform:translateX(${xb.toFixed(1)}px)"><path d="M0,${y - 12} l-7,-12 h14 z"/><line x1="0" y1="${y - 12}" x2="0" y2="${y + 12}"/></g>`);
    parts.push(`<text class="g-lab g-lab--ink" x="${xb.toFixed(1)}" y="${y - 28}" text-anchor="${xb > W * 0.6 ? 'end' : xb < W * 0.3 ? 'start' : 'middle'}">book ${esc(usd(s.value))}</text>`);
  } else if (s.state === 'off') {
    parts.push(`<text class="g-lab" x="${W / 2}" y="${y + 30}" text-anchor="middle">no stop line</text>`);
  }
  const key = s.state === 'ok' ? `${s.value}|${s.line}` : s.state;
  const html = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true" focusable="false">${parts.join('')}</svg>`;
  if (box.dataset.html === html) { delete box.dataset.still; return; }
  const settle = s.state === 'ok' && box.dataset.key !== key && box.dataset.still !== '1';
  box.dataset.html = html;
  box.dataset.key = key;
  delete box.dataset.still;
  box.innerHTML = html;
  // Where the stop and start labels would touch, the start label takes the row under.
  const a = box.querySelector('.g-lab--alarm');
  const b = box.querySelector('.g-lab--start');
  if (a && b) {
    const ra = a.getBBox();
    const rb = b.getBBox();
    if (ra.x + ra.width + 10 > rb.x && rb.x + rb.width + 10 > ra.x) b.setAttribute('y', String(y + 52));
  }
  if (settle) box.querySelector('svg').classList.add('is-settling');
}

function stopText(s) {
  if (s.state === 'loading') return { value: SKEL, sub: '&nbsp;' };
  if (s.state === 'not-read') return { value: unread(s.why), sub: '&nbsp;' };
  if (s.state === 'none') return { value: 'No leash', sub: 'No stop without one' };
  if (s.state === 'off') return { value: 'Off', sub: 'The leash in force sets none' };
  if (s.state === 'no-books') return { value: `<span class="cr-q">Set at</span> ${esc(s.pct)}%`, sub: 'No books on the log yet' };
  if (s.room <= 0) return { value: '<span class="cr-alarm">At the line</span>', sub: `Books of ${esc(stamp(s.at))}` };
  return { value: `${esc(usd(s.room))} <span class="cr-q">of room</span>`, sub: `Down ${esc(Math.max(0, s.downPct).toFixed(1))}% · stops at ${esc(s.pct)}%` };
}

// ------------------------------------------------------------------ instrument 3: its newest call (four lamps)

function callsPanel(d) {
  const C = d.calls;
  if (!C || C.state === 'loading') return { value: SKEL, sub: '&nbsp;', lamps: lamps(null, null) };
  if (C.state !== 'ok') return { value: unread(C.why), sub: '&nbsp;', lamps: lamps(null, null) };
  const c = C.newest;
  const counts = wordCounts(d);
  if (!c) return { value: 'None yet', sub: 'No call on this record', lamps: lamps(counts, null) };
  return {
    value: wordHtml(c.word),
    sub: `${esc(c.venueName)} · <span data-ago="${esc(c.publishedAt || c.at)}">${esc(shortAgo(c.publishedAt || c.at))}</span>`,
    lamps: lamps(counts, c.word),
  };
}
function lamps(counts, lit) {
  return `<span class="cr-lamps">${WORDS.map((w) => `<span class="cr-lamp" data-word="${WORD_TONE[w]}"${w === lit ? ' data-lit="yes"' : ''}><i aria-hidden="true"></i><span class="cr-lamp__w">${esc(w)}</span><span class="cr-lamp__n">${counts ? counts[w] : '–'}</span></span>`).join('')}</span>`;
}

// ------------------------------------------------------------------ instrument 4: who decided its calls

function decidePanel(d) {
  const C = d.calls;
  if (!C || C.state === 'loading') return { value: SKEL, sub: '&nbsp;', rows: '' };
  if (C.state !== 'ok') return { value: unread(C.why), sub: '&nbsp;', rows: '' };
  const rows = deciders(d);
  const total = C.list.length;
  const byModel = rows.filter((r) => !r.rule).reduce((n, r) => n + r.seqs.length, 0);
  const max = Math.max(1, ...rows.map((r) => r.seqs.length));
  const nb = ok(d.books) && d.books.newest;
  const cost = nb && typeof nb.modelCostUsd === 'number' ? `Model cost so far ${esc(usd(nb.modelCostUsd))}, an estimate` : ok(d.books) ? 'No model cost in its books yet' : d.books && d.books.state === 'loading' ? '&nbsp;' : 'Its books could not be read';
  return {
    value: total ? `${byModel} <span class="cr-q">of ${total} by its model</span>` : 'None yet',
    sub: cost,
    rows: `<span class="cr-bars">${rows.map((r) => `<span class="cr-bar" data-rule="${r.rule ? 'yes' : 'no'}"><span class="cr-bar__name">${esc(r.name)}</span><span class="cr-bar__track"><i style="width:${((r.seqs.length / max) * 100).toFixed(1)}%"></i></span><span class="cr-bar__n">${r.seqs.length}</span></span>`).join('')}</span>`,
  };
}

// ------------------------------------------------------------------ instrument 5: the heartbeat

function drawBeat(box, d, now = Date.now(), read = true) {
  const W = Math.max(200, Math.round(box.clientWidth || 280));
  const H = 96;
  const base = 58;
  const win = beatWindow(d, now);
  const X = (t) => 6 + ((t - win.t0) / (win.t1 - win.t0)) * (W - 12);
  const parts = [`<line class="g-axis" x1="0" y1="${base}" x2="${W}" y2="${base}"/>`];
  if (!read) {
    // No hours under a trace that was not read.
    box.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true" focusable="false">${parts.join('')}</svg>`;
    return win;
  }
  // Hour marks every three hours, printed while they fit.
  const step = W < 300 ? 6 : 3;
  const first = Math.ceil(win.t0 / 3600000 / step) * step;
  for (let hr = first; hr * 3600000 <= win.t1; hr += step) {
    const x = X(hr * 3600000);
    if (x < 26 || x > W - (win.toNow ? 52 : 26)) continue;
    parts.push(`<g class="g-hourmark"><line class="g-hour" x1="${x.toFixed(1)}" y1="${base + 2}" x2="${x.toFixed(1)}" y2="${base + 8}"/>`);
    parts.push(`<text class="g-lab g-lab--mono" x="${x.toFixed(1)}" y="${base + 30}" text-anchor="middle">${String((hr % 24 + 24) % 24).padStart(2, '0')}:00</text></g>`);
  }
  if (win.toNow) parts.push(`<text class="g-lab g-lab--mono g-now" x="${W - 2}" y="${base + 30}" text-anchor="end">now</text>`);
  const tall = { call: 44, books: 30, move: 24 };
  win.writes.forEach((e, i) => {
    const x = X(ms(e.at));
    const hgt = tall[e.kind] || 16;
    const newest = i === win.writes.length - 1;
    parts.push(`<path class="g-spike${newest ? ' g-spike--new' : ''}" d="M${(x - 4).toFixed(1)},${base} L${x.toFixed(1)},${base - hgt} L${(x + 4).toFixed(1)},${base}"/>`);
  });
  box.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true" focusable="false">${parts.join('')}</svg>`;
  // An hour printed too close to "now" (the font differs by theme) is dropped with its tick.
  const nowLab = box.querySelector('.g-now');
  if (nowLab && nowLab.getBBox) {
    const left = nowLab.getBBox().x;
    box.querySelectorAll('.g-hourmark').forEach((g) => {
      const t = g.querySelector('text');
      try { const b = t.getBBox(); if (b.width && b.x + b.width > left - 8) g.remove(); } catch { /* not laid out yet */ }
    });
  }
  return win;
}

function beatText(d) {
  const n = d.now;
  const T = d.timeline;
  if (!n || (n.state === 'loading' && !n.lastWriteAt)) return { value: SKEL, sub: '&nbsp;' };
  if (!n.lastWriteAt && n.state !== 'ok') return { value: unread(n.why), sub: '&nbsp;' };
  if (!n.lastWriteAt) return { value: 'Nothing yet', sub: 'No message on its topics' };
  const win = ok(T) ? beatWindow(d) : null;
  const count = win ? `${plural(win.writes.length, 'write')} in ${win.toNow ? 'the last' : 'its last'} 12 h` : T && T.state === 'loading' ? '&nbsp;' : 'Its record could not be read';
  return { value: `<span class="cr-beat" data-ended="${d.set.ended ? 'yes' : 'no'}" aria-hidden="true"></span><span data-ago="${esc(n.lastWriteAt)}">${esc(shortAgo(n.lastWriteAt))}</span>`, sub: count };
}

// ------------------------------------------------------------------ instrument 6: the exit-only switch

/** The guarded switch: a lever in a slot under a hinged guard, "off" printed at one end and "on" at the other. */
export const SWITCH = (cls) => `<svg class="${cls}" viewBox="0 0 240 96" aria-hidden="true" focusable="false">
  <rect class="sw-plate" x="2" y="2" width="236" height="92"/>
  <text class="sw-txt sw-txt--off" x="29" y="54" text-anchor="middle">off</text>
  <text class="sw-txt sw-txt--on" x="212" y="54" text-anchor="middle">on</text>
  <rect class="sw-slot" x="68" y="38" width="104" height="20"/>
  <g class="sw-lever"><rect x="72" y="30" width="36" height="36"/></g>
  <g class="sw-guard"><path d="M58 20 H182 V76 H58 Z"/><line x1="58" y1="20" x2="182" y2="20"/></g>
</svg>`;

function switchText(d) {
  const L = d.leash;
  const w = d.who;
  if (!L || L.state === 'loading') return { value: SKEL, sub: '&nbsp;', court: '&nbsp;', pos: 'unknown' };
  if (L.state !== 'ok') return { value: unread(L.why), sub: '&nbsp;', court: '&nbsp;', pos: 'unknown' };
  const on = L.exitOnly === true;
  const off = L.exitOnly === false;
  const court = ok(w) ? (w.arbitrator ? `Court seat: ${esc(w.arbitrator.text)}` : 'Court seat: not named yet') : '&nbsp;';
  const owner = ok(w) ? `Held by the owner, ${esc(w.owner.text)}` : 'Held by the owner';
  return {
    value: on ? '<span class="cr-warn">On</span> <span class="cr-q">out only</span>' : off ? 'Off' : '<span class="cr-q">Not stated</span>',
    sub: owner,
    court,
    pos: on ? 'on' : off ? 'off' : 'unknown',
  };
}

// ------------------------------------------------------------------ drawing the console

function inst(el, { value, sub, extra }) {
  if (!el) return;
  const v = el.querySelector('[data-v]');
  const s = el.querySelector('[data-s]');
  if (v && v.innerHTML !== value) v.innerHTML = value;
  if (s && s.innerHTML !== sub) s.innerHTML = sub;
  if (extra) {
    const x = el.querySelector('[data-x]');
    if (x && x.innerHTML !== extra) x.innerHTML = extra;
  }
}

/** Fill the console from the newest object (or the loading and waiting states with d = null). */
export function drawConsole(root, d, mode) {
  const q = (k) => root.querySelector(`[data-k="${k}"]`);
  const face = root.querySelector('[data-face]');
  const look = petLook(d, mode);
  const pet = petOf(face);
  if (pet) { pet.set(look.mood); pet.heir(look.heir); }
  const faceBtn = root.querySelector('[data-k="face"]');
  if (faceBtn) faceBtn.setAttribute('aria-label', `Why it looks this way. ${petWords(look).join(' ')}`);
  const ro = root.querySelector('[data-slot="readouts"]');
  const roHtml = readouts(d, mode);
  if (ro && ro.innerHTML !== roHtml) ro.innerHTML = roHtml;

  const D = d || { set: {}, now: { state: 'loading' }, leash: { state: 'loading' }, books: { state: 'loading' }, calls: { state: 'loading' }, timeline: { state: 'loading' }, who: { state: 'loading' } };
  const waiting = mode === 'waiting';

  // 1. the leash used
  const dm = waiting ? { state: 'none' } : dialModel(D);
  const t1 = waiting ? { value: 'Not started', sub: 'No leash on mainnet yet' } : dialText(dm);
  inst(q('i-placed'), t1);
  const dialBox = q('i-placed') && q('i-placed').querySelector('[data-g]');
  if (dialBox) {
    if (dm.state === 'ok') setDial(dialBox, dm);
    else setDial(dialBox, { state: dm.state, total: 1, caps: [], placed: null });
  }

  // 2. the loss stop
  const s = waiting ? { state: 'none' } : stopReading(D);
  inst(q('i-stop'), waiting ? { value: 'Not started', sub: '&nbsp;' } : stopText(s));
  const stopBox = q('i-stop') && q('i-stop').querySelector('[data-g]');
  if (stopBox) drawStop(stopBox, s);

  // 3. the newest call
  const cp = waiting ? { value: 'None yet', sub: '&nbsp;', lamps: lamps(null, null) } : callsPanel(D);
  inst(q('i-call'), { value: cp.value, sub: cp.sub, extra: cp.lamps });
  const callBtn = q('i-call');
  if (callBtn) callBtn.setAttribute('data-arg', D.calls && D.calls.newest ? String(D.calls.newest.seq) : '');

  // 4. who decided
  const dp = waiting ? { value: 'None yet', sub: '&nbsp;', rows: '' } : decidePanel(D);
  inst(q('i-decide'), { value: dp.value, sub: dp.sub, extra: dp.rows || '<span class="cr-bars"></span>' });

  // 5. the heartbeat
  const bt = waiting ? { value: 'Not started', sub: '&nbsp;' } : beatText(D);
  inst(q('i-beat'), bt);
  const beatBox = q('i-beat') && q('i-beat').querySelector('[data-g]');
  if (beatBox) drawBeat(beatBox, waiting || !ok(D.timeline) ? { timeline: { list: [] }, set: {} } : D, Date.now(), !waiting && ok(D.timeline));

  // 6. the switch
  const sw = waiting ? { value: 'Not started', sub: 'Held by the owner', court: '&nbsp;', pos: 'unknown' } : switchText(D);
  inst(q('i-switch'), { value: sw.value, sub: sw.sub, extra: sw.court });
  const swBox = q('i-switch') && q('i-switch').querySelector('[data-g]');
  if (swBox) {
    if (!swBox.querySelector('svg')) swBox.innerHTML = SWITCH('cr-switch');
    swBox.querySelector('svg').dataset.pos = sw.pos;
  }
}

/** Redraw the drawn parts for a new width (the values stay). */
export function resizeConsole(root, d, mode) {
  for (const box of root.querySelectorAll('[data-g]')) { box.removeAttribute('data-sig'); box.dataset.still = '1'; }
  drawConsole(root, d, mode);
}

export { CHEVRON };
