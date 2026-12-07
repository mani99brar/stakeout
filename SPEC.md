# Stakeout: how it works

One agent, two sides. The security side decides whether a venue is safe enough to stand in. The money side
keeps the agent's own money there and lives on what it earns. For a liquidity provider these are one
decision: staying earns fees and carries the risk, leaving earns nothing and carries none.

## The round

1. **Watch.** Read-only watchers follow Hedera's public records (mirror node, HashScan, status and notice
   pages): admin-key use on tokens, freezes, supply jumps, payouts with no trade behind them, a pool
   holding much less than at the last look, a sharp price move between two looks (the agent's own trades
   left out), an hour in which a pool's swaps are many and their gross volume reaches the pool's own size,
   contract changes, network actions. A held token's trading pool is watched like a pool venue. Watchers
   report signals; they never decide.
2. **Grade.** Each venue gets a risk profile with a grade A-D and the evidence for it. D means no money.
   Money follows the steady grade (rule 9), not the letter of one read; both are published.
3. **Decide.** A round runs every five minutes. Plain rules (below) speak first; in a round where one
   speaks, the model is not asked. Otherwise the model is asked at once on an unusual signal or when
   something it weighs changes, at most hourly if only scores or the money placed moved, and every six hours
   when nothing changed (details in [docs/runbook.md](docs/runbook.md), section 5). A LEAVE or a PARTIAL of
   the model's that did not go through is asked for again the next round, at most six times for one venue. A
   quick check runs on the
   `STAKEOUT_SCREEN_MODEL` model; a deep review, when the quick check asks for one or says RE-ENTER for any
   venue, on the active version's model. Money goes in only on the deep review's RE-ENTER. The deep review
   may look things up first (rule 14). In one call the model answers every venue the leash allows with one of
   four words: STAY, PARTIAL, LEAVE, RE-ENTER. It follows the owner's written policy.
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
positions may hold, the most a venue of each grade may hold, whether the loss stop is on, and the lookup
tools each model role may use. The action module checks every action against the latest signed leash and
refuses anything outside it. The leash grows in tiers the agent earns by its record, and a cut drops it one
tier ([POLICY.md](POLICY.md), section 5; the code is rule 15). The owner's exit-only order, or a loss stop or
a guilty ruling on the lowest tier, puts the agent in exit-only mode: every placement is left, whatever the
cause, and nothing goes in until the owner re-arms.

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
  reads of the book. After a stop that dropped the leash one tier, the stop is measured afresh from the book
  as its sale left it. A book worth $0 sets no start (the money has not arrived): the stop is measured from
  the first whole read of a book with money in it, and the other rules run meanwhile.
- A venue the leash no longer lists, or whose grade the leash funds with nothing: leave. A grade that slipped:
  take out the part above the lower grade's cap.
- More placed than the leash's cap on moving money or on the total: take out the part above, the moving cap
  first, then the total; lowest grade first, then the largest placement. An excess under the smallest move is
  left, and so is a placement another rule spoke for in the round or a market holds. It runs every round
  (`capsRule` in `src/rules/plain.ts`).
- A call cannot reach the log quickly: an exit goes ahead anyway and the agent reports the late call (rule 5).
- The model cannot answer: run on these rules alone and enter nothing; the calls of that round name the rule.

## What it earns and spends

- Earns: pool fees paid by outside traders; a risk read sold over x402 (one check, or a standing watch).
- Spends: Hedera network fees from its own account; small data purchases over x402; the reward in its markets.
- Its thinking runs on the owner's plan. The books still count each model call as a cost, at the price the
  model's command line reports for it, labelled as an estimate.
- A payment from a team wallet is booked as a test, never as revenue. No team wallet trades in its venues.
- A paid read gives the venue's profile and, in `alarms`, every signal of its watchers that is not routine,
  names that venue and still stands, as the watcher wrote it (network-wide signals name no venue and are left
  out). One stands from the round that reported it for the active judgement's `reenterAfterHours`, the
  agent's own wait after an alarm; the list is kept on disk through a restart. The pre-deposit check is plain
  rules (grade, security floor, blocking or paused findings, the venue's size) and says no while such an alarm
  stands, naming each. The code is `src/shop/`.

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
   the handover. The order's note is the owner's direction ([POLICY.md](POLICY.md), section 6): its first 1000
   characters go to the writer between marks, as public text that changes none of the rules. Of several
   pending orders the latest is used. The kept draft's meta and its `heir-candidate` message open with the
   order and the direction they answer. A draft equal to a version already in the store is dropped. A
   version's `meta.json` may also list the lookup tools it asks for (rule 16).
3. **HBAR.** `HBAR` means the native coin in actions, holdings and receipts. A pool pairs the wrapped token.
   Code that matches a holding to a pool treats the two as one asset. The loss stop sells HBAR and any other
   moving token the book holds as capital.
4. **Words and actions.** STAY allows collecting fees. PARTIAL allows an exit of exactly the called share;
   for the model's PARTIAL, code sets it (the part above the grade's cap, or half within the cap), and holds
   it at STAY where a market runs. LEAVE allows a full exit and, for the loss stop only, sales of moving
   tokens for USDC. RE-ENTER, said only by the model, is the only way in, the first entry too: an entry and
   the swaps inside that venue's own pool needed for the entry's ratio, or for a held token, buying it
   through its trading pool. Where the agent's own pool position there is open and in its range, not within
   the allowed price move of its edge, the entry adds to that same position, in its range, with the swaps
   inside the pool its ratio needs, and a second position is never opened. Code refuses such an addition, and
   sends nothing, when the swap that balances it would move the pool's price to or past a tick where the
   pool's liquidity can change, since the price it would leave cannot then be worked out. The model is shown
   this or any other refusal of the addition's plan by the planner on the round's read as the entry's block,
   and a RE-ENTER for it is not said. Before the swap that balances an addition is sent, code works out what
   the addition would place after it: at the price the swap is estimated to leave, with only the HBAR held
   above the fee reserve going in, and within the rooms left with the position valued at that price. Under
   the smallest move, nothing is sent. That weighing against the smallest move is not foreseen for the model:
   it is made when the addition is carried out, after its RE-ENTER is said, and nothing is sent then either.
   An addition never places more than the room the model was shown for the venue, even where the leash
   leaves more when the money moves; the rest waits in the agent's own account. Entries go ahead only when
   the model gave a usable word for every venue it was shown. A held token earns no fees: the model may buy
   it on its own judgement, and code sizes it under the leash's caps. Nothing else moves money.
5. **A slow log.** Every call is published with a deadline. When an exit's call misses it, the exit goes
   ahead and the agent reports the late call. When any other call misses it, nothing moves and the round is
   tried again. A slow log alone never causes an exit. An exit whose late call and report are both on the
   log breaks no promise; with no report it counts against one as a late call after an hour.
6. **One sender per key.** Every transaction from the agent's key goes through one queue, one at a time,
   each waiting for its receipt. One process per key: a lock file in the data folder stops a second one.
7. **Team wallets.** One list, read by one function, tells the shop and the books which payers are the team.
   A payment from one of them is never revenue.
8. **Drills.** On testnet a rehearsal may load labelled drill findings so that the agent has something to
   react to. Every message from such a round says it is a drill, and a paid read or check of a venue whose
   grade the drill states carries the drill's note in `drill`. Mainnet refuses them. Waiting periods are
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
    The reward is less than the answer's value and at most 0.4% of the total of the leash in force when the
    market is planned, rounded down to the cent ($2 under a $500 leash), so a cut lowers it at once;
    `STAKEOUT_MAX_REWARD_USD` can only lower that cap, and 0 there opens no market.
11. **A send whose fate is unknown.** What runs and what waits is in [POLICY.md](POLICY.md), section 5. Each
    send leaves a mark on disk until its receipt is on the log, an exit that goes ahead of a slow log
    included; several marks may be open at once. Once a send can no longer land (4 minutes), a full exit or a
    collect may follow one of its own kind on the same venue, a partial exit never. An exit that would wait is
    not said; a model LEAVE that waits is asked for again next round. While a send is in doubt the loss stop
    is measured only when there is a placement it would leave, and its sale waits on disk. If money moved
    with no receipt, or the mirror node cannot say, the agent holds: an incident on the log names the sends
    in doubt that may have made it, and it waits for the owner's `resolved`. A send that went out under the
    hold keeps its mark, and if it went through with no receipt a new hold names it. When the mirror node
    shows that an exit or a collect the agent sent itself went through with no receipt, the agent books what
    that transaction moved to and from its own account, and its fee, from the mirror node's record of that
    same transaction, once, marked as taken from the chain with no receipt and with the transaction id.
    Nothing is booked for a transaction it did not send, from a balance difference alone, or when the record
    cannot be read or the transaction failed: then the book may read low and the loss stop may fire. The
    booking changes neither the hold, nor its incident, nor what `resolved` does. A PARTIAL that is not a
    security one starts the wait after money left once its partial exit was sent, unless it is proven that
    nothing moved (the venue refused it before sending, or the network at its precheck): the record of sent
    actions keeps that exit on disk, so this holds with no receipt, booked from the chain or not, before or
    after `resolved`, and after a restart. It holds too for an exit that timed out and never landed, for one
    whose transaction failed on the chain, and for one that failed on a read before anything was sent: the
    wait then runs although nothing left, which errs on the side of not going back in, and its reason says
    that an exit was sent or tried and that the record does not show nothing left. Of the exits with no
    receipt, the tier gate keeps only one booked from the chain.
12. **The policy on the log.** The rule is at the top of [POLICY.md](POLICY.md): it holds while the owner's
    sha256 of `POLICY.md` on the governance topic is missing or differs from the agent's file. A model
    RE-ENTER is then not said, no market is opened, no leash request is made and an heir's trial does not move
    on. With nothing placed the model is not asked, here or while a send is in doubt. Any edit to `POLICY.md`
    changes its sha256.
13. **Court rulings.** A Kleros "broke" ruling about one of its requests, relayed to the governance topic by
    the arbitrator account, cuts the leash ([POLICY.md](POLICY.md), section 5) unless the owner re-armed
    since. A later ruling is acted on too. Not run live yet.
14. **Lookups.** The rule is in [POLICY.md](POLICY.md), section 4; the code is `src/brain/lookups.ts`. A run
    with lookups starts the child with `--tools` naming only what the grant gives (WebFetch, WebSearch),
    `--allowedTools` for web search and each granted host, `--disallowedTools` for each of the CLI's own
    documentation hosts the grant does not name (`CLI_OWN_HOSTS`, read from claude 2.1.337),
    `--permission-mode dontAsk` and `--permission-prompts none`. Every other flag and the child's environment
    are as for a call without tools. After the run, code reads the CLI's event stream and drops the answer if
    the child had any other tool or a tool server, called any other tool, made more than 12 lookups, fetched a
    host outside the grant without being refused, gave two different answers, loaded a command, skill or
    plugin, or if a model other than the one asked wrote a turn.
    The deep review makes one try with lookups on a third of `STAKEOUT_REVIEW_TIMEOUT_MS` (never more than
    half). If it fails in any way, the review is asked again without tools on the time left; if that fails,
    the plain rules stand. Records that are not from the present (a replay) get no lookups. The heir's
    writer makes one call with lookups on six tenths of its limit, then one without tools if it fails; the
    cost of a dropped call is booked on its own line. A trial candidate is shown a live case only after the
    live answer has been said and acted on.
    On the log, `Call` and the `heir-candidate` message carry optional `lookups` and `lookupsDropped`, each at
    most 12 of `{ tool: 'fetch' | 'search', target, at, outcome: 'ok' | 'refused' | 'failed' }`, a target at
    most 500 bytes. `lookups` informed the answer; `lookupsDropped` were made in a try whose answer was not
    used. In `model-answers.<network>.jsonl` each deep review carries `lookups`, `lookupsUsed` and
    `lookupProblem`, and `costUsd` adds up every start of the child.
15. **Tiers.** The ladder, the record and the cuts are in [POLICY.md](POLICY.md), section 5; the code is
    `src/leash/tiers.ts` (pure) and `src/app/upkeep.ts`. A leash stands on the highest tier whose total it
    reaches. With `leash-requests` on and a leash that is not exit-only, the record is judged at most once an
    hour, never in a round in which money moved, and a request is made at most once a window. It asks for
    exactly the next tier (`tierWish`), and its reason states the three figures with the model's cost and the
    other costs beside them. Each hour the agent notes which test failed. A drop is the agent's own leash
    message that lowers the money caps only (`dropOneTier`), so the log takes it as a cut at once; the lookup
    tools stay. The leash sent for a cause is kept on disk before it is sent (`cutOwed`). A send whose fate is
    unknown is looked for on the log before anything is cut again, and a cut that is not on the log is tried
    again every round. A cut decided before the owner last re-armed is dropped. Local state: `tierSamples`
    (the capital lines of each published books), `tierExits` (each exit's score, null when it could not be
    scored, and its own fee), `tierBlemishes` (what the agent found that cuts the leash), `cutOwed`,
    `stopRebasedAt` and `tierCheckedAt`. Its two settings, `STAKEOUT_TIER_WINDOW_HOURS` and
    `STAKEOUT_TIER_SCALE`, are read in `src/leash/tiers.ts`, not in `src/config.ts`
    ([docs/runbook.md](docs/runbook.md), section 4).
16. **Tools on the leash.** The rule is in [POLICY.md](POLICY.md), sections 4 and 6; the code is
    `src/leash/tools.ts`. `Leash.tools` holds a list for the deep review and one for the heir's writer. An
    entry is `fetch:<host>` or `search`; any other is refused with a note and gives nothing, and
    `lookupFlags` checks the grant again. A leash with no `tools` gives the fixed set to both roles. A later
    leash message that names no `tools` keeps the lists in force, and the leash in force then carries the note
    "this message names no tools: the lists in force stay"; `scripts/owner-leash.ts` prints a `tools:` line
    before it signs. `STAKEOUT_LOOKUPS` can switch a role's tools off below the leash, never add one. A tier
    request carries the tools owed to the version in the seat as far as that tier may (`toolsForTier`; the
    fixed set on any tier) and the lists have room (at most 40 a role, `toolsThatFit`). A tool that waits for a
    later tier or does not fit is named in the agent's notes, and the caps are still asked for. There is no
    request for a tool alone. A draft's wish is kept in its `meta.json` as `tools` (at most 8 a role, not part
    of its hash). Its ghost run adds the deep review's entries, and `heir-candidate.toolsTried` names exactly
    those (`writer` is always empty): no ghost call is a writer's call. The handover's `toolsOwed` names the
    tools of both roles that the leash did not give when the comparison was made. In the seat the version
    uses none of them until a leash in force lists it.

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
| `src/brain/`, `src/leash/`, `src/allocator/` | Model calls and their lookups, leash checks, tiers and tools, the room each grade leaves |
| `src/app/` | The running agent: the round, upkeep, the market flow, the key lock |
| `contracts/` | The market contract and the Kleros arbitrable contract (Foundry) |
