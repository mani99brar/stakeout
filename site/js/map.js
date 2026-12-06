// The mark is the map. Each page is paired with parts of the mark: pointing at a label or a part lights both, and
// those parts come forward. On wide screens a leader line runs from each pair's parts to its label, routed through
// the mark's own gaps, so no line crosses another or runs over a part it does not belong to.
//
// Every point on a line is a place on the mark's front face, in the mark's own 16 by 16 grid, carried to the screen
// by the four corners of that face (mark.corners(): from the 3D stage while it runs, from the still picture before
// and instead). Four corners fix a projective map, so the points land on the parts exactly at any size, in either
// theme, and while the mark turns. The same map lays the invisible part shapes (svg.hits) over the faces.
// A part that has come forward carries its dots and its route with it: they use the face's corners that far in
// front of the mark (mark.corners(lift)). The part shapes stay where the parts rest, so pointing never flickers.

// Routes in grid units. `dots` sit on the parts; `path` runs from the first dot through a gap and out of the mark;
// `taps` join another dot of the same pair to the path. Left routes end at a label on the left of the mark.
// A route that runs along a gap sits a little above (or right of) the gap's middle: when its part comes forward the
// whole route moves down and left with it on screen, and so stays clear of the parts on both sides either way.
const ROUTES = {
  live: { side: 'right', dots: [[14.5, 1.5]], path: [[14.5, 1.5], [16.7, 1.5]] }, // the top slat
  shop: { side: 'right', dots: [[8.25, 6]], path: [[8.25, 6], [8.25, 3.35], [16.7, 3.35]] }, // the gap, up and over the hollow square
  how: { side: 'right', dots: [[15, 6]], path: [[15, 6], [16.7, 6]] }, // the right post
  agent: { side: 'left', dots: [[11, 7.5], [5, 6]], path: [[11, 7.5], [11, 8.35], [-0.7, 8.35]], taps: [[[5, 6], [5, 8.35]]] }, // the hollow square's frame and the solid square, under them and out
};
const SVGNS = 'http://www.w3.org/2000/svg';

/** The projective map that sends the grid's corners (0,0) (16,0) (16,16) (0,16) to the four points q. */
export function homography(q) {
  // unit square -> quad (Heckbert), then scaled by 1/16
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
  let a, b, c, d, e, f, g, h;
  if (Math.abs(sx) < 1e-9 && Math.abs(sy) < 1e-9) {
    a = x1 - x0; b = x2 - x1; c = x0; d = y1 - y0; e = y2 - y1; f = y0; g = 0; h = 0;
  } else {
    const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2;
    const den = dx1 * dy2 - dx2 * dy1;
    g = (sx * dy2 - dx2 * sy) / den;
    h = (dx1 * sy - sx * dy1) / den;
    a = x1 - x0 + g * x1; b = x3 - x0 + h * x3; c = x0;
    d = y1 - y0 + g * y1; e = y3 - y0 + h * y3; f = y0;
  }
  const s = 1 / 16;
  // in grid units: u = x/16, v = y/16
  const H = [a * s, b * s, c, d * s, e * s, f, g * s, h * s, 1];
  const map = ([x, y]) => {
    const w = H[6] * x + H[7] * y + H[8];
    return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
  };
  // CSS matrix3d (column-major) for an element whose own box is the 16 by 16 grid, origin at its top left
  const css = `matrix3d(${[H[0], H[3], 0, H[6], H[1], H[4], 0, H[7], 0, 0, 1, 0, H[2], H[5], 0, H[8]].map((n) => +n.toFixed(8)).join(',')})`;
  return { map, css };
}

export function startMap(root, mark) {
  if (!root || !mark) return;
  const html = document.documentElement;
  const stage = root.querySelector('.stage');
  const over = root.querySelector('.leaders');
  const hits = root.querySelector('.hits');
  const labels = Object.fromEntries([...root.querySelectorAll('.pg')].map((li) => [li.dataset.pair, li]));
  const parts = [...hits.querySelectorAll('.hit')];
  const wide = matchMedia('(min-width: 1180px)');

  // ---- pairing: a part and its label light together, by pointer or by keyboard focus
  let hovered = null;
  let focused = null;
  const show = () => {
    const k = hovered || focused;
    if (k) root.dataset.active = k; else delete root.dataset.active;
    for (const p of parts) p.classList.toggle('is-on', p.dataset.pair === k);
    for (const [key, li] of Object.entries(labels)) li.classList.toggle('is-on', key === k);
    for (const g of over.children) g.classList.toggle('is-on', g.dataset.pair === k);
    mark.highlight(k);
  };
  const enter = (k) => () => { hovered = k; show(); };
  const leave = () => { hovered = null; show(); };
  for (const p of parts) {
    p.addEventListener('pointerenter', enter(p.dataset.pair));
    p.addEventListener('pointerleave', leave);
  }
  for (const [k, li] of Object.entries(labels)) {
    const a = li.querySelector('a');
    a.addEventListener('pointerenter', enter(k));
    a.addEventListener('pointerleave', leave);
    a.addEventListener('focus', () => { focused = k; show(); });
    a.addEventListener('blur', () => { if (focused === k) focused = null; show(); });
  }

  // ---- the leader lines: one group per pair, built once and moved on every frame the mark moves
  const groups = {};
  Object.keys(ROUTES).forEach((k, i) => {
    const g = document.createElementNS(SVGNS, 'g');
    g.dataset.pair = k;
    g.style.setProperty('--i', String(i));
    const path = document.createElementNS(SVGNS, 'path');
    path.setAttribute('class', 'ld');
    path.setAttribute('pathLength', '1');
    g.append(path);
    const taps = (ROUTES[k].taps || []).map(() => {
      const t = document.createElementNS(SVGNS, 'path');
      t.setAttribute('class', 'ld ld--tap');
      g.append(t);
      return t;
    });
    const dots = ROUTES[k].dots.map(() => {
      const dot = document.createElementNS(SVGNS, 'circle');
      dot.setAttribute('class', 'dot');
      dot.setAttribute('r', '4.5');
      g.append(dot);
      return dot;
    });
    over.append(g);
    groups[k] = { g, path, taps, dots };
  });

  const fmt = (pts) => pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join(' ');
  let drawn = false;
  let lastSize = '';
  // Wide screens: the left column holds the sentence on top and the Agent label at the bottom, in rows as tall as the
  // mark. The four words show only where they fit between the two; if even the sentence does not fit, the rows grow.
  const intro = root.querySelector('.intro');
  const words = root.querySelector('.intro__words');
  // The first screen's height leaves room for the strip below it, measured (its sentences wrap differently with
  // every width and every status).
  const strip = root.querySelector('.strip');
  let stripH = '';
  function fit() {
    if (strip) {
      const h = `${Math.ceil(strip.getBoundingClientRect().height)}px`;
      if (h !== stripH && h !== '0px') { html.style.setProperty('--strip-h', h); stripH = h; }
    }
    if (!wide.matches) { delete root.dataset.fit; return; }
    delete root.dataset.fit;
    const agent = labels.agent.getBoundingClientRect();
    const bottom = (el) => el.getBoundingClientRect().bottom;
    if (bottom(words) + 20 <= agent.top) return;
    root.dataset.fit = 'tight';
    if (bottom(intro) + 20 <= agent.top) return;
    root.dataset.fit = 'grow';
  }
  function layout(full = false) {
    if (full) fit();
    const q = mark.corners();
    const s = stage.getBoundingClientRect();
    if (!q) { over.style.visibility = 'hidden'; hits.style.visibility = 'hidden'; return; }
    const local = q.map(([x, y]) => [x - s.left, y - s.top]);
    const H = homography(local);
    hits.style.transform = H.css;
    hits.style.visibility = 'visible';
    if (!wide.matches) { over.style.visibility = 'hidden'; ready(); return; }
    over.style.visibility = '';
    const size = `${Math.round(s.width)}x${Math.round(s.height)}`;
    if (size !== lastSize) { over.setAttribute('viewBox', `0 0 ${s.width} ${s.height}`); lastSize = size; }
    for (const [k, r] of Object.entries(ROUTES)) {
      const li = labels[k];
      const lr = li.getBoundingClientRect();
      const left = lr.left - s.left, right = lr.right - s.left, shelf = Math.round(lr.top - s.top) + 0.5;
      let M = H.map;
      const lift = mark.lift ? mark.lift(k) : 0;
      if (lift > 0.01) {
        const qz = mark.corners(lift);
        if (qz) M = homography(qz.map(([x, y]) => [x - s.left, y - s.top])).map;
      }
      const pts = r.path.map(M);
      if (r.side === 'right') pts.push([left - 14, shelf], [right, shelf]);
      else pts.push([right + 14, shelf], [left, shelf]);
      const G = groups[k];
      G.path.setAttribute('d', fmt(pts));
      (r.taps || []).forEach((tap, i) => G.taps[i].setAttribute('d', fmt(tap.map(M))));
      r.dots.forEach((d, i) => {
        const [x, y] = M(d);
        G.dots[i].setAttribute('cx', x.toFixed(1));
        G.dots[i].setAttribute('cy', y.toFixed(1));
      });
    }
    if (!drawn) {
      drawn = true;
      over.classList.add('is-drawing');
      setTimeout(() => over.classList.remove('is-drawing'), 2200);
    }
    ready();
  }
  let isReady = false;
  function ready() {
    if (isReady) return;
    isReady = true;
    requestAnimationFrame(() => {
      html.classList.add('is-ready');
      setTimeout(() => html.classList.add('is-settled'), 1200);
    });
  }

  // Lay out again whenever the mark moves, or the stage or a label changes size (window, fonts, theme faces).
  let queued = false;
  const again = () => { if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; layout(true); }); } };
  mark.onChange(() => layout());
  const ro = new ResizeObserver(again);
  for (const el of [stage, strip, ...Object.values(labels)].filter(Boolean)) ro.observe(el);
  wide.addEventListener('change', again);
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(again);
  document.addEventListener('stakeout:theme', again);
  addEventListener('resize', again);
  layout(true);
  // for the page's own checks
  window.__home = {
    mark: () => mark.debug(),
    dots: () => Object.fromEntries(Object.entries(groups).map(([k, G]) => [k, G.dots.map((d) => [+d.getAttribute('cx'), +d.getAttribute('cy')])])),
    project: (pt) => { const q = mark.corners(); if (!q) return null; return homography(q).map(pt); },
  };
}
