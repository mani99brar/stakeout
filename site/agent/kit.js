// The drawer's building blocks: elements made in script, so the shared id helpers' links and copy buttons can sit
// inside them as they are.
import { GLOSSARY, meaning } from '../shared/glossary.js';

export function h(tag, attrs, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'html') n.innerHTML = v;
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const k of kids.flat(Infinity)) {
    if (k === null || k === undefined || k === false || k === '') continue;
    n.append(k instanceof Node ? k : String(k));
  }
  return n;
}
export const p = (...kids) => h('p', null, ...kids);
export const lead = (...kids) => h('p', { class: 'cr-dlead' }, ...kids);
export const big = (...kids) => h('p', { class: 'cr-dbig' }, ...kids);
export const quiet = (...kids) => h('p', { class: 'cr-dquiet' }, ...kids);
export const ul = (items, cls = '') => h('ul', { class: `cr-ul ${cls}`.trim() }, items.filter(Boolean).map((x) => h('li', null, x)));
export const ol = (items, cls = '') => h('ol', { class: `cr-ul cr-ul--num ${cls}`.trim() }, items.filter(Boolean).map((x) => h('li', null, x)));
/** A part of a sheet with its own heading. */
export const sec = (title, ...kids) => h('section', { class: 'cr-dsec' }, title ? h('h3', null, title) : null, ...kids);
/** Label and value rows. */
export const dl = (rows) => h('dl', { class: 'cr-dl' }, rows.filter(Boolean).map(([k, ...v]) => h('div', { class: 'cr-dl__row' }, h('dt', null, k), h('dd', null, ...v))));
/** The agent's own words, as published. */
export const quote = (text, cap) => h('figure', { class: 'cr-quote' }, h('blockquote', null, h('p', null, `“${text}”`)), cap ? h('figcaption', null, cap) : null);
/** A note that matters (a test, a drill, a shared account): a tinted box, never a side stripe. */
export const note = (...kids) => h('p', { class: 'cr-dnote' }, ...kids);
/** A button inside a sheet that opens another sheet. */
export const go = (kind, arg, label) => h('button', { type: 'button', class: 'cr-dgo', 'data-open': kind, 'data-arg': arg ?? '' }, label);
/** A link to a part of this page; the drawer closes and the page goes there. */
export const here = (id, label) => h('a', { class: 'cr-dhere', href: `#${id}` }, label);

/** The product's words used in a sheet, each with its meaning from the shared glossary (never written here). */
export function words(keys, title = 'Words used here') {
  const known = keys.filter((k) => GLOSSARY[k]);
  if (!known.length) return null;
  return sec(title, h('dl', { class: 'cr-dl cr-dl--words' }, known.map((k) => h('div', { class: 'cr-dl__row' }, h('dt', null, h('dfn', null, GLOSSARY[k].word)), h('dd', null, `${meaning(k)}.`)))));
}
