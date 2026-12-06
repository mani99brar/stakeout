// The Shop page: puts the shop's address from the shared config into the examples, names the agent's mainnet
// account from the shared config with the shared id link, trims long ids in the examples with the shared helper,
// explains the product's words once, and adds a Copy button to each block a reader may paste.
import { SITE, setHasIds } from '../../shared/config.js';
import { idLink, shortId } from '../../shared/ids.js';
import { fillTerms } from '../../shared/glossary.js';

// The shop's address comes from the shared config; the page's own text already holds today's address, so without
// the script, or with no usable address in the config, the page still reads true. Only a plain public https
// address is shown: never one with spaces or brackets, never a bare machine name, a numeric address or a .local /
// .internal name.
function shopBase() {
  const raw = String((SITE.links && SITE.links.shop) || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s<>"'`]+$/.test(raw)) return '';
  try {
    const host = new URL(raw).hostname;
    if (!/\.[a-z]{2,}$/i.test(host) || /\.(local|internal)$/i.test(host)) return '';
  } catch {
    return '';
  }
  return raw;
}

function fillAddress() {
  const base = shopBase();
  if (!base) return;
  for (const span of document.querySelectorAll('[data-shop-base]')) span.textContent = base;
  const link = document.querySelector('[data-shop-link]');
  if (link) { link.href = base + '/'; link.textContent = base; }
}

// "The agent's mainnet account is 0.0.N.", with the shared id link, from the mainnet set once it has all its ids
// (the same test every page makes). Without them the page's own text stays.
function fillAccounts() {
  const line = document.querySelector('[data-accounts]');
  if (!line) return;
  const main = SITE.sets.mainnet && setHasIds(SITE.sets.mainnet) ? SITE.sets.mainnet.agent : '';
  if (!main) return;
  line.replaceChildren('The agent’s mainnet account is ', idLink('mainnet', 'account', main), '.');
}

// <span data-id="mainnet token 0.0.456858"> becomes the shared id link.
function fillIds() {
  for (const el of document.querySelectorAll('[data-id]')) {
    const [network, kind, value] = el.getAttribute('data-id').split(' ');
    el.replaceWith(idLink(network, kind, value));
  }
}

// Long ids inside the examples are trimmed by the shared helper; the full value stays in the title.
function trimIds() {
  for (const el of document.querySelectorAll('pre [data-trim]')) {
    const full = el.textContent.trim();
    el.title = full;
    el.textContent = shortId(full);
  }
}

function addRepoLink() {
  const repo = String((SITE.links && SITE.links.repo) || '').trim();
  const a = document.querySelector('[data-repo-link]');
  if (!a || !/^https:\/\/[^\s<>"'`]+$/.test(repo)) return;
  a.href = repo;
  a.hidden = false;
}

// Where a long line of code may also break on a phone, besides its spaces: after a dot, colon or slash that joins
// two words, after an opening bracket, and before one that follows a name. Never inside a name or a number such as
// 0.0.15058. The marks are empty spans, put in only while the screen is narrower than 1180px (the CSS turns them
// into break points there), so a wide screen gets the very same lines as before, and the text copied or selected
// is unchanged.
const BRK = '<span class="brk"></span>';
function breakMarks(html) {
  // Marked with a control character first and turned into spans last, so no rule reads the spans another made.
  return html.split(/(<[^>]*>)/).map((part, k) => (k % 2 ? part : part
    .replace(/([A-Za-z])\.(?=[A-Za-z])/g, '$1.\u0001')
    .replace(/([A-Za-z0-9]):(?=[A-Za-z])/g, '$1:\u0001')
    .replace(/\/(?=[A-Za-z&@])/g, '/\u0001')
    .replace(/([A-Za-z0-9_])\((?=\S)/g, '$1\u0001(\u0001')
    .replace(/([[{])(?=[^\s\]}])/g, '$1\u0001')
    .replace(/\u0001/g, BRK))).join('');
}

// Code wraps on narrow screens. Each line becomes its own block with its indent kept, so the rest of a long line
// hangs under its start instead of running back to the left edge. Without script it still wraps.
const NARROW = matchMedia('(max-width: 1179px)');
const LINES = new Map(); // each block's own lines, as written
function drawLines(pre) {
  pre.innerHTML = LINES.get(pre).map((line) => {
    const n = line.length - line.replace(/^ +/, '').length;
    const body = line.slice(n);
    return `<span class="ln" style="--i:${n}">${NARROW.matches ? breakMarks(body) : body}</span>`;
  }).join('');
}
function hangLines() {
  for (const pre of document.querySelectorAll('pre.code')) {
    if (pre.hasAttribute('data-copyable')) pre.dataset.text = pre.textContent; // the copy keeps its line breaks
    LINES.set(pre, pre.innerHTML.split('\n'));
    drawLines(pre);
    pre.classList.add('is-lined');
  }
  NARROW.addEventListener('change', () => { for (const pre of LINES.keys()) drawLines(pre); });
}

// A Copy button on each block marked data-copyable. It copies the block's own text, address included.
function addCopyButtons() {
  for (const pre of document.querySelectorAll('pre[data-copyable]')) {
    const wrap = pre.closest('[data-copy-wrap]');
    if (!wrap) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy';
    button.innerHTML = '<svg class="copy__done" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><path d="M3 8.5 6.5 12 13 4.5"/></svg><span class="copy__word">Copy</span>';
    const word = button.querySelector('.copy__word');
    button.setAttribute('aria-label', `Copy: ${pre.getAttribute('aria-label') || 'this block'}`);
    const status = document.createElement('span');
    status.className = 'sr-only';
    status.setAttribute('role', 'status');
    let timer = 0;
    button.addEventListener('click', async () => {
      const text = pre.dataset.text || pre.textContent;
      let ok = false;
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        // No clipboard access: select the text so the visitor can copy it by hand.
        const range = document.createRange();
        range.selectNodeContents(pre);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      word.textContent = ok ? 'Copied' : 'Selected';
      // On phones and tablets the button also fills and shows a tick while it says so (the wide page keeps its look).
      button.classList.toggle('is-done', ok);
      status.textContent = ok ? 'Copied to the clipboard.' : 'Selected: copy it with your keyboard.';
      clearTimeout(timer);
      timer = setTimeout(() => { word.textContent = 'Copy'; button.classList.remove('is-done'); status.textContent = ''; }, 2000);
    });
    wrap.classList.add('has-copy');
    wrap.append(button, status);
  }
}

fillAddress();
trimIds();
hangLines();
fillIds();
fillAccounts();
addRepoLink();
addCopyButtons();
fillTerms();
