// One gesture, one beat. A wheel notch, a trackpad swipe (with its inertia tail), a key press or a touch swipe
// moves the page exactly one beat, forward or back, and the page comes to rest on that beat's held pose.
//
// The page keeps its own architecture: the scroll position still drives every pose. A step is a short eased move
// of the scroll position from the beat at rest to the next beat's rest point, so the scrollbar, reload-in-place,
// anchors and the no-WebGL drawing keep working. ?scroll=free never creates a stepper (main.js decides).
//
//   const stepper = createStepper({ count, restOf, beatAt, quietAt, update, reduced, durOf, keyOf, indexOfKey });
//   stepper.reseat()     after the layout changed: back onto the beat at rest, at once (never a step)
//   stepper.state()      { index, moving, target, y, rest, atRest }
//   stepper.go(n)        move by n beats; resolves when the page is at rest again
//   stepper.to(i)        go to stop i (a short move when it is near, a cut when it is far); resolves at rest
//   stepper.setIndex(i)  the page re-measured its stops: the one at rest is now number i
// "Beats" here are the page's stops: on wide screens one per beat; on narrow screens a beat whose copy is taller
// than the clear view has more than one, so every line of it stands in view at one stop. durOf(from, to) may give
// a move its own duration (ms); keyOf(i) and indexOfKey(key) let the history entry remember a stop by what it shows,
// so a reload after the stops changed (a phone turned on its side) comes back to the same beat. early() true: a clear
// swipe steps while the finger still moves (the page's phone layouts), not when it lifts.
//
// The duration is the kit's story-motion token --dur-4 (900 ms; 0 under reduced motion, which makes every step a
// cut). The curve is the page's --ease-step, cubic-bezier(0.5, 1, 0.89, 1) (an ease-out quad, css/site.css): the
// move answers at once and lands softly, and because the pose itself blends on a smoothstep, the change the eye
// sees runs as a soft in-out of about half a second (5% at ~90 ms, 50% at ~275 ms, 90% at ~485 ms). The kit's
// stronger --ease-out did all of it in ~180 ms, a snap rather than a page turning. The time is spent on what
// changes on screen, not on stretches of scroll where nothing moves (see weigh()). The clock is wall time, so a
// slow machine shows fewer frames of the same move, never a longer one.

const GAP_MS = 140;       // a wheel stream quiet this long has ended: the next event starts a new gesture
const SWIPE_PX = 28;      // a touch that travels this far up or down is a swipe
const SWIPE_GO = 40;      // and one that travels this far while still down steps at once, before the finger lifts
const SWIPE_FLICK = 0.35; // or a shorter one this fast (px per ms)
const CUT_BEYOND = 2;     // moves of more than two beats (Home, End, go(n)) are a cut, not a run through every pose
const CHAIN = 2;          // gestures taken between two rests: the first, and at most one more during its move
// On the page's phone layouts (early() true) a touch swipe is a discrete gesture with no inertia tail, so every one
// counts: a burst of flicks moves as many stops as it has flicks, and a long drag steps again for each further
// stretch of travel. Wide layouts keep the rules above.
const TOUCH_CHAIN = 12;   // touch steps taken between two rests on phone layouts
const TOUCH_CUT = 5;      // and how far ahead of the page a touch burst may run before a move becomes a cut
const DRAG_MORE = 0.45;   // a drag steps once more for each further share of the screen's height it travels (240px at least)
const REPEAT_MS = 600;    // a held key walks no faster than this, even when a step is a cut (reduced motion)
const PULSE_MS = 1500;    // how long after the last wheel event the frame clock keeps running

function cssMs(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const n = parseFloat(v);
  if (!Number.isFinite(n)) return fallback;
  return /ms$/.test(v) ? n : /s$/.test(v) ? n * 1000 : n;
}
function cssBezier(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name);
  const m = v.match(/cubic-bezier\(\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\)/);
  return m ? m.slice(1, 5).map(Number) : fallback;
}
function bezier([x1, y1, x2, y2]) {
  const bx = (t) => 3 * (1 - t) * (1 - t) * t * x1 + 3 * (1 - t) * t * t * x2 + t * t * t;
  const by = (t) => 3 * (1 - t) * (1 - t) * t * y1 + 3 * (1 - t) * t * t * y2 + t * t * t;
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let lo = 0, hi = 1, t = x;
    for (let i = 0; i < 24; i++) { t = (lo + hi) / 2; if (bx(t) < x) lo = t; else hi = t; }
    return by(t);
  };
}

// Is the event's target inside something that scrolls on its own in this direction (the bar's open menu, say)?
function nestedScroller(target, dir) {
  for (let el = target instanceof Element ? target : null; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
    const oy = getComputedStyle(el).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && el.scrollHeight > el.clientHeight + 1) {
      if (dir === 0) return true;
      if (dir > 0 && el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
      if (dir < 0 && el.scrollTop > 0) return true;
    }
  }
  return false;
}
// Keys step the page only when focus is not in a control (the top bar's buttons and its open menu keep their keys).
function inControl(el) {
  if (!el || el === document.body || el === document.documentElement) return false;
  if (el.isContentEditable) return true;
  if (el.closest('input, textarea, select, button, [contenteditable], [role="dialog"], dialog[open], [data-site-bar].is-open, [popover]')) return true;
  const role = el.getAttribute && el.getAttribute('role');
  return Boolean(role && /^(button|radio|checkbox|slider|spinbutton|listbox|option|menu|menuitem|tab|textbox|combobox|switch)$/.test(role));
}

// An open panel over the page (the top bar's menu, a dialog such as the parts list): the page under it never steps.
const OVER = '[role="dialog"], dialog[open], [data-site-bar].is-open';

export function createStepper({ count, restOf, beatAt, quietAt, update, reduced, durOf = null, keyOf = null, indexOfKey = null, early = () => false }) {
  const root = document.documentElement;
  const maxScroll = () => Math.max(0, root.scrollHeight - innerHeight);
  const clampIndex = (i) => Math.min(count() - 1, Math.max(0, i));

  // A reload in place comes back to the beat the reader was on: the beat at rest is kept in this history entry,
  // and the page puts itself back on it (the browser's own restoration lands in stages while the page is still
  // growing, and a step taken in between would stop it on the wrong beat). Anchors still scroll as they always do.
  let remembered = (() => {
    try {
      const st = history.state || {};
      return Number.isInteger(st.stakeoutBeat) ? { i: st.stakeoutBeat, key: st.stakeoutKey ?? null } : null;
    } catch { return null; }
  })();
  try { if ('scrollRestoration' in history) history.scrollRestoration = 'manual'; } catch { /* not allowed here */ }
  // the remembered stop, found again by what it shows when the page can say (its stops may have changed)
  function resolve(r) {
    if (r.key != null && indexOfKey) { const j = indexOfKey(r.key); if (Number.isInteger(j)) return clampIndex(j); }
    return clampIndex(r.i);
  }
  function remember(i) {
    const key = keyOf ? keyOf(i) : null;
    try {
      const st = history.state || {};
      if (st.stakeoutBeat !== i || (st.stakeoutKey ?? null) !== key) history.replaceState({ ...st, stakeoutBeat: i, stakeoutKey: key }, '');
    } catch { /* storage of state refused */ }
  }

  let index = remembered !== null ? resolve(remembered) : beatAt(scrollY);  // the beat at rest, or the beat being moved to
  let move = null;              // { from, to, idx, t0, dur, table }
  let raf = 0;
  let ownY = null;              // the last scroll position this module set
  let chain = 0;                // gestures taken since the page was last at rest (CHAIN at most)
  let lastStepAt = -1e9;
  const waiters = [];

  // ---------------------------------------------------------------- the frame clock
  // A busy page receives the wheel only between its frames, the events in between merged into one: on a slow
  // machine the gaps inside one trackpad stream are as long as a frame or two (or three, measured here on a
  // software renderer). While wheel input is recent, a light rAF loop notes the frames, so a gap that is only the
  // page being slow is not taken for the reader pausing. On a normal machine frames are 16 ms and change nothing.
  let lastFrame = 0, pulseUntil = 0, pulsing = false;
  const frames = [];               // the last four frame intervals, ms
  function noteFrame(now) {
    const dt = now - lastFrame;
    if (dt >= 1) { frames.push(dt); if (frames.length > 4) frames.shift(); }
    lastFrame = now;
  }
  function pulse(now) {
    noteFrame(now);
    if (now < pulseUntil) requestAnimationFrame(pulse); else { pulsing = false; frames.length = 0; }
  }
  function keepPulse() {
    pulseUntil = performance.now() + PULSE_MS;
    if (!pulsing) { pulsing = true; lastFrame = performance.now(); requestAnimationFrame(pulse); }
  }
  // how slow the page is drawing now: its slowest recent frame, or the frame in progress (0 when the clock was not
  // running, so the gap is the reader's own)
  const busyFor = () => (pulsing ? Math.max(performance.now() - lastFrame, ...frames) : 0);

  // ---------------------------------------------------------------- the move
  // Effort: the scroll path is weighed by what changes on screen. Stretches where a pose holds and the copy stands
  // still (wide screens, inside a scene) weigh little, so the move does not spend its time on them; the rest
  // weighs by distance. The eased clock runs on effort, then each frame turns effort back into a scroll position.
  function weigh(a, b) {
    const lo = Math.min(a, b), hi = Math.max(a, b);
    const n = Math.max(2, Math.ceil((hi - lo) / 2));
    const ys = new Float64Array(n + 1), es = new Float64Array(n + 1);
    let e = 0;
    for (let i = 0; i <= n; i++) {
      const y = lo + ((hi - lo) * i) / n;
      if (i) e += ((hi - lo) / n) * (quietAt(y - (hi - lo) / (2 * n)) ? 0.1 : 1);
      ys[i] = y; es[i] = e;
    }
    return { ys, es, total: e, up: b < a };
  }
  function yAt(table, f) {
    // f: share of the effort from the move's start; the table runs low to high
    const want = (table.up ? 1 - f : f) * table.total;
    let lo = 0, hi = table.es.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (table.es[mid] < want) lo = mid; else hi = mid; }
    const span = table.es[hi] - table.es[lo] || 1;
    return table.ys[lo] + (table.ys[hi] - table.ys[lo]) * ((want - table.es[lo]) / span);
  }

  function setY(y) {
    ownY = Math.round(y);
    window.scrollTo({ top: ownY, left: 0, behavior: 'instant' });
  }
  function done() {
    move = null;
    raf = 0;
    chain = 0;
    remember(index);
    const s = state();
    while (waiters.length) waiters.shift()(s);
  }
  function cut(i) {
    if (raf) cancelAnimationFrame(raf);
    index = clampIndex(i);
    setY(restOf(index));
    update();
    done();
  }
  function frame(now) {
    if (!move) return;
    if (pulsing) noteFrame(now);
    const t = Math.min(1, Math.max(0, (performance.now() - move.t0) / move.dur));
    setY(yAt(move.table, move.ease(t)));
    update();
    if (t < 1) raf = requestAnimationFrame(frame);
    else { setY(move.to); update(); done(); }
  }
  function goTo(i, { animate = true, dur = cssMs('--dur-4', 900), cutBeyond = CUT_BEYOND } = {}) {
    const idx = clampIndex(i);
    const from = scrollY, to = restOf(idx);
    const far = Math.abs(idx - beatAt(from)) > cutBeyond;
    index = idx;
    if (!animate || far || dur <= 0 || reduced.matches || Math.abs(to - from) < 1) { cut(idx); return; }
    move = { from, to, idx, t0: performance.now(), dur, table: weigh(from, to), ease: bezier(cssBezier('--ease-step', [0.5, 1, 0.89, 1])) };
    if (!raf) raf = requestAnimationFrame(frame);
  }
  // A gesture: one step from the beat at rest, or, during a move, one more step from the beat being moved to.
  // Between two rests the page takes CHAIN gestures at most (the first, and one more during its move); the rest
  // are let go, and the page still comes to rest on a beat.
  function step(dir, { touch = false } = {}) {
    if (!dir) return false;
    // something the page did not make (a scrollbar not yet let go, say) left it between beats: start from there
    if (!move && Math.abs(scrollY - restOf(index)) > 1) index = beatAt(scrollY);
    const phoneTouch = touch && early();
    if (move && chain >= (phoneTouch ? TOUCH_CHAIN : CHAIN)) return false;
    const next = clampIndex(index + dir);
    if (next === index) {
      // at either end: nothing to do, except to finish settling if something left the page between beats
      if (!move && Math.abs(scrollY - restOf(index)) > 1) goTo(index);
      return false;
    }
    chain = move ? chain + 1 : 1;
    lastStepAt = performance.now();
    const own = durOf ? durOf(index, next) : undefined;
    const opts = own === undefined ? {} : { dur: own };
    if (phoneTouch) opts.cutBeyond = TOUCH_CUT;
    goTo(next, opts);
    // a cut is at rest at once: the next gesture is a first one again
    if (!move) chain = 0;
    return true;
  }

  // ---------------------------------------------------------------- wheel: notches and trackpad swipes
  // A gesture is a stream of wheel events. A notch is a stream of one; a trackpad swipe is a stream of small
  // deltas that rise, then decay for a second or more after the finger lifts (inertia). The stream is one step.
  // A new gesture starts when the direction turns, after a quiet spell, or when the rate climbs sharply again
  // after it has decayed (a second swipe on top of the first one's tail). A quiet spell is GAP_MS, or longer on a
  // slow page: a gap of up to four of its frames may be the page being slow, not a pause, since the browser hands
  // a busy page one merged event every frame or few. Inside that window a notch is still a new gesture when the
  // stream so far was one lone event of the same size (a notch is a whole step of the wheel; a merged trackpad
  // stream carries an arbitrary sum). Rates are px per ms since the last event.
  let wLast = -1e9, wDir = 0, wPeak = 0, wAvg = 0, wRate = 0, wCount = 0, wFirst = 0;
  const sameNotch = (d, first) => [1, 2, 3].some((k) => Math.abs(Math.abs(d) - k * first) <= 0.05 * k * first);
  const trace = [];               // the last wheel decisions, for the page's own checks (window.__stakeout.trace())
  function onWheel(e) {
    if (e.ctrlKey || e.defaultPrevented) return;                 // pinch zoom and the like
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;         // sideways: not ours
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerHeight : 1;
    const d = e.deltaY * unit;
    if (!d) return;
    const dir = Math.sign(d);
    if (nestedScroller(e.target, dir)) return;                   // let a list that scrolls on its own scroll
    e.preventDefault();                                          // every event in the stream, tail included
    // over an open panel (the top bar's open menu, the parts list): nothing scrolls and the page does not step
    if (e.target instanceof Element && e.target.closest(OVER)) return;
    const busy = busyFor();
    keepPulse();
    const t = e.timeStamp;
    const gap = t - wLast;
    wLast = t;
    const rate = Math.abs(d) / Math.max(8, gap);
    const quiet = Math.max(GAP_MS, 4 * busy);
    let fresh = dir !== wDir || gap > quiet;
    if (!fresh && gap > GAP_MS && wCount === 1 && sameNotch(d, wFirst)) fresh = true;
    // a second swipe on the first one's tail: the rate had fallen well below its peak and now climbs sharply
    if (!fresh && wRate < 0.5 * wPeak && wAvg < 0.5 * wPeak && rate > 2.2 * wAvg && Math.abs(d) >= 6) fresh = true;
    if (trace.length > 60) trace.shift();
    trace.push({ t: Math.round(t), gap: Math.round(gap), busy: Math.round(busy), d: Math.round(d), fresh, moving: Boolean(move), chain });
    if (fresh) {
      const seed = Math.abs(d) / 16;                             // the first event of a gesture: one frame's worth
      wDir = dir; wPeak = seed; wAvg = seed; wRate = seed; wCount = 1; wFirst = Math.abs(d);
      step(dir);
    } else {
      wPeak = Math.max(wPeak, rate);
      wAvg = wAvg * 0.6 + rate * 0.4;
      wRate = rate;
      wCount++;
    }
  }

  // ---------------------------------------------------------------- keys
  function onKey(e) {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    if (inControl(document.activeElement) || inControl(e.target)) return;
    let dir = 0, to = null;
    switch (e.key) {
      case 'ArrowDown': case 'PageDown': dir = 1; break;
      case 'ArrowUp': case 'PageUp': dir = -1; break;
      case ' ': case 'Spacebar': dir = e.shiftKey ? -1 : 1; break;
      case 'Home': to = 0; break;
      case 'End': to = count() - 1; break;
      default: return;
    }
    e.preventDefault();
    // a key held down walks the page one beat per move, and never faster than REPEAT_MS (a cut has no move)
    if (e.repeat && (move || performance.now() - lastStepAt < REPEAT_MS)) return;
    if (to !== null) { if (to !== index || move) goTo(to); return; }
    step(dir);
  }

  // ---------------------------------------------------------------- touch
  // The root's touch-action (css: .is-stepped) leaves vertical panning to this code, so the browser neither
  // scrolls nor flings the page; pinch zoom stays. A touch that starts in a list that scrolls on its own is left alone.
  let touch = null;
  function onTouchStart(e) {
    if (e.touches.length !== 1) { touch = null; return; }
    const p = e.touches[0];
    // a touch on an open panel (the top bar's menu, the parts list and its backdrop) is the panel's: it never
    // steps the page under it (see onTouchMove)
    const menu = e.target instanceof Element && Boolean(e.target.closest(OVER));
    touch = { x: p.clientX, y: p.clientY, t: e.timeStamp, nested: nestedScroller(e.target, 0), menu, target: e.target, done: false, steps: 0 };
  }
  function onTouchMove(e) {
    if (!touch || e.touches.length !== 1) return;
    const p = e.touches[0];
    const vertical = Math.abs(p.clientY - touch.y) > Math.abs(p.clientX - touch.x);
    if (touch.menu) {
      // the open menu's list is a scroller of its own: where it cannot scroll this way (it fits, or is at its end)
      // the pan would pass on to the page under it, so keep the page still
      if (vertical && !nestedScroller(touch.target, Math.sign(touch.y - p.clientY)) && e.cancelable) e.preventDefault();
      return;
    }
    if (touch.nested) return;
    // a browser that ignores touch-action would pan: keep the page still while the swipe is ours
    if (vertical && e.cancelable) e.preventDefault();
    // a clear swipe steps at once, while the finger is still moving: the page answers the hand, not its lifting;
    // a long drag steps again for each further stretch of travel, so a long swipe goes further than a short one
    const dy = touch.y - p.clientY;
    if (early() && vertical) {
      const more = Math.max(240, innerHeight * DRAG_MORE);
      const want = Math.abs(dy) >= SWIPE_GO ? 1 + Math.floor((Math.abs(dy) - SWIPE_GO) / more) : 0;
      while (touch.steps < want) { touch.steps++; touch.done = true; step(Math.sign(dy), { touch: true }); }
    }
  }
  function onTouchEnd(e) {
    if (!touch || touch.nested || touch.menu || touch.done) { touch = null; return; }
    const p = e.changedTouches[0];
    const dy = touch.y - p.clientY, dx = touch.x - p.clientX;
    const v = Math.abs(dy) / Math.max(1, e.timeStamp - touch.t);
    touch = null;
    if (Math.abs(dy) < Math.abs(dx)) return;
    if (Math.abs(dy) >= SWIPE_PX || (Math.abs(dy) >= 10 && v >= SWIPE_FLICK)) step(Math.sign(dy), { touch: true });
  }

  // ---------------------------------------------------------------- scrolls this module did not make
  // The scrollbar, a #top link, a focused link brought into view, find in page, reload in place: when such a scroll
  // ends, the page settles on the nearest beat with the same short move (a cut under reduced motion).
  let settleTimer = 0;
  let focusAt = 0, focusEl = null;
  let held = false;              // a mouse button or finger is down: a scrollbar thumb may be in hand
  const HAS_SCROLLEND = 'onscrollend' in window;
  function settle() {
    settleTimer = 0;
    if (move) return;
    if (held) { settleTimer = setTimeout(settle, 400); return; }
    let i = beatAt(scrollY);
    if (focusEl && performance.now() - focusAt < 1200 && focusEl.closest('main')) {
      // keep a focused element in view: the nearest beat of its own scene
      const section = focusEl.closest('.scene');
      const own = section ? ownBeats(section) : [];
      if (own.length && !own.includes(i)) i = own.reduce((a, b) => (Math.abs(restOf(b) - scrollY) < Math.abs(restOf(a) - scrollY) ? b : a));
    }
    focusEl = null;
    if (Math.abs(scrollY - restOf(i)) <= 1) { index = i; remember(i); return; }
    goTo(i);
  }
  let ownBeats = () => [];
  function onScroll() {
    if (move) return;
    if (ownY !== null && Math.abs(scrollY - ownY) <= 1) return;
    ownY = null;
    clearTimeout(settleTimer);
    // scrollend (where there is one) comes when the reader lets go of the scrollbar; the timer is the fallback,
    // long where scrollend exists so a thumb held still is never pulled from under the hand
    settleTimer = setTimeout(settle, HAS_SCROLLEND ? 2500 : 260);
  }
  function onScrollEnd() {
    if (move) return;
    if (ownY !== null && Math.abs(scrollY - ownY) <= 1) return;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(settle, 40);
  }
  function onFocus(e) { focusAt = performance.now(); focusEl = e.target instanceof Element ? e.target : null; }
  function onDown(e) { if (e.isPrimary !== false) held = true; }
  function onUp() { held = false; }

  addEventListener('wheel', onWheel, { passive: false });
  addEventListener('keydown', onKey);
  addEventListener('touchstart', onTouchStart, { passive: true });
  addEventListener('touchmove', onTouchMove, { passive: false });
  addEventListener('touchend', onTouchEnd, { passive: true });
  addEventListener('touchcancel', () => { touch = null; }, { passive: true });
  addEventListener('scroll', onScroll, { passive: true });
  addEventListener('scrollend', onScrollEnd, { passive: true });
  document.addEventListener('focusin', onFocus);
  // a link to a hash makes a new history entry: it starts out holding the beat the reader is on
  addEventListener('hashchange', () => { if (!move) remember(index); });
  addEventListener('pointerdown', onDown, { capture: true, passive: true });
  addEventListener('pointerup', onUp, { capture: true, passive: true });
  addEventListener('pointercancel', onUp, { capture: true, passive: true });
  addEventListener('blur', onUp);
  root.classList.add('is-stepped');

  function state() {
    const y = scrollY;
    const rest = restOf(index);
    return { index, moving: Boolean(move), target: move ? move.idx : index, y, rest, atRest: !move && Math.abs(y - rest) <= 1 };
  }

  return {
    state,
    // After the layout changed (resize, the address bar, fonts, a theme): back onto the beat at rest, at once.
    reseat() {
      if (settleTimer) return;  // a scroll the reader made is about to settle on its own beat
      if (move) {
        // finish the move on the new layout, in the time it had left (a relayout never makes a step longer)
        const { idx, t0, dur } = move;
        const left = Math.max(0, dur - (performance.now() - t0));
        cancelAnimationFrame(raf); raf = 0; move = null;
        if (left < 34) { cut(idx); return; }
        goTo(idx, { dur: left });
        return;
      }
      if (Math.abs(scrollY - restOf(index)) > 1) { setY(restOf(index)); update(); }
    },
    // After a load or a restore: the remembered beat (a reload in place), else the beat under the scroll position
    // (an address with an anchor), and settle on it at once.
    adopt({ animate = false } = {}) {
      if (move) return;
      // an address whose #hash names something on the page goes there (the browser has scrolled to it); a hash that
      // names nothing (the placeholder links at the close) does not lose the reader's beat
      const id = location.hash.length > 1 ? (() => { try { return decodeURIComponent(location.hash.slice(1)); } catch { return ''; } })() : '';
      const anchored = Boolean(id && document.getElementById(id));
      index = remembered !== null && !anchored ? resolve(remembered) : beatAt(scrollY);
      remembered = null;           // once: after this the reader's own steps lead
      if (Math.abs(scrollY - restOf(index)) > 1) goTo(index, { animate }); else remember(index);
    },
    setOwnBeats(fn) { ownBeats = fn; },
    setIndex(i) {
      if (move || settleTimer) return;
      index = clampIndex(i);
      remember(index);
    },
    to(i) {
      return new Promise((resolve) => {
        const target = clampIndex(i);
        waiters.push(resolve);
        if (target === index && !move && Math.abs(scrollY - restOf(index)) <= 1) { done(); return; }
        chain = 0;
        lastStepAt = performance.now();
        goTo(target);
      });
    },
    trace: () => trace.slice(),
    go(n) {
      return new Promise((resolve) => {
        const target = clampIndex((move ? move.idx : index) + n);
        waiters.push(resolve);
        if (target === index && !move && Math.abs(scrollY - restOf(index)) <= 1) { done(); return; }
        goTo(target);
      });
    },
  };
}
