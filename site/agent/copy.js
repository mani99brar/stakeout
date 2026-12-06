// The fixed sentences of the Agent page, word for word as checked against the product's POLICY.md and SPEC.md.
// The page shows none of them as it loads: each lives in the drawer its field opens. Words of the product's own
// (leash, topic, exit-only ...) are explained in the drawer from the shared glossary, never here.

export const READING = 'Reading its public record…';

// ------------------------------------------------------------------ who it is
export const WHO = {
  logsLead: 'Each one is a', // + topic explained
  calls: 'The calls topic',
  books: 'Its books. Only the agent can write to the topic that holds them.',
  governance: 'The governance topic. The arbitrator is a neutral third party, explained under Who can stop it.',
  policy: [
    'Its rules are written in one document, its policy. Before the agent may put any money in, the owner puts the policy’s fingerprint on the governance topic: a short code worked out from the text (a sha256 hash), so anyone can check that the text is the same.',
    'While that fingerprint is missing or differs from the text the agent runs under, nothing goes in, and taking money out still runs. Any edit to the text changes its fingerprint.',
  ],
};

// ------------------------------------------------------------------ the money
export const MONEY = {
  tail: 'For each place its money can sit, a model picks one of four words, and fixed code makes the move.',
  limitsLead: 'One sentence for each limit. Together they are its leash.',
  venuesLead: ['Each place listed here is a venue.', 'Each venue has a grade.'],
  wordsLead: 'For each venue the model answers with one of four words. That answer is its call, and the call goes on the public log before any money moves.',
  code: [
    'The model only gives the word. Fixed code then sizes the move inside the limits and sends it. The model never sees a key and cannot name an amount or a destination, and money only ever comes back to the agent’s own account.',
    'The model works in two steps. First a quick check. Then the deep review. The deep review may look things up first, read-only, and every lookup is published with its call.',
  ],
};

// ------------------------------------------------------------------ what it never does (policy, section 7)
export const NEVER = {
  answer: 'It never moves money before saying so on the public log, and never acts outside its limits. The model cannot touch the money at all: it picks a word, and code does the rest.',
  proof: 'From its written policy, section 7. Its fingerprint is under Who is it.',
  // Each lock on the page: a short name, and the policy's sentence behind it.
  locks: [
    { k: 'before', name: 'Move money before its call is public', text: 'Move money before its call is on the public log. If the log is slow, an exit that is already due goes ahead, and the agent reports the late call itself.' },
    { k: 'outside', name: 'Act outside the leash', text: 'Act outside the leash in force.' },
    { k: 'rule-in', name: 'Put money in on a fixed rule', text: 'Put money in on a fixed rule. Only the model’s RE-ENTER puts money in.' },
    { k: 'cite', name: 'Cite a fact with no public record', text: 'Cite a fact without a public record, or call an exit made for price an exit made for safety.' },
    { k: 'books', name: 'Count the team’s money as earnings', text: 'Count a payment from the team’s own wallets as earnings, or leave a cost out of its books.' },
    { k: 'thinking', name: 'Leave its thinking out of its costs', text: 'Leave its own thinking out of its costs. Each model call is booked as a cost at list price, marked as an estimate, though the owner’s plan pays for it.' },
    { k: 'claim', name: 'Claim to stop what it cannot', text: 'Claim to stop what it cannot: a drain that completes in one transaction, a freeze that lands first, a network lockout, or a fall in a token’s price.' },
    { k: 'key', name: 'Let the model touch the money', text: 'The model cannot touch the money at all: it picks a word, and code does the rest.' },
  ],
  pairsLead: 'Each move should come seconds after its call reached the log. Here each move sits beside its call, with both times, so you can check.',
};

// ------------------------------------------------------------------ what makes it leave (policy, sections 2 and 5)
export const LEAVE = {
  answer: 'Fixed rules take money out whatever the model says, and the model leaves by itself when a public record shows something that can take or lock the money. Taking money out always runs, even when putting money in is blocked.',
  proof: 'From its written policy, sections 2 and 5, and the product’s rules for each round.',
  rulesLead: 'They are checked first in every round. When one fires, the model is not asked, and the call names the rule.',
  rules: {
    stop: 'The loss stop.',
    range: 'The price leaves a pool position’s range: it pulls out.',
    listed: 'The leash no longer lists a venue, gives its grade nothing, or the venue’s safety score falls under the leash’s floor: it leaves. A grade slipped: the part above the lower grade’s cap comes out.',
    caps: 'More is placed than a cap allows: the part above comes out, lowest grade first.',
    exit: 'The owner orders exit-only.',
  },
  recordsLead: 'It says LEAVE when a public record shows something that can take or lock the money:',
  records: [
    { k: 'keys', name: 'A freeze, wipe or mint key used', text: 'a key used to freeze, wipe or mint a token it holds;' },
    { k: 'paused', name: 'A contract upgraded or paused', text: 'a contract upgraded or paused;' },
    { k: 'drain', name: 'A drain under way', text: 'a drain under way in the venue or its tokens;' },
    { k: 'peg', name: 'A dollar token off by more than 2%', text: 'a dollar token trading more than 2% off its dollar.' },
  ],
  recordsTail: 'A finding like this also makes the venue’s grade D at once. When the model judges that a venue should only hold less, it says PARTIAL instead, and code sets the share.',
  always: [
    'While the policy’s fingerprint on the log is missing or differs, nothing goes in, but every exit still runs.',
    'While the agent cannot tell whether one of its sends went through, nothing goes in and nothing is sold, but it still leaves its positions.',
    'A slow log never causes an exit by itself.',
  ],
  exitsLead: 'Each one is the agent’s own call, with its reason as it published it.',
};

// ------------------------------------------------------------------ who can stop it
export const STOP = {
  answer: 'Its owner, with one public order. At its next round, within five minutes, the agent takes its money out of every venue and puts nothing in until the owner allows it again.',
  proofTail: 'The order works because the agent’s own code reads it from the log, so the agent has to be running.',
  owner: [
    'Signs the first leash, and can shorten it at any time: a shorter leash counts at once.',
    'Orders exit-only whenever he wants; it holds until he allows the agent to put money in again.',
    'Can let a request for a bigger leash through before its four hours end, even while an objection waits for a ruling. Every such early end is a labelled public message.',
    'Puts the policy’s fingerprint on the log; without it nothing goes in.',
    'Stopping the agent’s program takes no money out: placements stay where they are. The exit-only order is what takes it out.',
  ],
  anyone: [
    'Can read every call before its money moves, and lay each receipt beside its call.',
    'Can object when the agent asks for a bigger leash, during the challenge period.',
    'Can take a broken promise to a Kleros court, as the next question explains.',
    'Cannot change its limits: nothing a stranger posts can change the leash.',
  ],
  arbitrator: 'The arbitrator is the neutral third party. In the design it is a Kleros court, and its rulings reach the agent through one named account.',
  arbitratorDoes: [
    'Rules on a request someone objected to: upheld, the request comes into force; not upheld, it is rejected.',
    'Carries a court’s ruling to the governance topic. Only a ruling that this account paid for counts.',
  ],
  rounds: 'Its owner, with one public order. The agent works in rounds, one every five minutes, and carries the order out at the next one.',
};

// ------------------------------------------------------------------ what happens if it lies
export const COURT = {
  answer: 'Anyone can take it to a Kleros court, an online court whose jurors settle a question from public records. If they rule that it broke its promise, it loses its bond and drops one step in how much money it may manage.',
  notLive: 'The court part has not run on a live network yet.',
  steps: [
    'The agent asks in public for a bigger leash, with a promise anyone can check, such as: for 24 hours after this comes into force, my loss stop will not fire.',
    'For four hours anyone may object, and the arbitrator then rules. If nobody objects, the request comes into force. The agent never acts on a request that is not in force.',
    'Once the request is in force, someone who says its promise was broken can file a case with the court. They pay the court’s fee and a deposit; the agent’s side has already posted a bond in a small court contract.',
    'Jurors drawn by the court read the public records and answer Kept, Broke, or Refuse to arbitrate. In the two weeks before 2 Dec 2026, cases in this court took 55 to 86 minutes.',
    'The arbitrator’s account carries the ruling to the governance topic. Only a ruling that account paid for counts, so nobody else can bring one in.',
    'The agent’s own code reads the ruling from the log and acts on it.',
  ],
  costs: [
    'Broke: the bond goes to the challenger, and its leash drops one tier. On the lowest step it goes exit-only until the owner allows it again, which he does only after a public write-up.',
    'Kept: the challenger’s deposit goes to the agent’s side.',
    'Refuse to arbitrate: nothing moves, and the court’s fee is spent.',
    'By the product’s defaults the bond is 0.002 ETH and the deposit 0.0005 ETH; the court’s fee was 0.00081 ETH when read on 4 Dec 2026. All of it is on a test network whose ETH is free.',
  ],
  questionsLead: 'The policy names five questions a juror can settle from public records:',
  questions: [
    'Words before money: did its money move with no call on the log before it?',
    'Words match money: did what it held contradict the call standing there?',
    'True and linked: is a fact it cited false, or missing its public record?',
    'Inside the leash: did it act outside the leash in force, or break a promise it made?',
    'Clean books: did its books leave out a cost or count the team’s payment as earnings, did an account linked to it trade against its calls, or did its judgement change other than in public?',
  ],
  questionsTail: 'As built, the court contract takes one of them: whether the agent kept the promise in a request for a bigger leash.',
  today: [
    'Runs today: every call, move, book and limit goes on the public log, and the agent’s own code carries out the owner’s orders.',
    'The leash is kept by the agent’s own code, not by a contract: the money sits in the agent’s own account under one key.',
    'Built, and tried only on a copy: the court contract, its bond, a filing and all three rulings, against a local copy of the court’s test network with the real court contracts. No case has been sent to a live network.',
    'Not run live yet: a ruling that cuts the leash, a request for a bigger leash, and a drop of one step.',
    'Next: a vault contract that holds the money, lets the agent use only the venues the leash allows, and takes the owner’s orders and the court’s rulings directly.',
  ],
};

// ------------------------------------------------------------------ how the leash grows (policy, section 5)
export const LADDER = {
  // What each tier opens, in the policy's words; past the fourth, the doubling goes on with no ceiling.
  rungs: [
    { tier: 1, usd: 500, opens: 'Pools on Hedera' },
    { tier: 2, usd: 1000, opens: 'More pools' },
    { tier: 3, usd: 2500, opens: 'Token holdings' },
    { tier: 4, usd: 5000, opens: 'Other chains, paid data' },
    { tier: 5, usd: 10000, opens: 'Hiring other x402 agents' },
  ],
  ladder: 'The leash grows in fixed tiers, published in advance. On mainnet tier 1 is $500 in all, tier 2 $1,000, tier 3 $2,500, tier 4 $5,000, and each later tier doubles the one before, with no ceiling. A test network uses the same ladder scaled down. A tier adds room only: the agent places only what it holds.',
  caps: 'In every tier, tier 1 included, grade A may hold the whole total, grade B 60% of it and grade C 20% of it. Placements whose value moves may hold 60% of the total.',
  opens: 'Tier 1 is pools on Hedera. Tier 2 adds more pools, tier 3 token holdings, tier 4 other chains and paid data, tier 5 and up hiring other x402 agents and shorter windows. As built, a request for a tier raises the four money caps and may carry lookup tools; the rest of what a tier opens is not built yet.',
  testsLead: 'The agent asks for the next tier only when its record over the last six hours has earned it. All three tests must hold:',
  tests: [
    { k: 'hold', name: 'Beat holding', text: 'it beat just holding;' },
    { k: 'net', name: 'Net positive', text: 'it is net positive, that is pool fees earned less network fees and less what its exits lost against staying put;' },
    { k: 'clean', name: 'Clean record', text: 'its record is clean, with no cut to the leash in the window.' },
  ],
  testsTail: 'The model’s cost, a venue’s fee, a market’s reward and paid data are stated beside the figures and not counted.',
  own: 'The agent runs these three tests itself, once an hour, on figures it keeps; their result is not on the public log until it asks. What the public record shows near each test is printed beside it, and it is not the test itself.',
  step: 'Each step up is the agent’s public request for exactly the next tier, with a promise, the challenge period, and Kleros if disputed. The promise is no loss stop for 24 hours. At most one request is made a window, and a request never lowers a cap the owner gave.',
  down: 'After a cut the agent drops one tier by itself, by its own leash message, and earns the tier back by its record; no re-arm is needed.',
};

// ------------------------------------------------------------------ the heir (policy, section 6)
export const HEIR = {
  only: 'Only the agent’s judgement may change this way: its prompt, its thresholds and its model. Keys, the leash and these rules never do.',
  writes: 'The agent writes a new version itself, from its own misses and false alarms, and from the owner’s direction when he orders a draft.',
  when: 'It drafts at most once a day, when its record holds new scored calls, or when the owner orders a draft on the public log.',
  ghost: 'The new version runs as a ghost beside the live one for six hours, logging every decision on the public log. The comparison is posted, a four-hour challenge period follows, and the better version takes over.',
  ghostCall: 'This call is from a trial, and it is not one of the agent’s own calls. A draft new version of the agent’s judgement runs beside the live one and logs every decision it would make on the public log; no money moves on it. The agent’s own calls are the steps named Call 1, Call 2 and so on.',
  mark: 'The mark is a window blind with a gap to look through. Two squares sit in the gap: a solid one for the agent on watch, and a hollow one for its heir.',
};

// ------------------------------------------------------------------ the history
export const HISTORY = {
  proof: 'Every step is below, oldest first, with a link to its record. Times are UTC, as the network recorded them.',
};

// ------------------------------------------------------------------ the rhythm of the log (SPEC "The round")
export const RHYTHM = {
  rounds: 'The agent works in rounds, one every five minutes. Plain rules speak first; the model is asked at once on an unusual signal, at most hourly when only scores or the money placed moved, and every six hours when nothing changed.',
  books: 'It publishes its books about every 55 minutes; a failed publish is tried again the next round.',
  quiet: 'Most rounds write nothing: a round writes to the log only when it grades, calls, moves money or publishes its books.',
};

// ------------------------------------------------------------------ where next
export const NEXT = [
  { page: 'live', q: 'What does it hold right now?', a: 'Its money, its places and its newest calls, read from Hedera as you look, on the Live page.' },
  { page: 'how', q: 'How does it work, start to finish?', a: 'The whole idea told as a story you scroll, with invented examples, in How it works.' },
];
