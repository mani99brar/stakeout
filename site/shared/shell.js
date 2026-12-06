// The site's top bar: fills <header data-site-bar>, marks the current page, runs the light/dark switch,
// turns every <a data-page-link="id"> into a link to that page, and fills every <p data-data-notice> with the one
// sentence that says what data the reader is looking at (again on every "stakeout:set"). No dependency, no build step.
// The page says which page it is with <html data-page="live">, and where the site root is with data-root ("../").
// While the PREVIEW map is in use, a page built in three designs (its folder is the page id, a dash and a letter)
// also gets the bar's "Design A B C" links; build-publish.sh deletes that code, and pages.js then says DESIGNS = null.
import { PAGES, pageHref, currentPage, rootPath, DESIGNS } from './pages.js';
import { fillNotices } from './sets.js';

const KEY = 'stakeout-theme'; // the story page's key: one choice for the whole site
const DARK = 'second-watch';
const LIGHT = 'signal';
const root = document.documentElement;
const MARK = 'M0 0h16v3H0zM0 4h2v4H0zM14 4h2v4h-2zM3 4h4v4H3zM9 4h4v4H9zM10 5v2h2V5zM0 9h16v3H0zM0 13h16v3H0z';

/** The theme on screen: "signal" or "second-watch". */
export function getTheme() {
  return root.getAttribute('data-theme') === DARK ? DARK : LIGHT;
}

/** Shows a theme and, unless store is false, keeps it for every page. Fires "stakeout:theme" on document. */
export function setTheme(name, { store = true } = {}) {
  const t = name === DARK ? DARK : LIGHT;
  root.setAttribute('data-theme', t);
  if (store) {
    root.removeAttribute('data-theme-pinned');
    try { localStorage.setItem(KEY, t); } catch { /* storage blocked: the choice holds for this visit */ }
  }
  for (const b of document.querySelectorAll('[data-site-bar] .so-bar__theme')) b.setAttribute('aria-pressed', String(t === DARK));
  document.dispatchEvent(new CustomEvent('stakeout:theme', { detail: { theme: t } }));
  return t;
}

/** Points every <a data-page-link="id"> inside `scope` at its page. Call it again for links added later. */
export function linkPages(scope = document) {
  for (const a of scope.querySelectorAll('a[data-page-link]')) {
    const href = pageHref(a.getAttribute('data-page-link'));
    if (href) a.setAttribute('href', href);
  }
}

function el(tag, attrs = {}, kids = []) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  for (const k of kids) n.append(k);
  return n;
}
function svg(viewBox, inner, cls) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', viewBox);
  s.setAttribute('aria-hidden', 'true');
  s.setAttribute('focusable', 'false');
  s.setAttribute('class', cls);
  s.innerHTML = inner;
  return s;
}

let counter = 0;
function fill(bar) {
  if (bar.dataset.filled) return;
  bar.dataset.filled = '1';
  const here = currentPage();
  const listId = `so-bar-links-${++counter}`;

  const brand = el('a', { class: 'so-bar__brand', href: pageHref('home') || './' }, [
    svg('0 0 16 16', `<path fill="currentColor" fill-rule="evenodd" d="${MARK}"/>`, 'so-bar__mark'),
    el('span', { class: 'so-wordmark so-bar__word' }, ['stakeout']),
    el('span', { class: 'so-bar__sr' }, [', home']),
  ]);
  brand.querySelector('svg').setAttribute('shape-rendering', 'crispEdges');

  const list = el('ul', { class: 'so-bar__links', id: listId });
  for (const p of PAGES) {
    const a = el('a', { href: pageHref(p.id) }, [p.label]);
    if (p.id === here) a.setAttribute('aria-current', 'page');
    list.append(el('li', {}, [a]));
  }
  const menu = el('button', { type: 'button', class: 'so-bar__menu', 'aria-expanded': 'false', 'aria-controls': listId }, [
    'Menu',
    svg('0 0 12 12', '<path d="M2 4.5l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6"/>', 'so-bar__chev'),
  ]);
  const nav = el('nav', { class: 'so-bar__nav', 'aria-label': 'Site' }, [menu, list]);

  const theme = el('button', { type: 'button', class: 'so-bar__theme', 'aria-pressed': String(getTheme() === DARK) }, [
    el('span', { class: 'so-bar__track', 'aria-hidden': 'true' }),
    el('span', {}, ['Dark']),
    el('span', { class: 'so-bar__sr' }, [' theme']),
  ]);
  theme.addEventListener('click', () => setTheme(getTheme() === DARK ? LIGHT : DARK));

  // The drop-down list on narrow screens.
  const setOpen = (open, { focusButton = false } = {}) => {
    bar.classList.toggle('is-open', open);
    menu.setAttribute('aria-expanded', String(open));
    if (!open && focusButton) menu.focus();
  };
  menu.addEventListener('click', () => setOpen(menu.getAttribute('aria-expanded') !== 'true'));
  bar.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && bar.classList.contains('is-open')) { e.preventDefault(); setOpen(false, { focusButton: true }); }
  });
  // A press outside the open list closes it, and that same press does not also open what is under the finger.
  document.addEventListener('pointerdown', (e) => {
    if (!bar.classList.contains('is-open') || bar.contains(e.target)) return;
    setOpen(false);
    const swallow = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
    document.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => document.removeEventListener('click', swallow, true), 600);
  });
  bar.addEventListener('focusout', (e) => { if (bar.classList.contains('is-open') && e.relatedTarget && !bar.contains(e.relatedTarget)) setOpen(false); });
  list.addEventListener('click', (e) => { if (e.target.closest('a')) setOpen(false); });
  matchMedia('(min-width: 861px)').addEventListener('change', (e) => { if (e.matches) setOpen(false); });

  const row = [brand, nav];
  row.push(theme);
  bar.replaceChildren(el('div', { class: 'so-bar__in' }, row));
}


function start() {
  for (const bar of document.querySelectorAll('header[data-site-bar]')) fill(bar);
  linkPages();
  fillNotices();
  document.addEventListener('stakeout:set', () => fillNotices());
  // A hairline under the bar once the page has scrolled.
  const onScroll = () => { for (const bar of document.querySelectorAll('[data-site-bar]')) bar.classList.toggle('is-scrolled', scrollY > 2); };
  addEventListener('scroll', onScroll, { passive: true });
  onScroll();
  // Another tab changed the theme: follow it, unless this page was opened with ?theme= (a pinned preview).
  addEventListener('storage', (e) => {
    if (e.key !== KEY || root.hasAttribute('data-theme-pinned')) return;
    setTheme(e.newValue === DARK ? DARK : LIGHT, { store: false });
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
else start();
