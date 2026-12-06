// The page: the shared layout of copy and object, and a director that turns the reader's scroll into a beat of
// the story. Each beat holds still for most of its stretch of scroll, then moves to the next one: the scene is a
// function of the scroll position, so it is the same wherever the reader stops.
// The top bar, its Dark switch and the theme are the site's shared parts (../../shared/): ?theme=signal or
// ?theme=second-watch shows one theme without storing it (../shared/theme/boot.js, in the head).
import { getTheme, setTheme } from '../../shared/shell.js';
import { SITE } from '../../shared/config.js';
import { POSES, LABELS, PHONE_LABELS, FLAT, LINKS } from './beats.js';
import { createStepper } from './step.js';

const root = document.documentElement;
const params = new URLSearchParams(location.search);

// The close's link to the code: the repository from the site's config, shown only once it is set.
const codeLink = document.querySelector('a[data-site-link="repo"]');
if (codeLink && SITE.links && SITE.links.repo) {
  codeLink.href = SITE.links.repo;
  codeLink.hidden = false;
}

const reduced = matchMedia('(prefers-reduced-motion: reduce)');
// Three layouts. Wide: one sheet, copy and object side by side (every window 1180px wide or more, and 861px or more
// that is also 501px tall or more). Side: a short window under 1180px wide, a phone on its side: the picture in a
// column on the left, the copy beside it. Band: everything else, a phone held upright or a tablet: the picture in a
// band on top, the copy passing under it. css/site.css uses the same three queries.
const wide = matchMedia('(min-width: 1180px), (min-width: 861px) and (min-height: 501px)');
const side = matchMedia('(max-width: 1179px) and (max-height: 500px) and (orientation: landscape)');
const headline = params.get('hero') === 'headline';
if (headline) root.classList.add('hero-headline');
// Testing switch: ?flat shows the page as it is without WebGL. Nothing else turns it on.
const FORCE_FLAT = params.has('flat');
// ?scroll=free: the page scrolls freely, as an ordinary page does. Without it, one gesture moves one beat (js/step.js).
const FREE = params.get('scroll') === 'free';

const stageEl = document.getElementById('stage');
const openPanel = document.querySelector('.scene--open .scene__panel');
const h1 = document.getElementById('h-open');
const cue = document.getElementById('cue');
const band = document.getElementById('band');
const rules = document.getElementById('rules');
const panels = [...document.querySelectorAll('.scene__panel')];
const partsEl = document.getElementById('parts');

// ---------------------------------------------------------------- the shared layout
// Wide screens: one sheet. The object's frame is a square of 16 modules (the mark's own grid) on the right;
// the copy column sits on the same module, as tall as the frame, its first and last lines on the frame's top
// and bottom. Narrow screens: the object in a band on top (the whole screen on arrival), the copy below.
let L = null;
// The shared top bar's height (--so-bar-h: 72px wide, 64px narrow), fixed over the page's top.
function barHeight(fallback) {
  const v = parseFloat(getComputedStyle(root).getPropertyValue('--so-bar-h'));
  return Number.isFinite(v) && v > 0 ? v : fallback;
}
function computeLayout() {
  const vw = innerWidth, vh = innerHeight;
  if (wide.matches) {
    const head = barHeight(72);
    const M = Math.min(56, Math.max(28, vh * 0.05));
    const top = head + M, fh = vh - head - 2 * M;
    const m = fh / 16;
    const P = Math.min(64, Math.max(24, vw * 0.04));
    const G = 1.5 * m;
    const minCopy = 420, maxCopy = 600;
    const objW = Math.max(320, Math.min(16 * m, vw - 2 * P - G - minCopy));
    let copyW = Math.min(maxCopy, vw - 2 * P - G - objW);
    if (copyW > 7 * m) copyW = Math.floor(copyW / m) * m;
    const total = copyW + G + objW;
    const left = Math.round((vw - total) / 2);
    const side = { x: left + copyW + G, y: top, w: objW, h: fh };
    // the first screen: the mark alone, centred a touch above the middle
    const avail = vh - head;
    // with the headline under it, the mark leaves room for the h1's own height and a margin below it
    const h1H = headline ? h1.offsetHeight : 0;
    const hh = Math.round(headline ? Math.min(avail * 0.56, avail * 0.86 - h1H - 1.6 * m) : avail * 0.76);
    const hy = Math.round(head + (headline ? avail * 0.06 : (avail - hh) / 2 - avail * 0.03));
    const hero = { x: Math.round((vw - hh * 1.2) / 2), y: hy, w: Math.round(hh * 1.2), h: hh };
    L = { wide: true, vw, vh, head, top, fh, m, copyX: left, copyW, side, hero, pad: Math.round(m * 0.5) };
  } else if (side.matches) {
    // a phone on its side: the picture in a column on the left, about as wide as it is tall; the copy beside it
    const head = barHeight(64);
    const colW = Math.round(Math.min(vw * 0.44, (vh - head) * 1.25 + 24));
    L = { wide: false, side: true, vw, vh, head, colW, bandFinal: 0, bandHero: 0, m: colW / 16, pad: 14 };
  } else {
    // upright: the picture in a band on top. On the first screen the band leaves room under it for the headline,
    // so the first screen says what the page is; one swipe and it gives way to the copy. A short screen gives the
    // picture less of its height and the copy more (44% from 800px tall, 35% at 680px and under): at 640 tall a
    // 40% band left the copy a 280px view, too short for the court's paragraph, and 41 swipes to the end.
    const head = barHeight(64);
    const share = 0.35 + 0.09 * Math.min(1, Math.max(0, (vh - 680) / 120));
    const bandFinal = Math.round(vh * share);
    const avail = vh - head;
    const h1H = h1.offsetHeight || 0;
    const bandHero = Math.round(Math.max(bandFinal, Math.min(avail * 0.62, avail - h1H - 32 - 64)));
    L = { wide: false, side: false, vw, vh, head, bandFinal, bandHero, m: (vw - 48) / 16, pad: 14 };
  }
  const s = root.style;
  s.setProperty('--head', `${L.head}px`);
  s.setProperty('--m', `${L.m.toFixed(2)}px`);
  if (L.wide) {
    s.setProperty('--frame-top', `${L.top}px`);
    s.setProperty('--frame-h', `${L.fh}px`);
    s.setProperty('--copy-x', `${L.copyX}px`);
    s.setProperty('--copy-w', `${L.copyW}px`);
    s.setProperty('--obj-x', `${L.side.x}px`);
    s.setProperty('--obj-w', `${L.side.w}px`);
    s.setProperty('--hero-x', `${L.hero.x}px`);
    s.setProperty('--hero-y', `${L.hero.y}px`);
    s.setProperty('--hero-w', `${L.hero.w}px`);
    s.setProperty('--hero-h', `${L.hero.h}px`);
  } else {
    s.setProperty('--band-final', `${L.bandFinal}px`);
    s.setProperty('--band-hero', `${L.bandHero}px`);
    if (L.side) s.setProperty('--side-w', `${L.colW}px`);
  }
}

// The band on narrow screens: it starts as the whole screen and gives way to the copy as the page scrolls.
function bandNow() {
  return Math.max(L.bandFinal, L.bandHero - Math.max(0, scrollY));
}
function narrowRect() {
  // side: the picture's column, less a foot for the parts button under it
  if (L.side) return { x: 12, y: L.head + 8, w: L.colW - 24, h: L.vh - L.head - 16 - 56 };
  const b = bandNow();
  return { x: 10, y: L.head + 6, w: L.vw - 20, h: b - 14 };
}

// ---------------------------------------------------------------- beats in reading order
const beatEls = [...document.querySelectorAll('[data-beat]')];
const beats = beatEls.map((el) => ({ id: el.dataset.beat, el, section: el.closest('.scene'), start: 0 }));
const steps = [...document.querySelectorAll('[data-beat]')];

function measure() {
  const vh = innerHeight;
  if (L.wide) {
    const stick = L.top;
    const bySection = new Map();
    for (const b of beats) {
      if (!bySection.has(b.section)) bySection.set(b.section, []);
      bySection.get(b.section).push(b);
    }
    for (const [section, list] of bySection) {
      const top = section.getBoundingClientRect().top + scrollY;
      const S = top - stick;
      const span = Math.max(1, section.offsetHeight - L.fh);
      list.forEach((b, i) => { b.start = S + (i * span) / list.length; });
    }
    // the first screen gives way at the first scroll step
    if (beats[0].id === 'hero') beats[0].start = 0;
    const open = beats.find((b) => b.id === 'apart');
    if (open) open.start = Math.round(vh * 0.55);
  } else {
    measureStops();
    return;
  }
  beats[0].start = Math.min(0, beats[0].start);
  for (let i = 1; i < beats.length; i++) beats[i].start = Math.max(beats[i].start, beats[i - 1].start + 1);
  measureRests();
  stops = rests.map((y, i) => ({ beat: i, part: 0, parts: 1, y }));
}

// ---------------------------------------------------------------- stops (narrow screens)
// Where the page comes to rest. On narrow screens each beat's copy (with its scene's heading on a scene's first
// beat, and the plates that close a scene on its last) is placed whole in the clear view under the band, or beside
// the picture on a phone on its side. Copy taller than that view gets more than one stop, a screen apart less a
// few lines, so every line of it stands in view at one stop; the picture holds the beat's pose at all of them and
// moves on to the next beat's only between its last stop and the next beat's first. Wide screens have one stop per
// beat (their rest, below).
let stops = [];
// the pieces a stop may begin with: headings, paragraphs, each step's lead and paragraphs, plates, the links
function piecesOf(panel) {
  const els = [];
  for (const c of panel.children) {
    if (c.matches('ol.steps')) for (const li of c.children) els.push(...li.querySelectorAll('.step__lead, .step__more p'));
    else if (c.matches('.open__rest')) els.push(...c.children);
    else els.push(c);
  }
  return els.map((el) => { const r = el.getBoundingClientRect(); return { top: r.top + scrollY, bottom: r.bottom + scrollY }; })
    .filter((q) => q.bottom > q.top)
    .sort((a, b) => a.top - b.top);
}
// the clean breaks in a panel's text, in page coordinates, in order: the top of each line that no other line's
// glyphs reach past (in a tightly set heading the line above reaches into the next: a view beginning there shows
// the bottom of the line above as a cut fragment)
function lineTopsOf(panel) {
  const rs = [];
  const tw = document.createTreeWalker(panel, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  while (tw.nextNode()) {
    const n = tw.currentNode;
    if (!n.textContent.trim()) continue;
    range.selectNodeContents(n);
    for (const r of range.getClientRects()) if (r.height > 0) rs.push({ top: r.top + scrollY, bottom: r.bottom + scrollY });
  }
  rs.sort((a, b) => a.top - b.top);
  const tops = [];
  for (let i = 0; i < rs.length; i++) {
    const t = rs[i].top;
    let clean = true;
    for (let j = i - 1; j >= 0 && rs[j].top > t - 200; j--) if (rs[j].top < t - 6 && rs[j].bottom > t + 6) { clean = false; break; }
    if (clean && (!tops.length || t - tops[tops.length - 1] > 0.5)) tops.push(t);
  }
  return tops;
}
function clearView() {
  // top and bottom of the view the copy is read in at rest; slack: how far a block may reach past them, into the
  // last few pixels of the screen, before it is given a second stop
  // (the band's foot, its ::after, is solid: what stands above the view's top is hidden whole, so no block rests
  // reaching into it)
  if (L.side) return { top: L.head + bandFade, bottom: innerHeight - 12, slackTop: 0, slackBottom: 10 };
  return { top: L.head + L.bandFinal + bandFade, bottom: innerHeight - 8, slackTop: 0, slackBottom: 6 };
}
function measureStops() {
  const band = document.getElementById('band');
  const fh = band ? parseFloat(getComputedStyle(band, '::after').height) : 0;
  bandFade = Number.isFinite(fh) ? fh : 28;
  const max = Math.max(0, document.documentElement.scrollHeight - innerHeight);
  const { top: vt, bottom: vb, slackTop: st, slackBottom: sb } = clearView();
  const vH = vb - vt;
  const overlap = Math.min(96, Math.round(vH * 0.3));
  const minMove = Math.round(Math.min(150, vH * 0.36));
  // every line of the story, so a stop can begin with a whole line at the view's top: the line above it then hides
  // under the band's foot whole, never showing as a cut fragment under the picture
  const tops = lineTopsOf(document.getElementById('story'));
  const lineAtOrAbove = (y) => { let t; for (const v of tops) { if (v <= y + 0.5) t = v; else break; } return t; };
  const out = [];
  let prev = -1;
  beats.forEach((b, i) => {
    let ys;
    let limit = Infinity;   // the furthest the last stop may go before the top of what it shows is cut
    if (b.id === 'hero') ys = [0];
    else {
      const panel = b.el.closest('.scene__panel');
      const { first, last } = sceneEnds(b);
      // the panel's first and last pieces as they stand on screen (css may set a piece in another order: the
      // town's legend stands under its heading on these layouts)
      const kids = [...panel.children].map((c) => c.getBoundingClientRect()).filter((r) => r.height > 0);
      let T = (first ? Math.min(...kids.map((r) => r.top)) : b.el.getBoundingClientRect().top) + scrollY;
      const B = (last ? Math.max(...kids.map((r) => r.bottom)) : b.el.getBoundingClientRect().bottom) + scrollY;
      // the opening's headline was read on the first screen, under the mark: when the headline, the lead and the
      // legend do not fit the view together, the opening's stops begin at the lead
      if (b.id === 'apart' && B - T > vH + st + sb) T = b.el.getBoundingClientRect().top + scrollY;
      const fitHi = T - vt, fitLo = B - vb;
      if (fitLo <= fitHi) {
        // it fits: on a scene's first beat its heading stands at the top of the view; later beats keep a little of
        // the step before them in view above, as context, beginning with a whole line at the view's top (not a line
        // cut under the band's edge and the parts button)
        const room = fitHi - fitLo;
        let y = first ? fitHi : fitHi - Math.min(room, vH * 0.25);
        if (!first) {
          const L = tops.find((t) => t >= y + vt - 0.5 && t <= T);
          y = L === undefined ? fitHi : L - vt;
        }
        ys = [Math.round(y)];
        limit = fitHi + st;
      } else if (fitLo - sb <= fitHi + st) {
        // a few pixels too tall: one stop, the block just reaching into the slack
        ys = [Math.max(fitHi, fitLo - sb)];
        limit = fitHi + st;
      } else {
        // taller than the view: its top first; each next stop begins with the first heading, paragraph, step or
        // plate the view before did not show whole, so a reader is never handed half a paragraph when the whole
        // of it fits; a piece taller than the view goes down a screen at a time, less a few lines (and when such a
        // piece begins just under the view's top, the next stop does not stop at its top: that would move the copy
        // by a line or two and show nothing new)
        const ps = piecesOf(panel).filter((q) => q.bottom > T + 1 && q.top < B - 1);
        ys = [];
        let start = T;
        for (let guard = 0; guard < 40; guard++) {
          ys.push(start - vt);
          limit = start - vt + st;
          const end = start + vH + sb;
          if (B <= end) break;
          const q = ps.find((x) => x.bottom > end);
          const whole = q && q.bottom - q.top <= vH + sb;
          if (q && q.top > start + 1 && (whole || q.top - start >= minMove)) start = q.top;
          // a piece taller than the view that begins near the view's top: next, its end at the view's foot (the
          // first stop showed its beginning), or a screen less a few lines further when it is taller still
          else if (q && !whole) start = Math.min(start + (vH - overlap), q.bottom - vH - sb);
          else start += vH - overlap;
          // a stop inside a paragraph begins with a whole line (the line above it hides under the band whole)
          const lt = lineAtOrAbove(start);
          if (lt !== undefined && lt > ys[ys.length - 1] + vt + 12) start = lt;
        }
      }
      // the opening: the band has given way to the copy before its first stop
      // (pushed down by that, a stop goes on down to the next clean break, so no line shows cut at the view's top)
      if (b.id === 'apart' && !L.side) {
        const least = L.bandHero - L.bandFinal;
        ys = ys.map((y) => {
          if (y >= least) return y;
          const t = tops.find((v) => v >= least + vt - 0.5);
          return t !== undefined && t - vt - least < 80 ? t - vt : least;
        });
      }
    }
    // the last beat rests at the page's end when that is near
    if (i === beats.length - 1 && max > ys[ys.length - 1] && max <= limit) ys[ys.length - 1] = max;
    ys = ys.map((y) => Math.round(Math.min(max, Math.max(0, y))));
    // no swipe that barely moves: two stops of one beat stand at least a third of the view apart (the earlier one
    // then shows its top a little lower in the view, with what came before above it)
    // (two stops a few pixels apart, at the page's end, are one: the later; and a stop pushed back past the one
    // before it is dropped, the two around it being near enough that every line is seen across them)
    for (let k = ys.length - 1; k > 0; k--) if (ys[k] - ys[k - 1] < 12) ys.splice(k - 1, 1);
    // (the earlier one goes up to a clean break when there is one near, so no line shows cut at the view's top;
    // the opening's stops stay where the band has given way)
    const floor = b.id === 'apart' && !L.side ? L.bandHero - L.bandFinal : 0;
    for (let k = ys.length - 1; k > 0; k--) {
      if (ys[k] - ys[k - 1] < minMove) {
        const y = ys[k] - minMove;
        const lt = lineAtOrAbove(y + vt);
        const v = Math.round(Math.max(floor, lt !== undefined && lt - vt > y - 90 && lt - vt >= floor ? lt - vt : y));
        if (k >= 2 && v <= ys[k - 2] + 12) ys.splice(k - 1, 1);
        else ys[k - 1] = v;
      }
    }
    const kept = [];
    for (const y of ys) {
      const v = Math.max(y, prev + 1);
      // two stops of one beat a few pixels apart (the page's end): the later one
      if (kept.length && v - kept[kept.length - 1] < 12) kept[kept.length - 1] = v;
      else kept.push(v);
      prev = v;
    }
    b.first = kept[0];
    b.last = kept[kept.length - 1];
    b.start = b.first;
    kept.forEach((y, k) => out.push({ beat: i, part: k, parts: kept.length, y }));
  });
  stops = out;
}

// ---------------------------------------------------------------- where each beat comes to rest (wide screens)
// A beat's rest point is a scroll position inside its hold, so the page rests on the beat's held pose. The first
// beat rests at the top and the last at the page's end; the others a fifth of the way into the beat's stretch,
// where the copy is already in place. (Narrow screens rest on stops: see measureStops.)
const REST = 0.2;
let rests = [];
let sticky = [];
const holdOf = (k) => (beats[k].id === 'hero' ? 0.04 : HOLD);
function sceneEnds(b) {
  const list = beats.filter((x) => x.section === b.section && x.id !== 'hero');
  return { first: list[0] === b, last: list[list.length - 1] === b };
}
let bandFade = 28;
function measureRests() {
  const max = Math.max(0, document.documentElement.scrollHeight - innerHeight);
  const n = beats.length;
  // wide screens: the stretches where a scene's copy stands still (its panel is stuck to the frame)
  sticky = [];
  if (L.wide) {
    for (const section of new Set(beats.map((b) => b.section))) {
      const a = section.getBoundingClientRect().top + scrollY - L.top;
      sticky.push([a, a + Math.max(0, section.offsetHeight - L.fh)]);
    }
  }
  rests = beats.map((b, i) => {
    if (i === 0) return 0;
    if (i === n - 1) return Math.round(max);
    const span = beats[i + 1].start - b.start;
    const lo = Math.ceil(b.start) + 1;
    const hi = Math.floor(b.start + (holdOf(i) - 0.05) * span);
    const y = b.start + REST * span;
    return Math.round(Math.min(max, Math.max(lo, Math.min(hi, y))));
  });
}
const restOf = (i) => (stops[i] ? stops[i].y : 0);
// the beat the page shows at a scroll position (the one it is nearer to, mid-move)
function beatAt(y) {
  const { k, mix } = where(y);
  return mix > 0.5 ? Math.min(k + 1, beats.length - 1) : k;
}
// the stop the page is at, or nearest to (wide screens: one stop per beat, as beatAt)
function stopAt(y) {
  if (L.wide) return beatAt(y);
  let best = 0;
  for (let j = 1; j < stops.length; j++) if (Math.abs(stops[j].y - y) < Math.abs(stops[best].y - y)) best = j;
  return best;
}
// a stop, by what it shows: the beat's id and which of its parts (kept in the history entry, see js/step.js)
const keyOf = (j) => (stops[j] ? `${beats[stops[j].beat].id}:${stops[j].part}` : null);
function indexOfKey(key) {
  const [id, part] = String(key).split(':');
  const list = stops.map((s, j) => [s, j]).filter(([s]) => beats[s.beat].id === id);
  if (!list.length) return null;
  const want = Math.min(Number(part) || 0, list.length - 1);
  return list[want][1];
}
// a stretch of scroll where nothing on screen changes: a held pose with the copy stuck in place (wide screens)
function quietAt(y) {
  if (!L.wide || where(y).mix > 0) return false;
  return sticky.some(([a, b]) => y >= a && y <= b);
}

// Hold for the first part of each stretch, then move to the next pose. The first screen moves at once.
const HOLD = 0.55;
function where(y) {
  if (!L.wide) {
    // narrow: a beat holds from its first stop to its last; the pose moves on between that and the next beat's first
    let k = 0;
    while (k < beats.length - 1 && y >= beats[k + 1].first) k++;
    if (k === beats.length - 1) return { k, mix: 0 };
    const a = beats[k].last, b = beats[k + 1].first;
    if (!(y > a)) return { k, mix: 0 };
    const m = Math.min(1, Math.max(0, (y - a) / Math.max(1, b - a)));
    return { k, mix: m * m * (3 - 2 * m) };
  }
  let k = 0;
  while (k < beats.length - 1 && y >= beats[k + 1].start) k++;
  if (k === beats.length - 1 || y < beats[0].start) return { k, mix: 0 };
  const span = beats[k + 1].start - beats[k].start;
  const t = (y - beats[k].start) / span;
  const hold = beats[k].id === 'hero' ? 0.04 : HOLD;
  const m = Math.min(1, Math.max(0, (t - hold) / (1 - hold)));
  return { k, mix: m * m * (3 - 2 * m) };
}

const lerp = (a, b, t) => a + (b - a) * t;
function blend(a, b, m) {
  if (m <= 0) return a;
  if (m >= 1) return b;
  const out = {};
  for (const key in a) out[key] = a[key] + (b[key] - a[key]) * m;
  return out;
}

// ---------------------------------------------------------------- the stage, 3D or flat
let stage = null;
function webglAvailable() {
  try {
    const c = document.createElement('canvas');
    return Boolean(c.getContext('webgl2') || c.getContext('webgl'));
  } catch { return false; }
}

const flat = document.getElementById('flat');
const flatCaption = document.getElementById('flat-caption');
const flatWords = [...flat.querySelectorAll('[data-word]')];
function showFlat(id) {
  const f = FLAT[id] || FLAT.apart;
  if (f.focus) flat.dataset.focus = f.focus.join(' '); else delete flat.dataset.focus;
  for (const el of flat.querySelectorAll('[data-part]')) el.classList.toggle('is-focus', Boolean(f.focus && f.focus.some((p) => el.dataset.part === p)));
  flat.dataset.town = f.town === undefined ? '' : String(f.town);
  flat.dataset.court = f.court ? '1' : '';
  flat.classList.toggle('has-words', Boolean(f.word) || id === 'w-hold' || id === 'question');
  for (const el of flatWords) el.classList.toggle('is-picked', el.dataset.word === f.word);
  if (flatCaption.textContent !== f.caption) flatCaption.textContent = f.caption;
}

// The arrival: the mark's parts close up into one object, once, in about a second.
let intro = 1;
let introStart = 0;
const INTRO_MS = 1000;
const ARRIVE = { ...POSES.hero, 'slat0.z': -2.2, 'slat1.z': -1.4, 'slat2.z': -0.7, 'postL.z': -1.8, 'postR.z': -1.8, 'agent.z': 1.6, 'heir.z': 2.4, 'cam.az': 24 };
const ARRIVE_O = {};
for (const id of ['slat0', 'slat1', 'slat2', 'postL', 'postR', 'agent', 'heir']) ARRIVE_O[`${id}.o`] = 0;
// strong ease-out, cubic-bezier(0.23, 1, 0.32, 1)
function easeOutStrong(x) {
  let lo = 0, hi = 1, t = x;
  for (let i = 0; i < 20; i++) {
    t = (lo + hi) / 2;
    const bx = 3 * (1 - t) * (1 - t) * t * 0.23 + 3 * (1 - t) * t * t * 0.32 + t * t * t;
    if (bx < x) lo = t; else hi = t;
  }
  return 3 * (1 - t) * (1 - t) * t * 1 + 3 * (1 - t) * t * t * 1 + t * t * t;
}

let current = -1;
let reveal = 0;
function update() {
  let { k, mix } = where(scrollY);
  if (reduced.matches) mix = mix > 0.5 ? 1 : 0;
  const active = mix > 0.5 ? Math.min(k + 1, beats.length - 1) : k;
  const id = beats[active].id;
  if (active !== current) {
    current = active;
    root.dataset.beat = id;
    for (const s of steps) s.classList.toggle('is-active', s.dataset.beat === id);
    showFlat(id);
  }

  // the first screen: the copy arrives as the object glides to its side
  reveal = k === 0 ? Math.min(1, Math.max(0, (mix - 0.25) / 0.75)) : 1;
  if (L.wide) {
    openPanel.style.setProperty('--reveal', reveal.toFixed(3));
    rules.style.opacity = String(reveal);
    // copy arrives from below as it rises to its place, and fades as it leaves at the top
    for (const panel of panels) {
      const t = panel.getBoundingClientRect().top - L.top;
      const f = t < 0 ? 1 + t / (0.42 * L.fh) : 1 - t / (0.75 * L.fh);
      panel.style.setProperty('--fade', Math.min(1, Math.max(0, f)).toFixed(3));
    }
  } else {
    openPanel.style.setProperty('--reveal', '1');
    for (const panel of panels) panel.style.setProperty('--fade', '1');
  }
  cue.style.opacity = String(Math.max(0, 1 - Math.min(1, scrollY / (innerHeight * 0.18))));
  placeHeadline();
  if (!L.wide && !L.side) {
    // the band's lower edge sits under the bar at the band's height now; anchored by its own height (100lvh, css),
    // not the window's, so a phone's address bar showing or hiding never moves it over the copy
    const b = bandNow();
    band.style.transform = `translateY(calc(-100% + ${(L.head + b).toFixed(1)}px))`;
    flat.style.setProperty('--band-now', `${b}px`);
    partsEl.style.transform = `translateY(${(L.head + b - 20).toFixed(1)}px)`;
  }
  if (!L.wide) showParts();

  if (!stage) {
    // the flat mark stands where the object would: centred first, then in the object's frame
    if (L.wide) {
      const r = { x: lerp(L.hero.x, L.side.x, reveal), y: lerp(L.hero.y, L.side.y, reveal), w: lerp(L.hero.w, L.side.w, reveal), h: lerp(L.hero.h, L.side.h, reveal) };
      Object.assign(flat.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
    } else {
      Object.assign(flat.style, { left: '', top: '', width: '', height: '' });
    }
    return;
  }
  const steady = blend(POSES[beats[k].id], POSES[beats[Math.min(k + 1, beats.length - 1)].id], mix);
  let pose = steady;
  if (intro < 1) {
    const e = easeOutStrong(intro);
    pose = blend({ ...steady, ...pick(ARRIVE, steady), ...ARRIVE_O }, steady, e);
  }
  if (L.wide) {
    stage.setLayout({ hero: L.hero, side: L.side, clip: null, pad: L.pad });
  } else if (L.side) {
    const r = narrowRect();
    stage.setLayout({ hero: r, side: r, clip: { x: 0, y: L.head, w: L.colW, h: L.vh - L.head }, pad: L.pad, tagBox: { x: 6, y: L.head + 4, w: L.colW - 12, h: L.vh - L.head - 64 }, avoid: [] });
  } else {
    const r = narrowRect();
    // the picture's tags stay in the band, clear of the parts button on its lower edge
    const b = bandNow();
    const pw = partsOpen.offsetWidth, ph = partsOpen.offsetHeight;
    stage.setLayout({ hero: r, side: r, clip: { x: 0, y: L.head, w: L.vw, h: b }, pad: L.pad, tagBox: { x: 6, y: L.head + 4, w: L.vw - 12, h: b - 8 }, avoid: pw ? [{ x: L.vw - 12 - pw, y: L.head + b - 20, w: pw, h: ph }] : [] });
  }
  // wide: the labels on their leaders; phone layouts: the beat's short tags (once the picture has arrived)
  const labelIds = intro < 1 ? [] : L.wide ? (reveal >= 1 ? (LABELS[id] || []).map((l) => l.id) : []) : (PHONE_LABELS[id] || []).map((l) => l.id);
  stage.setPose(pose, {
    fit: steady,
    labels: labelIds,
    link: linkFor(id),
    tick: reduced.matches ? 0 : scrollY / 4000,
    // on a phone the object holds still between beats (no slow drift drawn 30 times a second while the reader
    // reads); the watch's records still pass on their loop
    breathe: !reduced.matches && (L.wide || (steady.loop || 0) > 0.001),
    // on a phone the watch's records come one at a time, never over each other
    spaced: !L.wide,
  });
}
function pick(src, like) {
  const o = {};
  for (const key in src) if (key in like) o[key] = src[key];
  return o;
}

// The leader from the copy's active paragraph to the part in focus.
function linkFor(id) {
  const anchor = LINKS[id];
  if (!anchor || reveal < 1 || intro < 1) return null;
  const el = beats[current]?.el;
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (L.wide) {
    const y = r.top + 15;
    if (y < L.top - 4 || y > L.top + L.fh) return null;
    return { anchor, from: { x: L.copyX + L.copyW + 14, y } };
  }
  // phone layouts: no leader from the copy (on the band it ended on the band's lower corner, by a line cut under the
  // band, not on the step it stood for); the picture's own tags name what it shows
  return null;
}

// ?hero=headline: the h1 fades in under the mark about a second after it settles, then moves to its place
// in the copy as the reader scrolls. One h1 either way.
let headlineShown = false;
function placeHeadline() {
  if (!headline) return;
  if (!L.wide) { h1.style.transform = ''; h1.classList.toggle('is-shown', headlineShown || scrollY > 0); return; }
  h1.style.transform = '';
  const r = h1.getBoundingClientRect();
  const tx = (innerWidth - r.width) / 2 - r.left;
  const ty = L.hero.y + L.hero.h + Math.round(L.m * 0.6) - r.top;
  const f = 1 - reveal;
  h1.style.transform = `translate(${(tx * f).toFixed(1)}px, ${(ty * f).toFixed(1)}px)`;
  h1.classList.toggle('is-shown', headlineShown || reveal > 0);
}

function runIntro(now) {
  if (!introStart) introStart = now;
  intro = Math.min(1, (now - introStart) / INTRO_MS);
  update();
  if (intro < 1) requestAnimationFrame(runIntro);
  else if (headline) setTimeout(() => { headlineShown = true; update(); }, 1000);
}

let queued = false;
function onScroll() {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => { queued = false; update(); });
}

async function start() {
  computeLayout();
  measure();
  update();
  // a reload in place: back onto the remembered beat first, so the arrival (first screen only) is not played
  if (stepper) stepper.adopt();
  if (!FORCE_FLAT && webglAvailable()) {
    // phone layouts show the flat mark until the 3D has drawn (css), so the picture is never blank while three.js
    // loads; wide screens are unchanged
    root.classList.add('gl-wait');
    try {
      const { createStage } = await import('./stage3d.js');
      stage = createStage({
        canvas: document.getElementById('stage-canvas'),
        labels: document.getElementById('stage-labels'),
        leaders: document.getElementById('stage-leaders'),
      });
    } catch {
      stage = null;
    }
  }
  // the 3D's first frame is drawn on the next animation frame: the flat stand-in goes after it
  const glReady = () => requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('gl-wait')));
  if (!stage) {
    root.classList.remove('gl-wait');
    root.classList.add('no-gl');
    if (headline) setTimeout(() => { headlineShown = true; update(); }, 600);
  } else if (!reduced.matches && scrollY < 40) {
    // Draw the arrival's first pose and let the first frames (shader set-up) pass before the clock starts,
    // so the whole second of the arrival is seen.
    intro = 0;
    update();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
    root.classList.remove('gl-wait');
    requestAnimationFrame(runIntro);
  } else if (headline) {
    headlineShown = true;
  }
  update();
  if (stage) glReady();
  // loaded already scrolled (a reload in place, an address with a position): onto the beat under it, at once
  if (stepper) stepper.adopt();
  // for the page's own checks
  window.__stakeout = {
    debug: () => (stage ? stage.debug() : null),
    beats: () => beats.map((b) => ({ id: b.id, start: Math.round(b.start) })),
    layout: () => ({ ...L }),
    flat: () => !stage,
    // the stop at rest: { index (the stop), id (its beat), part, parts, stepped } (stepped: false under
    // ?scroll=free), with where the page is. Wide screens have one stop per beat.
    step: () => {
      const s = stepper ? stepper.state() : null;
      const index = s ? s.index : stopAt(scrollY);
      const rest = restOf(index);
      const y = scrollY;
      const st = stops[index] || { beat: 0, part: 0, parts: 1 };
      return {
        index, id: beats[st.beat].id, beat: st.beat, part: st.part, parts: st.parts, stepped: Boolean(stepper),
        moving: Boolean(s && s.moving), atRest: s ? s.atRest : Math.abs(y - rest) <= 1,
        y, rest, mix: Math.round(where(y).mix * 1000) / 1000, shown: beats[current] ? beats[current].id : null,
      };
    },
    stops: () => stops.map((s) => ({ id: beats[s.beat].id, part: s.part, parts: s.parts, y: s.y })),
    mode: () => (L.wide ? 'wide' : L.side ? 'side' : 'band'),
    // the stepper's last wheel decisions (gap and busy frame in ms, delta, whether it began a gesture)
    trace: () => (stepper ? stepper.trace() : []),
    // move by n beats; resolves with step() once the page is at rest (under ?scroll=free: a jump to the rest point)
    go: (n = 1) => {
      if (stepper) return stepper.go(n).then(() => window.__stakeout.step());
      const i = Math.min(stops.length - 1, Math.max(0, stopAt(scrollY) + n));
      scrollTo({ top: restOf(i), left: 0, behavior: 'instant' });
      update();
      return Promise.resolve(window.__stakeout.step());
    },
  };
}

// ---------------------------------------------------------------- the story's parts (narrow screens)
// A small button on the picture's lower edge says which of the nine parts the reader is in, with a quiet line for
// how far through the story they are; it opens a list of the parts (a dialog sheet), where one tap goes to any
// part, the last one being the end, or leaves for another page. Wide screens never show it (css).
const scenes = [...document.querySelectorAll('.scene')];
const partsOpen = document.getElementById('parts-open');
const partsNow = document.getElementById('parts-now');
const partsWhich = document.getElementById('parts-which');
const partsFill = document.getElementById('parts-fill');
const sheet = document.getElementById('parts-sheet');
const partsList = document.getElementById('parts-list');
const partButtons = scenes.map((sc, k) => {
  const li = document.createElement('li');
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'sheet__part';
  const num = document.createElement('span');
  num.className = 'sheet__num so-data';
  num.textContent = String(k + 1);
  const name = document.createElement('span');
  name.textContent = sc.dataset.name;
  b.append(num, name);
  b.addEventListener('click', () => jumpToPart(k));
  li.append(b);
  partsList.append(li);
  return b;
});
let shownPart = -1;
let shownFill = -1;
function showParts() {
  const k = Math.max(0, scenes.indexOf(beats[Math.max(0, current)].section));
  if (k !== shownPart) {
    shownPart = k;
    partsNow.textContent = `Part ${k + 1} of ${scenes.length}`;
    partsWhich.textContent = `: ${scenes[k].dataset.name}. All parts`;
    partButtons.forEach((b, i) => { if (i === k) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current'); });
  }
  const max = document.documentElement.scrollHeight - innerHeight;
  const f = max > 0 ? Math.min(1, Math.max(0, scrollY / max)) : 0;
  if (Math.abs(f - shownFill) > 0.002) {
    shownFill = f;
    partsFill.style.transform = `scaleX(${f.toFixed(3)})`;
  }
}
function openParts() {
  if (sheet.open) return;
  sheet.showModal();
  partsOpen.setAttribute('aria-expanded', 'true');
  const row = partButtons[shownPart] || partButtons[0];
  row.focus({ preventScroll: true });
  // where the list is taller than the sheet, the reader's own part is brought into the sheet's view (the sheet's
  // own scroll, never the page's: the page under it must not move)
  sheet.scrollTop = 0;
  const sr = sheet.getBoundingClientRect(), rr = row.getBoundingClientRect();
  const bottom = Math.min(sr.bottom, innerHeight);
  // only when it is not whole in view; it then stands with a little of what follows under it, as a sign of more
  if (rr.bottom > bottom + 1) sheet.scrollTop = Math.round(rr.bottom - bottom + Math.min(28, rr.height / 2));
}
function closeParts() { if (sheet.open) sheet.close(); }
sheet.addEventListener('close', () => partsOpen.setAttribute('aria-expanded', 'false'));
partsOpen.addEventListener('click', openParts);
sheet.querySelector('[data-close]').addEventListener('click', closeParts);
// a tap on the backdrop, outside the sheet's own box, closes it
sheet.addEventListener('click', (e) => { if (e.target === sheet) closeParts(); });
// a jump lands on the part's first stop, its heading at the top of the clear view; the heading takes the focus
// (without scrolling), so a keyboard or a screen reader goes on from there
function jumpToPart(k) {
  const sc = scenes[k];
  const j = stops.findIndex((st) => beats[st.beat].section === sc);
  closeParts();
  if (j < 0) return;
  const landed = () => {
    const h = sc.querySelector('h1, h2');
    if (!h) return;
    h.setAttribute('tabindex', '-1');
    h.focus({ preventScroll: true });
  };
  if (stepper) stepper.to(j).then(landed);
  else { scrollTo({ top: restOf(j), left: 0, behavior: 'instant' }); update(); landed(); }
}

// ---------------------------------------------------------------- one gesture, one beat (js/step.js)
// Made at once, so the first gesture of a fast reader counts; ?scroll=free leaves the page to scroll freely.
let stepper = null;
if (!FREE) {
  computeLayout();
  measure();
  // a move between two stops of one beat only scrolls the copy (the picture holds): it takes less time
  const durOf = (a, b) => {
    if (L.wide || !stops[a] || !stops[b] || stops[a].beat !== stops[b].beat) return undefined;
    const v = getComputedStyle(root).getPropertyValue('--dur-3').trim();
    const n = parseFloat(v);
    if (!Number.isFinite(n)) return undefined;
    return (/ms$/.test(v) ? n : /s$/.test(v) ? n * 1000 : n) * 1.6;
  };
  stepper = createStepper({ count: () => stops.length, restOf, beatAt: stopAt, quietAt, update, reduced, durOf, keyOf, indexOfKey, early: () => !L.wide });
  stepper.setOwnBeats((section) => stops.map((s, j) => (beats[s.beat].section === section ? j : -1)).filter((j) => j >= 0));
}
// After a layout change the page goes back onto the beat it was resting on, at once (never a step). On narrow
// screens the stops can change with it (a phone turned, fonts in, the other theme): the page stays on the same
// beat, and the same part of it where it still has that part.
const reseat = () => { if (stepper) stepper.reseat(); };
function keepStop(fn) {
  const s = stepper ? stepper.state() : null;
  const key = s && !s.moving ? keyOf(s.index) : null;
  fn();
  if (key && stepper) { const j = indexOfKey(key); if (j !== null) stepper.setIndex(j); }
}
// a reload in place or a page restored from the back-forward cache: settle on the beat under the scroll position.
// Restored from that cache, the page missed any theme picked on another page meanwhile: take the stored one.
addEventListener('pageshow', (e) => {
  if (e.persisted && !root.hasAttribute('data-theme-pinned')) {
    let stored = null;
    try { stored = localStorage.getItem('stakeout-theme'); } catch { /* storage blocked */ }
    const want = stored === 'second-watch' ? 'second-watch' : 'signal';
    if (want !== getTheme()) setTheme(want, { store: false });
  }
  if (stepper) stepper.adopt();
});

addEventListener('scroll', onScroll, { passive: true });
// a resize, or a theme's fonts changing the copy's heights (and the headline's room): lay out again
function relayout() { keepStop(() => { computeLayout(); measure(); }); update(); reseat(); }
addEventListener('resize', relayout);
document.fonts?.ready.then(relayout);
document.fonts?.addEventListener?.('loadingdone', relayout);
wide.addEventListener('change', relayout);
side.addEventListener('change', relayout);
// the bar's Dark switch: the copy takes the other theme's faces, so lay out again (the stage follows on its own)
document.addEventListener('stakeout:theme', relayout);
reduced.addEventListener('change', update);
document.fonts?.ready.then(() => { keepStop(measure); update(); reseat(); });
new ResizeObserver(() => { keepStop(measure); onScroll(); reseat(); }).observe(document.getElementById('story'));
start();
