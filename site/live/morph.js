// Updates the page in place: the live part of the DOM is made to match a freshly drawn copy, node by node, so that
// nothing the reader is using is replaced (focus, an open <details>, scroll position). Elements are matched by
// data-key when they have one, else by tag in order. An element with data-own keeps its children: another drawer
// owns them (the chart). Returns what changed, so the page can mark it calmly.

const keyOf = (n) => (n.nodeType === 1 ? n.getAttribute('data-key') : null);

function same(a, b) {
  if (a.nodeType !== b.nodeType) return false;
  if (a.nodeType !== 1) return true;
  return a.tagName === b.tagName && keyOf(a) === keyOf(b);
}

function syncAttributes(a, b) {
  const keepOpen = a.tagName === 'DETAILS';
  for (const { name } of Array.from(a.attributes)) {
    if (keepOpen && name === 'open') continue;
    if (!b.hasAttribute(name)) a.removeAttribute(name);
  }
  for (const { name, value } of Array.from(b.attributes)) {
    if (keepOpen && name === 'open') continue;
    if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  }
}

function morphNode(a, b, out) {
  if (a.nodeType !== 1) {
    if (a.nodeValue !== b.nodeValue) {
      a.nodeValue = b.nodeValue;
      if (a.parentElement) out.changed.add(a.parentElement);
    }
    return;
  }
  syncAttributes(a, b);
  if (a.hasAttribute('data-own')) return;
  syncChildren(a, b, out);
}

function syncChildren(from, to, out) {
  const olds = Array.from(from.childNodes);
  const keyed = new Map();
  for (const o of olds) {
    const k = keyOf(o);
    if (k) keyed.set(k, o);
  }
  const used = new Set();
  let ref = from.firstChild;
  for (const n of Array.from(to.childNodes)) {
    let match = null;
    const k = keyOf(n);
    if (k) {
      const o = keyed.get(k);
      if (o && !used.has(o) && same(o, n)) match = o;
    } else {
      for (const o of olds) {
        if (used.has(o) || keyOf(o)) continue;
        if (same(o, n)) match = o;
        break;
      }
    }
    if (match) {
      used.add(match);
      morphNode(match, n, out);
      if (match !== ref) from.insertBefore(match, ref);
      ref = match.nextSibling;
    } else {
      from.insertBefore(n, ref);
      ref = n.nextSibling;
      if (n.nodeType === 1) out.added.push(n);
    }
  }
  for (const o of olds) if (!used.has(o)) o.remove();
}

/** morph(live, html) makes live's children match the html string. Returns { changed: Set<Element>, added: Element[] }. */
export function morph(live, html) {
  const t = document.createElement('div');
  t.innerHTML = html;
  const out = { changed: new Set(), added: [] };
  syncChildren(live, t, out);
  return out;
}
