// The site's pages, in the order the top bar shows them, and where each one lives.
// A page never writes a path to another page: it asks pageHref(id), or writes <a data-page-link="id">.

export const PAGES = [
  { id: 'home', label: 'Home' },
  { id: 'how', label: 'How it works' },
  { id: 'live', label: 'Live' },
  { id: 'agent', label: 'Agent' },
  { id: 'shop', label: 'Shop' },
  { id: 'governed', label: 'Leash' },
];


// ---- PUBLISH map: the homepage at the root, the picked Live and Agent designs at live/ and agent/. ----
const PUBLISH = { home: '', how: 'how/', live: 'live/', agent: 'agent/', shop: 'shop/', governed: 'governed/' };

/** The map in use: the published site. */
export const PATHS = PUBLISH;

/** Preview only: { pageId: [letters] } for the pages that exist in several designs; null in a published build.
 *  The top bar uses it for its "Design A B C" links. */
export const DESIGNS = null;

/** The path from this page to the site root, from <html data-root>: "../" for a page one level deep (the default),
 *  "./" for the published homepage at the root. */
export function rootPath() {
  const r = typeof document === 'undefined' ? null : document.documentElement.getAttribute('data-root');
  return r === null || r === '' ? '../' : r.endsWith('/') ? r : r + '/';
}

/** pageHref('how') -> a relative link to that page, e.g. "../how/". An unknown id gives null. */
export function pageHref(id) {
  return Object.prototype.hasOwnProperty.call(PATHS, id) ? rootPath() + PATHS[id] : null;
}

/** The id this page declares in <html data-page>, or null. */
export function currentPage() {
  return typeof document === 'undefined' ? null : document.documentElement.getAttribute('data-page');
}
