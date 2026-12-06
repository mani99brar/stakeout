// The agent's character: a drawing of its own made from the parts of the mark (a window blind with a gap, and in the
// gap a solid square for the agent on watch and a hollow one for its heir). Here the blind is its face: the top slat
// is a lid that drops to blink or rest, the two squares are its eyes and look around. The mark itself is never
// changed; this is a separate drawing in the brand's coral.
//
// Its mood follows the agent's public record only (moodOf below): the newest call's word and age, how long since it
// last wrote to its log, the owner's exit-only order, a run that has ended, and whether the record could be read.
// A second, hollow companion appears only when the record holds an heir: a draft of a new version, or its ghost calls.
// It sits in the console's first panel, inside the button that opens "Why it looks this way".
import { ok, shortAgo, heirOf } from './util.js';

const QUIET_MS = 2 * 60 * 60 * 1000;   // its books come about every 55 minutes: two missed means a long silence
const RECENT_MS = 3 * 60 * 60 * 1000;  // a LEAVE, PARTIAL or RE-ENTER this recent still shows on its face

const msSince = (iso, nowMs) => { const t = Date.parse(iso); return Number.isFinite(t) ? nowMs - t : null; };

/** What the record says about the agent right now, as the character's pose and two short lines.
 *  mode: 'loading' (nothing read yet), 'empty' (mainnet not started), 'outage' (nothing could be read), 'view'. */
export function moodOf(d, mode, nowMs = Date.now()) {
  if (mode === 'loading' || !d) return { pose: 'reading', title: 'Reading', line: 'Reading its public record…', why: 'reading' };
  if (mode === 'empty') return { pose: 'asleep', title: 'Not started', line: 'The mainnet agent has not started yet.', why: 'empty' };
  if (mode === 'outage') return { pose: 'blind', title: 'Not read', line: 'Its record could not be read just now.', why: 'outage' };
  const n = d.now || {};
  const last = n.lastWriteAt || null;
  const c = ok(d.calls) ? d.calls.newest : null;
  const callAge = c ? msSince(c.publishedAt || c.at, nowMs) : null;
  const wrote = last ? `Last wrote ${shortAgo(last, nowMs)}` : null;
  if (d.set && d.set.ended) return { pose: 'asleep', title: 'Run over', line: wrote ? `This run has ended. ${wrote}.` : 'This run has ended.', why: 'ended' };
  if (ok(d.leash) && d.leash.exitOnly === true) return { pose: 'alert', title: 'Exit-only', line: wrote ? `Exit-only is on. ${wrote}` : 'Exit-only is on', why: 'exit-only' };
  if (!last && (n.state === 'loading' || !ok(d.calls))) return { pose: 'reading', title: 'Reading', line: 'Reading its public record…', why: 'reading' };
  if (!last) return { pose: 'quiet', title: 'Quiet', line: 'Nothing on its log yet', why: 'none' };
  const silent = msSince(last, nowMs);
  if (silent !== null && silent > QUIET_MS) return { pose: 'quiet', title: 'Quiet', line: wrote, why: 'quiet' };
  if (c && callAge !== null && callAge < RECENT_MS) {
    const said = `Said ${c.word} ${shortAgo(c.publishedAt || c.at, nowMs)}${c.staged ? ', a rehearsal' : ''}`;
    if (c.word === 'LEAVE' || c.word === 'PARTIAL') return { pose: 'alert', title: 'On alert', line: said, why: 'alert' };
    if (c.word === 'RE-ENTER') return { pose: 'busy', title: 'Busy', line: said, why: 'busy' };
  }
  return { pose: 'watching', title: 'Watching', line: wrote, why: 'watching' };
}

/** The heir companion's state, from the record: null when the record holds no heir (or the heir took the seat). */
export function heirMood(d) {
  const H = heirOf(d);
  if (!H.known || H.drafts.length + H.ghosts.length + H.handovers.length === 0) return null;
  const lastHandover = H.handovers[H.handovers.length - 1];
  const lastDraft = H.draft;
  if (lastHandover && (!lastDraft || Date.parse(lastHandover.at) >= Date.parse(lastDraft.at))) return null; // it took the seat
  return { ghosts: H.ghosts.length };
}

// ------------------------------------------------------------------ the drawing
// One cell of the mark is 10 units: the face is 160 by 160, drawn with square edges.
const FACE = `
  <g class="pp-body">
    <g class="pp-eyes"><g class="pp-look"><g class="pp-blink">
      <rect class="pp-eye pp-eye--agent" x="30" y="40" width="40" height="40"/>
      <path class="pp-eye pp-eye--heir" fill-rule="evenodd" d="M90 40h40v40H90zM100 50v20h20V50z"/>
    </g></g></g>
    <rect class="pp-post" x="0" y="40" width="20" height="40"/>
    <rect class="pp-post" x="140" y="40" width="20" height="40"/>
    <g class="pp-lid"><rect x="0" y="0" width="160" height="30"/></g>
    <g class="pp-low">
      <rect x="0" y="90" width="160" height="30"/>
      <rect x="0" y="130" width="160" height="30"/>
    </g>
  </g>`;
// The heir: the same face, hollow, as the mark draws its heir.
const HOLLOW = `
  <g class="pp-body">
    <g class="pp-look"><g class="pp-blink">
      <rect x="34" y="44" width="32" height="32"/>
      <rect x="94" y="44" width="32" height="32"/>
    </g></g>
    <rect x="4" y="44" width="12" height="32"/>
    <rect x="144" y="44" width="12" height="32"/>
    <g class="pp-lid"><rect x="4" y="4" width="152" height="22"/></g>
    <g class="pp-low"><rect x="4" y="94" width="152" height="22"/><rect x="4" y="134" width="152" height="22"/></g>
  </g>`;

const LOOKS = [[0, 0], [-10, 0], [10, 0], [-10, -4], [10, -4], [0, 5], [10, 5], [-10, 5], [6, -6]];
const rand = (a, b) => a + Math.random() * (b - a);
const PETS = new WeakMap();

/** The controller drawn into `host` by mountPet, if any. */
export const petOf = (host) => (host ? PETS.get(host) || null : null);

/** Draws the character into `host` (the console's button) and returns a controller: set(mood), heir(state), react().
 *  Only phrasing content, as it sits inside a button; the button's own label says what it shows. */
export function mountPet(host) {
  if (!host) return null;
  if (PETS.has(host)) return PETS.get(host);
  host.innerHTML = `
    <span class="cr-char" data-pet data-pose="reading" data-heir="no">
      <span class="cr-char__stage">
        <svg class="cr-char__face" viewBox="-12 -24 184 196" aria-hidden="true" focusable="false" shape-rendering="crispEdges">${FACE}
        </svg>
        <svg class="cr-char__heir" viewBox="-8 -8 176 176" aria-hidden="true" focusable="false" shape-rendering="crispEdges" hidden>${HOLLOW}</svg>
      </span>
      <span class="cr-char__tag" aria-hidden="true" hidden>Its heir</span>
    </span>`;
  const root = host.querySelector('.cr-char');
  const heirSvg = root.querySelector('.cr-char__heir');
  const heirTag = root.querySelector('.cr-char__tag');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let pose = 'reading';
  let timers = [];
  let heirOn = false;

  const clear = () => { for (const t of timers) clearTimeout(t); timers = []; };
  const later = (fn, ms) => { timers.push(setTimeout(fn, ms)); };
  const look = (x, y) => {
    root.style.setProperty('--lx', `${x}px`);
    root.style.setProperty('--ly', `${y}px`);
    if (heirOn) later(() => { heirSvg.style.setProperty('--lx', `${x}px`); heirSvg.style.setProperty('--ly', `${y}px`); }, 240);
  };
  const blink = (twice = false) => {
    root.classList.add('is-blink');
    later(() => root.classList.remove('is-blink'), 150);
    if (heirOn) { later(() => heirSvg.classList.add('is-blink'), 200); later(() => heirSvg.classList.remove('is-blink'), 350); }
    if (twice) later(() => blink(false), 320);
  };

  // The idle life of each pose: where it looks and how often it blinks. Nothing runs under reduced motion or while
  // the tab is hidden; the pose itself (lid and eyes) is still drawn.
  function loop() {
    clear();
    if (reduced.matches || document.hidden) { look(...restOf(pose)); return; }
    if (pose === 'asleep' || pose === 'blind') { look(0, 0); return; }
    if (pose === 'reading') {
      let i = 0;
      const scan = () => { look(i % 2 ? 10 : -10, 2); i += 1; later(scan, 900); };
      scan();
      return;
    }
    const pace = pose === 'alert' ? [700, 1800] : pose === 'quiet' ? [5000, 9000] : pose === 'busy' ? [1200, 2600] : [2200, 5200];
    const wander = () => {
      const [x, y] = pose === 'busy' ? [10, rand(0, 1) > 0.5 ? 5 : 3] : pose === 'quiet' ? [rand(-1, 1) > 0 ? 6 : -6, 5] : LOOKS[Math.floor(rand(0, LOOKS.length))];
      look(x, y);
      later(wander, rand(...pace));
    };
    const blinker = () => { blink(Math.random() < 0.2); later(blinker, pose === 'quiet' ? rand(6000, 11000) : rand(2800, 6500)); };
    later(wander, rand(600, 1400));
    later(blinker, rand(1200, 3000));
  }
  const restOf = (p) => (p === 'busy' ? [10, 4] : p === 'quiet' ? [0, 5] : [0, 0]);

  reduced.addEventListener('change', loop);
  document.addEventListener('visibilitychange', loop);

  const ctl = {
    set(mood) {
      if (!mood || mood.pose === pose) return;
      pose = mood.pose;
      root.dataset.pose = pose;
      look(...restOf(pose));
      loop();
    },
    heir(state) {
      const on = !!state;
      if (on === heirOn) return;
      heirOn = on;
      heirSvg.toggleAttribute('hidden', !heirOn);
      heirTag.toggleAttribute('hidden', !heirOn);
      root.dataset.heir = heirOn ? 'yes' : 'no';
      if (heirOn) { heirSvg.style.setProperty('--lx', root.style.getPropertyValue('--lx') || '0px'); heirSvg.style.setProperty('--ly', root.style.getPropertyValue('--ly') || '0px'); }
    },
    /** A small hop when something new reaches its log. */
    react() {
      if (reduced.matches) return;
      const face = root.querySelector('.cr-char__face');
      if (face && face.animate) face.animate([{ transform: 'translateY(0)' }, { transform: 'translateY(-6%)', offset: 0.35 }, { transform: 'translateY(0)' }], { duration: 520, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' });
      blink(true);
    },
    get pose() { return pose; },
  };
  PETS.set(host, ctl);
  // The first pose is drawn at once (reading), and its idle life starts.
  look(...restOf(pose));
  loop();
  return ctl;
}
