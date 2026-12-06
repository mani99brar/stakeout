// The Shop page's controls for phones and tablets: the open/close rows that hold the examples, and the pinned
// "On this page" control that names the part on screen and jumps to any other. On a wide screen the CSS hides
// both and every part is open, so nothing here changes what that reader sees.
// No imports on purpose: if a shared module fails to load, these controls still work.

// An open/close row: a button whose aria-controls names the parts it shows. Each part gets .is-open; the state
// lives in the page itself, so a theme change or a data re-read leaves what the reader opened open.
function setFold(button, open) {
  button.setAttribute('aria-expanded', String(open));
  for (const id of button.getAttribute('aria-controls').split(/\s+/)) {
    const part = document.getElementById(id);
    if (part) part.classList.toggle('is-open', open);
  }
}

// A long example ends with a row that closes it, so the reader need not scroll back up to its control. Closing
// brings the control back into view and puts focus on it.
function closeRow(label, close, back) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'fold-close';
  row.innerHTML = `<span>${label}</span><svg class="fold-toggle__icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3.5 10 8 5.5 12.5 10"/></svg>`;
  row.addEventListener('click', () => {
    close();
    back.scrollIntoView({ block: 'center' });
    back.focus({ preventScroll: true });
  });
  return row;
}

function wireFolds() {
  for (const button of document.querySelectorAll('.fold-toggle[aria-controls]')) {
    button.addEventListener('click', () => { setFold(button, button.getAttribute('aria-expanded') !== 'true'); remember(); });
  }
  for (const button of document.querySelectorAll('.call__toggle[aria-controls]')) {
    const ids = button.getAttribute('aria-controls').split(/\s+/);
    const last = document.getElementById(ids[ids.length - 1]);
    if (last) last.append(closeRow('Close the example', () => { setFold(button, false); remember(); }, button));
  }
  const client = document.getElementById('client');
  const body = client && client.querySelector('.more__body');
  if (body) body.append(closeRow('Close the client', () => { client.open = false; }, client.querySelector('summary')));
  for (const d of document.querySelectorAll('details.more')) d.addEventListener('toggle', remember);
}

// What the reader opened is kept with this entry of the browser's history, so Back from another page finds the
// examples as they were left even when the browser loads the page again. A new visit starts closed.
const KEEP = 'shopOpen';
function remember() {
  const folds = [...document.querySelectorAll('.fold-toggle[aria-expanded="true"]')].map((b) => b.getAttribute('aria-controls'));
  const details = [...document.querySelectorAll('details.more')].map((d, i) => (d.open ? i : -1)).filter((i) => i >= 0);
  try { history.replaceState({ ...(history.state || {}), [KEEP]: { folds, details } }, ''); } catch { /* not kept */ }
}
function restore() {
  const kept = history.state && history.state[KEEP];
  if (!kept) return;
  for (const b of document.querySelectorAll('.fold-toggle[aria-controls]')) {
    if ((kept.folds || []).includes(b.getAttribute('aria-controls'))) setFold(b, true);
  }
  const all = document.querySelectorAll('details.more');
  for (const i of kept.details || []) if (all[i]) all[i].open = true;
}

// The parts in page order. The calls' own opening has no row in the list; the control names it while it is on
// screen. The first label is what the control says at the top of the page.
const ZONES = [
  ['top', 'The parts of this page'],
  ['calls', 'The six calls'],
  ['read', '1 · A venue’s risk read'],
  ['check', '2 · A check before you deposit'],
  ['external', '3 · Reads on other chains'],
  ['scan', '4 · A token’s key scan'],
  ['xray', '5 · An account’s X-ray'],
  ['discovery', '6 · The shop’s own list'],
  ['pay', 'How paying works'],
  ['try', 'The price, in one command'],
  ['client', 'The client in JavaScript'],
  ['trust', 'Why trust the read'],
  ['onward', 'Next: the Live and Agent pages'],
];

function wireJump() {
  const nav = document.querySelector('[data-jump]');
  if (!nav) return;
  const button = nav.querySelector('.jump__btn');
  const sheet = nav.querySelector('.jump__sheet');
  const scrim = nav.querySelector('[data-jump-scrim]');
  const now = nav.querySelector('[data-jump-now]');
  const links = [...nav.querySelectorAll('[data-jump-link]')];
  const zones = ZONES.map(([id, label]) => ({ id, label, el: document.getElementById(id) })).filter((z) => z.el);
  const sells = document.querySelector('.menu__list');
  if (!button || !sheet || !now || !zones.length) return;

  // Which part is on screen: the last one whose top has passed a line a third of the way down the window.
  // While the first screen's own list of the calls crosses the strip along the bottom edge, the control in that
  // strip steps aside (the CSS uses this only where the control spans the screen's width), so it never covers that
  // list. The page starts with it aside, so it does not sit on the list before this runs.
  let current = '';
  let frame = 0;
  function update() {
    frame = 0;
    if (getComputedStyle(nav).display === 'none') return; // a wide screen: the control is not shown
    if (sells) {
      const r = sells.getBoundingClientRect();
      const strip = innerHeight - nav.offsetHeight - 12;
      nav.classList.toggle('is-tucked', r.bottom > strip && r.top < innerHeight);
    }
    const bar = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--so-bar-h')) || 64;
    const line = bar + innerHeight * 0.3;
    let zone = zones[0];
    for (const z of zones) if (z.el.getBoundingClientRect().top <= line) zone = z;
    if (innerHeight + scrollY >= document.documentElement.scrollHeight - 2) zone = zones[zones.length - 1];
    if (zone.id === current) return;
    current = zone.id;
    now.textContent = zone.label;
    for (const a of links) {
      if (a.dataset.jumpLink === zone.id) a.setAttribute('aria-current', 'location');
      else a.removeAttribute('aria-current');
    }
  }
  const soon = () => { if (!frame) frame = requestAnimationFrame(update); };
  addEventListener('scroll', soon, { passive: true });
  addEventListener('resize', soon);
  update();
  // From here on it slides; the first placement above does not.
  requestAnimationFrame(() => requestAnimationFrame(() => nav.classList.add('is-ready')));

  // The list opens above the control, from its first row each time, over a backdrop. A tap on the backdrop only
  // closes the list: the backdrop takes that tap, so nothing under it is pressed. Escape, a choice, focus leaving,
  // or a press on the site bar also close it.
  function show(open) {
    button.setAttribute('aria-expanded', String(open));
    nav.classList.toggle('is-open', open);
    sheet.hidden = !open;
    if (scrim) scrim.hidden = !open;
    if (open) sheet.scrollTop = 0;
  }
  button.addEventListener('click', () => show(sheet.hidden));
  if (scrim) scrim.addEventListener('click', () => show(false));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !sheet.hidden) { show(false); button.focus(); }
  });
  document.addEventListener('pointerdown', (e) => {
    if (!sheet.hidden && !nav.contains(e.target)) show(false);
  });
  nav.addEventListener('focusout', (e) => {
    if (!sheet.hidden && e.relatedTarget && !nav.contains(e.relatedTarget)) show(false);
  });
  for (const a of links) {
    a.addEventListener('click', () => {
      const id = a.dataset.jumpLink;
      const target = document.getElementById(id);
      show(false);
      if (!target) return;
      // A part that sits behind its own control opens as the reader lands on it.
      if (id === 'client') target.open = true;
      if (id === 'try') {
        const open = target.querySelector('.try__open');
        if (open && open.getClientRects().length && open.getAttribute('aria-expanded') !== 'true') { setFold(open, true); remember(); }
      }
      // The link itself makes the jump. Then focus goes to the part's first visible heading or control, so Tab and
      // a screen reader carry on from there rather than from the closed list.
      requestAnimationFrame(() => {
        const first = [...target.querySelectorAll('h1, h2, h3, summary, .fold-toggle')].find((e) => e.getClientRects().length);
        const heading = first || target;
        if (!heading.matches('summary, button') && !heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
        heading.focus({ preventScroll: true });
        soon();
      });
    });
  }
}

// iPhone Safari shows a pressed (:active) style on a tap only once the page listens for touches; the listener
// itself does nothing.
document.addEventListener('touchstart', () => {}, { passive: true });

restore();
wireFolds();
wireJump();
addEventListener('hashchange', remember);
addEventListener('pagehide', remember);
