// The panel: one native dialog for every call on the shelf, modelled on the Live page's drawer. It comes in from the
// right on a wide screen and up from the bottom on a phone, where it scrolls inside itself. While it is open the
// page behind it cannot be reached (the dialog is modal), Esc closes it, and the focus goes back to the card that
// opened it. On phones and touch screens the system back gesture closes it instead of leaving the page, and pulling
// its head down closes it, as phone sheets do.

const SHEET_MQ = '(max-width: 1179px), (hover: none)';
const PHONE_MQ = '(max-width: 760px)';

export function makePanel(dlg) {
  const title = dlg.querySelector('[data-panel-title]');
  const body = dlg.querySelector('[data-panel-body]');
  const head = dlg.querySelector('.sp-panel__head');
  const closes = [...dlg.querySelectorAll('[data-panel-close]')];
  const visible = (els) => els.find((e) => e.getClientRects().length) || els[0];
  const state = { opener: null, gen: 0, onClose: null };
  const hist = { pushed: false, skip: 0 };

  /** Fills the panel and opens it. `fill(body)` puts the content in and may return a function to run on close. */
  function open({ heading, fill, opener }) {
    state.gen += 1;
    state.opener = opener || document.activeElement;
    title.textContent = heading;
    body.replaceChildren();
    state.onClose = fill(body, state.gen) || null;
    if (!dlg.open) dlg.showModal();
    body.scrollTop = 0;
    visible(closes).focus({ preventScroll: true });
    body.scrollTop = 0;
    if (matchMedia(SHEET_MQ).matches && !hist.pushed) {
      history.pushState({ ...(history.state || {}), spPanel: 1 }, '');
      hist.pushed = true;
    }
  }

  /** True while the panel still shows what was opened as `gen` (a late answer for an older opening is dropped). */
  const current = (gen) => dlg.open && gen === state.gen;

  function close() { if (dlg.open) dlg.close(); }

  dlg.addEventListener('close', () => {
    state.gen += 1;
    if (state.onClose) { try { state.onClose(); } catch { /* nothing to undo */ } state.onClose = null; }
    if (hist.pushed) { hist.pushed = false; hist.skip += 1; history.back(); }
    const back = state.opener && state.opener.isConnected ? state.opener : null;
    state.opener = null;
    if (back) back.focus({ preventScroll: true });
  });
  addEventListener('popstate', () => {
    if (hist.skip) { hist.skip -= 1; return; }
    if (hist.pushed) { hist.pushed = false; close(); }
  });
  // A click on the dim backdrop (outside the panel) closes it.
  dlg.addEventListener('click', (e) => { if (e.target === dlg) close(); });
  for (const b of closes) b.addEventListener('click', close);

  // A phone sheet closes when its head is pulled down far or fast enough.
  let pull = null;
  head.addEventListener('pointerdown', (e) => {
    if (!matchMedia(PHONE_MQ).matches || e.button > 0 || (e.target instanceof Element && e.target.closest('button, a'))) return;
    pull = { id: e.pointerId, y0: e.clientY, t0: e.timeStamp, dy: 0 };
    head.setPointerCapture(e.pointerId);
    dlg.style.transition = 'none';
  });
  head.addEventListener('pointermove', (e) => {
    if (!pull || e.pointerId !== pull.id) return;
    pull.dy = Math.max(0, e.clientY - pull.y0);
    dlg.style.transform = pull.dy ? `translateY(${pull.dy}px)` : '';
  });
  const endPull = (e) => {
    if (!pull || e.pointerId !== pull.id) return;
    const fast = pull.dy > 24 && pull.dy / Math.max(1, e.timeStamp - pull.t0) > 0.6;
    const shut = e.type === 'pointerup' && (pull.dy > 96 || fast);
    pull = null;
    dlg.style.transition = '';
    dlg.style.transform = '';
    if (shut) close();
  };
  head.addEventListener('pointerup', endPull);
  head.addEventListener('pointercancel', endPull);

  return { open, close, current, get isOpen() { return dlg.open; } };
}
