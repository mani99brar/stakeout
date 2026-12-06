// The live strip: the agent's state right now, in plain sentences, from the shared status reader (readStatus), for
// the set the site shows (currentSet(): the reader's choice, else the site's default). Read again about once a
// minute while the tab is seen, and at once when the set changes. The one sentence that says which data this is
// (test run, its date, test money; or that the mainnet agent has not started) is the shared notice, filled by
// shell.js. describe() turns one status into the strip's words and is pure, so every case can be checked offline.

const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

/** "3 minutes ago", "yesterday", or the date for anything older than a week. */
export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.round((now - t) / 1000);
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return rtf.format(-m, 'minute');
  const h = Math.round(m / 60);
  if (h < 24) return rtf.format(-h, 'hour');
  const d = Math.round(h / 24);
  if (d < 7) return rtf.format(-d, 'day');
  return `on ${new Date(t).toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' })}`;
}

/** "17:51 UTC on 5 Dec". */
export function clock(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const d = new Date(t);
  const hm = d.toLocaleTimeString('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit' });
  const day = d.toLocaleDateString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
  return `${hm} UTC on ${day}`;
}

// What each of the four words did, in plain words (the glossary's meaning, cut to its first clause).
const DID = {
  STAY: 'keeping its money in',
  PARTIAL: 'taking part of its money out of',
  LEAVE: 'taking all its money out of',
  'RE-ENTER': 'putting money into',
};

/** A venue id in words: { text, kind, id } for a link, from the status's name or the known tokens. */
export function venueWords(venueId, venueName, network, tokens = {}) {
  const v = String(venueId || '');
  let m = v.match(/^hedera:token:(\d+\.\d+\.\d+)$/);
  if (m) {
    const t = (tokens[network] || {})[m[1]];
    return { text: t && t.symbol ? `the ${t.symbol} token` : 'the token', kind: 'token', id: m[1], named: Boolean(t && t.symbol) };
  }
  m = v.match(/^hedera:[a-z0-9-]+:(\d+\.\d+\.\d+)$/);
  if (m) {
    const n = String(venueName || '').match(/^SaucerSwap V2 (\S+)/);
    return { text: n ? `the ${n[1]} pool` : 'the pool', kind: 'contract', id: m[1], named: Boolean(n) };
  }
  return { text: venueName || 'a venue', kind: null, id: null, named: Boolean(venueName) };
}

/**
 * The strip's words for one status (the shape readStatus() returns) and the set's info (setInfo()), as plain data.
 * state: 'ok' | 'fail' | 'not-started'.
 */
export function describe(s, info, { now = Date.now(), tokens = {} } = {}) {
  const network = (info && info.network) || (s && s.set && s.set.network) || '';
  if (info && info.started === false) {
    return { state: 'not-started', empty: 'Its calls, its money and its log show here the moment it starts. Its test runs are on Live.' };
  }
  if (!s || !s.ok) {
    const why = (s && s.why) || 'The public log could not be read.';
    return { state: 'fail', fail: `The agent's state could not be read just now. ${why} It tries again in a minute.` };
  }
  const out = { state: 'ok', network, account: s.account };
  const c = s.lastCall;
  out.call = c
    ? {
      word: c.word,
      did: DID[c.word] || 'acting on',
      venue: venueWords(c.venueId, c.venueName, network, tokens),
      ago: ago(c.at, now),
      iso: c.at,
      url: c.url,
      by: c.by === 'rule' ? 'A fixed rule made it, not the model.' : 'Its model chose the word.',
    }
    : null;
  out.mode = s.exitOnly === true
    ? 'Its owner has limited it to taking money out, so it puts nothing in.'
    : s.exitOnly === false
      ? 'Its owner lets it put money in as well as take it out.'
      : 'Whether its owner lets it put money in could not be told from its newest messages.';
  out.wrote = s.lastWriteAt ? { ago: ago(s.lastWriteAt, now), iso: s.lastWriteAt, clock: clock(s.lastWriteAt) } : null;
  return out;
}

function timeEl(text, iso) {
  const t = document.createElement('time');
  t.dateTime = iso;
  t.textContent = text;
  return t;
}

/** Puts one status on the strip. `idLink` is the shared id helper (../shared/ids.js). */
export function render(el, s, info, { idLink, tokens, now = Date.now() } = {}) {
  const d = describe(s, info, { now, tokens });
  el.dataset.state = d.state;
  const call = el.querySelector('[data-fact="call"]');
  const mode = el.querySelector('[data-fact="mode"]');
  const wrote = el.querySelector('[data-fact="wrote"]');
  for (const p of [call, mode, wrote]) p.hidden = false;
  if (d.state === 'not-started') {
    call.textContent = d.empty;
    mode.hidden = true;
    wrote.hidden = true;
    return d;
  }
  if (d.state === 'fail') {
    call.textContent = d.fail;
    mode.hidden = true;
    wrote.hidden = true;
    return d;
  }
  const link = (kind, id, text) => (idLink && id ? idLink(d.network, kind, id, text) : document.createTextNode(text || id || ''));

  if (d.call) {
    const c = d.call;
    const word = document.createElement('strong');
    word.className = 'fact__word';
    word.textContent = c.word;
    const callLink = document.createElement('a');
    callLink.href = c.url;
    callLink.target = '_blank';
    callLink.rel = 'noopener noreferrer';
    callLink.textContent = 'call';
    callLink.setAttribute('aria-label', 'call, on HashScan (opens in a new tab)');
    const venue = c.venue.kind ? link(c.venue.kind, c.venue.id, c.venue.named ? c.venue.text : undefined) : document.createTextNode(c.venue.text);
    const lead = c.venue.kind && !c.venue.named ? `${c.venue.text} ` : '';
    const t = timeEl(c.ago, c.iso);
    t.title = clock(c.iso);
    call.replaceChildren('Its last ', callLink, ' was ', word, `, ${c.did} ${lead}`, venue, ', ', t, `. ${c.by}`);
  } else {
    call.textContent = 'It has made no call among its newest messages on the log.';
  }
  mode.textContent = d.mode;
  const acct = link('account', d.account);
  if (d.wrote) {
    const t = timeEl(d.wrote.ago, d.wrote.iso);
    t.title = d.wrote.clock;
    wrote.replaceChildren('The agent, account ', acct, ', last wrote to its public log ', t, '.');
  }
  else wrote.replaceChildren('The agent, account ', acct, ', has written nothing to its public log yet.');
  return d;
}

/** Reads the status of the set in use, and again about once a minute while the tab is seen; the "ago" words are
 *  kept current in between; a change of set (event "stakeout:set") reads the new one at once. */
export function startStrip(el, { readStatus, currentSet, setInfo, idLink, tokens } = {}) {
  if (!el || !readStatus || !currentSet || !setInfo) return;
  let last = null, lastInfo = null, readAt = 0, busy = false, gen = 0;
  const show = () => render(el, last, lastInfo, { idLink, tokens });
  const read = async () => {
    const name = currentSet();
    const info = setInfo(name);
    const mine = ++gen;
    if (info && info.started === false) { last = null; lastInfo = info; readAt = Date.now(); show(); return; }
    if (busy) return;
    busy = true;
    el.setAttribute('aria-busy', 'true');
    let s;
    try { s = await readStatus(name); } catch { s = { ok: false, why: 'The status could not be read.' }; }
    busy = false;
    el.removeAttribute('aria-busy');
    if (mine !== gen) return; // the set changed while this was read
    last = s; lastInfo = info; readAt = Date.now();
    show();
  };
  read();
  setInterval(() => { if (!document.hidden && !(lastInfo && lastInfo.started === false)) read(); }, 60000);
  setInterval(() => { if (last && !busy) show(); }, 20000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - readAt > 60000) read(); });
  document.addEventListener('stakeout:set', () => { busy = false; read(); });
}
