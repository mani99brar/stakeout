// The two shops and the page's own calls to them. Each call is one request, made only when a visitor asks for it
// (the shop's list may load with the page), with a time limit. Nothing here pays, signs or holds a key.
//
//   ask(network, path, { method, body })  -> { kind: 'answer' | 'busy' | 'down' | 'slow', status, json, headers, at }
//   termsOf(answer)                        -> the price terms of a 402, decoded, with only the fields the page shows
//   money(amount, decimals)                -> '20000', 6 -> '0.02'

export const SHOPS = {
  mainnet: 'https://stakeout-rho.vercel.app/x402',
  testnet: 'https://stakeout-rho.vercel.app/x402-testnet',
};

/** How long the page waits for a shop before it says so and shows the saved copy. An X-ray reads the mirror node and
 *  SaucerSwap first, and a cold one on mainnet has taken more than 10 seconds, so it gets longer. */
export const WAIT_MS = 10000;
export const XRAY_WAIT_MS = 20000;

/** One request to one shop. Never throws. 'busy' is the shop's "too many requests"; 'down' a shop that could not be
 *  reached; 'slow' one that did not answer within `wait` milliseconds. */
export async function ask(network, path, { method = 'GET', body, wait = WAIT_MS } = {}) {
  const base = SHOPS[network];
  const ctrl = new AbortController();
  let late = false;
  const timer = setTimeout(() => { late = true; ctrl.abort(); }, wait);
  try {
    const init = { method, signal: ctrl.signal, credentials: 'omit', cache: 'no-store' };
    if (body !== undefined) {
      init.headers = { 'content-type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    const res = await fetch(base + path, init);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = null; }
    const at = new Date();
    if (res.status === 429) return { kind: 'busy', status: 429, json, headers: res.headers, at };
    return { kind: 'answer', status: res.status, json, headers: res.headers, at };
  } catch {
    return { kind: late ? 'slow' : 'down', at: new Date(), waited: wait };
  } finally {
    clearTimeout(timer);
  }
}

/** The price terms in a 402's PAYMENT-REQUIRED header (base64 of JSON), decoded. Only the fields the page shows are
 *  kept: the terms' resource field names a temporary relay address and is dropped at once, never shown or kept. */
export function termsOf(answer) {
  const raw = answer && answer.headers ? answer.headers.get('payment-required') : null;
  if (!raw) return null;
  let doc = null;
  try {
    const bytes = Uint8Array.from(atob(raw.trim()), (c) => c.charCodeAt(0));
    doc = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  return cleanTerms(doc);
}

/** { x402Version, accepts: [{ scheme, network, amount, asset, payTo, maxTimeoutSeconds, feePayer }] } from any terms
 *  object, live or saved; nothing else is carried over. */
export function cleanTerms(doc) {
  if (!doc || typeof doc !== 'object') return null;
  const list = Array.isArray(doc.accepts) ? doc.accepts : [];
  const accepts = list.filter((a) => a && typeof a === 'object').map((a) => ({
    scheme: str(a.scheme),
    network: str(a.network),
    amount: str(a.amount),
    asset: str(a.asset),
    payTo: str(a.payTo),
    maxTimeoutSeconds: typeof a.maxTimeoutSeconds === 'number' ? a.maxTimeoutSeconds : null,
    feePayer: a.extra && typeof a.extra === 'object' ? str(a.extra.feePayer) : '',
  }));
  return accepts.length ? { x402Version: doc.x402Version, accepts } : null;
}
const str = (v) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

/** An amount in a token's smallest unit as plain decimals: money('20000', 6) -> '0.02'. */
export function money(amount, decimals) {
  const digits = String(amount || '').replace(/^0+(?=\d)/, '');
  if (!/^\d+$/.test(digits) || !Number.isInteger(decimals) || decimals < 0) return '';
  if (!decimals) return digits;
  const padded = digits.padStart(decimals + 1, '0');
  const whole = padded.slice(0, -decimals);
  const frac = padded.slice(-decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

/** A Hedera id of the form 0.0.N. */
export const HEDERA_ID = /^0\.0\.[1-9]\d*$/;
