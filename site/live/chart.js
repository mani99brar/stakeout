// The book over time against simply holding, as one chart that answers at a glance. Drawn at the box's own pixel
// size (the SVG's viewBox is its width and height in pixels), so its words stay 17px on every screen. Every value
// is printed beside the point it belongs to, and each line is named at its end; there is no legend and no tooltip.
// The figures are the shared data layer's books (books.chart.points); this file only places them.
import { plain } from '../shared/data/index.js';

const NS = 'http://www.w3.org/2000/svg';
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function textWidth(s, px = 17) {
  // A close guess of the rendered width, to keep labels apart (the data face is about 0.6em a character).
  return String(s).length * px * 0.6;
}

/** drawChart(el, books): fills el with the chart for the books part, or with nothing when there is no series. */
export function drawChart(el, books) {
  const pts = (books && books.chart && books.chart.points) || [];
  const w = Math.floor(el.clientWidth);
  if (!w || pts.length === 0) {
    el.innerHTML = '';
    return;
  }
  const narrow = w < 640;
  // One set of books is one dot: a shorter box, so the dot does not sit alone in a tall empty frame.
  let h = pts.length === 1 ? (narrow ? 200 : 230) : narrow ? 300 : 360;
  // A short sheet (a phone on its side): no taller than the sheet's body, so the chart can be seen whole.
  const body = el.closest('[data-drawer-body]');
  if (body) {
    const cs = getComputedStyle(body);
    const room = body.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    if (room > 0 && room < h) h = Math.max(200, Math.floor(room));
  }
  const padL = narrow ? 8 : 12;
  const padR = narrow ? 140 : 196; // room for the two line names at the right end
  const padT = 48;
  const padB = 60;
  const plotW = Math.max(60, w - padL - padR);
  const plotH = h - padT - padB;

  const t0 = pts[0].t;
  const t1 = pts[pts.length - 1].t;
  const span = t1 - t0;
  const top = Math.max(...pts.map((p) => Math.max(p.value ?? 0, p.hold ?? 0))) || 1;
  const yMax = top * 1.2;
  const X = (t) => (span > 0 ? padL + ((t - t0) / span) * plotW : padL + plotW / 2);
  const Y = (v) => padT + plotH - (Math.max(0, v) / yMax) * plotH;

  const book = pts.filter((p) => typeof p.value === 'number');
  const hold = pts.filter((p) => typeof p.hold === 'number');
  const path = (list, key) => list.map((p, i) => `${i ? 'L' : 'M'}${X(p.t).toFixed(1)},${Y(p[key]).toFixed(1)}`).join(' ');

  // Which points get their value printed: every one while they fit, else the first, the highest, the lowest and the last.
  const room = plotW / Math.max(1, pts.length - 1);
  let show = pts.map((_, i) => i);
  if (pts.length > 2 && room < 64) {
    const vals = pts.map((p) => p.value ?? 0);
    const hi = vals.indexOf(Math.max(...vals));
    const lo = vals.indexOf(Math.min(...vals));
    show = [...new Set([0, hi, lo, pts.length - 1])].sort((a, b) => a - b);
  }

  const parts = [];
  // The ground line at $0, so heights read as amounts from nothing.
  parts.push(`<line class="ch-ground" x1="${padL}" x2="${padL + plotW}" y1="${Y(0)}" y2="${Y(0)}"/>`);
  if (hold.length > 1) parts.push(`<path class="ch-hold" d="${path(hold, 'hold')}"/>`);
  if (book.length > 1) parts.push(`<path class="ch-book" d="${path(book, 'value')}"/>`);
  for (const p of hold) parts.push(`<circle class="ch-hold-dot" cx="${X(p.t)}" cy="${Y(p.hold)}" r="4.5"/>`);
  for (const p of book) parts.push(`<circle class="ch-book-dot" cx="${X(p.t)}" cy="${Y(p.value)}" r="5.5"/>`);

  // Where the drawn lines pass at x (both lines), so a value can be set clear of them.
  const lineYs = (x) => {
    const ys = [];
    for (const [list, key] of [[book, 'value'], [hold, 'hold']]) {
      for (let k = 1; k < list.length; k++) {
        const xa = X(list[k - 1].t);
        const xb = X(list[k].t);
        if (x >= xa && x <= xb && xb > xa) ys.push(Y(list[k - 1][key]) + ((x - xa) / (xb - xa)) * (Y(list[k][key]) - Y(list[k - 1][key])));
      }
    }
    return ys;
  };
  const across = (x, anchor, text) => {
    const tw = textWidth(text);
    const x0 = anchor === 'start' ? x : x - tw / 2;
    return [0, 0.25, 0.5, 0.75, 1].flatMap((f) => lineYs(x0 + f * tw));
  };
  // A value above its dot sits clear above the lines under its whole width; one below sits clear beneath them.
  const aboveY = (x, anchor, text, dotY) => Math.min(dotY - 14, ...across(x, anchor, text).map((y) => y - 8));
  const belowY = (x, anchor, text, dotY) => Math.min(h - padB - 6, Math.max(dotY + 28, ...across(x, anchor, text).map((y) => y + 22)));

  // Values at their points (the last point is named at the end instead). On a narrow chart two points' values can
  // land on each other; a value that would cover one already printed is left out (the sheet prints both lines'
  // newest values, and the books list every one).
  const taken = [];
  const label = (x, y, anchor, text, cls) => {
    const tw = textWidth(text);
    const box = anchor === 'start' ? [x, x + tw] : [x - tw / 2, x + tw / 2];
    if (taken.some((b) => box[0] < b[1] + 2 && b[0] < box[1] + 2 && y - 14 < b[3] + 2 && b[2] < y + 4 + 2)) return;
    taken.push([box[0], box[1], y - 14, y + 4]);
    parts.push(`<text class="${cls}" x="${x}" y="${y}" text-anchor="${anchor}">${esc(text)}</text>`);
  };
  const last = pts.length - 1;
  for (const i of show) {
    if (i === last) continue;
    const p = pts[i];
    const x = X(p.t);
    const yb = Y(p.value);
    const yh = Y(p.hold);
    const bt = plain.usdText(p.value);
    const ht = plain.usdText(p.hold);
    const anchor = i === 0 && span > 0 ? 'start' : 'middle';
    const dx = anchor === 'start' ? -4 : 0;
    if (bt === ht) {
      // One label for both: on the side away from where the line goes next, so the line never runs through it.
      const next = pts[i + 1];
      const prev = pts[i - 1];
      const rising = (next && next.value > p.value) || (!next && prev && prev.value < p.value);
      const valley = prev && next && prev.value > p.value && next.value > p.value;
      const below = (i === 0 && rising) || valley;
      const y = below ? belowY(x + dx, anchor, bt, Math.max(yb, yh)) : aboveY(x + dx, anchor, bt, Math.min(yb, yh));
      label(x + dx, y, anchor, bt, 'ch-val');
    } else {
      // The higher value above both points, the lower one under both, each in its own line's colour.
      const bookHigher = yb <= yh;
      const upper = bookHigher ? bt : ht;
      const lower = bookHigher ? ht : bt;
      const above = aboveY(x + dx, anchor, upper, Math.min(yb, yh));
      const below = belowY(x + dx, anchor, lower, Math.max(yb, yh));
      label(x + dx, bookHigher ? above : below, anchor, bt, 'ch-val');
      label(x + dx, bookHigher ? below : above, anchor, ht, 'ch-val ch-val--hold');
    }
  }

  // The two lines named at their ends, with the newest value: the answer to "better than just holding?"
  const lp = pts[last];
  const ex = X(lp.t) + 14;
  const ybEnd = Y(lp.value);
  const yhEnd = Y(lp.hold);
  const bookName = 'the book';
  const holdName = narrow ? 'just holding' : 'had it just held';
  const bEnd = plain.usdText(lp.value);
  const hEnd = plain.usdText(lp.hold);
  if (bEnd === hEnd) {
    const y = ybEnd;
    parts.push(`<text class="ch-end" x="${ex}" y="${y - 6}">${esc(bEnd)}</text>`);
    parts.push(`<text class="ch-name" x="${ex}" y="${y + 16}">both lines</text>`);
  } else {
    // Keep the two end labels at least 50px apart, the higher value above.
    let yTop = Math.min(ybEnd, yhEnd);
    let yBot = Math.max(ybEnd, yhEnd);
    if (yBot - yTop < 50) {
      const mid = (yTop + yBot) / 2;
      yTop = mid - 25;
      yBot = mid + 25;
    }
    const bookIsTop = ybEnd <= yhEnd;
    const yB = bookIsTop ? yTop : yBot;
    const yH = bookIsTop ? yBot : yTop;
    parts.push(`<text class="ch-end" x="${ex}" y="${yB - 2}">${esc(bEnd)}</text>`);
    parts.push(`<text class="ch-name" x="${ex}" y="${yB + 20}">${bookName}</text>`);
    parts.push(`<text class="ch-end ch-end--hold" x="${ex}" y="${yH - 2}">${esc(hEnd)}</text>`);
    parts.push(`<text class="ch-name" x="${ex}" y="${yH + 20}">${holdName}</text>`);
  }

  // Times under the first and the last point (with the day when the series spans more than one).
  const days = new Set(pts.map((p) => plain.dayText(p.at)));
  const when = (p) => plain.utcText(p.at, { date: days.size > 1 });
  const yT = h - padB + 34;
  if (span > 0) {
    // A time under every labelled point while they fit side by side, else the first and the last.
    const timed = show.filter((i) => i === 0 || i === last);
    const widest = Math.max(...pts.map((p) => textWidth(when(p))));
    const every = show.length > 2 && show.every((i, k) => k === 0 || X(pts[i].t) - X(pts[show[k - 1]].t) > widest + 16);
    for (const i of every ? show : timed) {
      const p = pts[i];
      const label = when(p);
      if (i === 0) parts.push(`<text class="ch-time" x="${X(p.t)}" y="${yT}" text-anchor="start">${esc(label)}</text>`);
      else {
        const x = Math.min(X(p.t), w - 4 - textWidth(label) / 2);
        if (i !== last || x - X(t0) > textWidth(when(pts[0])) + textWidth(label) / 2 + 12) parts.push(`<text class="ch-time" x="${x}" y="${yT}" text-anchor="middle">${esc(label)}</text>`);
      }
    }
  } else {
    parts.push(`<text class="ch-time" x="${X(t0)}" y="${yT}" text-anchor="middle">${esc(when(pts[0]))}</text>`);
  }

  el.innerHTML = `<svg xmlns="${NS}" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true" focusable="false">${parts.join('')}</svg>`;
}
