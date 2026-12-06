// The drawers behind the record's own entries: a call, a line of the tape, the heir, a trial, and what to do when a
// part could not be read. Every sentence is the record's, the product's (copy.js) or the shared glossary's.
import { h, p, lead, big, quiet, ul, sec, dl, quote, note, go, here, words } from './kit.js';
import { ok, usd, when, clock, clockS, ucfirst, lcfirst, linkEl, index, callOf, whoText, heirOf, plural } from './util.js';
import { HEIR, HISTORY, NEVER } from './copy.js';
import { wordEl, SHEETS_A, notReady } from './sheets.js';
import { GLOSSARY, meaning } from '../shared/glossary.js';
import { TRIALS, TRIALS_NOTE } from '../shared/trials.js';
import { idLink, hashCopy } from '../shared/ids.js';
import { plainDate } from '../shared/sets.js';
import { trialNow } from '../shared/data/heir.js';

const L_ = (d, L, text) => linkEl(d.set && d.set.network, L, text);
const out = (url, text) => h('a', { href: url, target: '_blank', rel: 'noopener', class: 'cr-out' }, text);
const drillNote = (d) => note(`Marked as a drill on the log: ${meaning('drill') || 'a rehearsal with made-up warnings'}. ${d.set && d.set.label ? `${d.set.label}.` : ''}`.trim());

// ------------------------------------------------------------------ one call

function call(d, arg) {
  const C = d.calls;
  const wait = notReady(C);
  if (wait) return { title: 'This call', body: [p(wait)] };
  const c = C.list.find((x) => String(x.seq) === String(arg)) || C.newest;
  if (!c) return { title: 'Its newest call', body: [p(C.sentence || 'The agent has made no call on this record yet.')] };
  const seqs = C.list.map((x) => x.seq);
  const i = seqs.indexOf(c.seq);
  const by = c.decidedBy || {};
  const receipts = c.receipts || [];
  const gap = (r) => {
    const s = Math.round((Date.parse(r.consensusAt) - Date.parse(c.publishedAt)) / 1000);
    return Number.isFinite(s) ? (s >= 0 ? `${s} s after the call reached the log` : `${-s} s before the call reached the log`) : '';
  };
  return {
    title: `Call ${c.seq}`,
    body: [
      big(wordEl(c.word), ` ${c.venueName}${c.share && c.word === 'PARTIAL' ? `, ${c.share}` : ''}`),
      c.staged ? drillNote(d) : null,
      dl([
        ['On the log', when(c.publishedAt)],
        ['Decided', when(c.at)],
        ['Why, in a word', ucfirst(c.kindText || c.kind || '—')],
        ['Decided by', by.by === 'rule' ? `A plain rule${by.rule ? `: ${by.rule}` : ''}` : by.model || 'Its model'],
        ['The place', c.venueLongName || c.venueName],
      ]),
      sec('Its reason, as it published it', quote(c.reason || '—'), quiet(by.text || '')),
      (c.lookups || []).length ? sec('What it looked up first', ul(c.lookups.map((l) => l.text)), (c.lookupsDropped || []).length ? quiet(`${plural(c.lookupsDropped.length, 'lookup')} more did not fit in the message.`) : null) : null,
      (c.evidence || []).length ? sec('What it cited', ul(c.evidence.map((e) => (e.url ? out(e.url, e.what) : e.what)))) : null,
      sec(receipts.length ? 'The moves that carried it out' : 'Money moved',
        receipts.length ? receipts.map((r) => h('div', { class: 'cr-dpair' },
          p(h('strong', null, (r.sentence || r.actionText || 'A move').replace(/\.$/, '')), '.'),
          dl([
            r.consensusAt ? ['On the network', `${clockS(r.consensusAt)}, ${gap(r)}`] : null,
            r.networkFee ? ['Network fee', r.networkFee.text] : null,
            r.usd && r.usd.note ? ['In dollars', r.usd.note] : null,
          ]),
          h('p', { class: 'cr-dlinks' }, L_(d, r.link, 'The transaction'), ' ', L_(d, r.messageLink, 'Its receipt on the log')),
        )) : p(c.word === 'STAY' ? 'None: STAY keeps the money where it is.' : 'No move for this call is on this record.')),
      sec('Its policy and leash',
        dl([
          ['Leash version', String(c.leashVersion ?? '—')],
          ['Names the policy in force', c.policyMatches === true ? 'Yes' : c.policyMatches === false ? 'No' : 'No policy was posted before it'],
          c.policyFingerprint ? ['Fingerprint', L_(d, c.policyFingerprint, 'the policy fingerprint')] : null,
        ])),
      h('p', { class: 'cr-dlinks' }, L_(d, c.links && c.links.message, 'The call on the log'), (c.links && c.links.parts && c.links.parts.length > 1) ? [' · ', ...c.links.parts.map((x) => L_(d, x, x.text))] : null),
      h('div', { class: 'cr-dnav' },
        i > 0 ? go('call', seqs[i - 1], `Call ${seqs[i - 1]}`) : h('span'),
        i < seqs.length - 1 ? go('call', seqs[i + 1], `Call ${seqs[i + 1]}`) : h('span')),
      words([c.word, 'venue']),
    ],
  };
}

// ------------------------------------------------------------------ one line of the tape

function entry(d, arg) {
  const T = d.timeline;
  const wait = notReady(T);
  if (wait) return { title: 'This entry', body: [p(wait)] };
  const ix = index(d);
  const keys = String(arg || '').split('|').filter(Boolean);
  const items = keys.map((k) => ix.entries.get(k)).filter(Boolean);
  if (!items.length) return { title: 'This entry', body: [p('This entry is no longer on the record this page read.')] };
  if (items.length === 1) {
    const c = callOf(items[0], ix);
    if (c) return call(d, c.seq);
  }
  const e = items[items.length - 1];
  const linksOf = (x) => h('p', { class: 'cr-dlinks' }, (x.links || []).map((l) => L_(d, l)));
  if (e.kind === 'books') {
    const series = ok(d.books) ? d.books.series : [];
    const nb = series.find((b) => `books:${b.seq}` === e.key);
    return {
      title: items.length === 1 ? 'Its books' : `Its books, ${items.length} times`,
      body: [
        nb ? big(usd(nb.valueUsd)) : null,
        nb ? p(`Its books of ${when(nb.at)}: ${nb.statement}.`) : items.length === 1 ? p(`${e.title}.`) : null,
        items.length === 1 ? quiet(`On the log ${when(e.at)}.`) : null,
        nb ? dl([
          ['What the book is worth', usd(nb.valueUsd)],
          ['Had it just held its first tokens', usd(nb.holdUsd)],
          ['At the start, when the leash was signed', usd(nb.startUsd)],
          ['Pool fees booked', usd(nb.poolFeesUsd || 0)],
          typeof nb.modelCostUsd === 'number' ? ['The model’s cost so far', `${usd(nb.modelCostUsd)}, an estimate`] : null,
        ]) : null,
        items.length > 1 ? sec('Each one', ul(items.map((x) => h('span', null, `${clockS(x.at)}: ${x.title} `, (x.links || []).map((l) => L_(d, l, 'The books')))), 'cr-ul--tight')) : linksOf(e),
        p(`${ucfirst(meaning('books'))}.`),
      ],
    };
  }
  const body = [lead(e.title), quiet(`${whoText(e.by)}, ${when(e.at)}.`)];
  if (e.staged) body.push(drillNote(d));
  if (e.kind === 'ghost-call') body.push(note(HEIR.ghostCall), p(here('heir', 'The version that could replace it')));
  else if (e.kind === 'heir-candidate') body.push(sec('In its own words', quote(e.detail || '—')), p(go('heir', '', 'How a new version takes over')));
  else if (e.kind === 'policy' && ok(d.leash) && d.leash.policy) body.push(p('The fingerprint: ', hashCopy(d.leash.policy.hash, 'the policy fingerprint'), '.'));
  else if (e.kind === 'leash') {
    const f = ok(d.leash) && d.leash.inForce;
    const msg = (e.links || []).find((l) => l.kind === 'message');
    if (f && f.link && msg && msg.id === f.link.id) body.push(p('Its limits are the ones listed under ', here('money', 'What it may do with the money'), '.'));
    else if (e.detail) body.push(sec('The limits it set', p(e.detail)));
  } else if (e.kind === 'move') {
    const msg = (e.links || []).find((l) => l.kind === 'message');
    const c = msg ? ((ok(d.calls) && d.calls.list) || []).find((x) => (x.receipts || []).some((r) => r.messageLink && r.messageLink.id === msg.id)) : null;
    if (e.detail) body.push(p(e.detail));
    if (c) body.push(p(`It carried out call ${c.seq}. `, go('call', c.seq, `Call ${c.seq}`)));
  } else if (e.detail) body.push(p(e.detail));
  body.push(linksOf(e));
  return { title: 'On the record', body };
}

function tapeKey(d) {
  const marks = [['call', 'A call: one of its four words'], ['move', 'Money moved, or a placement closed'], ['books', 'Its books'], ['grade', 'A grade given to a venue'], ['owner', 'A message from the owner'], ['trial', 'A draft new version, or its trial calls'], ['other', 'Anything else']];
  const titles = ok(d.timeline) ? d.timeline.list.map((e) => e.title || '').join('\n') : '';
  const named = ((ok(d.pools) && d.pools.list) || []).filter((v) => v.name && titles.includes(v.name));
  const keys = ['venue', 'grade', 'leash', 'STAY', 'PARTIAL', 'LEAVE', 'RE-ENTER', 'exit-only', 'books'].filter((k) => GLOSSARY[k] && (k === 'venue' ? named.length : new RegExp(`\\b${k}\\b`, k === k.toUpperCase() ? '' : 'i').test(titles)));
  return {
    title: 'Reading the tape',
    body: [
      p(HISTORY.proof),
      sec('The marks', h('ul', { class: 'cr-ul cr-marks' }, marks.map(([m, t]) => h('li', null, h('i', { class: 'cr-tm', 'data-m': m, 'aria-hidden': 'true' }), t)))),
      words(keys, 'What the words in these steps mean'),
      named.length ? sec('The places named in them', ul(named.map((v) => {
        const long = String(v.longName || '');
        const rest = long.startsWith(`${v.name}, `) ? long.slice(v.name.length + 2) : long;
        return h('span', null, h('dfn', null, v.name), rest ? `: ${rest}.` : '.');
      }))) : null,
    ],
  };
}

// ------------------------------------------------------------------ the heir

function heir(d, arg) {
  const hh = heirOf(d);
  const T = d.timeline;
  const wait = notReady(T);
  const orderLines = hh.orders.map((o) => h('span', null, `${o.title || 'The owner ordered a draft'}${o.detail ? ` ${o.detail}` : ''} ${when(o.at)}. `, L_(d, o.link || (o.links || [])[0], 'The order on the log')));
  // The trial calls, said for the group: opened from the trial-calls field they come first.
  const many = HEIR.ghostCall.replace(/^This call is from a trial, and it is not one of the agent’s own calls\. /, 'These calls are from a trial, and none of them is one of the agent’s own calls. ');
  const trialsSec = hh.ghosts.length ? sec('Its trial calls', note(many), ul(hh.ghosts.slice().reverse().map((g) => h('span', null, `${clock(g.at)}, ${when(g.at).split(',')[0]}: ${g.title}. `, (g.links || []).map((l) => L_(d, l)))), 'cr-ul--tight')) : null;
  // The run beside the live version, from the data layer's `heir` part: where it stands now, then the earlier runs.
  const H = d.heir;
  const runs = H && H.state === 'ok' ? H.trials || [] : [];
  const runOf = (t) => {
    const n = trialNow(t, Date.now());
    return [
      big(n.value),
      p(n.sentence),
      dl([
        ['Started', `${when(t.startsAt)}${t.startExact ? '' : ', about'}`],
        ['Runs for', t.lengthText || '6 hours'],
        ['Ends', when(t.endsAt)],
        t.endedEarly ? ['Ended early by the owner', when(t.endedEarly.at)] : null,
        ['Cases it answered', String(t.cases.length)],
        t.proposal ? ['Handover proposed', when(t.proposal.at)] : null,
        t.handover ? ['Took the seat', when(t.handover.publishedAt)] : null,
      ]),
      t.endedEarly && t.endedEarly.note ? sec('The owner’s note', quote(t.endedEarly.note), h('p', { class: 'cr-dlinks' }, L_(d, t.endedEarly.link, 'The note on the log'))) : null,
    ];
  };
  const runSec = !H || H.state === 'loading' ? null
    : H.state !== 'ok' ? sec('Its trial run', p(`Could not be read: ${H.why || 'no reason given'}.`))
    : runs.length ? sec('Its trial run', ...runOf(runs[0]), runs.length > 1 ? sec('Earlier runs', ul(runs.slice(1).map((t) => h('span', null, `${when(t.startsAt)}: ${trialNow(t, Date.now()).value}.`)))) : null)
    : null;
  return {
    title: 'The version that could replace it',
    body: [
      arg === 'trials' ? trialsSec : null,
      arg === 'run' ? runSec : null,
      wait ? p(wait) : (arg === 'run' || arg === 'trials' ? (x) => sec('On this record', x) : (x) => x)(dl([
        ['Draft of a new version', hh.draft ? when(hh.draft.at) : 'None on this record'],
        ['Ordered by the owner', hh.orders.length ? 'Yes' : 'No order on this record'],
        ['Trial calls, no money moves', hh.ghosts.length ? `${hh.ghosts.length}, the newest ${when(hh.newestGhost.at)}` : 'None'],
        ['Took the seat', hh.handovers.length ? when(hh.handovers[hh.handovers.length - 1].at) : 'Not on this record'],
      ])),
      hh.draft ? sec('The draft, in its own words', quote(hh.draft.detail || hh.draft.title), h('p', { class: 'cr-dlinks' }, (hh.draft.links || []).map((l) => L_(d, l)))) : null,
      orderLines.length ? sec('The owner’s order', ul(orderLines)) : null,
      arg === 'run' ? null : runSec,
      arg === 'trials' ? null : trialsSec,
      sec('How a new version takes over', p(HEIR.only), p(HEIR.writes), p(HEIR.when), p(HEIR.ghost)),
      sec('What the squares mean', p(HEIR.mark)),
    ],
  };
}

// ------------------------------------------------------------------ a trial

function trial(d, id) {
  const t = TRIALS.find((x) => x.id === id);
  if (!t) return { title: 'A trial', body: [p('This trial is not listed.')] };
  const dayText = t.dateText || plainDate(t.date);
  const whenLine = [dayText, t.timeText ? (dayText ? lcfirst(t.timeText) : t.timeText) : ''].filter(Boolean).join(', ');
  const steps = (t.record && t.record.steps) || [];
  const proof = [...(t.links || []).map((l) => h('span', null, `${l.label}: `, idLink(t.network, l.kind, l.id))), ...(t.hashes || []).map((x) => h('span', null, `${x.label}: `, hashCopy(x.value, lcfirst(x.label))))];
  const done = t.result && t.result.length;
  return {
    title: t.title,
    body: [
      note(`${t.network ? 'Staged test' : 'Replay'}. ${t.where}. ${t.stateText || t.state}: ${whenLine}.`),
      p(TRIALS_NOTE),
      done ? sec('What happened', ul(t.result)) : null,
      sec(done ? 'What was tried' : 'What is being tried', p(t.paragraph)),
      (t.shows || []).length ? sec('What it shows', ul(t.shows)) : null,
      (t.doesNotShow || []).length ? sec('What it does not show', ul(t.doesNotShow)) : null,
      (t.setUp || []).length ? sec('The set-up', ul(t.setUp)) : null,
      (t.agentDid || []).length ? sec('What the agent did', ul(t.agentDid)) : null,
      steps.length ? sec(`Every step, with a link to each (${steps.length})`,
        t.record.note ? p(t.record.note) : null,
        h('ol', { class: 'cr-steps' }, steps.map((s) => h('li', null,
          h('p', { class: 'cr-steps__t' }, s.ts ? clockS(s.ts) : s.timeText ? (/UTC/.test(s.timeText) ? s.timeText : `${s.timeText} UTC`) : '', s.who ? ` · ${ucfirst(s.who)}` : ''),
          h('p', { class: 'cr-steps__title' }, s.title),
          s.text ? p(s.text) : null,
          s.quote ? quote(s.quote) : null,
          (s.refs || []).length ? h('p', { class: 'cr-dlinks' }, s.refs.map((r) => idLink(t.network, r.kind, r.id, r.label))) : null)))) : null,
      proof.length ? sec('Check it yourself', ul(proof)) : t.linksNote ? p(t.linksNote) : null,
      p(here(t.id, 'This trial, on this page')),
    ],
  };
}

// ------------------------------------------------------------------ a part that could not be read

function why(d, part) {
  const P = part && d[part];
  const hl = d.health;
  return {
    title: 'Could not be read',
    body: [
      P && P.why ? lead(P.why) : null,
      hl && hl.failureSentence ? p(hl.failureSentence) : null,
      d.error ? p(String(d.error)) : null,
      p('The page asks the public Hedera node again on its own every 45 seconds. You can also ask now.'),
      h('button', { type: 'button', class: 'cr-btn cr-btn--solid', 'data-retry': '' }, 'Read the record again'),
    ],
  };
}

// ------------------------------------------------------------------ before the mainnet agent starts

const WAITING = {
  who: 'An AI agent with its own account on Hedera, a public network, which writes everything it says and does to three public logs. Its mainnet account and logs are named here the moment it starts.',
  money: 'No limits are signed for the mainnet agent yet. No leash is signed on mainnet yet. Its limits appear here, one sentence each, once the owner signs them.',
  history: 'Nothing yet: the mainnet agent has not written its first message. Once it starts, every step is listed here, oldest first, with a link to its record.',
};
function waiting(kind) {
  const text = /^(who|policy|face)$/.test(kind) ? WAITING.who : /^(placed|limits|venue|stopgauge|ladder|rules|switch|orders)$/.test(kind) ? WAITING.money : WAITING.history;
  return {
    title: 'Not started on mainnet',
    body: [p(text), ul(['the owner’s fingerprint of the written policy and the leash he signs;', 'every grade the agent gives a venue, and every call it makes, with its reason;', 'every move of money, and its books, about every 55 minutes.']), p(NEVER.answer)],
  };
}

const SHEETS = { ...SHEETS_A, call, tl: entry, tapekey: tapeKey, heir, trial, why };
// Sheets that hold only the product's fixed sentences (or the trials): they open the same before the record is read.
const STATIC = new Set(['trial', 'case', 'costs', 'questions', 'today', 'anyone', 'always', 'code', 'words']);
const EMPTY = { set: {} };

/** Build a sheet: { title, body } with body a list of nodes. */
export function buildSheet(kind, arg, d, mode) {
  const f = SHEETS[kind];
  if (!f) return { title: 'Not found', body: [p('There is nothing to show here.')] };
  if (STATIC.has(kind)) return f(d || EMPTY, arg);
  if (kind === 'face') return f(d, mode);
  if (mode === 'waiting') return waiting(kind);
  if (!d) return { title: 'Still reading', body: [p('Reading its public record…')] };
  return f(d, arg);
}
