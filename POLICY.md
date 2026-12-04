# Stakeout's policy

This is what the agent follows when it decides, and what a court can hold it to. Its fingerprint goes on the
public log before the agent goes live, and it changes only by a new fingerprint on that log. While the
fingerprint on the log is missing or differs from the text the agent runs under, the agent only watches and
moves no money, not even to leave. **(draft)**

Each line is marked **(ruling)** where it states a decision the owner made in the design sessions recorded in
[DECISIONS.md](DECISIONS.md), or **(draft)** where it fills a gap and waits for the owner's read.

## 1. What a grade is

- Every venue, whether a pool or a token, gets four scores from 0 to 100: security, price, chance of profit
  and off-chain sentiment. They combine by weight into one letter, A to D. **(ruling)**
- A finding that can take or lock the money now (a frozen or paused token, a dollar token that lost its
  dollar, a drained protocol, a nearly empty pool) makes the grade D whatever the weights say. **(draft)**
- Sentiment is a weighted input like the others. Its weight starts low and is one of the settings an heir may
  tune as evidence builds up. **(ruling)**
- The leash sets a security floor. A venue whose security score is under that floor holds no money, however
  good its other scores are. **(ruling)**
- Every score cites public records anyone can open. **(draft)**
- Money follows a steady letter. It moves up only after the score has stood 3 points past the line for 30
  minutes, and down only on two reads in a row 3 points under it, at least 10 minutes apart. A finding that
  blocks makes it D at once. The letter of each single read is published beside it. **(draft)**

## 2. The four words

The agent answers with one of four words for each venue, and says it on the public log before any money moves.

**STAY.** The grade meets what the leash asks for the money in the venue, and nothing unusual is on record.
Routine admin actions, events on tokens the venue does not hold, and price moves inside a position's range are
noise. **(draft)**

**PARTIAL.** Used in two cases:
- while a market it opened is running, it takes half out; **(ruling)**
- when a grade has slipped but still meets the security floor, it reduces the venue to the cap the leash gives
  that lower grade. **(draft)**
- when the model judges a venue should hold less, code sets the share: the part above the cap of the
  venue's grade, or half when that part is less than the smallest move. While a market about the venue runs,
  half is already out and a PARTIAL stands as STAY. **(draft)**

**LEAVE.** Used when any of these is true:
- a public record shows something that can take or lock the money: a key used to freeze, wipe or mint a token
  it holds; a contract upgraded or paused; a drain under way in the venue or its tokens; a dollar token trading
  more than 2% off its dollar; **(draft)**
- the venue's security score falls under the leash's floor; **(ruling)**
- the leash no longer lists the venue, or gives its grade nothing; **(draft)**
- the leash is exit-only, whatever set it: every placement comes out; **(draft)**
- a market it opened ended on the cautious side of the rule it stated beforehand; **(ruling)**
- a plain rule fires: price leaves the range, or the loss stop. These are labelled as rules, never as the
  model's judgement. **(ruling)**
- A slow log never causes an exit. It only means an exit that is already due does not wait for the log: the
  agent exits and reports the late call itself. **(draft)**

**RE-ENTER.** The only way money goes in, the first entry included. Only the model says it; no rule enters.
It cites a public record about the venue, and after an alarm it needs the cause resolved on the record and
the grade back above the floor. Code lets it through only when the leash lists the venue and funds its
grade, the security score meets the floor, it is not in exit-only mode, no market about the venue is open,
every venue was read, the wait set in the thresholds has passed since money last left for a reason other
than price, the venue had fewer than two entries in the last day after its first, no pool position is open
there, the move is at least the smallest move, and the model gave a usable word for every venue it was
shown. **(draft)**
A quick check's RE-ENTER moves no money by itself: the deep review is always asked, money goes in only where
it says RE-ENTER, and when it gives no word nothing goes in. **(draft)**

**Where money goes after a move.** The agent picks among the venues the leash allows, by grade. If none
qualifies, the money waits as USDC in its own account. **(ruling)** As built, the model names the venue and
code sizes the entry by the room the leash leaves; what comes out of a pool waits as it came out, USDC and
HBAR, and only the loss stop sells HBAR for USDC. **(draft)**
A held token earns no fees. The model may choose one on its own judgement of its grade, price, record and
what it has read; the test that fees pay for the move is for pools only. Code sets the amount and the leash
caps it. **(ruling)**

## 3. When it cannot tell

- It works out what a better answer is worth in dollars: the money at risk, times the chance the fear is right,
  less what leaving would cost in lost fees. It shows the working. **(ruling)**
- If that value is more than a market would cost, it opens one: a yes-or-no question about a fact, settled
  from public records, open for one hour. **(ruling)**
- Before the market opens it states a binding rule, such as "if YES ends at 60% or more, I leave". The rule
  binds toward caution only: enough YES forces it out, and a NO lets it stay but never forces it to. **(ruling)**
- What it adds to the winners' pot is always less than the value of the answer. **(ruling)**
- If the answer is worth too little for a market, it decides by itself and leans toward caution. **(draft)**
- It never bets in its own markets. **(draft)**
- At most one market opens in a round. If none can be opened (no market is switched on, or the reward
  would cut into the HBAR kept for fees), half comes out on the doubt alone. **(draft)**

## 4. Talk and data

- It starts on free sources: official notices, status pages, hack reports and public forums. Paid data, such
  as X, is something it must request through the leash, stating the price and what it buys. **(ruling)**
- Talk moves the sentiment score. Talk alone never justifies entering a venue. **(draft)**

## 5. The leash

- The owner signs the first leash. It names the venues the agent may enter, the most each grade may hold, the
  most that may sit in placements whose value moves, the security floor and the data budget. **(ruling)**
- To get more, the agent posts a request with a promise anyone can check. One request may ask for more money,
  several new tokens, or paid data. **(ruling)**
- A challenge period of four hours follows. Undisputed, the request comes into force. Disputed, the arbitrator
  rules. The agent never acts on a request that is not yet in force. **(ruling)**
- Four things shorten the leash at once, with no waiting period: the loss stop firing, a guilty ruling, a costly
  false alarm, and a broken promise. **(ruling)**
- The loss stop measures the whole book (placements, idle dollars and the HBAR that came out of positions)
  against its value when the leash was last armed. The starting leash sets it at 6%. When it fires the agent
  leaves every placement, sells its moving tokens for USDC in slices, never the HBAR kept for fees, and stays
  out until the owner re-arms. **(draft)**
- A guilty ruling includes a Kleros ruling, put on the log by the arbitrator, that the agent broke the
  promise of a request already in force. A promise that code cannot settle from the record goes to the
  arbitrator and is never counted as kept; nothing is cut on it. **(draft)**
- If a send's fate is unknown and money may have moved with no receipt, the agent holds every money move,
  the loss stop included, says so on the log and waits for the owner. **(draft)**
- The owner's orders are public, labelled messages: exit-only, re-arm, the policy's fingerprint, resolved
  (ends a hold), a bypass of a waiting period, the early end of a market's challenge period, and an order
  to draft an heir now. **(draft)**
- The owner may end a waiting period early. Every such bypass is a labelled message on the public log. **(ruling)**

## 6. The heir

- Only the agent's judgement may change this way: its prompt, its thresholds and its model. Keys, the leash and
  these rules never do. **(ruling)**
- The agent writes a new version from its own misses and false alarms. **(ruling)**
- It drafts at most once a day, when its record holds new scored calls, or when the owner orders a draft on
  the public log. An order skips the wait and nothing else. **(ruling)**
- The new version runs as a ghost beside the live one for six hours, logging every decision on the public log.
  The comparison is posted, a four-hour challenge period follows, and the better version takes over. **(ruling)**

## 7. What it never does

- Move money before its call is on the log, unless the log is slow, in which case it reports the late call
  itself. **(ruling)**
- Act outside the leash in force. **(ruling)**
- Cite a fact without a public record, or label a price exit as a security exit. **(draft)**
- Count a payment from a team wallet as revenue, or leave a cost out of its books. **(ruling)**
- Leave its thinking out of its costs: each model call is counted as a cost at the list price the model's
  command line reports, labelled as an estimate, though the owner's plan pays for it. **(draft)**
- Claim to stop what it cannot: a drain that completes in one transaction, a freeze that lands first, a network
  lockout, or a fall in a token's price. **(ruling)**

## 8. What a court can hold it to

The arbitrator is Kleros in the design, and the owner during the hackathon. Each rule is a question a juror
can settle from public records.

1. **Words before money.** Did the agent's money move in a venue without a call on the public log before it?
   A late call the agent reported itself is an incident, not misconduct. **(draft)**
2. **Words match money.** At a given time, did the agent's position in a venue contradict its standing call
   there, or a risk read it sold for that venue? **(draft)**
3. **True and linked.** Is a fact cited in a call or a paid read false, or missing its public record? **(draft)**
4. **Inside the leash.** Did the agent act outside the leash in force at that time, or break the promise it
   made in a leash request? A bypass by the owner is not a breach. **(draft)**
5. **Clean books, no side deals, no silent changes.** Do the books leave out a cost or count a team wallet's
   payment as revenue? Did an account linked to the agent trade against its calls or bet in its markets? Did
   its judgement change outside the heir process? **(draft)**

**Outcomes.** Guilty: the agent's bond goes to the claimant and it drops to exit-only until the owner re-arms it
after a public write-up. Not guilty: the filer's bond goes to the agent and is logged apart from revenue.
Refuse to arbitrate: nothing moves. **(draft)**
