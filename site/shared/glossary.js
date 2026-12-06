// The product's own words, each with one plain sentence, so every page explains a word the same way.
// Checked against the product's POLICY.md and SPEC.md at commit 1da2124 (section in each `from`). Change a meaning
// here, never on a page.
//
//   GLOSSARY            { key: { word, meaning, from } }
//   meaning(key)        the plain sentence
//   explain(key)        "word: meaning" as plain text
//   term(key)           an inline <span class="so-term"><dfn>word</dfn>: meaning</span> the first time a page asks,
//                       and just the word after that (one explanation per page, at first use)
//   fillTerms(scope?)   the same for HTML: <span data-term="leash"></span> becomes "leash: meaning" at its first
//                       place in the page and "leash" at the rest
//   resetTerms()        forget which words were explained: call it at the top of a redraw of the page's whole text
//                       (say on "stakeout:set"), so the new first use is explained again
// Shown as text in the sentence, never as a tooltip or a hover card.

export const GLOSSARY = {
  STAY: {
    word: 'STAY',
    meaning: 'the agent keeps its money where it is, because the venue’s grade still meets what the leash asks and nothing unusual is on record',
    from: 'POLICY 2',
  },
  PARTIAL: {
    word: 'PARTIAL',
    meaning: 'the agent takes part of its money out of a venue: the part above what the venue’s grade may hold, or half',
    from: 'POLICY 2; SPEC rule 4',
  },
  LEAVE: {
    word: 'LEAVE',
    meaning: 'the agent takes all of its money out of a venue, for example when a public record shows something that can take or lock the money',
    from: 'POLICY 2',
  },
  'RE-ENTER': {
    word: 'RE-ENTER',
    meaning: 'the agent puts money into a venue; it is the only way money goes in, the first time included, and only the model can say it, never a fixed rule',
    from: 'POLICY 2',
  },
  venue: {
    word: 'venue',
    meaning: 'a place the agent’s money can sit, such as a liquidity pool on Hedera or a token it buys and holds',
    from: 'README; SPEC "The round"',
  },
  leash: {
    word: 'leash',
    meaning: 'the limits the owner signs on the public log: which venues the agent may use, how much money in all, and how much a venue of each grade may hold; the agent’s own code refuses anything outside it',
    from: 'SPEC "The leash"; POLICY 5',
  },
  grade: {
    word: 'grade',
    meaning: 'a letter from A to D for how safe a venue is, made from four scores (security, price, chance of profit and what is said about it in public); A is best and D means no money',
    from: 'POLICY 1; SPEC "The round" 2',
  },
  'steady grade': {
    word: 'steady grade',
    meaning: 'the grade the money follows: it rises only after the score has stayed past the line for 30 minutes and falls only on two reads in a row, so one noisy read moves nothing, while a finding that can take or lock the money makes it D at once',
    from: 'POLICY 1; SPEC rule 9',
  },
  'loss stop': {
    word: 'loss stop',
    meaning: 'a fixed rule against losses: when everything the agent holds has fallen a set share below its value at the last start (6% on the starting leash), it takes its money out of every venue and sells its moving tokens for USDC',
    from: 'POLICY 5',
  },
  'exit-only': {
    word: 'exit-only',
    meaning: 'a mode in which the agent takes its money out of every venue and puts nothing in until the owner turns it back on; the owner can order it, and a loss stop or a ruling against the agent on the lowest tier also sets it',
    from: 'SPEC "The leash"; POLICY 5',
  },
  'challenge period': {
    word: 'challenge period',
    meaning: 'the four hours after the agent publicly asks for a bigger leash, when anyone can dispute the request; if nobody does, it comes into force, and if someone does, the arbitrator decides',
    from: 'POLICY 5',
  },
  tier: {
    word: 'tier',
    meaning: 'a step on a fixed ladder of how much money the agent may manage (on mainnet $500 in all, then $1,000, $2,500, $5,000 and doubling after that; test networks use the same ladder scaled down); it earns the next step by its record and drops one after a cut',
    from: 'POLICY 5',
  },
  books: {
    word: 'books',
    meaning: 'the agent’s public accounts: every earning and every cost, each with the transaction behind it, published on its books topic about every 55 minutes',
    from: 'SPEC "The round" 7',
  },
  receipt: {
    word: 'receipt',
    meaning: 'the note the agent writes on its calls topic once a move has gone through: which call it carried out, what it did, and the transaction that did it',
    from: 'SPEC rules 6 and 11; the log schema',
  },
  topic: {
    word: 'topic',
    meaning: 'a public message log on Hedera: every message gets a time from the network, anyone can read it, and nobody can change it afterwards',
    from: 'SPEC "The round" 4',
  },
  'calls topic': {
    word: 'calls topic',
    meaning: 'the topic where the agent says each call before its money moves, and writes the receipt after; only the agent can write there',
    from: 'the log schema; runbook step 3',
  },
  'books topic': {
    word: 'books topic',
    meaning: 'the topic where the agent publishes its books; only the agent can write there',
    from: 'the log schema; runbook step 3',
  },
  'governance topic': {
    word: 'governance topic',
    meaning: 'the open topic where the owner signs the leash and gives orders, the agent asks for more room, anyone can file a challenge, and the arbitrator posts its rulings',
    from: 'the log schema; runbook step 3',
  },
  arbitrator: {
    word: 'arbitrator',
    meaning: 'the neutral third party that settles a dispute about the agent from public records; in the design it is a Kleros court, and during the hackathon the owner’s account stands in for it and posts rulings on the governance topic',
    from: 'POLICY 8; SPEC rule 13',
  },
  owner: {
    word: 'owner',
    meaning: 'the person who funds the agent and signs its leash; the owner’s orders are public, labelled messages on the governance topic',
    from: 'POLICY 5; README',
  },
  drill: {
    word: 'drill',
    meaning: 'a rehearsal on testnet in which the agent is given labelled, made-up warnings to react to; every message from such a round says it is a drill, and mainnet refuses them',
    from: 'SPEC rule 8',
  },
  'quick check': {
    word: 'quick check',
    meaning: 'the model’s first, fast look at the venues; when it asks for more, or says RE-ENTER anywhere, the deep review is asked',
    from: 'SPEC "The round" 3',
  },
  'deep review': {
    word: 'deep review',
    meaning: 'the model’s full judgement of every venue the leash allows; money goes in only on its RE-ENTER',
    from: 'SPEC "The round" 3',
  },
};

const has = (key) => Object.prototype.hasOwnProperty.call(GLOSSARY, key);

/** The plain sentence for a word ('' for an unknown key). */
export function meaning(key) {
  return has(key) ? GLOSSARY[key].meaning : '';
}

/** "word: meaning" as plain text. */
export function explain(key) {
  return has(key) ? `${GLOSSARY[key].word}: ${GLOSSARY[key].meaning}` : String(key);
}

const used = new Set();

/** Forget which words this page has explained. Call it before redrawing the page's whole text, never before a
 *  redraw of one part (the words above it stay explained). */
export function resetTerms() {
  used.clear();
}
function render(key, word) {
  const span = document.createElement('span');
  span.className = 'so-term';
  if (used.has(key)) { span.textContent = word; return span; }
  used.add(key);
  const dfn = document.createElement('dfn');
  dfn.textContent = word;
  span.append(dfn, `: ${GLOSSARY[key].meaning}`);
  return span;
}

/** term('leash') -> "leash: meaning" (with <dfn>) the first time this page asks for it, plain "leash" after.
 *  `word` lets the sentence use its own form of the word ("leashes", "Leash"). */
export function term(key, word) {
  if (!has(key)) { const s = document.createElement('span'); s.textContent = word || String(key); return s; }
  return render(key, word || GLOSSARY[key].word);
}

/** Fills every <span data-term="key"> in scope, in page order: the first of each key is explained, the rest say
 *  only the word. A span's own text, if any, is kept as the word. */
export function fillTerms(scope = document) {
  for (const el of scope.querySelectorAll('[data-term]')) {
    if (el.hasAttribute('data-term-done')) continue;
    const key = el.getAttribute('data-term');
    if (!has(key)) continue;
    const t = term(key, el.textContent.trim() || undefined);
    el.replaceChildren(...t.childNodes);
    el.classList.add('so-term');
    el.setAttribute('data-term-done', '');
  }
}
