# Stakeout: how it works

One agent, two sides. The security side decides whether a venue is safe enough to stand in. The money side
keeps the agent's own money there and lives on what it earns. For a liquidity provider these are one
decision: staying earns fees and carries the risk, leaving earns nothing and carries none.

## The round

1. **Watch.** Read-only watchers follow Hedera's public records (mirror node, HashScan, status and notice
   pages): admin-key use on tokens, freezes, supply jumps, payouts with no trade behind them, contract
   changes, network actions. Watchers report signals; they never decide.
2. **Grade.** Each venue gets a risk profile with a grade A-D and the evidence for it. D means no money.
3. **Decide.** A quick model check runs every few minutes and on every unusual signal. Anything unusual gets a
   deep review. The model can answer with four words only: STAY, PARTIAL, LEAVE, RE-ENTER. It follows the
   owner's written policy.
4. **Say it.** The call goes on a Hedera Consensus Service topic in plain words, with evidence links.
5. **Move.** Seconds later a fixed action module builds the one transaction that call allows. The model never
   sees a key and cannot name a destination: money only returns to the agent's own account.
6. **Score.** Results are compared with a ghost (the same position left alone), with simply holding the
   tokens, and with a twin that follows plain rules only.
7. **Publish the books.** Every revenue and cost line, each with its transaction id, hourly.

## The leash

The owner signs one message on the approvals topic: which venues the agent may enter, the most money all
positions may hold, the most a venue of each grade may hold, and whether the loss stop is on. The action
module checks every action against the latest signed leash and refuses anything outside it. A stop, a guilty
ruling or the owner's order puts the agent in exit-only mode.

## Plain rules (labelled as rules, never as AI)

- Price leaves the position's range: pull.
- The book falls below the loss stop: exit, sell the HBAR side to USDC in slices with a minimum out, stay out
  until the owner re-arms.
- A call cannot reach the log quickly: exit anyway and report the late call on the log.
- The model cannot answer: run on these rules alone and say so on the log.

## What it earns and spends

- Earns: pool fees paid by outside traders; a risk read sold over x402 (one check, or a standing watch).
- Spends: Hedera network fees from its own account; small data purchases over x402.
- Its thinking runs on the owner's Claude plan. The books show that line as disclosed, not hidden.
- A payment from a team wallet is booked as a test, never as revenue. No team wallet trades in its venues.

## What a court can hold it to

A small arbitrable contract takes a bond and sends disputes to a Kleros court. Each case asks one narrow
question a juror can settle from public records, such as: did the agent's money move before its call?

## What it does not claim

It does not stop a drain that completes in one transaction, a freeze that lands first, a network lockout or a
fall in HBAR's price. Hedera rarely announces admin changes ahead of time, so most live calls will be STAY.

## How the parts fit

These rules hold wherever two parts meet. Each part is tested against them.

1. **One promise format.** The promise in a leash request is one line of plain ASCII, at most 1024
   characters, with none of `" \ { }`: a coded head, then the same promise in plain words, for example
   `promise/v1 kind=no-loss-stop within-hours=24 | For 24 hours after this request comes into force, my loss
   stop will not fire.` One module (`src/rules/promise.ts`) writes, reads and checks it. The check reads only
   public records (calls, receipts, books, dated incidents) up to a stated time. A promise it cannot read is
   pending and goes to the arbitrator; it is never counted as kept.
2. **One version of the judgement.** A version is a prompt template, a set of thresholds and a model name,
   kept under `brains/<hash>/`; `brains/ACTIVE` names the live one. The live model call, the grading and a
   ghost run are all built from a version by the same code, so an heir is trialled on exactly what would run.
   Every call names its version.
3. **HBAR.** `HBAR` means the native coin in actions, holdings and receipts. A pool pairs the wrapped token.
   Code that matches a holding to a pool treats the two as one asset. The loss stop sells the HBAR side.
4. **Words and actions.** STAY allows collecting fees. PARTIAL allows an exit of exactly the called share.
   LEAVE allows a full exit and, for the loss stop only, sales of the moving token for USDC. RE-ENTER allows
   an entry (a first entry too) and the swaps inside that venue's own pool needed to hold its two tokens in
   the entry's ratio. Nothing else moves money.
5. **A slow log.** Every call is published with a deadline. When an exit's call misses it, the exit goes
   ahead and the agent reports the late call. When any other call misses it, nothing moves and the round is
   tried again. A slow log alone never causes an exit, and a late call alone never shortens the leash.
6. **One sender per key.** Every transaction from the agent's key goes through one queue, one at a time,
   each waiting for its receipt.
7. **Team wallets.** One list, read by one function, tells the shop and the books which payers are the team.
   A payment from one of them is never revenue.
8. **Drills.** On testnet a rehearsal may load labelled drill findings so that the agent has something to
   react to. Every message from such a round says it is a drill. Mainnet refuses them. Waiting periods are
   ended early only by the owner's public bypass.
9. **Findings that block.** A frozen or paused token, a dollar token that lost its dollar, a drained protocol
   or a nearly empty pool makes the grade D whatever the weights say.
10. **The market.** While a market runs, exactly half is taken out. If only the winning side was bet on, those
    bettors get their bets back and share the reward. If nobody bet on the winning side, every bet is refunded
    and the reward returns to the agent. A question that expires unanswered refunds everyone.

## Layout

| Path | What lives there |
| --- | --- |
| `src/config.ts`, `src/types.ts` | Network ids and the contracts between modules |
| `src/keys.ts`, `src/hedera.ts` | Keyring loading and signers |
| `src/venues/`, `src/actions/` | Venue adapters and the fixed action module |
| `src/watch/`, `src/profile/` | Watchers and risk profiles |
| `src/score/`, `src/rules/` | Ghost, hold line, rule-only twin, plain rules |
| `src/log/` | Public log topics, books, identity |
| `src/shop/` | The paid risk reads (x402) and the free X-ray |
| `src/market/` | The client for the market the agent opens when it is unsure |
| `src/heir/`, `brains/` | Versions of the judgement, ghost runs and handovers |
| `src/court/` | The dispute template, the juror brief and court helpers |
| `src/chains/base/` | A lending placement on Base, built and switched off |
| `src/brain/`, `src/leash/`, `src/allocator/` | Model calls, leash checks, where money goes |
| `contracts/` | The market contract and the Kleros arbitrable contract (Foundry) |
