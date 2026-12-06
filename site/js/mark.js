// The mark on the homepage: the How it works page's own 3D stage (how/js/stage3d.js), standing in its first-screen
// pose (POSES.hero in how/js/beats.js), lit and themed by that page's own code. Nothing here builds or draws the
// object: this module places the stage's frame, turns the camera gently, brings a page's parts forward when that
// page is pointed at (the other parts stay as they are), and says where the mark's front face is on screen, so the
// leader lines and the part links land on the parts.
//
// A still picture of the same render (img/mark-<theme>.webp, a picture of that stage at rest, taken in a browser)
// stands in front until the first 3D frame, and instead of the stage on a phone,
// without WebGL, with ?still in the address, or if the stage cannot start. STILL below gives where the mark's front
// face sits in that picture, so the lines land on it too.
//
//   const mark = createMark(el, { loadStage });   // loadStage() -> Promise of [stage3d module, beats module]
//   mark.corners(lift)      the front face's four corners (top left, top right, bottom right, bottom left of the
//                           16 by 16 grid) in client pixels, or null while nothing is shown; with a lift, the same
//                           corners that far in front of the mark, where a part that has come forward sits
//   mark.onChange(fn)       fn() after every frame that moved the mark, and when the still is laid out
//   mark.highlight(pair)    'live' | 'shop' | 'how' | 'agent' | null: that page's parts come forward
//   mark.lift(pair)         how far that page's parts are in front of the mark right now, in the mark's units
//   mark.mode()             'loading' | 'still' | 'live'

// Where the still picture's mark sits: its plate's margins around the frame (shares of the frame's side; the same
// numbers as --plate-* in css/home.css), and the front face's corners as shares of the picture.
// Written by the script that takes the pictures, from the stage's own debug().mark; do not edit by hand.
export const STILL = {
  margins: { top: 0.02, right: 0.03, bottom: 0.04, left: 0.34 },
  corners: [[0.2584,0.0231],[0.95379,0.03393],[0.94975,0.96245],[0.2625,0.92705]],
};

// Which parts each page stands for.
const PAIRS = {
  live: ['slat0', 'slat1', 'slat2'],
  how: ['postL', 'postR'],
  agent: ['agent', 'heir'],
  shop: ['gap'],
};
const LIFT = 3; // how far a pointed-at part comes forward, in the mark's own units (a part is 1.6 deep)

const LIVE_FROM = 861; // narrower than this is a phone: the still picture only, and three.js is never fetched
const FRAME_MS = 33; // the stage draws at about 30 frames a second; so do the lines

export function createMark(el, { loadStage } = {}) {
  const html = document.documentElement;
  const plate = el.querySelector('.mark__plate');
  const canvas = el.querySelector('.mark__live');
  const stills = [...el.querySelectorAll('.mark__still')];
  const params = new URLSearchParams(location.search);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const fine = matchMedia('(hover: hover) and (pointer: fine)');
  const listeners = new Set();
  const emit = () => { for (const fn of listeners) fn(); };

  let mode = 'loading';
  let stage = null;
  let rest = null; // the hero pose
  let active = null; // the page pointed at
  const amt = { live: 0, shop: 0, how: 0, agent: 0 }; // 0..1 each: how far that page's parts have come forward
  let az = 0, el2 = 0; // the camera's turn away from the rest pose, in degrees
  let aim = { x: 0, y: 0 }; // the pointer, -1..1 across the window
  let t0 = performance.now();
  let raf = 0, last = 0;

  const still = () => stills.find((i) => i.dataset.still === (html.getAttribute('data-theme') || 'signal')) || stills[0];

  // ---- where the front face is
  function corners(lift = 0) {
    if (mode === 'live' && stage) {
      const d = stage.debug();
      if (!d || !d.mark) return null;
      const face = lift ? stage.markAt(lift) : d.mark;
      const r = canvas.getBoundingClientRect();
      return face.map((p) => [r.left + p.x, r.top + p.y]);
    }
    const img = still();
    const r = img && img.getBoundingClientRect();
    if (!r || !r.width) return null;
    return STILL.corners.map(([fx, fy]) => [r.left + fx * r.width, r.top + fy * r.height]);
  }

  // ---- the pose: the hero pose, the camera's gentle turn, and the parts pointed at brought forward. Every other
  // part stays where it is and as solid as it is.
  function pose() {
    const p = { ...rest };
    for (const [k, a] of Object.entries(amt)) {
      if (a <= 0) continue;
      for (const id of PAIRS[k]) p[`${id}.z`] = (rest[`${id}.z`] || 0) + LIFT * a;
    }
    if (amt.shop > 0) p['gap.o'] = amt.shop; // the watch's pane of glass, as on How it works
    return p;
  }
  function fitPose() {
    return { ...rest, 'cam.az': rest['cam.az'] + az, 'cam.el': rest['cam.el'] + el2 };
  }
  function place() {
    const F = el.clientWidth;
    if (!F || !stage) return;
    const m = STILL.margins;
    const fr = { x: F * m.left, y: F * m.top, w: F, h: F };
    stage.setLayout({ hero: fr, side: fr, clip: null, pad: 0 });
  }
  function push() {
    if (!stage) return;
    stage.setPose(pose(), { fit: fitPose(), labels: [], link: null, tick: 0, breathe: !reduced.matches });
  }

  // ---- the loop: a slow idle turn, a small turn toward the pointer, the step forward eased; the lines follow
  function tick(now) {
    raf = 0;
    if (document.hidden || mode !== 'live') return;
    if (now - last < FRAME_MS) { raf = requestAnimationFrame(tick); return; }
    const dt = Math.min(100, now - (last || now));
    last = now;
    const still2 = reduced.matches;
    const k = 1 - Math.exp(-dt / 260);
    const idle = still2 ? 0 : 2.6 * Math.sin((now - t0) / 4800);
    const wantAz = still2 ? 0 : idle + aim.x * 3;
    const wantEl = still2 ? 0 : aim.y * -1.8;
    az += (wantAz - az) * (still2 ? 1 : k);
    el2 += (wantEl - el2) * (still2 ? 1 : k);
    // each page's parts ease toward their place by themselves, so moving from one page to the next crosses over
    const kh = still2 ? 1 : 1 - Math.exp(-dt / 120);
    let moving = false;
    for (const key of Object.keys(amt)) {
      const want = key === active ? 1 : 0;
      amt[key] += (want - amt[key]) * kh;
      if (Math.abs(want - amt[key]) < 0.002) amt[key] = want; else moving = true;
    }
    push();
    // the stage draws in its own frame; read the face once it has
    requestAnimationFrame(emit);
    if (!still2 || moving) raf = requestAnimationFrame(tick);
  }
  const wake = () => { if (!raf && mode === 'live' && !document.hidden) raf = requestAnimationFrame(tick); };

  // ---- start: the still at once, the stage after the page has painted
  function showStill(why) {
    mode = 'still';
    el.dataset.mode = 'still';
    el.dataset.why = why;
    const img = still();
    if (img && !img.complete) img.addEventListener('load', emit, { once: true });
    emit();
  }
  function canWebGL() {
    try {
      const c = document.createElement('canvas');
      return Boolean(c.getContext('webgl2') || c.getContext('webgl'));
    } catch { return false; }
  }
  async function goLive() {
    if (!loadStage) return showStill('no stage');
    if (params.has('still')) return showStill('asked');
    if (innerWidth < LIVE_FROM) return showStill('phone');
    if (navigator.connection && navigator.connection.saveData) return showStill('save-data');
    if (!canWebGL()) return showStill('no webgl');
    try {
      const [stageMod, beats] = await loadStage();
      rest = { ...beats.POSES.hero };
      stage = stageMod.createStage({
        canvas,
        labels: document.createElement('div'),
        leaders: document.createElementNS('http://www.w3.org/2000/svg', 'svg'),
      });
      place();
      push();
      // two frames: the stage's first draw (shaders, shadow map) has landed before the canvas is shown
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))));
      if (!stage.debug().mark) throw new Error('the stage drew nothing');
      mode = 'live';
      el.dataset.mode = 'live';
      setTimeout(() => { el.dataset.poster = 'gone'; }, reduced.matches ? 0 : 450);
      emit();
      wake();
    } catch (e) {
      stage = null;
      showStill('stage failed');
      console.info('stakeout: the 3D mark did not start, the still picture stays', e && e.message);
    }
  }

  // the still is the picture until then
  el.dataset.mode = 'loading';
  const firstStill = still();
  if (firstStill && !firstStill.complete) firstStill.addEventListener('load', emit, { once: true });
  const begin = () => {
    const run = () => goLive();
    if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 1200 });
    else setTimeout(run, 200);
  };
  if (document.readyState === 'complete') begin(); else addEventListener('load', begin, { once: true });

  // ---- inputs
  addEventListener('pointermove', (e) => {
    if (!fine.matches || reduced.matches || e.pointerType === 'touch') return;
    aim = { x: Math.max(-1, Math.min(1, (e.clientX / innerWidth) * 2 - 1)), y: Math.max(-1, Math.min(1, (e.clientY / innerHeight) * 2 - 1)) };
    wake();
  }, { passive: true });
  document.documentElement.addEventListener('pointerleave', () => { aim = { x: 0, y: 0 }; wake(); });
  new ResizeObserver(() => { place(); if (mode === 'live') { push(); requestAnimationFrame(() => requestAnimationFrame(emit)); } else emit(); }).observe(el);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { last = 0; wake(); } });
  reduced.addEventListener('change', () => { push(); wake(); });
  // a theme change swaps the still (the stage restyles itself)
  document.addEventListener('stakeout:theme', () => {
    const img = still();
    if (mode !== 'live' && img && !img.complete) img.addEventListener('load', emit, { once: true });
    if (mode === 'live') requestAnimationFrame(() => requestAnimationFrame(emit)); else emit();
  });

  return {
    corners,
    mode: () => mode,
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    highlight(next) {
      active = next && next in amt ? next : null;
      if (mode === 'live') wake();
    },
    lift: (key) => (mode === 'live' && stage ? LIFT * (amt[key] || 0) : 0),
    // for the page's own checks
    debug: () => ({ mode, why: el.dataset.why || null, az, el: el2, hl: Math.max(...Object.values(amt)), pair: active, amt: { ...amt }, corners: corners(), stage: stage ? stage.debug() : null }),
  };
}
