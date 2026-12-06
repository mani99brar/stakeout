// What each drawer holds: the sentences behind a field, and the record behind it. Every sentence is the product's
// own (copy.js), the shared glossary's, or the data layer's; this file only chooses and orders them.
import { h, p, lead, big, quiet, ul, ol, sec, dl, note, go, here, words } from './kit.js';
import { ok, usd, usdCap, when, stamp, clock, shortAgo, linkEl, lcfirst, ucfirst, list, numberWord, times, plural, heirOf, agentWrites } from './util.js';
import { WHO, MONEY, NEVER, LEAVE, STOP, COURT, LADDER, HEIR, RHYTHM } from './copy.js';
import { stopReading, deciders, wordCounts, beatWindow, petLook, petWords } from './console.js';
import { breakerReadings } from './bays.js';
import { meaning, GLOSSARY } from '../shared/glossary.js';
import { TRIALS } from '../shared/trials.js';
import { plainDate } from '../shared/sets.js';

const notReady = (part) => (!part ? 'Still being read.' : part.state === 'loading' ? 'Still being read.' : part.state === 'not-read' ? part.why || 'This part could not be read.' : null);
const L_ = (d, L, text) => linkEl(d.set && d.set.network, L, text);
const wordEl = (w) => h('span', { class: 'cr-word' }, h('i', { class: 'cr-sq', 'data-word': { STAY: 'stay', PARTIAL: 'partial', LEAVE: 'leave', 'RE-ENTER': 'enter' }[w] || 'other', 'aria-hidden': 'true' }), w);

/** The trial whose result says how fast the owner's exit-only order was carried out, if one does. */
export function stopTrial() {
  for (const t of TRIALS) {
    if (t.state !== 'done' || !t.result) continue;
    const line = t.result.find((r) => /exit-only/i.test(r));
    if (line) return { ...t, line };
  }
  return null;
}
function trialStopLine() {
  const t = stopTrial();
  if (!t) return null;
  const dayText = t.dateText || plainDate(t.date);
  return p('In the trial ', here(t.id, t.title), `${dayText ? `, of ${dayText},` : ','} ${lcfirst(t.line)}`);
}

// ------------------------------------------------------------------ the character, and who it is

function whoAnswer(d) {
  const w = d.who;
  const wait = notReady(w);
  if (wait) return p(wait);
  return p('An AI agent with its own account, ', L_(d, w.agent), ', on Hedera, a public network. It writes everything it says and does to three public logs, and its owner, ', L_(d, w.owner), ', sets its limits there.');
}

function face(d, mode) {
  const look = petLook(d, mode);
  const wrote = !!(d && d.now && d.now.lastWriteAt);
  // Its mood's own line, unless it only says when it last wrote: the line after the head says that, to the second.
  const words = petWords(look).slice(1).filter((s) => !(wrote && /^Last wrote /.test(s)));
  const read = [
    ['Watching', 'It wrote to its log in the last two hours, and its newest call is a STAY, or older than three hours.'],
    ['On alert', 'Its newest call, in the last three hours, took money out: a LEAVE or a PARTIAL. Also while exit-only is on.'],
    ['Busy', 'Its newest call, in the last three hours, was a RE-ENTER: it put money in.'],
    ['Quiet', 'Nothing on its log for more than two hours. Its books alone come about every 55 minutes.'],
    ['Run over', 'A staged run whose topics are no longer written.'],
    ['Reading', 'The page is still reading the record.'],
    ['Not read', 'The record could not be read.'],
    ['A hop and a blink', 'A new entry reached its log while this page was open.'],
    ['Its heir', 'A second, hollow face appears beside it when its record holds a draft of its heir or the heir’s trial calls.'],
  ];
  return {
    title: 'Why it looks this way',
    body: [
      big(look.mood.title),
      words.length ? lead(...words.map((s) => `${s} `)) : null,
      wrote ? p(`It last wrote to its log ${shortAgo(d.now.lastWriteAt)}, at ${when(d.now.lastWriteAt)}. `, L_(d, d.now.lastWriteLink, 'The message')) : null,
      sec('How to read it', dl(read)),
      sec('What it is drawn from', p(HEIR.mark), p('Here the blind is its face, and the two squares are its eyes. Its mood follows the public record only.')),
      d ? sec('Who it is', whoAnswer(d)) : null,
    ],
  };
}

function who(d) {
  const w = d.who;
  const net = d.set && d.set.network;
  const wait = notReady(w);
  const topic = (t) => (wait ? wait : h('span', null, 'Its id on Hedera: ', linkEl(net, w.topics[t])));
  return {
    title: 'Who it is',
    body: [
      whoAnswer(d),
      sec('Three public logs',
        p(`${WHO.logsLead} topic: ${meaning('topic')}.`),
        dl([
          [WHO.calls, p(`${ucfirst(meaning('calls topic'))}.`), p(topic('calls'))],
          ['Its books', p(WHO.books.replace(/^Its books\. /, '')), p(topic('books'))],
          ['The governance topic', p(WHO.governance.replace(/^The governance topic\. /, '').replace('explained under Who can stop it.', 'explained under '), here('stop', 'Who can stop it'), '.'), p(topic('governance'))],
        ])),
      words(['owner', 'governance topic', 'books', 'arbitrator']),
    ],
  };
}

function policy(d) {
  const L = d.leash;
  const wait = notReady(L);
  let rec;
  if (wait) rec = p(wait);
  else if (!L.policy) rec = p(L.policyWhy || 'The owner has posted no policy fingerprint on this record.');
  else {
    const pol = L.policy;
    rec = [p(pol.sentence), p('The fingerprint: ', L_(d, pol.fingerprint, 'the policy fingerprint'), `, posted ${when(pol.since)} in `, L_(d, pol.link), '.')];
  }
  return { title: 'Its written policy', body: [p(WHO.policy[0]), rec, p(WHO.policy[1])] };
}

// ------------------------------------------------------------------ the money

/** The short answer: the first limit, the places, and exit-only. */
function moneyAnswer(d) {
  const L = d.leash;
  const f = ok(L) && L.inForce;
  if (!f) return ok(L) ? L.sentence || 'No leash is in force on this record.' : notReady(L);
  const s = f.sentences || [];
  const places = (f.allowedVenues || []).map((v) => v.name).filter(Boolean);
  return [s[0], places.length ? `It may use ${places.length === 1 ? 'one place' : `${numberWord(places.length)} places`}: ${list(places)}.` : null, f.exitOnly ? 'Right now it may only take money out.' : null].filter(Boolean).join(' ');
}
function moneyProof(d) {
  const f = ok(d.leash) && d.leash.inForce;
  return f ? p(`In force since ${when(f.since)}: ${f.viaText}. `, L_(d, f.link, `Version ${f.version} on the log`), '.') : null;
}

function placed(d) {
  const n = d.now;
  const wait = notReady(n);
  const f = ok(d.leash) && d.leash.inForce;
  const pos = (ok(n) && n.positions) || [];
  return {
    title: 'Leash used',
    body: [
      ok(n) && f ? big(n.sharedAccount ? `${n.placedText || '—'} placed now` : `${n.placedText || 'Not priced'} of ${usdCap(f.numbers.maxTotalUsd)}`) : null,
      p(`${moneyAnswer(d)} ${MONEY.tail}`),
      moneyProof(d),
      ok(n) && n.sharedAccount ? note(n.accountNote) : null,
      sec('Where its money is now',
        wait ? p(wait) : [
          p(n.sentence),
          pos.map((x) => h('div', { class: 'cr-dpos' },
            p(h('strong', null, x.venueName), x.state === 'ok' ? `: ${x.sentence}` : `: ${x.why}`),
            x.range ? p(x.range.text) : null,
            x.fees && x.fees.length ? p(`Fees earned and not collected: ${x.fees.map((a) => a.text).join(' and ')}${typeof x.feesUsd === 'number' ? `, ${usd(x.feesUsd)}` : ''}.`) : null,
            x.valueNote ? quiet(x.valueNote) : null,
            x.openedBy ? p(`Put in by call ${x.openedBy.seq} (${x.openedBy.word}), ${when(x.openedAt)}. `, go('call', x.openedBy.seq, `Call ${x.openedBy.seq}`)) : x.openedNote ? quiet(x.openedNote) : null,
            h('p', { class: 'cr-dlinks' }, (x.links || []).map((l) => L_(d, l))))),
          dl([
            ['Placed', n.placedText || n.placedWhy || 'Not priced'],
            ['Waiting in its account', n.idleText || n.idleWhy || 'Not priced'],
            ['In all', n.totalText || 'Not priced'],
            n.feeReserve ? ['Kept for fees', `${n.feeReserve.text}${n.feeReserve.usdText ? `, ${n.feeReserve.usdText}` : ''}`] : null,
            n.asOf ? ['Balance read', when(n.asOf)] : null,
          ]),
        ]),
      sec('The limits in force', limitsList(d)),
      h('p', null, here('money', 'Its venues and limits, on this page')),
      words(['leash', 'venue']),
    ],
  };
}

function limitsList(d) {
  const L = d.leash;
  const wait = notReady(L);
  if (wait) return p(wait);
  const f = L.inForce;
  if (!f) return p(L.sentence || 'No leash is in force on this record.');
  const older = (L.history || []).filter((v) => !(f.link && v.link && v.link.id === f.link.id));
  return [
    p(MONEY.limitsLead.replace(' its leash.', ' its leash.')),
    ul(f.sentences || []),
    L.tierSentence ? p(L.tierSentence) : null,
    f.note ? p(f.note) : null,
    older.length ? [p('Earlier versions on this record:'), ul(older.map((v) => h('span', null, `${v.title} `, L_(d, v.link))))] : null,
  ];
}

const LIMIT_TEST = { moving: /value moves/i, floor: /safety score/i, data: /paid data|free public/i, stop: /loss stop/i, total: /in all/i, since: null };
function limits(d, arg) {
  const f = ok(d.leash) && d.leash.inForce;
  const pick = f && LIMIT_TEST[arg] ? (f.sentences || []).find((s) => LIMIT_TEST[arg].test(s)) : null;
  return {
    title: 'The limits in force',
    body: [
      pick ? lead(pick) : null,
      arg === 'moving' && f ? note('Which placements count as moving is the agent’s own reckoning, venue by venue; it is not on the public log, so this page prints the cap and no gauge.') : null,
      moneyProof(d),
      limitsList(d),
      words(['leash', 'loss stop', 'grade']),
    ],
  };
}

function venue(d, id) {
  const v = ok(d.pools) ? d.pools.list.find((x) => x.venueId === id) : null;
  if (!v) return { title: 'This venue', body: [p(notReady(d.pools) || 'This venue is not on this record.')] };
  const g = v.grade;
  const cap = g && g.meaning ? ucfirst(g.meaning.split(': ').slice(1).join(': ')) : null;
  const m = v.market;
  const pos = ok(d.now) ? (d.now.positions || []).filter((x) => x.venueId === v.venueId) : [];
  return {
    title: v.name,
    body: [
      big(g ? h('span', { class: 'cr-grade' }, h('i', { class: 'cr-sw', 'data-grade': g.letter, 'aria-hidden': 'true' }), `Grade ${g.letter}`) : 'No grade'),
      p(v.longName, v.contract ? ['. ', v.kind === 'token' ? 'The token: ' : 'The pool: ', L_(d, v.contract)] : null),
      g ? p(v.gradeStory || `Grade ${g.letter}.`, cap ? ` ${cap}` : '') : p(v.gradeWhy || 'No grade is on this record.'),
      v.inLeash ? null : note(v.leashNote),
      sec('Held here now',
        p(v.heldSentence || (ok(d.now) ? 'The agent holds nothing here now.' : notReady(d.now))),
        pos.map((x) => (x.range ? p(x.range.text) : null)),
        ok(d.now) && d.now.sharedAccount ? quiet(d.now.accountNote) : null),
      m ? sec('The pool now', dl([
        m.priceText ? ['Price', m.priceText] : null,
        m.tvlText ? ['Held in the pool', m.tvlText] : null,
        m.feeText ? ['Its fee', m.feeText] : null,
        m.poolLink ? ['The pool', L_(d, m.poolLink)] : null,
      ]), m.sentence ? p(m.sentence) : null) : v.marketWhy ? sec('The pool now', p(v.marketWhy)) : null,
      v.lastCall ? sec('Its newest call here', p(wordEl(v.lastCall.word), ` ${when(v.lastCall.publishedAt || v.lastCall.at)}. `, go('call', v.lastCall.seq, `Call ${v.lastCall.seq}`))) : null,
      (v.grades || []).length ? sec('Every grade it was given', ul(v.grades.map((x) => h('span', null, `Grade ${x.letter}, ${when(x.publishedAt || x.at)}. `, L_(d, x.link, 'On the log'), x.fingerprint ? [' ', L_(d, x.fingerprint, 'its risk profile’s fingerprint')] : null)))) : null,
      words(['venue', 'grade', 'steady grade']),
    ],
  };
}

function fourWords(d) {
  const counts = ok(d.calls) ? wordCounts(d) : null;
  return {
    title: 'Its four words',
    body: [
      p(MONEY.wordsLead),
      h('dl', { class: 'cr-dl cr-dl--words' }, ['STAY', 'PARTIAL', 'LEAVE', 'RE-ENTER'].map((w) => h('div', { class: 'cr-dl__row' }, h('dt', null, wordEl(w)), h('dd', null, `${ucfirst(meaning(w))}.`, counts ? h('span', { class: 'cr-dquiet' }, ` Said ${times(counts[w]).replace('0 times', 'never')} on this record.`) : null)))),
    ],
  };
}

function code() {
  return { title: 'What moves the money', body: [p(MONEY.code[0]), p(MONEY.code[1]), words(['quick check', 'deep review'])] };
}

function deciderSheet(d) {
  const C = d.calls;
  const wait = notReady(C);
  const groups = new Map();
  for (const c of (ok(C) && C.list) || []) {
    const key = (c.decidedBy && c.decidedBy.text) || 'Who decided it is not stated.';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c.seq);
  }
  const seqWords = (seqs) => (seqs.length === 1 ? `Call ${seqs[0]}` : `Calls ${list(seqs.map(String))}`);
  const nb = ok(d.books) && d.books.newest;
  const rows = deciders(d);
  return {
    title: 'Who decided its calls',
    body: [
      ok(C) && C.list.length ? dl(rows.map((r) => [r.name, r.seqs.length ? `${plural(r.seqs.length, 'call')}: ${list(r.seqs.map(String))}` : 'None on this record'])) : null,
      sec('Models decide, code moves', p(MONEY.code[0]), p(MONEY.code[1])),
      sec('Who decided each call on this record',
        wait ? p(wait) : !C.list.length ? p(C.sentence || 'The agent has made no call on this record yet.') : ul([...groups].map(([text, seqs]) => `${seqWords(seqs)}: ${lcfirst(text)}`))),
      sec('What its thinking cost',
        nb ? [p(`Its newest books, ${when(nb.at)}: ${nb.statement}.`), typeof nb.modelCostUsd === 'number' ? p(`The model’s cost so far: ${usd(nb.modelCostUsd)}, an estimate.`) : null, L_(d, nb.link, 'The books on the log')] : p(notReady(d.books) || 'No books on this record yet.'),
        p(NEVER.locks.find((x) => x.k === 'thinking').text.replace(/^Leave its own thinking out of its costs\. /, ''))),
      words(['quick check', 'deep review']),
    ],
  };
}

// ------------------------------------------------------------------ the loss stop and the heartbeat

function stopGauge(d) {
  const s = stopReading(d);
  const f = ok(d.leash) && d.leash.inForce;
  const lossLine = f ? (f.lossStopPct === null || f.lossStopPct === undefined ? 'It is off on the leash in force.' : `On the leash in force it is set at ${f.lossStopPct}%.`) : null;
  const body = [];
  if (s.state === 'ok') {
    body.push(big(s.room > 0 ? `${usd(s.room)} of room` : 'At the line'));
    body.push(dl([
      ['Its book', `${usd(s.value)}, in its books of ${when(s.at)}`],
      ['At the start', `${usd(s.start)}, its value when the leash was signed`],
      ['Loss stop', `${s.pct}%`],
      ['The stop line', `${usd(s.line)}: ${usd(s.start)} less ${s.pct}%`],
      ['Down from its start', `${Math.max(0, s.downPct).toFixed(2)}%${s.downPct < 0 ? ' (it is above its start)' : ''}`],
    ]));
    body.push(p('The agent measures its whole book (its placements, the dollars waiting and the HBAR that came out of positions) against its value at the start, when the leash was signed. Both figures are in each set of books it publishes; this page takes the newest. ', L_(d, s.book.link, 'Those books on the log')));
    body.push(quiet('The stop line is the one figure this page works out itself: the start value less the leash’s percent, as the agent’s code does.'));
  } else if (s.state === 'off') body.push(big('Off'), p('The leash in force sets no loss stop.'));
  else if (s.state === 'no-books') body.push(big(`Set at ${s.pct}%`), p('The agent has published no books on this record yet, so there is no measure to show.'));
  else if (s.state === 'none') body.push(p((ok(d.leash) && d.leash.sentence) || 'No leash is in force on this record.'));
  else body.push(p(notReady(d.leash) || notReady(d.books) || 'Still being read.'));
  body.push(sec('The rule', p(`${LEAVE.rules.stop} ${lossLine || ''}`), p(`${ucfirst(meaning('loss stop'))}.`), p(LEAVE.rulesLead)));
  body.push(h('p', null, here('leave', 'Everything that makes it pull money out')));
  return { title: 'Room before the loss stop', body };
}

function heartbeat(d) {
  const n = d.now;
  const win = ok(d.timeline) ? beatWindow(d) : null;
  const kinds = {};
  for (const e of (win && win.writes) || []) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
  const names = { call: 'calls', books: 'books', move: 'receipts of moves', grade: 'grades', 'ghost-call': 'trial calls', 'heir-candidate': 'drafts of a new version', closed: 'closed placements' };
  return {
    title: 'Last wrote to its log',
    body: [
      n && n.lastWriteAt ? big(shortAgo(n.lastWriteAt)) : p(notReady(n) || 'It has written nothing on this record yet.'),
      n && n.lastWriteAt ? p(`Its newest message on any of its topics reached the log at ${when(n.lastWriteAt)}. `, L_(d, n.lastWriteLink, 'The message')) : null,
      d.set && d.set.ended ? note('This test run has ended: its topics are no longer written.') : null,
      win ? sec(win.toNow ? 'In the last 12 hours' : 'In its last 12 hours on the log',
        win.writes.length ? dl(Object.entries(kinds).map(([k, v]) => [ucfirst(names[k] || k), String(v)])) : p('Nothing.'),
        win.writes.length ? ul(win.writes.slice().reverse().map((e) => `${clock(e.at)}: ${e.title}`), 'cr-ul--tight') : null) : null,
      sec('Its rhythm', p(RHYTHM.rounds), p(RHYTHM.books), p(RHYTHM.quiet)),
      h('p', null, here('history', 'Everything it has done, in order')),
    ],
  };
}

// ------------------------------------------------------------------ the ladder

function ladder(d, arg) {
  const L = d.leash;
  const nb = ok(d.books) && d.books.newest;
  const cuts = ok(L) ? (L.history || []).filter((x) => x.via !== 'first-leash' && x.via !== 're-arm') : null;
  const reqs = ok(L) ? L.requests || [] : null;
  const f = ok(L) && L.inForce;
  const test = LADDER.tests.find((t) => t.k === arg);
  return {
    title: 'How its leash grows',
    body: [
      test ? lead(`${test.name}: ${test.text.replace(/;$|\.$/, '')}.`) : null,
      ok(L) ? p(L.tierSentence || L.tierWhy || '') : p(notReady(L)),
      sec('The ladder', p(LADDER.ladder), p(LADDER.caps), f ? p(`On the leash in force: ${f.sentences[1] || ''}`) : null, p(LADDER.opens)),
      sec('Its three tests for the next tier',
        p(LADDER.testsLead), ul(LADDER.tests.map((t) => t.text)), p(LADDER.testsTail), note(LADDER.own),
        dl([
          ['Book against holding', nb ? `${usd(nb.valueUsd)} against ${usd(nb.holdUsd)} had it just held, in its books of ${when(nb.at)}` : notReady(d.books) || 'No books yet'],
          ['Pool fees booked', nb ? `${usd(nb.poolFeesUsd || 0)} so far` : notReady(d.books) || 'No books yet'],
          ['Cuts to its leash on the log', cuts === null ? notReady(L) : cuts.length ? `${cuts.length}: ${cuts.map((c) => c.title).join(' ')}` : 'None'],
          ['Requests for more', reqs === null ? notReady(L) : reqs.length ? `${reqs.length}, listed under the court` : 'None on this record'],
        ])),
      sec('A step up, and a step down', p(LADDER.step), p(LADDER.down)),
      words(['tier', 'challenge period']),
    ],
  };
}

// ------------------------------------------------------------------ never, and words before money

function pairsBody(d) {
  const C = d.calls;
  const wait = notReady(C);
  if (wait) return [p(wait)];
  const withMoves = C.list.filter((c) => c.receipts && c.receipts.length);
  if (!withMoves.length) return [p('No money moved on this record, so there is no move to lay beside a call.')];
  return withMoves.map((c) => h('div', { class: 'cr-dpair' },
    h('h4', null, c.title),
    p(`On the log at ${clock(c.publishedAt)}. `, L_(d, c.links && c.links.message, 'The call')),
    c.receipts.map((r) => p(`${(r.sentence || r.actionText || 'A move').replace(/\.$/, '')}${r.consensusAt ? ` at ${clock(r.consensusAt)}` : ''}. `, L_(d, r.link, 'The transaction')))));
}

function neverSheet(d, arg) {
  const lock = NEVER.locks.find((l) => l.k === arg);
  return {
    title: 'Locked for good',
    body: [
      lock ? lead(lock.k === 'key' ? lock.text : `It never does this: ${lcfirst(lock.text)}`) : null,
      p(NEVER.answer),
      p('From its written policy, section 7. Its fingerprint is under ', here('policy', 'Who is it'), '.'),
      sec('What it never does', ul(NEVER.locks.filter((l) => l.k !== 'key').map((l) => l.text))),
      arg === 'before' ? sec('Words before money, in this run', p(NEVER.pairsLead), pairsBody(d)) : null,
    ],
  };
}
function pairs(d) {
  return { title: 'Words before money', body: [p(NEVER.pairsLead), ...pairsBody(d), quiet('Each gap on the page is the time between the call reaching the log and the move’s transaction reaching it.')] };
}

// ------------------------------------------------------------------ what makes it pull out

function rules(d, arg) {
  const r = breakerReadings(d);
  const f = ok(d.leash) && d.leash.inForce;
  const lossLine = f ? (f.lossStopPct === null || f.lossStopPct === undefined ? 'It is off on the leash in force.' : `On the leash in force it is set at ${f.lossStopPct}%.`) : '';
  const names = { stop: 'Loss stop', range: 'Price leaves the range', listed: 'Venue still on the leash', caps: 'Placed above a cap', exit: 'Owner’s exit-only order' };
  const strip = (html) => { const x = document.createElement('span'); x.innerHTML = html; return x.textContent; };
  return {
    title: 'Rules it checks first',
    body: [
      arg && names[arg] ? lead(`${names[arg]}: ${strip(r[arg].v)}.`) : null,
      p(LEAVE.answer),
      p(LEAVE.proof),
      sec('Rules that need no model', p(LEAVE.rulesLead), ul([`${LEAVE.rules.stop} ${lossLine}`, LEAVE.rules.range, LEAVE.rules.listed, LEAVE.rules.caps, LEAVE.rules.exit])),
      sec('Their readings now', dl(Object.keys(names).map((k) => [names[k], strip(r[k].v)])),
        quiet('Each reading compares figures the public record gives now. The agent makes its own reading every round.')),
      words(['loss stop', 'exit-only']),
    ],
  };
}
function records(d) {
  const C = d.calls;
  const safety = ok(C) ? C.list.filter((c) => c.word === 'LEAVE' && c.kind === 'security') : [];
  return {
    title: 'Records that make it leave',
    body: [
      p(LEAVE.recordsLead), ul(LEAVE.records.map((x) => x.text)), p(LEAVE.recordsTail),
      sec('On this record', ok(C) ? (safety.length ? ul(safety.map((c) => h('span', null, `${c.title}, ${when(c.publishedAt)}. `, go('call', c.seq, 'Its reason')))) : p('No LEAVE for a safety reason on this record.')) : p(notReady(C))),
    ],
  };
}
function always() {
  return { title: 'Taking money out always runs', body: [ul(LEAVE.always), p(LEAVE.answer)] };
}
function exits(d) {
  const C = d.calls;
  const wait = notReady(C);
  const list2 = ok(C) ? C.list.filter((c) => c.word === 'LEAVE' || c.word === 'PARTIAL') : [];
  return {
    title: 'Its exits on this record',
    body: wait ? [p(wait)] : !list2.length ? [p('It made no call to take money out on this record.')] : [p(LEAVE.exitsLead), ul(list2.map((c) => h('span', null, `${c.title}, ${when(c.publishedAt)}. `, go('call', c.seq, 'Its reason and moves'))))],
  };
}

// ------------------------------------------------------------------ the switch and the people around it

function ordersBody(d) {
  const L = d.leash;
  const G = d.governance;
  const wait = notReady(L) || notReady(G);
  if (wait) return [p(wait)];
  const state = L.exitOnly === true ? 'Exit-only is on: it may take money out but put none in until the owner allows it again.' : L.exitOnly === false ? 'Exit-only is off: it may put money in and take it out.' : null;
  const orders = G.list.filter((g) => /owner/.test(g.byRole || '') && g.type !== 'policy' && g.type !== 'leash');
  return [
    state ? p(state) : null,
    orders.length ? ul(orders.map((g) => h('span', null, h('strong', null, g.title), g.detail ? ` ${g.detail}` : '', ` ${when(g.at)}. `, L_(d, g.link, 'The order on the log')))) : p('The owner has given no order on this record.'),
  ];
}

function switchSheet(d) {
  const L = d.leash;
  return {
    title: 'The exit-only switch',
    body: [
      ok(L) ? big(L.exitOnly === true ? 'On' : L.exitOnly === false ? 'Off' : 'Not stated') : null,
      p(STOP.answer),
      trialStopLine(),
      p(STOP.proofTail),
      ok(L) && L.exitOnlySentence ? quiet(L.exitOnlySentence) : null,
      sec('Its owner', p(`${ucfirst(meaning('owner'))}.`), ok(d.who) ? p('On this record: ', L_(d, d.who.owner), '.') : null, ul(STOP.owner)),
      sec('His orders on this record', ordersBody(d)),
      h('p', null, here('stop', 'The switch, on this page'), ' · ', here('court', 'The second key')),
      words(['exit-only']),
    ],
  };
}
function owner(d) {
  return { title: 'Its owner', body: [p(STOP.rounds), p(`${ucfirst(meaning('owner'))}.`), ok(d.who) ? p('On this record: ', L_(d, d.who.owner), '.') : p(notReady(d.who)), ul(STOP.owner), sec('His orders on this record', ordersBody(d))] };
}
function orders(d) {
  return { title: 'His orders on this record', body: ordersBody(d) };
}
function anyone() {
  return { title: 'Anyone at all', body: [ul(STOP.anyone), words(['challenge period'])] };
}

// ------------------------------------------------------------------ the court

function seatLine(d) {
  const w = d.who;
  const wait = notReady(w);
  if (wait) return p(wait);
  return w.arbitrator
    ? p('On this record the arbitrator’s account is ', L_(d, w.arbitrator), w.arbitratorNote ? `: ${lcfirst(w.arbitratorNote)}` : '.')
    : p(w.arbitratorNote || 'No arbitrator account is named for this record.');
}
function seat(d) {
  return { title: 'The court’s seat', body: [seatLine(d), p(STOP.arbitrator), ul(STOP.arbitratorDoes), p(COURT.answer), p(COURT.notLive), words(['arbitrator'])] };
}
function courtLine(d) {
  const L = d.leash;
  const wait = notReady(L);
  if (wait) return wait;
  const reqs = L.requests || [];
  return reqs.length === 0 ? 'The agent asked for no bigger leash on this record, so there was nothing to object to.' : `The agent asked for a bigger leash ${times(reqs.length)} on this record, listed below.`;
}
function requests(d) {
  const L = d.leash;
  const G = d.governance;
  const reqs = ok(L) ? L.requests || [] : [];
  const rulings = ok(G) ? G.list.filter((g) => g.type === 'challenge' || g.type === 'ruling') : [];
  return {
    title: 'Requests and rulings on this record',
    body: [
      p(`${COURT.notLive} ${courtLine(d)}`),
      reqs.map((r) => h('div', { class: 'cr-dpair' },
        h('h4', null, `A request made ${when(r.at)}: ${r.stateText || r.state}.`),
        r.why ? p(r.why) : null,
        r.promise ? p('Its promise: ', h('q', null, r.promise)) : null,
        (r.challenges || []).map((c) => p(`An objection: ${c.reason} `, L_(d, c.link, 'The objection'))),
        r.ruling ? p(r.ruling.upheld ? 'The arbitrator upheld it. ' : 'The arbitrator did not uphold it. ', r.ruling.note || '', ' ', L_(d, r.ruling.link, 'The ruling')) : null,
        p(L_(d, r.link, 'The request on the log')))),
      rulings.filter((g) => !reqs.some((r) => r.link && g.link && r.link.id === g.link.id)).map((g) => h('div', { class: 'cr-dpair' }, h('h4', null, g.title), g.detail ? p(g.detail) : null, p(`${when(g.at)}. `, L_(d, g.link, 'On the log')))),
      ok(L) && L.challengeSentence ? quiet(L.challengeSentence) : null,
    ],
  };
}
function today() {
  const t = stopTrial();
  const extra = t ? h('span', null, ' The exit-only order was carried out in the trial ', here(t.id, t.title), `${t.dateText || plainDate(t.date) ? ` of ${t.dateText || plainDate(t.date)}` : ''}.`) : null;
  return { title: 'What runs today, and what does not yet', body: [p(COURT.notLive), ul([h('span', null, COURT.today[0], extra), ...COURT.today.slice(1)])] };
}
function courtCase() {
  return { title: 'How a case runs', body: [p(COURT.answer), ol(COURT.steps)] };
}
function costs() {
  return { title: 'What a ruling costs it', body: [ul(COURT.costs), words(['tier'])] };
}
function questions() {
  return { title: 'What can be taken to it', body: [p(COURT.questionsLead), ul(COURT.questions), p(COURT.questionsTail)] };
}

export const SHEETS_A = {
  face, who, policy, placed, limits, venue, words: fourWords, code, deciders: deciderSheet, stopgauge: stopGauge, heartbeat,
  ladder, never: neverSheet, pairs, rules, records, always, exits, switch: switchSheet, owner, orders, anyone, seat, requests,
  today, case: courtCase, costs, questions,
};
export { notReady, wordEl, heirOf, agentWrites, stamp };
