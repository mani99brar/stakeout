// The drawer: one native dialog for every detail on the page. A field opens it; a button inside it opens the next
// sheet with Back to return; Esc, Close or a tap on the dimmed page closes it, and the focus goes back to the field
// that opened it. A link to a part of this page closes it and goes there. While it is open, a new read of the record
// redraws the sheet in place, at the same scroll.
import { buildSheet } from './sheets2.js';

const dlg = () => document.querySelector('dialog[data-drawer]');
let state = { kind: null, arg: '', opener: null, stack: [] };
let source = () => ({ d: null, mode: 'loading' });

/** Where the drawer gets the newest record: a function returning { d, mode }. */
export function drawerSource(fn) { source = fn; }

function render(keepScroll = false) {
  const el = dlg();
  const body = el.querySelector('[data-drawer-body]');
  const { d, mode } = source();
  const sheet = buildSheet(state.kind, state.arg, d, mode);
  const top = body.scrollTop;
  el.querySelector('[data-drawer-title]').textContent = sheet.title;
  body.replaceChildren(...sheet.body.flat(Infinity).filter(Boolean));
  el.querySelector('[data-drawer-back]').hidden = state.stack.length === 0;
  el.setAttribute('data-kind', state.kind);
  if (keepScroll) body.scrollTop = top;
  else body.scrollTop = 0;
}

export function openDrawer(kind, arg = '', opener = null) {
  const el = dlg();
  if (!el) return;
  if (el.open) {
    state.stack.push({ kind: state.kind, arg: state.arg });
    state.kind = kind;
    state.arg = arg;
    render();
    el.querySelector('[data-drawer-title]').focus({ preventScroll: true });
    return;
  }
  state = { kind, arg, opener: opener ? opener.getAttribute('data-k') || null : null, openerEl: opener, stack: [] };
  render();
  el.showModal();
  el.querySelector('[data-drawer-title]').focus({ preventScroll: true });
  document.documentElement.setAttribute('data-drawer-open', kind);
}

export function closeDrawer() {
  const el = dlg();
  if (el && el.open) el.close();
}

/** A new read of the record arrived: redraw what is open, where the reader is. */
export function refreshDrawer() {
  const el = dlg();
  if (!el || !el.open || !state.kind) return;
  const active = document.activeElement;
  const inBody = active && el.querySelector('[data-drawer-body]').contains(active);
  const key = inBody ? (active.getAttribute('data-open') ? `[data-open="${active.getAttribute('data-open')}"][data-arg="${active.getAttribute('data-arg') || ''}"]` : null) : null;
  render(true);
  if (inBody) {
    const again = key ? el.querySelector(key) : null;
    (again || el.querySelector('[data-drawer-title]')).focus({ preventScroll: true });
  }
}

function back() {
  const prev = state.stack.pop();
  if (!prev) return;
  state.kind = prev.kind;
  state.arg = prev.arg;
  render();
  dlg().querySelector('[data-drawer-title]').focus({ preventScroll: true });
}

export function setupDrawer({ onJump } = {}) {
  const el = dlg();
  if (!el) return;
  el.addEventListener('close', () => {
    document.documentElement.removeAttribute('data-drawer-open');
    if (state.jumping) { state.jumping = false; return; }
    const k = state.opener;
    const target = (k && document.querySelector(`main [data-k="${CSS.escape(k)}"]`)) || (state.openerEl && state.openerEl.isConnected ? state.openerEl : null);
    if (target) target.focus({ preventScroll: false });
    state.kind = null;
  });
  el.addEventListener('click', (ev) => {
    if (ev.target === el) {
      // A tap on the dimmed page around the drawer.
      const r = el.getBoundingClientRect();
      if (ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom) { el.close(); return; }
    }
    if (ev.target.closest('[data-drawer-close]')) { el.close(); return; }
    if (ev.target.closest('[data-drawer-back]')) { back(); return; }
    const a = ev.target.closest('a[href^="#"]');
    if (a && el.contains(a)) {
      ev.preventDefault();
      state.jumping = true;
      el.close();
      if (onJump) onJump(a.getAttribute('href').slice(1));
      return;
    }
    const b = ev.target.closest('[data-open]');
    if (b && el.contains(b)) openDrawer(b.getAttribute('data-open'), b.getAttribute('data-arg') || '');
  });
  // Every field on the page opens the drawer.
  document.addEventListener('click', (ev) => {
    const b = ev.target.closest('main [data-open]');
    if (!b || el.contains(b)) return;
    openDrawer(b.getAttribute('data-open'), b.getAttribute('data-arg') || '', b);
  });
}
