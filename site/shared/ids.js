// Ids and hashes for reading: never a long string in the text. A short Hedera id (0.0.11747398) shows whole; a
// transaction id, a consensus time or a hash is trimmed, and the full value stays in the link's title and its
// accessible name. Every id with an explorer page is a link to HashScan; a hash with none is a button that copies
// the full value. Their look is the one class .so-id in shell.css. No dependency, no build step.
import { hashscanLink } from './status.js';

const ENTITY = /^\d+\.\d+\.\d+$/;
const VENUE = /^hedera:[a-z0-9-]+:(\d+\.\d+\.\d+)$/;
const TX = /^(\d+\.\d+\.\d+)[@-](\d{1,12})[.-](\d{1,9})$/;
const TS = /^(\d{1,12})\.(\d{9})$/;
const HEX = /^(0x|sha\d+:)?([0-9a-fA-F]{17,})$/;
const KINDS = { account: 'Account', topic: 'Topic', token: 'Token', transaction: 'Transaction', contract: 'Contract' };

/**
 * shortId(value) -> the readable form of an id or hash.
 *   '0.0.11747398'                       -> '0.0.11747398'            (a Hedera id stays whole)
 *   'hedera:token:0.0.11739876'          -> '0.0.11739876'            (a venue id: its Hedera id)
 *   '0.0.11726336@1796484710.454817383'  -> '0.0.11726336@1796…7383'  (a transaction id: payer whole, time trimmed)
 *   '1796484719.433259881'               -> '1796…9881'               (a consensus time)
 *   'sha256:d539b6ecc33b…0a3e23'         -> 'sha256:d539b6…3e23'      (a hash: 6 first, 4 last; a 0x or sha256: stays)
 *   anything else over 16 characters     -> 6 first … 4 last; 16 or fewer stay whole.
 */
export function shortId(value) {
  const s = String(value ?? '').trim();
  let m;
  if (ENTITY.test(s)) return s;
  if ((m = s.match(VENUE))) return m[1];
  if ((m = s.match(TX))) return `${m[1]}@${m[2].slice(0, 4)}…${m[3].padStart(9, '0').slice(-4)}`;
  if ((m = s.match(TS))) return `${m[1].slice(0, 4)}…${m[2].slice(-4)}`;
  if ((m = s.match(HEX))) return `${m[1] || ''}${m[2].slice(0, 6)}…${m[2].slice(-4)}`;
  return s.length > 16 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s;
}

/** The explorer page for an id, or null. A transaction id in the log's form (0.0.1@1796484710.454817383) is put
 *  in the mirror node's form (0.0.1-1796484710-454817383); a consensus time is passed as it is. */
export function explorerUrl(network, kind, value) {
  let v = String(value ?? '').trim();
  if (!KINDS[kind] || !v) return null;
  if (kind === 'transaction') {
    const m = v.match(TX);
    if (m) v = `${m[1]}-${m[2]}-${m[3].padStart(9, '0')}`;
    else if (!TS.test(v)) return null;
  } else {
    const m = v.match(VENUE);
    if (m) v = m[1];
    if (!ENTITY.test(v)) return null;
  }
  return hashscanLink(network, kind, v);
}

/**
 * idLink(network, kind, value, text?) -> an <a class="so-id"> to HashScan, opening in a new tab.
 * kind: 'account' | 'topic' | 'token' | 'transaction' | 'contract'. The text is shortId(value) unless you give
 * one (say "the sale"); the full value is in its title and its accessible name either way. When there is no
 * explorer page (unknown network, or a value that is not an id of that kind) you get hashCopy(value) instead.
 */
export function idLink(network, kind, value, text) {
  const full = String(value ?? '').trim();
  if (!full) return nothing();
  const url = explorerUrl(network, kind, full);
  if (!url) return hashCopy(full);
  const a = document.createElement('a');
  a.className = text ? 'so-id so-id--words' : 'so-id';
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = text ? String(text) : shortId(full);
  a.title = full;
  a.setAttribute('aria-label', `${text ? `${text}: ` : ''}${KINDS[kind].toLowerCase()} ${full}, on HashScan (opens in a new tab)`);
  return a;
}

/** No value (a mainnet id before the agent starts): plain words, never an empty link or button. */
function nothing() {
  const s = document.createElement('span');
  s.textContent = 'not known yet';
  return s;
}

const COPY_ICON = '<svg class="so-id__icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><rect x="5.5" y="5.5" width="8" height="8" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M10.5 3V2.5h-8v8H3" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>';

/**
 * hashCopy(value, what?) -> a <button class="so-id so-id--copy"> showing shortId(value) and a copy sign. A click
 * copies the full value and the button says "Copied" for a moment (a screen reader hears it too). `what` names the
 * value for the accessible name, e.g. 'the policy fingerprint'. Works from innerHTML too (button.outerHTML): the
 * click is handled once for the whole document.
 */
export function hashCopy(value, what) {
  const full = String(value ?? '').trim();
  if (!full) return nothing();
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'so-id so-id--copy';
  b.setAttribute('data-copy', full);
  b.title = `${full} (click to copy)`;
  b.setAttribute('aria-label', `Copy ${what ? String(what) : 'the full value'}: ${full}`);
  b.innerHTML = `<span class="so-id__text"></span>${COPY_ICON}`;
  b.querySelector('.so-id__text').textContent = shortId(full);
  return b;
}

// ---- the copy, for every [data-copy] button on the page ----
let live = null;
function say(text) {
  if (!live) {
    live = document.createElement('p');
    live.className = 'so-id__live';
    live.setAttribute('role', 'status');
    document.body.append(live);
  }
  live.textContent = '';
  setTimeout(() => { live.textContent = text; }, 30);
}
async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* refused: try the older way */ }
  try {
    const t = document.createElement('textarea');
    t.value = text;
    t.setAttribute('readonly', '');
    t.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    document.body.append(t);
    t.select();
    const ok = document.execCommand('copy');
    t.remove();
    return ok;
  } catch { return false; }
}
if (typeof document !== 'undefined' && !document.documentElement.hasAttribute('data-so-copy')) {
  document.documentElement.setAttribute('data-so-copy', '');
  document.addEventListener('click', async (e) => {
    const b = e.target instanceof Element ? e.target.closest('button[data-copy]') : null;
    if (!b) return;
    const full = b.getAttribute('data-copy') || '';
    const text = b.querySelector('.so-id__text') || b;
    const ok = await copyText(full);
    clearTimeout(b._soTimer);
    if (ok) {
      text.textContent = 'Copied';
      b.setAttribute('data-copied', '');
      say('Copied the full value.');
      b._soTimer = setTimeout(() => { text.textContent = shortId(full); b.removeAttribute('data-copied'); }, 1600);
    } else {
      // The browser refused: show the whole value so it can be selected by hand.
      text.textContent = full;
      say('Could not copy. The full value is shown in the button.');
    }
  });
}
