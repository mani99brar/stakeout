# Stakeout: how it works

One agent, two sides. The security side decides whether a venue is safe enough to stand in. The money side
keeps the agent's own money there and lives on what it earns. For a liquidity provider these are one
decision: staying earns fees and carries the risk, leaving earns nothing and carries none.

## The round

1. **Watch.** Read-only watchers follow Hedera's public records (mirror node, HashScan, status and notice
   pages): admin-key use on tokens, freezes, supply jumps, payouts with no trade behind them, a pool
   holding much less than at the last look, a sharp price move between two looks (the agent's own trades
   left out), contract changes, network actions. A held token's trading pool is watched like a pool venue. Watchers report signals; they
   never decide.
2. **Grade.** Each venue gets a risk profile with a grade A-D and the evidence for it. D means no money.
   Money follows the steady grade (rule 9), not the letter of one read; both are published.
3. **Decide.** A round runs every five minutes. Plain rules (below) speak first; in a round where one
   speaks, the model is not asked. Otherwise the model is asked at once on an unusual signal or when
   something it weighs changes, at most hourly if only scores or the money placed moved, and every six hours
   when nothing changed (details in [docs/runbook.md](docs/runbook.md), section 5). A quick check runs on the
   `STAKEOUT_SCREEN_MODEL` model; a deep review, when the quick check asks for one or says RE-ENTER for any
   venue, on the active version's model. Money goes in only on the deep review's RE-ENTER. In one call the model answers every venue the leash allows with one of four words: STAY, PARTIAL,
   LEAVE, RE-ENTER. It follows the owner's written policy.
4. **Say it.** The call goes on a Hedera Consensus Service topic in plain words, with evidence links.
5. **Move.** Seconds later a fixed action module builds the transactions that call allows. The model never
   sees a key and cannot name a destination or an amount: code sizes every move, and money only returns to
   the agent's own account.
6. **Score.** Results are compared with a ghost (the same position left alone), with simply holding the
   tokens, and with a twin that follows plain rules only.
7. **Publish the books.** Every revenue and cost line, each with its transaction id, about every 55 minutes
   with a one-line statement; a failed publish is tried again the next round.

## The leash

The owner signs one message on the approvals topic: which venues the agent may enter, the most money all
positions may hold, the most a venue of each grade may hold, and whether the loss stop is on. The action
module checks every action against the latest signed leash and refuses anything outside it. A stop, a guilty
ruling or the owner's order puts the agent in exit-only mode: every placement is left, whatever the cause,
and nothing goes in until the owner re-arms.

The leash is enforced off-chain, by the agent's own code. The money sits in the agent's own Hedera account
under one key, and the agent obeys the leash, the owner's orders and the court's rulings because its code
reads them from the log. What is on chain is the record: every call, the books and the leash are public, and
a broken promise costs the agent its bond at Kleros. Moving the leash on chain is the next step: a vault
contract that holds the money, lets the agent call only the venues the leash allows, sends every output back
to itself, and takes the owner's orders and the court's rulings directly (owner, 5 December 2026).

## Plain rules (labelled as rules, never as AI)

- Price leaves the position's range: pull.
- The whole book (placements, idle dollars and the HBAR that came out of positions) falls the leash's loss
  stop percent below its value when the leash was last armed: leave every placement, then sell the moving
  tokens held as capital for USDC in slices with a minimum out, never the HBAR kept for fees. The sale is
  kept on disk and goes on round by round, after a restart too. The stop runs once per arming, on whole
  reads of the book.
- A venue the leash no longer lists, or whose grade the leash funds with nothing: leave. A grade that slipped:
  take out the part above the lower grade's cap.
- A call cannot reach the log quickly: an exit goes ahead anyway and the agent reports the late call (rule 5).
- The model cannot answer: run on these rules alone and enter nothing; the calls of that round name the rule.

## What it earns and spends

- Earns: pool fees paid by outside traders; a risk read sold over x402 (one check, or a standing watch).
- Spends: Hedera network fees from its own account; small data purchases over x402; the reward in its markets.
- Its thinking runs on the owner's plan. The books still count each model call as a cost, at the price the
  model's command line reports for it, labelled as an estimate.
- A payment from a team wallet is booked as a test, never as revenue. No team wallet trades in its venues.

## What a court can hold it to

A small arbitrable contract takes a bond and sends disputes to a Kleros court. Each case asks one narrow
question a juror can settle from public records, such as: did the agent keep the promise in this leash
request? The steps are in [docs/court-case.md](docs/court-case.md).

## What it does not claim

It does not stop a drain that completes in one transaction, a freeze that lands first, a network lockout or a
fall in HBAR's price. Hedera rarely announces admin changes ahead of time, so most live calls will be STAY.
What is not covered or not yet run live is in [docs/runbook.md](docs/runbook.md), section 6.

## How the parts fit

These rules hold wherever two parts meet. Each part is tested against them.

1. **One promise format.** The promise in a leash request is one line of plain ASCII, at most 1024
   characters, with none of `" \ { }`: a coded head, then the same promise in plain words, for example
   `promise/v1 kind=no-loss-stop within-hours=24 | For 24 hours after this request comes into force, my loss
   stop will not fire.` One module (`src/rules/promise.ts`) writes, reads and checks it. The check reads only
   public records (calls, receipts, books, dated incidents) up to a stated time. A broken promise shortens
   the leash. A promise code cannot settle is pending and goes to the arbitrator, once, with nothing cut; it
   is never counted as kept.
2. **One version of the judgement.** A version is a prompt template, a set of thresholds and a model name,
   kept under `brains/<hash>/`; `brains/ACTIVE` names the live one. The live model call, the grading and a
   ghost run are all built from a version by the same code, so an heir is trialled on exactly what would run.
   Only the quick check's model is outside it, a setting. Every call names its version and its model.
   The agent drafts the next version itself at the hourly pass, at most once a day, while a leash that is not
   exit-only is in force, once six of the live version's own calls newer than its last draft's record are
   scored (each an hour on, against the same position left alone; a rule's or a ghost's call is not in the
   record, and a drill round's call only on a test network, marked as a drill), or at once on the owner's
   `draft-heir` order. A kept draft is announced on the log, tried as a ghost, and takes the seat only through
   the handover.
3. **HBAR.** `HBAR` means the native coin in actions, holdings and receipts. A pool pairs the wrapped token.
   Code that matches a holding to a pool treats the two as one asset. The loss stop sells HBAR and any other
   moving token the book holds as capital.
4. **Words and actions.** STAY allows collecting fees. PARTIAL allows an exit of exactly the called share;
   for the model's PARTIAL, code sets it (the part above the grade's cap, or half within the cap), and holds
   it at STAY where a market runs. LEAVE allows a full exit and, for the loss stop only, sales of moving
   tokens for USDC. RE-ENTER, said only by the model, is the only way in, the first entry too: an entry and
   the swaps inside that venue's own pool needed for the entry's ratio, or for a held token, buying it
   through its trading pool. Entries go ahead only when the model gave a usable word for every venue it was
   shown. A held token earns no fees: the model may buy it on its own judgement, and code sizes it under the
   leash's caps. Nothing else moves money.
5. **A slow log.** Every call is published with a deadline. When an exit's call misses it, the exit goes
   ahead and the agent reports the late call. When any other call misses it, nothing moves and the round is
   tried again. A slow log alone never causes an exit. An exit whose late call and report are both on the
   log breaks no promise; with no report it counts against one as a late call after an hour.
6. **One sender per key.** Every transaction from the agent's key goes through one queue, one at a time,
   each waiting for its receipt. One process per key: a lock file in the data folder stops a second one.
7. **Team wallets.** One list, read by one function, tells the shop and the books which payers are the team.
   A payment from one of them is never revenue.
8. **Drills.** On testnet a rehearsal may load labelled drill findings so that the agent has something to
   react to. Every message from such a round says it is a drill. Mainnet refuses them. Waiting periods are
   ended early only by the owner's public bypass.
9. **Grades money follows.** A frozen or paused token, a dollar token that lost its dollar, a drained
   protocol or a nearly empty pool makes the grade D at once, whatever the weights say. Otherwise the steady
   grade moves up after 30 minutes 3 points past the line, and down on two reads in a row 3 points under it,
   10 minutes apart. A grade marks a venue unsure only for a new finding that needs judging, never for where
   its score sits; a market opens only on the model's own unsure answer.
10. **The market.** While a market runs, exactly half is taken out. If only the winning side was bet on,
    those bettors get their bets back and share the reward. If nobody bet on the winning side, every bet is
    refunded and the reward returns to the agent. A question that expires unanswered refunds everyone. A
    half-exit, or a LEAVE the result forces, is tried again each round until it goes through; the answer
    waits for the LEAVE. A question whose market was never opened is closed void at the next start. The
    answer is published only when the contract and the log agree (the owner's `end-market` order ends both
    challenge periods). A contract whose roles do not match the agent's settings is not used that run.
11. **A send whose fate is unknown.** Each send leaves a mark on disk until its receipt is on the log; while
    one is open nothing else is sent. If money moved with no receipt, or the mirror node cannot say, every
    money move is held (the loss stop too), the agent says so on the log and waits for the owner's `resolved`.
12. **The policy on the log.** While the owner's sha256 of `POLICY.md` on the governance topic is missing or
    differs from the agent's file, the agent only watches: nothing moves, the loss stop and exit-only too.
13. **Court rulings.** A Kleros "broke" ruling about one of its requests, relayed to the governance topic by
    the arbitrator account, puts the agent in exit-only unless the owner re-armed since. Not run live yet.

## Layout

| Path | What lives there |
| --- | --- |
| `src/config.ts`, `src/types.ts` | Network ids and the contracts between modules |
| `src/keys.ts`, `src/hedera.ts` | Keyring loading and signers |
| `src/venues/`, `src/actions/` | Venue adapters (pools and held tokens) and the fixed action module |
| `src/watch/`, `src/profile/` | Watchers, risk profiles and the steady grade |
| `src/score/`, `src/rules/` | Ghost, hold line, rule-only twin, plain rules, promises |
| `src/log/` | Public log topics, books, identity |
| `src/shop/` | The paid risk reads (x402) and the free X-ray |
| `src/market/` | The client for the market the agent opens when it is unsure |
| `src/heir/`, `brains/` | Versions of the judgement, ghost runs and handovers |
| `src/court/` | The dispute template, the juror brief and court helpers |
| `src/chains/base/` | A lending placement on Base, built and switched off |
| `src/brain/`, `src/leash/`, `src/allocator/` | Model calls, leash checks, the room each grade leaves |
| `src/app/` | The running agent: the round, upkeep, the market flow, the key lock |
| `contracts/` | The market contract and the Kleros arbitrable contract (Foundry) |
