// The turning bar of the heading: "An agent that is ___".
// The bar is a solid: a long box that turns about its long axis. A word sits on its front face; on each change the
// next word is set on the back face, and the box makes a half turn: the front face goes over the top to the back,
// taking its word with it, the underside passes, and the back face comes up to the front with the next word.
// The words ride the faces; nothing slides or fades on its own. At rest the bar lies flat to the screen.
//
// Each word is one thing the agent is, and a link to the page that shows it. The links themselves stay in the page
// as they are written, one over the other on top of the bar and without ink of their own (css/home.css), so the bar
// is as wide as the longest word and never changes size, the word on the front face is the one a click or the Tab
// key reaches, and a screen reader hears the heading as one sentence. The box that is seen is drawn here and is
// kept from screen readers.
// The bar waits under a mouse pointer and while a word has keyboard focus (the focused word is the one on the front
// face), and while the tab is not seen. Where less motion is asked for, or scripts are off, the words are a still
// list and nothing turns.

/**
 * startRoll(el, { pageHref, stay })
 * el: the bar (.roll) holding the word links (.roll__w), the first one marked .is-on in the page.
 * pageHref: the shared page-link helper; a word with data-part gets that part of its page as its address.
 * stay: how long a word rests before the next turn, in milliseconds. The turn's own time is --turn in the CSS.
 * Returns { at(), turnTo(n), rolling() } for the page's own checks.
 */
export function startRoll(el, { pageHref, stay = 2200 } = {}) {
  if (!el) return null;
  const words = [...el.querySelectorAll('.roll__w')];
  if (!words.length) return null;

  // A word that points at one part of a page: the page's address, then the part.
  if (pageHref) {
    for (const a of words) {
      const href = pageHref(a.getAttribute('data-page-link'));
      if (href) a.setAttribute('href', a.dataset.part ? `${href}#${a.dataset.part}` : href);
    }
  }

  // The solid: two faces that carry a word and the underside that passes between them.
  const box = document.createElement('span');
  box.className = 'roll__box';
  box.setAttribute('aria-hidden', 'true');
  const face = (name) => {
    const f = document.createElement('span');
    f.className = `roll__face roll__face--${name}`;
    box.append(f);
    return f;
  };
  const front = face('a');
  const back = face('b');
  face('under');

  const still = matchMedia('(prefers-reduced-motion: reduce)');
  let i = Math.max(0, words.findIndex((w) => w.classList.contains('is-on')));
  let turning = false;
  let to = i;
  let wanted = null; // a word that took focus while the bar was turning
  let guard = 0;
  let half = 0;
  const turnMs = () => parseFloat(getComputedStyle(el).getPropertyValue('--turn')) || 760;

  // The word in use: the one link that takes a click and the Tab key. As a still list every word does.
  function mark() {
    words.forEach((w, k) => {
      w.classList.toggle('is-on', k === i);
      if (still.matches) w.removeAttribute('tabindex');
      else w.tabIndex = k === i ? 0 : -1;
    });
    el.dataset.at = String(i);
  }

  function finish() {
    if (!turning) return;
    clearTimeout(guard);
    cancelAnimationFrame(half);
    // the word that has come round is now the front face's, and the box lies flat again
    front.textContent = words[to].textContent;
    el.classList.remove('is-turning');
    i = to;
    turning = false;
    mark();
    if (wanted !== null) {
      const w = wanted;
      wanted = null;
      if (w !== i) turnTo(w);
    }
  }
  // If the end of a turn is never told (the box taken off the page mid-turn), it is ended here; a turn still under
  // way is left alone.
  function watch() {
    if (!turning) return;
    if (box.getAnimations && box.getAnimations().length) { guard = setTimeout(watch, 500); return; }
    finish();
  }

  function turnTo(n) {
    if (turning || n === i || still.matches || !words[n]) return false;
    turning = true;
    to = n;
    back.textContent = words[n].textContent;
    el.classList.add('is-turning');
    guard = setTimeout(watch, 1500);
    // From the middle of the turn the word coming round is the one that faces the reader, so from there a click
    // is its click. (The Tab stop moves when the turn ends.) The middle is read off the turn's own clock.
    const run = box.getAnimations ? box.getAnimations()[0] : null;
    if (run) {
      const mid = turnMs() / 2;
      const step = () => {
        if (!turning) return;
        if ((Number(run.currentTime) || 0) >= mid) words.forEach((w, k) => w.classList.toggle('is-on', k === to));
        else half = requestAnimationFrame(step);
      };
      half = requestAnimationFrame(step);
    }
    return true;
  }
  box.addEventListener('animationend', finish);
  box.addEventListener('animationcancel', finish);

  let hovered = false;
  let focused = false;
  let timer = 0;
  const waiting = () => hovered || focused || document.hidden || still.matches;
  const stop = () => { clearInterval(timer); timer = 0; };
  const start = () => {
    stop();
    if (waiting() || words.length < 2) return;
    timer = setInterval(() => turnTo((i + 1) % words.length), stay + turnMs());
  };

  el.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') { hovered = true; stop(); } });
  el.addEventListener('pointerleave', () => { if (hovered) { hovered = false; start(); } });
  el.addEventListener('focusin', (e) => {
    const k = words.indexOf(e.target.closest('.roll__w'));
    if (k < 0) return;
    focused = true;
    stop();
    if (turning) wanted = k;
    else if (k !== i) turnTo(k);
  });
  el.addEventListener('focusout', (e) => {
    if (el.contains(e.relatedTarget)) return;
    focused = false;
    wanted = null;
    start();
  });
  document.addEventListener('visibilitychange', start);
  still.addEventListener('change', () => { mark(); start(); });
  // a page brought back from the browser's history starts clean
  addEventListener('pageshow', (e) => { if (e.persisted) { hovered = false; focused = false; start(); } });

  front.textContent = words[i].textContent;
  el.append(box);
  el.dataset.spin = 'on';
  mark();
  start();
  return { at: () => i, turnTo, rolling: () => Boolean(timer) };
}
