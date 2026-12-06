// Plain words and plain numbers: the sentences every page shows the same way, and the helpers that write amounts,
// dollars and times. Every rule in a sentence here comes from the product's POLICY.md, SPEC.md or code at commit
// 1da2124; nothing is a figure of its own.
import { msOf } from './time.js';

// ---------------------------------------------------------------- numbers

/** A whole amount in the token's smallest unit as a plain decimal string ("4.233211"), no grouping. */
export function decimalString(raw, decimals) {
  const amount = BigInt(raw);
  const neg = amount < 0n;
  const abs = neg ? -amount : amount;
  const d = Math.max(0, Math.min(36, Number(decimals) || 0));
  const s = abs.toString().padStart(d + 1, '0');
  const int = d ? s.slice(0, -d) : s;
  const frac = d ? s.slice(-d).replace(/0+$/, '') : '';
  return `${neg ? '-' : ''}${int}${frac ? `.${frac}` : ''}`;
}

/** The same with thousands grouped, for reading ("1,000,000.5"). */
export function groupedString(raw, decimals) {
  const s = decimalString(raw, decimals);
  const neg = s.startsWith('-');
  const [int, frac] = s.replace('-', '').split('.');
  return `${neg ? '−' : ''}${int.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${frac ? `.${frac}` : ''}`;
}

/** Dollars for reading. Whole dollars stay whole; two decimals otherwise; under a dollar, as many as it needs. */
export function usdText(value, { sign = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const neg = value < 0;
  const abs = Math.abs(value);
  let body;
  if (abs === 0) body = '0';
  else if (Number.isInteger(abs)) body = abs.toLocaleString('en-US');
  else if (abs < 0.000001) return `${neg ? '−' : ''}under $0.000001`;
  else if (abs >= 1) body = abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  else if (abs >= 0.01) body = abs.toFixed(2);
  else body = abs.toFixed(6).replace(/0+$/, ''); // as the product's books write a figure under a cent
  if (abs > 0 && Number(body) === 0) body = abs.toExponential(1);
  const pre = neg && abs !== 0 ? '−' : sign && abs !== 0 ? '+' : '';
  return `${pre}$${body}`;
}

/** A price for reading: four significant figures, grouped. */
export function priceText(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  if (value < 0.000001) return 'under 0.000001';
  if (value >= 1000) return value.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (value >= 1) return value.toLocaleString('en-US', { maximumFractionDigits: 4 });
  return Number(value.toPrecision(4)).toString();
}

/** A hash or long id shortened for reading: the full value goes in a link or a copy button. */
export function trimmed(value, keep = 8) {
  const s = String(value ?? '');
  const body = s.replace(/^sha256:/, '');
  return body.length > keep * 2 + 1 ? `${body.slice(0, keep)}…${body.slice(-4)}` : body;
}

// ---------------------------------------------------------------- times

const pad = (n) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "5 Dec, 15:31 UTC" from an ISO time or a consensus timestamp. */
export function utcText(when, { seconds = false, date = true } = {}) {
  const ms = typeof when === 'number' ? when : msOf(when);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const clock = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}${seconds ? `:${pad(d.getUTCSeconds())}` : ''}`;
  return date ? `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${clock} UTC` : `${clock} UTC`;
}

/** "5 Dec 2026". */
export function dayText(when) {
  const ms = typeof when === 'number' ? when : msOf(when);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** "12 minutes ago". */
export function agoText(when, nowMs = Date.now()) {
  const ms = typeof when === 'number' ? when : msOf(when);
  if (!Number.isFinite(ms)) return null;
  const s = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (s < 60) return 'under a minute ago';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'} ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'} ago`;
  return `${Math.round(h / 24)} days ago`;
}

/** "5 min 3 s", "2 h 10 min", "3 days". */
export function spanText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min${s % 60 ? ` ${s % 60} s` : ''}`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h${m % 60 ? ` ${m % 60} min` : ''}`;
  return `${Math.round(h / 24)} days`;
}

// ---------------------------------------------------------------- the product's words, explained once

/** The four call words, each with one plain sentence (POLICY.md section 2). */
export const WORDS = {
  STAY: 'STAY: keep the money where it is.',
  PARTIAL: 'PARTIAL: take part of the money out and leave the rest in.',
  LEAVE: 'LEAVE: take all the money out.',
  'RE-ENTER': 'RE-ENTER: put money in. It is the only word that puts money in, and only the model may say it.',
};

/** Why a call was made, as the call's `kind` says it. */
export const CALL_KINDS = {
  security: 'a safety reason',
  price: 'a price reason',
  allocation: 'where the money is best placed',
  owner: "the owner's order",
};

/** The fixed rules a call can name instead of the model (SPEC.md, "Plain rules"; types.ts DecidedBy). */
export const RULES = {
  range: "the range rule: the pool's price left the position's range, so it pulls out",
  'loss-stop': "the loss stop: the whole book fell the leash's loss-stop share below its starting value",
  'log-slow': 'the slow-log rule: the call could not reach the public log in time, so a due exit went ahead and was reported',
  'model-unavailable': 'the fallback rule: the model could not answer, so the agent ran on its fixed rules and entered nothing',
  leash: 'the leash rule: the leash no longer allows this much here, or anything at all',
  'owner-order': "the owner's order on the public log",
  market: 'the market rule the agent stated before it opened a market',
  allocation: 'the allocation rule (no longer used)',
};

/** What a receipt's action did. */
export function actionText(action, venueKind) {
  if (venueKind === 'token') {
    if (action === 'enter') return 'Bought the token';
    if (action === 'exit') return 'Sold the token';
  }
  if (action === 'enter') return 'Put money into the pool';
  if (action === 'exit') return 'Took money out of the pool';
  if (action === 'collect') return "Collected the pool's fees";
  if (action === 'swap') return 'Swapped one token for the other';
  return 'Moved money';
}

/** One plain line for a lookup the model made before it answered. */
export function lookupText(l) {
  const outcome = l.outcome === 'ok' ? '' : l.outcome === 'refused' ? ' (refused: outside the allowed sites, never opened)' : ' (it failed)';
  if (l.tool === 'search') return `Searched the web for “${l.target}”${outcome}`;
  let where = l.target;
  try {
    const u = new URL(l.target);
    where = `${u.host}${u.pathname}${u.search}`;
  } catch {}
  return `Read ${where}${outcome}`;
}

/** The share a PARTIAL takes out. */
export function shareText(fractionBps) {
  if (!Number.isInteger(fractionBps)) return null;
  if (fractionBps === 5000) return 'half';
  if (fractionBps === 10000) return 'all';
  return `${fractionBps / 100}%`;
}

/** What a grade letter means for money, under the leash in force (POLICY.md section 1 and 5). */
export function gradeMeaning(letter, leash) {
  const cap = leash && leash.maxUsdByGrade ? leash.maxUsdByGrade[letter] : null;
  if (letter === 'D') return 'Grade D: no money may sit here.';
  const order = { A: 'the best grade', B: 'the second grade', C: 'the third grade' }[letter] || 'a grade';
  if (typeof cap === 'number') return `Grade ${letter}, ${order}: the leash lets one venue of this grade hold up to ${usdText(cap)}.`;
  return `Grade ${letter}, ${order} of four.`;
}

/** The whole grade scale in one sentence, for a page's first mention. */
export const GRADE_SCALE =
  'Each venue gets a grade from A (best) to D. The grade sets how much money the leash lets sit there, and D means none.';

/** The leash's limits as plain sentences, in reading order. */
export function leashSentences(leash, venueName = (id) => id) {
  const out = [];
  out.push(`It may place at most ${usdText(leash.maxTotalUsd)} in all.`);
  const g = leash.maxUsdByGrade;
  out.push(`One venue may hold up to ${usdText(g.A)} at grade A, ${usdText(g.B)} at grade B and ${usdText(g.C)} at grade C; at grade D it may hold nothing.`);
  out.push(`At most ${usdText(leash.maxMovingUsd)} may sit in places whose value moves with a token that is not a dollar, such as HBAR.`);
  out.push(`It puts no money where the safety score is under ${leash.securityFloor} out of 100, whatever the other scores say.`);
  const venues = leash.allowedVenues.map(venueName);
  out.push(venues.length === 0 ? 'It may enter no venue.' : `It may enter ${venues.length === 1 ? 'one venue' : `${venues.length} venues`}: ${venues.join(', ')}.`);
  out.push(
    leash.lossStopPct === null
      ? 'The loss stop is off.'
      : `If the whole book falls ${leash.lossStopPct}% below its value when the leash was signed, it leaves every venue and sells what moves for USDC (the loss stop).`,
  );
  out.push(
    leash.dataBudgetUsdPerDay > 0
      ? `It may spend up to ${usdText(leash.dataBudgetUsdPerDay)} a day on paid data${leash.paidSources.length ? ` from ${leash.paidSources.join(', ')}` : ''}.`
      : 'It may spend nothing on paid data: free public sources only.',
  );
  out.push(leash.exitOnly ? 'Exit-only is on: it may take money out but never put any in, until the owner allows it again.' : 'It may put money in and take it out.');
  return out;
}

/** How a leash came into force, as a short phrase. */
export const LEASH_VIA = {
  'first-leash': 'the owner signed the first leash',
  cut: 'the leash was shortened',
  'exit-only': 'exit-only was switched on',
  're-arm': 'the owner allowed entries again',
  proposal: "the agent's request for a longer leash came into force",
};

export const EXIT_ONLY = 'Exit-only means the agent may take money out but never put any in, until the owner allows it again.';

/** The leash in one sentence, for a page's first mention. */
export const LEASH_SCALE =
  'The leash is the set of limits the owner signs on the public log: where the agent may put money, how much, and when it must stop. The agent cannot act outside it.';

export function challengeSentence(hours) {
  return `A request for a longer leash waits ${hours} hours for anyone to object before it counts. An objection goes to the arbitrator, a neutral third party, who rules on it.`;
}

/** The tier ladder (POLICY.md section 5; src/leash/tiers.ts): totals of tiers 1 to 4, then each doubles. */
export function tierOfTotal(totalUsd, scale = 1) {
  const totals = [500, 1000, 2500, 5000];
  const at = (n) => Math.round((n <= 4 ? totals[n - 1] : 5000 * 2 ** (n - 4)) * scale * 100) / 100;
  let n = 0;
  while (n < 60 && at(n + 1) <= totalUsd) n += 1;
  return n;
}
