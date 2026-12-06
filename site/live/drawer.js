// The drawer's contents: the detail of the one thing the reader opened. This is where the sentences live: the
// agent's reason in its own published words, the evidence and the receipts as trimmed links, the pool's numbers,
// the full chart of the book, and links to the Agent page and the explorer. Built as DOM, from the data layer only.
import { idLink, hashCopy } from '../shared/ids.js';
import { meaning } from '../shared/glossary.js';
import { pageHref } from '../shared/pages.js';
import { plain } from '../shared/data/index.js';
import { trialNow } from '../shared/data/heir.js';
import { drawChart } from './chart.js';
import { usd, shortAgo, clock, WORD_TONE, laneOf, LANE_NAME, index, msgOf, trimIds, trialOfRecord, shortTitle, casesText, trialOfEntry } from './util.js';

// Phones, tablets and touch screens get a few sheets told differently (the answer to the field tapped first, labelled
// links, the explorer before raw data, short titles). From 1180px up with a mouse the drawer is as approved. Set for
// each fill by contents().
let compact = false;

// ------------------------------------------------------------------ building blocks

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) {
    if (k === null || k === undefined || k === false || k === '') continue;
    el.append(k instanceof Node ? k : String(k));
  }
  return el;
}
const p = (...k) => h('p', null, ...k);
const q = (t) => h('span', { class: 'lb-q' }, t);
const word = (w) => h('span', { class: 'lb-word' }, h('i', { class: 'lb-sq', 'data-word': WORD_TONE[w] || 'other', 'aria-hidden': 'true' }), w);
/** A label and a value, one line each, in a plain list of facts. */
const facts = (rows) => h('dl', { class: 'lb-dl' }, rows.filter((r) => r && r[1] !== null && r[1] !== undefined && r[1] !== '').map(([k, v]) => h('div', { class: 'lb-dl__row' }, h('dt', null, k), h('dd', null, v))));
const sec = (title, ...kids) => h('section', { class: 'lb-dsec' }, title ? h('h3', null, title) : null, ...kids);
const agentLink = (hash, text) => h('a', { class: 'lb-go', href: `${pageHref('agent')}#${hash}` }, text);
const ext = (url, text) => h('a', { class: 'lb-ext', href: url, target: '_blank', rel: 'noopener' }, text);
const open = (kind, arg, ...kids) => h('button', { type: 'button', class: 'lb-dbtn', 'data-open': kind, 'data-arg': arg }, ...kids);
/** An age that moves on with the clock while the drawer is open (main.js ticks every [data-ago]). */
const agoEl = (iso) => h('span', { 'data-ago': iso }, shortAgo(iso));
const when = (iso) => [plain.utcText(iso), h('span', { class: 'lb-q' }, ' · ', agoEl(iso))];

/** A shared id link from a data-layer Link. */
function link(net, L, text) {
  if (!L) return null;
  if (L.kind === 'hash') return hashCopy(L.id, text || 'the fingerprint');
  if (L.kind === 'message') return idLink(net, 'transaction', L.ts || L.id, text || 'the message on the log');
  if (L.kind === 'transaction') return idLink(net, 'transaction', L.ts || L.id, text || L.short || L.text);
  return idLink(net, L.kind, L.id, text);
}
const amounts = (list) => (list || []).map((a) => a.text).join(' and ') || 'nothing';

// ------------------------------------------------------------------ each kind

const KINDS = {
  words() {
    const keys = ['STAY', 'PARTIAL', 'LEAVE', 'RE-ENTER', 'venue', 'grade', 'leash', 'loss stop', 'exit-only', 'books', 'owner', 'arbitrator'];
    return {
      title: 'What the words mean',
      body: [
        h('dl', { class: 'lb-dl lb-dl--words' }, keys.filter((k) => meaning(k)).map((k) => h('div', { class: 'lb-dl__row' }, h('dt', null, WORD_TONE[k] ? word(k) : cap(k)), h('dd', null, cap(meaning(k)) + '.')))),
        sec(null, agentLink('leave', 'What makes it leave, on the Agent page')),
      ],
    };
  },

  heard(d) {
    const n = d.now;
    const net = d.set.network;
    const W = d.who;
    const rows = [];
    // The newest message is known before the account is priced (the field fills first, so its sheet does too).
    const known = (n.state === 'ok' || n.state === 'loading') && n.lastWriteAt;
    if (known) rows.push(['Newest message', [when(n.lastWriteAt), ' ', link(net, n.lastWriteLink, 'open it')]]);
    if (d.set.ended) rows.push(['This run', 'Ended: its topics are no longer written']);
    rows.push(['Network', d.set.networkLabel]);
    if (W.state === 'ok') {
      rows.push(['The agent', link(net, W.agent)]);
      rows.push(['Its owner', link(net, W.owner)]);
      if (W.arbitrator) rows.push(['The arbitrator', link(net, W.arbitrator)]);
      rows.push(['Calls topic', link(net, W.topics.calls)]);
      rows.push(['Books topic', link(net, W.topics.books)]);
      rows.push(['Governance topic', link(net, W.topics.governance)]);
    }
    rows.push(['Read again', ['every 45 seconds; last read ', shortAgo(d.readAt)]]);
    const health = d.health && d.health.state !== 'ok' && d.health.failureSentence;
    return {
      title: 'Last heard from the agent',
      body: [
        h('p', { class: 'lb-dbig' }, known ? agoEl(n.lastWriteAt) : n.state === 'ok' ? 'It has written nothing yet' : n.state === 'loading' ? 'Still being read' : 'Not read'),
        n.state !== 'ok' && n.state !== 'loading' && n.why ? p(n.why) : null,
        health ? p(health) : null,
        facts(rows),
        W.state === 'ok' && W.arbitratorNote ? p(W.arbitratorNote) : null,
        sec(null, agentLink('who', 'Who is who, on the Agent page')),
      ],
    };
  },

  account(d) {
    const n = d.now;
    const net = d.set.network;
    if (n.state !== 'ok') return why('What its account holds', n);
    return {
      title: 'What its account holds',
      body: [
        h('p', { class: 'lb-dbig' }, n.totalText || 'Not priced'),
        facts([
          ['Placed in venues', n.placedText || n.placedWhy],
          ['Waiting in the account', n.idleText || n.idleWhy],
          ...(n.wallet || []).map((a) => [a.symbol || a.token, [a.text, a.usdText ? q(` · ${a.usdText}`) : null]]),
          ['Kept back for fees', n.feeReserve ? n.feeReserve.text : null],
          ['Read at', n.asOf ? plain.utcText(n.asOf) : null],
          ['Account', link(net, n.account)],
        ]),
        n.sharedAccount && n.accountNote ? p(n.accountNote) : null,
        ...(n.gifts || []).map((g) => p(g.why)),
        ...(n.unreadPositionTokens || []).map((u) => p(u.why)),
      ],
    };
  },

  leash(d, arg) {
    const L = d.leash;
    const n = d.now;
    const net = d.set.network;
    if (L.state !== 'ok') return why('The leash', L);
    const f = L.inForce;
    if (!f) return { title: 'The leash', body: [p(L.sentence || 'No leash is in force.'), p(L.explained)] };
    const total = usd(f.numbers.maxTotalUsd);
    // Opened from "Loss stop" or "Exit-only" on a phone or tablet: that answer first, then the whole leash.
    let lead = null;
    let leadText = null;
    if (compact && arg === 'stop') {
      leadText = (f.sentences || []).find((s) => /loss stop/i.test(s)) || null;
      lead = [h('p', { class: 'lb-dbig', 'data-lead': 'stop' }, `Loss stop: ${typeof f.lossStopPct === 'number' ? `${f.lossStopPct}%` : 'off'}`), leadText ? p(leadText) : null];
    } else if (compact && arg === 'exit') {
      leadText = L.exitOnlySentence || null;
      lead = [h('p', { class: 'lb-dbig', 'data-lead': 'exit' }, `Exit-only: ${f.exitOnly ? 'on' : 'off'}`), leadText ? p(leadText) : null];
    }
    return {
      title: 'The leash in force',
      body: [
        lead,
        lead ? h('h3', { class: 'lb-dsub' }, 'The whole leash') : null,
        h('p', { class: lead ? 'lb-dbig lb-dbig--sm' : 'lb-dbig' }, n.state === 'ok' ? `${n.placedText} of ${total} placed` : `${total} in all`),
        n.state === 'ok' && typeof n.placedUsd === 'number' ? h('span', { class: 'lb-gauge lb-gauge--big', role: 'img', 'aria-label': `${n.placedText} placed of ${total}` }, h('i', { style: `width:${Math.min(100, (n.placedUsd / f.numbers.maxTotalUsd) * 100).toFixed(1)}%` })) : null,
        h('ul', { class: 'lb-ul' }, (f.sentences || []).filter((s) => s !== leadText).map((s) => h('li', null, s))),
        facts([
          ['Version', String(f.version)],
          ['In force since', [plain.utcText(f.since), q(` · ${f.viaText}`)]],
          ['Signed by', f.signedBy ? [link(net, f.signedBy), f.signedByRole ? q(` · ${f.signedByRole}`) : null] : null],
          ['On the log', link(net, f.link, 'the leash message')],
          ['Tier', L.tierSentence || L.tierWhy],
          ['Policy', L.policy ? [link(net, L.policy.fingerprint, 'the policy fingerprint')] : L.policyWhy],
        ]),
        L.policy ? p(L.policy.sentence) : null,
        leadText && L.exitOnlySentence === leadText ? null : p(L.exitOnlySentence),
        p(L.challengeSentence),
        ...(L.requests || []).map((r) => p(`${r.stateText}: ${r.how || r.kind}`, ' ', link(net, r.link, 'the request'))),
        sec(null, agentLink('money', 'Everything it may do with the money, on the Agent page'), agentLink('stop', 'Who can stop it')),
      ],
    };
  },

  positions(d) {
    const n = d.now;
    const net = d.set.network;
    if (n.state !== 'ok') return why('Open positions', n);
    const list = n.positions || [];
    const closed = (d.closed && d.closed.state === 'ok' && d.closed.list) || [];
    return {
      title: 'Open positions',
      body: [
        list.length ? null : h('p', { class: 'lb-dbig' }, 'Nothing is placed right now'),
        ...list.map((x) => sec(x.venueName,
          x.state !== 'ok' ? p(x.why) : null,
          p(x.sentence),
          x.range ? p(x.range.text) : null,
          facts([
            ['Worth now', x.valueText || x.valueNote],
            ['Fees owed', x.fees ? [amounts(x.fees)] : x.feesWhy || null],
            ['Opened', x.openedAt ? plain.utcText(x.openedAt) : null],
            ['Put in by', x.openedBy ? open('call', String(x.openedBy.seq), `call ${x.openedBy.seq}, `, word(x.openedBy.word)) : x.openedNote || null],
          ]),
          h('p', { class: 'lb-links' }, (x.links || []).map((L) => link(net, L)))),
        ),
        closed.length ? sec('Placed and taken out on this record', h('ul', { class: 'lb-ul' }, closed.map((c) => h('li', null, c.sentence)))) : null,
      ],
    };
  },

  book(d) {
    const B = d.books;
    const net = d.set.network;
    if (B.state !== 'ok') return why('Its book against simply holding', B);
    const nb = B.newest;
    if (!nb) return { title: 'Its book against simply holding', body: [p(B.sentence || 'No books yet.'), p(B.explained)] };
    const trial = trialOfRecord(d);
    const differ = usd(nb.valueUsd) !== usd(nb.holdUsd);
    const chart = h('div', { class: 'lb-chart', 'data-chart': '' });
    return {
      title: 'Its book against simply holding',
      body: [
        facts([['Its book', h('strong', null, usd(nb.valueUsd))], ['Had it simply held', usd(nb.holdUsd)]]),
        chart,
        trial && differ ? h('p', { class: 'lb-dnote' }, 'The gap between the two lines is the result of the trial ', agentLink('trials', trial.title.toLowerCase()), ' on this record.') : null,
        p(B.sentence),
        p(B.explained),
        facts([['Newest books', [plain.utcText(nb.publishedAt || nb.at), ' ', link(net, nb.link, 'open them')]], ['As published', nb.statement]]),
      ],
      after: () => drawChart(chart, B),
    };
  },

  call(d, arg) {
    const C = d.calls;
    if (C.state !== 'ok') return why('A call', C);
    const c = arg ? C.list.find((x) => String(x.seq) === String(arg)) : C.newest;
    if (!c) return { title: 'Its calls', body: [p(C.sentence || 'No call yet.')] };
    const net = d.set.network;
    return {
      title: c.title,
      body: [
        h('p', { class: 'lb-dbig' }, word(c.word), ' ', h('span', { class: 'lb-dbig__q' }, c.share && c.word === 'PARTIAL' ? `${c.share} · ${c.venueName}` : c.venueName)),
        p(when(c.at), q(` · ${c.kindText}`)),
        h('figure', { class: 'lb-quote' }, h('blockquote', null, p(`“${c.reason}”`)), h('figcaption', null, c.decidedBy.text)),
        c.evidence && c.evidence.length ? sec('Its evidence', h('ul', { class: 'lb-ul' }, evidenceOrder(c.evidence).map((e) => h('li', null, e.url ? ext(e.url, trimIds(e.what)) : trimIds(e.what), compact && isRaw(e.url) ? q(' · raw data') : null, e.at ? q(` · ${plain.utcText(e.at)}`) : null)))) : null,
        c.receipts && c.receipts.length ? sec('What it moved', h('ul', { class: 'lb-ul' }, c.receipts.map((r) => h('li', null, r.sentence || r.actionText, r.state !== 'ok' && r.why ? q(` (${r.why})`) : null, ' ', link(net, r.link, 'the transaction'))))) : sec('What it moved', p(c.word === 'STAY' ? 'Nothing: a STAY moves no money.' : 'No move of this call is on the record yet.')),
        c.lookups && c.lookups.length ? sec('What it looked up first', h('ul', { class: 'lb-ul' }, c.lookups.map((l) => h('li', null, trimIds(l.text))))) : null,
        facts([
          ['On the log', [plain.utcText(c.publishedAt), ' ', link(net, c.links.message, 'open it')]],
          ['Policy', c.policyMatches === true ? 'names the policy in force' : c.policyMatches === false ? 'does not name the policy in force' : 'no policy posted before it'],
          ['Leash version', String(c.leashVersion ?? '')],
          c.staged ? ['Marked', 'a drill, a rehearsal'] : null,
        ]),
        sec(null, open('calls', '', 'Every call on this record'), agentLink('history', 'The whole record, on the Agent page'), agentLink('leave', 'What makes it leave')),
      ],
    };
  },

  calls(d) {
    const C = d.calls;
    if (C.state !== 'ok') return why('Its calls', C);
    if (!C.list.length) return { title: 'Its calls', body: [p(C.sentence || 'No call yet.')] };
    return {
      title: `Its calls on this record`,
      body: [h('ul', { class: 'lb-dlist' }, C.list.slice().reverse().map((c) => h('li', null, open('call', String(c.seq), word(c.word), ' ', c.venueName, q(` · ${plain.utcText(c.at)}`)))))],
    };
  },

  pool(d, venueId) {
    const P = d.pools;
    const v = P.state === 'ok' && P.list.find((x) => x.venueId === venueId);
    if (!v) return why('A pool', P);
    const net = d.set.network;
    const g = v.grade;
    const m = v.market;
    const calls = ((d.calls.state === 'ok' && d.calls.list) || []).filter((c) => c.venueId === venueId).reverse();
    const pos = (d.now.positions || []).filter((x) => x.venueId === venueId);
    return {
      title: v.name,
      body: [
        h('p', { class: 'lb-dbig' }, g ? [h('i', { class: 'lb-sw lb-sw--big', 'data-grade': g.letter, 'aria-hidden': 'true' }), `Grade ${g.letter}`] : 'No grade yet'),
        p(v.longName),
        g ? p(g.meaning) : v.gradeWhy ? p(v.gradeWhy) : null,
        v.gradeStory ? p(v.gradeStory) : null,
        v.inLeash ? null : p(v.leashNote),
        p(v.heldSentence || ''),
        ...pos.map((x) => sec('Its position here', p(x.sentence), x.range ? p(x.range.text) : null)),
        m ? sec('The pool now', facts([
          ['Price', m.priceText],
          ['Holds', m.sentence || m.tvlText || m.reservesWhy],
          ['Fee', m.feeText],
          ['Pool', link(net, m.poolLink)],
        ]), m.tradesThrough ? p(m.tradesThrough) : null) : v.marketWhy ? sec('The pool now', p(v.marketWhy)) : null,
        calls.length ? sec('Its calls on this pool', h('ul', { class: 'lb-dlist' }, calls.map((c) => h('li', null, open('call', String(c.seq), word(c.word), q(` · ${plain.utcText(c.at)}`)))))) : sec('Its calls on this pool', p('No call yet.')),
        compact ? poolLinks(net, v)
          : h('p', { class: 'lb-links' }, link(net, v.contract), ...(v.tokens || []).filter((t) => t.link && (!v.contract || t.link.id !== v.contract.id)).map((t) => link(net, t.link, t.symbol))),
        g && g.fingerprint ? p('Its risk profile fingerprint: ', link(net, g.fingerprint, 'the risk profile fingerprint')) : null,
        v.scoresWhy ? p(v.scoresWhy) : null,
      ],
    };
  },

  tl(d, key) {
    const ix = index(d);
    const e = ix.tl.get(key);
    if (!e) return { title: 'This entry', body: [p('This entry is no longer in what was read.')] };
    const net = d.set.network;
    const m = msgOf(e);
    if (e.kind === 'call') {
      const c = ix.calls.get(Number((/^call:(\d+)$/.exec(key) || [])[1]));
      if (c) return KINDS.call(d, String(c.seq));
    }
    if (e.kind === 'move' && m && ix.receipts.has(m.id)) {
      const { receipt: r, call: c } = ix.receipts.get(m.id);
      return {
        title: r.actionText,
        body: [
          h('p', { class: 'lb-dbig' }, r.sentence || r.actionText),
          p(when(r.consensusAt || e.at)),
          r.state !== 'ok' && r.why ? p(r.why) : null,
          facts([
            ['Went out', amounts(r.out)],
            ['Came in', amounts(r.in)],
            ['Network fee', r.networkFee ? r.networkFee.text : null],
            ['Venue fee', r.venueFee ? r.venueFee.text : null],
            ['The pool took', r.pool ? amounts(r.pool.put) : null],
            ['The pool gave', r.pool ? amounts(r.pool.took) : null],
          ]),
          r.usd && r.usd.note ? p(r.usd.note) : null,
          h('p', { class: 'lb-links' }, link(net, r.link, 'the transaction'), link(net, r.messageLink, 'the receipt on the log')),
          c ? sec('The call it carried out', open('call', String(c.seq), word(c.word), ' ', c.venueName, q(` · ${plain.utcText(c.at)}`))) : null,
        ],
      };
    }
    if (compact && e.kind === 'closed') {
      const pl = ((d.closed && d.closed.state === 'ok' && d.closed.list) || []).find((x) => `closed:${x.venueId}:${x.closedAt}` === key);
      if (pl) return closedSheet(d, e, pl);
    }
    if (e.kind === 'books' && m && ix.books.has(m.id)) {
      const b = ix.books.get(m.id);
      return {
        title: `Books of ${plain.utcText(b.at)}`,
        body: [
          facts([['Its book', h('strong', null, usd(b.valueUsd))], ['Had it simply held', usd(b.holdUsd)], ['Spent so far', usd(b.costUsd)], ['Earned so far', usd(b.revenueUsd)]]),
          sec('As published', p(b.statement)),
          h('p', { class: 'lb-links' }, link(net, b.link, 'the books on the log'), b.fingerprint ? link(net, b.fingerprint, 'their fingerprint') : null),
          sec(null, open('book', '', 'See the book against holding over the whole record')),
        ],
      };
    }
    const lane = laneOf(e.kind);
    const to = { owner: 'stop', trial: 'history', grades: 'leave' }[lane] || 'history';
    // On a phone or tablet the sheet's title is the entry's short name, and its sentence opens the sheet.
    const short = compact ? shortTitle(e, d, ix) : e.title;
    // An entry of a trial of a new version (its draft, a case, the owner's order or early end) leads to the trial.
    const tr = trialOfEntry(d, e);
    return {
      title: short,
      body: [
        short !== e.title ? h('p', { class: 'lb-dlead' }, e.title) : null,
        p(when(e.at), e.by ? q(` · by the ${e.by}`) : null),
        e.detail ? (e.kind === 'order' || /“/.test(e.detail) ? h('figure', { class: 'lb-quote' }, h('blockquote', null, p(e.detail))) : p(e.detail)) : null,
        e.staged ? p('The log marks it as a drill, a rehearsal.') : null,
        h('p', { class: 'lb-links' }, (e.links || []).map((L) => link(net, L, L.kind === 'message' ? 'the message on the log' : compact && L.kind === 'transaction' ? L.text : null))),
        tr ? sec(null, open('trial', tr.key, 'The trial of this version: its cases and its score')) : null,
        sec(null, agentLink(to, lane === 'owner' ? 'Who can stop it, on the Agent page' : 'The whole record, on the Agent page')),
      ],
    };
  },

  trial(d, key) {
    const H = d.heir;
    if (!H || H.state !== 'ok') return why('The trial of a new version', H || {});
    const t = H.trials.find((x) => x.key === key);
    if (!t) return { title: 'The trial of a new version', body: [p('This trial is no longer in what was read.')] };
    const net = d.set.network;
    const now = Date.now();
    const s = trialNow(t, now);
    const running = s.state === 'running';
    const utc = (iso) => plain.utcText(iso);
    const others = H.trials.filter((x) => x !== t);
    // The cases' times carry their day when the run is not all of today, so every row reads alike.
    const today = (iso) => plain.dayText(iso) === plain.dayText(now);
    const dated = !(today(t.startsAt) && today(t.endsAt));
    return {
      title: s.open ? 'Heir on trial' : `Heir trial of ${clock(t.startsAt, now)}`,
      body: [
        // 1. Where it stands, and its times.
        running
          ? h('p', { class: 'lb-dbig', 'data-trial-left': t.endsAt }, s.value)
          : h('p', { class: 'lb-dbig lb-dbig--sm' }, s.value),
        running ? h('span', { class: 'lb-gauge lb-gauge--big', role: 'img', 'aria-label': `Started ${utc(t.startsAt)}, ends ${utc(t.endsAt)}`, 'data-trial-bar': '', 'data-start': t.startsAt, 'data-end': t.endsAt }, h('i', { style: `width:${(s.fraction * 100).toFixed(1)}%` })) : null,
        p(s.sentence),
        facts([
          ['Started', [utc(t.startsAt), t.startExact ? null : q(' · about: the draft’s time on the log')]],
          t.endedEarly ? ['Ended early', [utc(t.endedEarly.at), ' ', link(net, t.endedEarly.link, 'the owner’s message')]] : [now < Date.parse(t.endsAt) ? 'Ends' : 'Ended', utc(t.endsAt)],
          ['Length', t.lengthText],
          ['Run', t.runId ? hashCopy(t.runId, 'the run’s id') : q('its id reaches the log with its first case')],
        ]),
        t.endedEarly ? h('figure', { class: 'lb-quote' }, h('blockquote', null, p(`“${t.endedEarly.note}”`)), h('figcaption', null, 'The owner’s note when he ended it')) : null,

        // 2. The two versions.
        tsec('The two versions', facts([
          ['Live version', hashCopy(t.live.hash, 'the live version’s fingerprint')],
          ['New version', hashCopy(t.next.hash, 'the new version’s fingerprint')],
          ['What changed', t.changedText],
        ])),

        // 3. The owner's direction.
        tsec('The owner’s direction',
          t.order ? [long(t.order.note, 'the direction'), p(link(net, t.order.link, 'the order on the log'), q(` · ${utc(t.order.at)}`))]
            : t.byOwner ? p(`Drafted on the owner’s order, message ${t.orderSeq} on the governance topic.`)
              : p('None: the agent drafted this version by itself, from its own record.')),

        // 4. What the agent says it changed.
        tsec('What the agent says it changed',
          more('Read the agent’s own words', h('figure', { class: 'lb-quote' }, h('blockquote', null, p(`“${t.why}”`)))),
          p(t.recordText),
          p(link(net, t.drafted.link, 'the draft on the log'), q(` · ${utc(t.drafted.publishedAt)}`)),
          t.staged ? p('The log marks this draft as a drill, a rehearsal.') : null),

        // 5. The cases, newest first.
        tsec('The cases',
          t.cases.length ? [p(`${casesText(t, s)}, newest first.`), h('ul', { class: 'lb-cases' }, t.cases.map((c) => h('li', null, caseRow(net, c, dated))))]
            : p(running ? 'No case yet. A case appears each time the live version asks its model.' : 'No case reached the log during this run.')),

        // 6. The score.
        tsec('The score', score(net, t, s)),

        // 7. Every other trial on the record.
        others.length ? tsec(t === H.trials[0] ? 'Earlier trials' : 'Other trials', h('ul', { class: 'lb-dlist' }, others.map((o) => {
          const so = trialNow(o, now);
          return h('li', null, open('trial', o.key, h('span', { class: 'lb-dtrial' }, h('strong', null, so.value), q(`Started ${clock(o.startsAt, now)} · ${casesText(o, so)}`))));
        }))) : null,
      ],
    };
  },

  moves(d) {
    const T = d.timeline;
    if (!T || T.state !== 'ok') return why('Its moves', T || {});
    const ix = index(d);
    const list = T.list.filter((e) => e.kind === 'move').reverse();
    if (!list.length) return { title: 'Its moves', body: [p('No money has moved on this record yet.')] };
    return {
      title: 'Its moves on this record',
      body: [h('ul', { class: 'lb-dlist' }, list.map((e) => {
        const r = ix.receipts.get(msgOf(e)?.id);
        return h('li', null, open('tl', e.key, h('i', { class: 'lb-mark', 'data-lane': 'moves', 'aria-hidden': 'true' }), ' ', r ? r.receipt.sentence || r.receipt.actionText : e.title, r && r.call ? [' ', q(`· call ${r.call.seq}, `), word(r.call.word)] : null, q(` · ${plain.utcText(e.at)}`)));
      }))],
    };
  },

  cluster(d, keys) {
    const ix = index(d);
    const list = String(keys).split('|').map((k) => ix.tl.get(k)).filter(Boolean);
    const last = list.length ? list[list.length - 1].at : null;
    // A run of books one after another (the record list folds them into one row) is said as such.
    const books = compact && list.length > 1 && list.every((e) => e.kind === 'books');
    return {
      title: books ? `${list.length} books in a row` : `${list.length} entries close together`,
      body: [h('ul', { class: 'lb-dlist' }, list.map((e) => {
        const c = e.kind === 'call' ? ix.calls.get(Number((/^call:(\d+)$/.exec(e.key) || [])[1])) : null;
        return h('li', null, open('tl', e.key, c ? [word(c.word), ' ', c.venueName] : e.title, q(` · ${plain.utcText(e.at, { date: !last || plain.dayText(e.at) !== plain.dayText(last), seconds: true })}`)));
      }))],
    };
  },

  why(d, part) {
    return why(part === 'pools' ? 'Its pools' : part === 'timeline' ? 'Its record' : 'This part', d[part] || {});
  },

  wait() {
    return {
      title: 'What will show here',
      body: [
        p('When the mainnet agent starts, these fields fill in by themselves, with no reload:'),
        h('ul', { class: 'lb-ul' },
          h('li', null, 'when it last wrote to its public log;'),
          h('li', null, 'what its account holds, and what it has placed against what its owner allows;'),
          h('li', null, 'every pool it may use, with its grade and its newest call;'),
          h('li', null, 'its book against simply holding;'),
          h('li', null, 'every call, move and book of the day, each with its detail.')),
        sec(null, agentLink('who', 'What the agent is, on the Agent page')),
      ],
    };
  },

  outage(d) {
    return why('The public record', { why: (d && d.health && d.health.failureSentence) || 'Hedera’s mirror node did not answer. The page tries again by itself.' });
  },
};

function why(title, part) {
  return { title, body: [p(part.state === 'loading' ? 'Still being read.' : part.why || 'This part could not be read.')] };
}

// ------------------------------------------------------------------ the heir's trial: its parts

/** A section of the trial's sheet: the page's section, with room between its heading and a box under it. */
const tsec = (title, ...kids) => h('section', { class: 'lb-dsec lb-tsec' }, title ? h('h3', null, title) : null, ...kids);

/** Depth behind a plain expand: a native <details> with a summary that says what opens. */
function more(label, ...kids) {
  return h('details', { class: 'lb-x' }, h('summary', null, h('span', { class: 'lb-x__open' }, label), h('span', { class: 'lb-x__shut' }, 'Show less')), h('div', { class: 'lb-x__body' }, ...kids));
}

/** A quote in full when it is short; when long, its start, and the whole of it behind an expand. */
function long(text, what) {
  const t = String(text || '');
  const quote = (s) => h('figure', { class: 'lb-quote' }, h('blockquote', null, p(`“${s}”`)));
  if (t.length <= 280) return quote(t);
  const cut = t.slice(0, 200).replace(/\s+\S*$/, '');
  return h('div', { class: 'lb-long' }, h('figure', { class: 'lb-quote lb-long__cut' }, h('blockquote', null, p(`“${cut} …”`))), more(`Read ${what} in full (${t.length} characters)`, quote(t)));
}

/** The page's arrow, turned down when its case is open (live.css). */
function chev() {
  const s = h('span', { class: 'lb-case__chev', 'aria-hidden': 'true' });
  s.innerHTML = '<svg class="lb-chev" viewBox="0 0 16 16" focusable="false"><path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="square"/></svg>';
  return s;
}

const LIVE_NOT_ON_LOG ='Its answer to this round is not on the public log: the live version publishes a STAY only where it holds money, and an entry only when it goes through.';

/** One case: its time, venue and both words in the row; both reasons and the links behind it. */
function caseRow(net, c, dated) {
  const side = (who, a, kids) => h('div', { class: 'lb-case__side' }, h('p', { class: 'lb-case__who' }, who, a ? [' ', word(a.word), a.share && a.word === 'PARTIAL' ? q(` · ${a.share}`) : null] : null), kids);
  const liveWord = c.live ? word(c.live.word) : q('not published');
  return h('details', { class: 'lb-case', 'data-differ': c.differ === true ? 'yes' : 'no' },
    h('summary', { class: 'lb-case__sum' },
      h('span', { class: 'lb-case__t' }, plain.utcText(c.at, { date: dated })),
      h('span', { class: 'lb-case__v' }, c.venueName, c.replay ? q(' · a replay') : null),
      h('span', { class: 'lb-case__pair' },
        h('span', { class: 'lb-case__w' }, q('Live:'), liveWord),
        h('span', { class: 'lb-case__w' }, q('New:'), word(c.next.word)),
        c.differ === true ? h('span', { class: 'lb-case__diff' }, h('i', { 'aria-hidden': 'true' }), 'Differs') : null),
      chev()),
    h('div', { class: 'lb-case__body' },
      side('Live version', c.live, c.live
        ? [h('figure', { class: 'lb-quote' }, h('blockquote', null, p(`“${c.live.reason}”`)), h('figcaption', null, `${c.pairedBy === 'replay' ? 'A replay of a past incident, asked of both versions' : `Its call in the same round on ${c.venueName}`} · decided by ${c.live.decidedBy}`)), p(link(net, c.live.link, c.pairedBy === 'replay' ? 'its answer on the log' : `call ${c.live.seq} on the log`), q(` · ${plain.utcText(c.live.at)}`))]
        : [p(LIVE_NOT_ON_LOG), c.nearest ? p(c.nearest.sameRound ? 'Its call in the same round, on another venue: ' : 'Its newest call before this case: ', link(net, c.nearest.link, `call ${c.nearest.seq}, ${c.nearest.word} on ${c.nearest.venueName}`), q(` · ${plain.utcText(c.nearest.at)}`)) : p('It has no call on the log before this case.')]),
      side('New version', c.next, [h('figure', { class: 'lb-quote' }, h('blockquote', null, p(`“${c.next.reason}”`)), h('figcaption', null, `Decided by ${c.next.decidedBy} · no money moves on it`)), p(link(net, c.next.link, 'its answer on the log'), q(` · ${plain.utcText(c.next.at)}`))])));
}

const PROPOSAL_STATE = { waiting: 'waiting for objections', challenged: 'objected to; waiting for the arbitrator', 'in-force': 'in force', rejected: 'rejected' };
const scoreText = (n) => (typeof n === 'number' && Number.isFinite(n) ? n.toFixed(2) : '');

/** The score: from the proposal only (it carries the comparison); before one, what decides it. */
function score(net, t, s) {
  const P = t.proposal;
  if (P) {
    return [
      facts([
        ['Live version', h('strong', null, scoreText(P.scoreFrom))],
        ['New version', h('strong', null, scoreText(P.scoreTo))],
        ['Cases scored', [q('only their fingerprint is on the log: '), hashCopy(P.casesFingerprint.id, 'the scored cases’ fingerprint')]],
        ['The proposal', [PROPOSAL_STATE[P.state] || P.state, P.state === 'rejected' && P.why ? q(`: ${P.why}`) : null]],
        ['Objections until', plain.utcText(P.challengeEndsAt)],
        t.handover ? ['Took the seat', [plain.utcText(t.handover.publishedAt), ' ', link(net, t.handover.link, 'the handover on the log')]] : null,
      ]),
      p(q('Higher is better. '), link(net, P.link, 'the proposal on the log')),
      ...P.challenges.map((c) => p('Objection: ', `“${c.reason}”`, ' ', link(net, c.link, 'on the log'))),
      P.ruling ? p(`The arbitrator ruled that it ${P.ruling.upheld ? 'stands' : 'does not stand'}: “${P.ruling.note}” `, link(net, P.ruling.link, 'the ruling on the log')) : null,
    ];
  }
  if (t.handover) return facts([['Took the seat', [plain.utcText(t.handover.publishedAt), ' ', link(net, t.handover.link, 'the handover on the log')]]]);
  if (s.state === 'running' || s.state === 'settling') return p('The score is worked out when the run ends. A handover is proposed only if the new version scored higher.');
  if (!t.cases.length) return p('Nothing was scored: no case reached the log.');
  // The log does not say which of these held; only that no proposal came within the hour after the run.
  return p('No handover was proposed. One is proposed only when the new version scored higher than the live one on the cases whose outcome is known, and answered each of them with its own model.');
}

const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** Raw data (the mirror node's JSON) as against a page made to be read (the explorer). */
const isRaw = (url) => /mirrornode/i.test(url || '');
/** The evidence with the explorer's pages first and raw data after them (phones and tablets); as published otherwise. */
function evidenceOrder(list) {
  if (!compact) return list;
  const rank = (e) => (!e.url ? 3 : /hashscan\.io/i.test(e.url) ? 0 : isRaw(e.url) ? 2 : 1);
  return list.map((e, i) => [e, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([e]) => e);
}

/** A pool's or token's explorer pages, each with a name that says what it opens. */
function poolLinks(net, v) {
  const tokens = (v.tokens || []).filter((t) => t.link && (!v.contract || t.link.id !== v.contract.id));
  return sec('On the explorer', facts([
    [v.kind === 'pool' ? 'The pool' : v.kind === 'token' ? 'The token' : 'The venue', link(net, v.contract)],
    [tokens.length === 1 ? 'Its token' : 'Its tokens', tokens.length ? h('span', { class: 'lb-links' }, tokens.map((t) => link(net, t.link, t.symbol))) : null],
  ]));
}

/** A placement from its entry to its exit ("Left TAVO"): what came back, what went in, and each move out with what
 *  went out of the account and what came in, as the layer gives them (nothing is added up here). */
function closedSheet(d, e, pl) {
  const net = d.set.network;
  const ix = index(d);
  const call = (c) => (c ? open('call', String(c.seq), `call ${c.seq}, `, word(c.word)) : null);
  // Each leg's own move on the record, by its transaction, to open with its full detail.
  const moveOf = (leg) => {
    for (const c of (d.calls && d.calls.list) || []) for (const r of c.receipts || []) if (r.link && leg.link && r.link.id === leg.link.id && r.messageLink) { const k = `receipt:${r.messageLink.seq}`; if (ix.tl.has(k)) return k; }
    return null;
  };
  const legLine = (leg) => [
    h('span', { class: 'lb-dleg__head' }, word(leg.word), q(` · ${plain.utcText(leg.at)}`)),
    leg.out && leg.out.length ? h('span', { class: 'lb-dleg__row' }, q('Went out '), amounts(leg.out)) : null,
    leg.in && leg.in.length ? h('span', { class: 'lb-dleg__row' }, q('Came in '), amounts(leg.in)) : null,
    leg.state !== 'ok' && leg.why ? h('span', { class: 'lb-dleg__row' }, q(leg.why)) : null,
  ];
  return {
    title: `Left ${pl.venueName}`,
    body: [
      p(when(pl.closedAt), e.by ? q(` · by the ${e.by}`) : null),
      facts([
        ['Came back', pl.cameOut && pl.cameOut.length ? amounts(pl.cameOut) : null],
        ['Put in', pl.wentIn && pl.wentIn.length ? amounts(pl.wentIn) : q('not on this record')],
        ['Held for', pl.heldText],
        ['The venue charged', pl.venueFee ? pl.venueFee.text : null],
        ['Put in by', call(pl.openedBy)],
        ['Taken out by', call(pl.closedBy)],
      ]),
      pl.wentIn && pl.wentIn.length ? null : pl.wentInWhy ? p(pl.wentInWhy) : null,
      e.staged ? p('The log marks it as a drill, a rehearsal.') : null,
      (pl.legs || []).length ? sec(pl.legs.length === 1 ? 'The move out' : 'The moves out', h('ul', { class: 'lb-dlist' }, pl.legs.map((leg) => {
        const k = moveOf(leg);
        return h('li', null, k ? open('tl', k, h('span', { class: 'lb-dleg' }, legLine(leg))) : h('div', { class: 'lb-dleg lb-dleg--plain' }, legLine(leg), link(net, leg.link, leg.link && leg.link.text)));
      }))) : null,
      h('p', { class: 'lb-links' }, (pl.links || []).map((L) => link(net, L, L.text))),
      sec(null, agentLink('history', 'The whole record, on the Agent page')),
    ],
  };
}

/** The contents for one opened thing: { title, body: Node[], after?() }. opts.compact: a phone, a tablet or touch. */
export function contents(kind, arg, d, opts = {}) {
  const f = KINDS[kind];
  if (!f) return { title: 'Detail', body: [p('Nothing to show.')] };
  compact = !!opts.compact;
  const out = f(d || {}, arg);
  return { ...out, body: out.body.flat(Infinity).filter(Boolean) };
}

/** A fingerprint of what the drawer shows, to redraw it only when it changed. */
export function signature(kind, arg, d) {
  if (!d) return '';
  const pick = {
    heard: () => [d.now && d.now.lastWriteAt, d.health && d.health.state],
    account: () => d.now && [d.now.totalText, d.now.placedText, d.now.idleText, (d.now.wallet || []).map((a) => [a.text, a.usdText])],
    leash: () => [d.leash, d.now && d.now.placedText],
    positions: () => [d.now && d.now.positions, d.closed && d.closed.list],
    book: () => d.books && d.books.series,
    call: () => d.calls && (arg ? d.calls.list.find((x) => String(x.seq) === String(arg)) : d.calls.newest),
    calls: () => d.calls && d.calls.list.length,
    pool: () => { const v = d.pools && d.pools.list && d.pools.list.find((x) => x.venueId === arg); return v && [v.grade && v.grade.letter, v.heldSentence, v.lastCall && v.lastCall.seq, v.market && v.market.priceText, v.market && v.market.sentence]; },
    tl: () => [d.timeline && d.timeline.list && d.timeline.list.find((x) => x.key === arg), String(arg).startsWith('closed:') && d.closed && d.closed.list],
    moves: () => d.timeline && d.timeline.list && d.timeline.list.filter((x) => x.kind === 'move'),
    cluster: () => arg,
    // The trial without its clock-made status (the time left moves on in place), with the state it stands in now.
    trial: () => { const H = d.heir; const t = H && H.trials && H.trials.find((x) => x.key === arg); return t ? [{ ...t, status: undefined }, trialNow(t).state, H.trials.map((x) => x.key)] : H && H.state; },
  }[kind];
  try { return JSON.stringify(pick ? pick() : kind); } catch { return kind; }
}

export { LANE_NAME };
