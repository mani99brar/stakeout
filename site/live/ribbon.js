// The ribbon of the day: one horizontal time line with a lane for each kind of entry. Every call, move, book and
// owner post is a mark in its place; the calls carry their word; the books lane draws what the book was worth, with
// the first and the newest value printed where they belong. Every mark is a button that opens the drawer.
// Marks of one lane too close to tell apart are drawn as one stacked mark that opens the list of them.
// The ribbon shows the record's last 24 hours (all of it when it is shorter); the list under it and the Agent page
// hold the rest. Drawn at the box's own width, again on resize.
import { esc, usd, clock, laneOf, LANE_NAME, index } from './util.js';
import { plain } from '../shared/data/index.js';

const DAY_MS = 24 * 3600 * 1000;
const LANES = ['calls', 'moves', 'books', 'owner', 'trial', 'other'];
const LANE_H = { calls: 82, books: 52 };
const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 360, 720].map((m) => m * 60000);

let ctx2d = null;
function measure(text, font) {
  ctx2d = ctx2d || document.createElement('canvas').getContext('2d');
  ctx2d.font = font;
  return ctx2d.measureText(text).width;
}

/** Which entries the ribbon draws, and the window of time it spans. */
export function ribbonWindow(d) {
  const all = ((d.timeline && d.timeline.list) || []).filter((e) => !['grades'].includes(laneOf(e.kind)) && e.kind !== 'closed');
  if (!all.length) return null;
  const last = Date.parse(all[all.length - 1].at);
  const from = Math.max(Date.parse(all[0].at), last - DAY_MS);
  const list = all.filter((e) => Date.parse(e.at) >= from);
  let t0 = from;
  let t1 = last;
  if (t1 - t0 < 4 * 60000) { const mid = (t0 + t1) / 2; t0 = mid - 2 * 60000; t1 = mid + 2 * 60000; }
  return { list, t0, t1, cut: all.length - list.length };
}

export function drawRibbon(el, d, { fresh = new Set() } = {}) {
  const win = ribbonWindow(d);
  const W = Math.floor(el.clientWidth);
  if (!win || !W) { el.innerHTML = ''; return; }
  const keep = el.contains(document.activeElement) ? document.activeElement.getAttribute('data-k') : null;

  const cs = getComputedStyle(el);
  const wordFont = `700 18px ${cs.getPropertyValue('--font-title') || 'sans-serif'}`;
  const LW = 96; // the lane names
  const x0 = LW + 18;
  const x1 = W - 22;
  const span = win.t1 - win.t0;
  const X = (ms) => x0 + ((ms - win.t0) / span) * (x1 - x0);
  const ix = index(d);
  const last = win.list[win.list.length - 1].at;

  // Group by lane.
  const byLane = new Map();
  for (const e of win.list) {
    const lane = laneOf(e.kind);
    if (!byLane.has(lane)) byLane.set(lane, []);
    byLane.get(lane).push(e);
  }
  const lanes = LANES.filter((l) => byLane.has(l));
  let y = 0;
  const parts = [];
  const names = [];
  const grid = [];

  for (const lane of lanes) {
    const h = LANE_H[lane] || 38;
    const base = y + h - 14; // where the marks sit
    names.push(`<span class="lb-rb__lane" style="top:${y}px;height:${h}px">${esc(LANE_NAME[lane])}</span>`);
    grid.push(`<i class="lb-rb__sep" style="top:${y + h}px"></i>`);
    const items = byLane.get(lane).map((e) => ({ e, x: X(Date.parse(e.at)) }));

    if (lane === 'calls') {
      // Flags with their word, on two rows; a flag that fits on neither joins the one before it.
      const rows = [-Infinity, -Infinity];
      const flags = [];
      for (const it of items) {
        const c = ix.calls.get(Number((/^call:(\d+)$/.exec(it.e.key) || [])[1]));
        const label = c ? c.word : it.e.kind === 'call' ? 'Call' : LANE_NAME[lane];
        const tw = measure(label, wordFont) + 40;
        const flip = it.x + tw > x1 + 18;
        const left = flip ? it.x - tw : it.x;
        let row = rows.findIndex((end) => left > end + 10);
        if (row === -1) {
          const prev = flags[flags.length - 1];
          if (prev) { prev.keys.push(it.e.key); prev.titles.push(title(it.e, c, last)); continue; }
          row = 1;
        }
        rows[row] = left + tw;
        flags.push({ x: it.x, row, flip, label, tone: c ? c.word : null, keys: [it.e.key], titles: [title(it.e, c, last)] });
      }
      for (const f of flags) {
        const top = y + 8 + f.row * 32;
        const many = f.keys.length > 1;
        const k = `calls:${f.keys[0]}`;
        const isNew = f.keys.some((x) => fresh.has(x));
        // The stem and its foot are drawn apart from the button, so only the word takes the click.
        parts.push(`<i class="lb-rb__stem${f.flip ? ' is-flip' : ''}${isNew ? ' is-new' : ''}" style="left:${(f.x - 1).toFixed(1)}px;top:${top}px;height:${base - top + 5}px" aria-hidden="true"></i>`);
        parts.push(`<button type="button" class="lb-rb__flag${f.flip ? ' is-flip' : ''}" data-k="${esc(k)}" data-open="${many ? 'cluster' : 'tl'}" data-arg="${esc(f.keys.join('|'))}"
          style="left:${(f.flip ? f.x - 3 : f.x + 3).toFixed(1)}px;top:${top}px" aria-label="${esc(f.titles.join('; '))}"><span class="lb-rb__word"><i class="lb-sq" data-word="${f.tone ? toneOf(f.tone) : 'other'}"></i>${esc(f.label)}${many ? `<span class="lb-rb__more"> +${f.keys.length - 1}</span>` : ''}</span></button>`);
      }
    } else {
      // Marks only; marks closer than 16px are one stacked mark.
      const groups = [];
      for (const it of items) {
        const g = groups[groups.length - 1];
        if (g && it.x - g.x < 16) { g.keys.push(it.e.key); g.titles.push(title(it.e, null, last)); }
        else groups.push({ x: it.x, keys: [it.e.key], titles: [title(it.e, null, last)], at: it.e.at });
      }
      let line = '';
      if (lane === 'books') {
        // What the book was worth: a step line across the lane, the first and the newest value printed.
        const pts = items.map((it) => ({ x: it.x, p: ix.books.get((it.e.links || []).find((l) => l.kind === 'message')?.id) })).filter((q) => q.p && typeof q.p.valueUsd === 'number');
        if (pts.length) {
          const vals = pts.map((q) => q.p.valueUsd);
          const lo = Math.min(...vals);
          const hi = Math.max(...vals);
          const Y = (v) => (hi > lo ? base - 4 - ((v - lo) / (hi - lo)) * (h - 30) : base - (h - 30) / 2);
          let dPath = '';
          pts.forEach((q, i) => { dPath += i ? `H${q.x.toFixed(1)}V${Y(q.p.valueUsd).toFixed(1)}` : `M${q.x.toFixed(1)},${Y(q.p.valueUsd).toFixed(1)}`; });
          line = `<svg class="lb-rb__book" width="${W}" height="${y + h}" aria-hidden="true" focusable="false"><path d="${dPath}"/></svg>`;
          const first = pts[0];
          const end = pts[pts.length - 1];
          const endText = usd(end.p.valueUsd);
          const endW = measure(endText, `600 18px ${cs.getPropertyValue('--font-data') || 'monospace'}`) + 6;
          const room = end.x + 14 + endW <= W;
          parts.push(`<span class="lb-rb__val" style="left:${(room ? end.x + 14 : end.x - endW - 4).toFixed(1)}px;top:${(Y(end.p.valueUsd) - (room ? 13 : 36)).toFixed(1)}px">${esc(endText)}</span>`);
          if (pts.length > 1 && usd(first.p.valueUsd) !== usd(end.p.valueUsd)) {
            parts.push(`<span class="lb-rb__val lb-rb__val--first" style="left:${Math.max(x0 - 6, first.x - 6).toFixed(1)}px;top:${(Y(first.p.valueUsd) - 34).toFixed(1)}px">${esc(usd(first.p.valueUsd))}</span>`);
          }
          // Move the marks onto the line.
          for (const g of groups) {
            const q = pts.find((z) => Math.abs(z.x - g.x) < 0.5);
            g.y = q ? Y(q.p.valueUsd) : base;
          }
        }
      }
      parts.push(line);
      for (const g of groups) {
        const many = g.keys.length > 1;
        const k = `${lane}:${g.keys[0]}`;
        parts.push(`<button type="button" class="lb-rb__mk${g.keys.some((x) => fresh.has(x)) ? ' is-new' : ''}" data-lane="${lane}" data-k="${esc(k)}" data-open="${many ? 'cluster' : 'tl'}" data-arg="${esc(g.keys.join('|'))}"
          style="left:${g.x.toFixed(1)}px;top:${(g.y ?? base).toFixed(1)}px" aria-label="${esc(g.titles.join('; '))}"><i class="lb-mark${many ? ' is-many' : ''}" data-lane="${lane}"></i></button>`);
      }
    }
    y += h;
  }

  // The time axis: ticks at round times, in UTC.
  const fit = Math.max(2, Math.floor((x1 - x0) / 170));
  const step = STEPS.find((s) => span / s <= fit) || STEPS[STEPS.length - 1];
  const ticks = [];
  for (let t = Math.ceil(win.t0 / step) * step; t <= win.t1; t += step) ticks.push(t);
  const axisY = y;
  for (const t of ticks) {
    const x = X(t);
    grid.push(`<i class="lb-rb__grid" style="left:${x.toFixed(1)}px;height:${axisY}px"></i>`);
    parts.push(`<span class="lb-rb__tick" style="left:${x.toFixed(1)}px;top:${axisY + 8}px">${esc(plain.utcText(t, { date: false }).replace(' UTC', ''))}</span>`);
  }
  names.push(`<span class="lb-rb__lane lb-rb__lane--axis" style="top:${axisY + 8}px">UTC</span>`);
  const H = axisY + 38;

  el.style.height = `${H}px`;
  el.innerHTML = `<div class="lb-rb" style="height:${H}px">${grid.join('')}<i class="lb-rb__axis" style="top:${axisY}px"></i>${names.join('')}${parts.join('')}</div>`;
  if (keep) {
    const again = el.querySelector(`[data-k="${CSS.escape(keep)}"]`);
    if (again) again.focus({ preventScroll: true });
  }
}

const toneOf = (w) => ({ STAY: 'stay', PARTIAL: 'partial', LEAVE: 'leave', 'RE-ENTER': 'enter' }[w] || 'other');

function title(e, c, last) {
  const when = clock(e.at, last);
  return `${when}, ${c ? c.title : e.title}`;
}
