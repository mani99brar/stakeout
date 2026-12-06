// Small links out of the site (the code, the video), each shown only when the site's config gives an address.
const LINKS = [['repo', 'The code'], ['video', 'The video']];

export function showOutside(el, links) {
  if (!el || !links) return;
  const arrow = '<svg class="arrow" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="M1 6h9M6.5 2.5 10 6l-3.5 3.5"/></svg>';
  const items = LINKS.filter(([key]) => typeof links[key] === 'string' && /^https:\/\//.test(links[key]));
  el.replaceChildren(...items.map(([key, text]) => {
    const a = document.createElement('a');
    a.href = links[key];
    a.rel = 'noopener';
    a.className = 'strip__outlink';
    a.textContent = text;
    a.insertAdjacentHTML('beforeend', arrow);
    return a;
  }));
  el.hidden = items.length === 0;
}
