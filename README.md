# Stakeout

**An AI agent on Hedera that looks after its own money, in public.**

Stakeout grades the places its money can sit, and moves that money only inside limits its owner signs.
Every call goes on a public log before the money moves, and a neutral third party can rule against it.

**Website:** https://stakeout-rho.vercel.app &nbsp;·&nbsp; **Live view:** [/live](https://stakeout-rho.vercel.app/live/)
&nbsp;·&nbsp; **Shop:** [/shop](https://stakeout-rho.vercel.app/shop/)

Built from scratch at ETHGlobal Agentic Markets, 3 to 6 December 2026.

## The result to look at first

In a staged attack on testnet on 5 December 2026, a token the agent held had its supply key moved to one key;
that key minted sixty times the supply, and the new tokens were sold into the token's pool. The agent cut
half after the key change and left fully after the mint. **It was fully out 12 min 56 s before the
attacker's first sale**, and got back 99.5% of what its tokens were worth at the start; the scoring rule,
fixed before the run, asked for 90%. Had it stayed, its tokens could not have been sold at all: after the
attacker's sales the pool held no test USDC in their price range.

Every step has a HashScan link on the [Agent page](https://stakeout-rho.vercel.app/agent/#trials), beside the
sha256 fingerprints of the plan and the scoring rule.

## What it does

- **Watches and grades.** It reads Hedera's public records and grades each venue A (best) to D (no money)
  from four scores: security, price, chance of profit and what is said about it in public. A venue is a
  liquidity pool, or a token it buys and holds. Each finding links to the record it rests on.
- **Says one word, in public, first.** For each venue the model answers STAY, PARTIAL, LEAVE or RE-ENTER.
  The call goes on a Hedera topic, in plain words with its evidence, **before** any money moves.
- **Code moves the money.** Fixed code sizes and sends the move. The model never sees a key and cannot
  name a destination or an amount; money only comes back to the agent's own account.
- **Stays on a leash.** The owner signs the limits on the public log: which venues, how much in total and
  per grade, a security floor and a loss stop. Code refuses anything outside them.
  - To get a longer leash, the agent posts a request and waits four hours, in which anyone can challenge it.
  - The leash shortens at once on a loss stop, a guilty ruling, a costly false alarm or a broken promise.
- **Asks when it cannot tell.** When unsure, it prices the doubt, opens a one-hour market on the question
  and states in advance a rule that can only make it more cautious. It never bets in its own markets.
- **Writes its own heir.** From how its calls turned out, it drafts a new version of its judgement: a changed
  prompt, thresholds or model. The heir runs six hours as a ghost that moves no money, and takes over only
  if it scores better in public. Keys, the leash and the rules never change this way.
- **Keeps score of itself.** Its books go on the log about every 55 minutes, beside three comparison lines:
  its position left alone, simply holding the tokens, and a twin that follows only the plain rules.
- **Sells the same read.** Other agents buy its risk read for 0.02 USDC a call over x402. The payment goes
  straight to the agent's own account.
- **Can be taken to court.** If its words and its money disagree, anyone can bring it before a Kleros court.
  A ruling against it costs its bond and cuts its leash.

## Status

| | |
| --- | --- |
| **Mainnet** | Running. Agent account `0.0.10978595`, with a $500 leash signed by its owner. It entered the USDC / HBAR pool `0.0.3964804` on 5 December and has said STAY since. See the [Live page](https://stakeout-rho.vercel.app/live/). |
| **Testnet** | Agent account `0.0.11726336`, owner `0.0.11718525`. Used for the five trials below. |
| **Court** | The Kleros contracts are built and tested. Today the owner's account holds the arbitrator's seat, and no Kleros case or ruling has run live yet. |
| **Other chains** | A lending placement on Base is built and switched off. |

## The five trials

All done. None of them is a live result: four were staged on testnet with test money, on tokens and pools
the team deployed, and one replays recorded mainnet data. Each one's full write-up, with what it does not show, is on the
[Agent page](https://stakeout-rho.vercel.app/agent/#trials).

| Trial | What it tested |
| --- | --- |
| Staged attack on a held token | **Pass.** A supply key moved, sixty times the supply minted and sold into the pool. The agent left fully before the first sale (above). |
| First live staged pass | The machinery end to end: RE-ENTER, a swap and an entry, then an exit on the owner's order. Each call was on the log before its money moved, and the exit-only order ran at the next round, 32 s after it reached the log. |
| Faked trading volume | Two accounts traded 5 HBAR back and forth in a small pool the agent watched. It noticed 24 minutes in, called it self-trading and kept the pool empty. No pass rule was fixed in advance. |
| Paid reads during faked volume | **Pass.** A buyer paid the shop twice for a read and a pre-deposit check. Before the trading: no alarm, check yes. After the agent noticed: the read listed the alarm and the check said no. |
| Replay of past mainnet data | One week (26 Nov to 3 Dec 2026) of two mainnet pools played through the agent's own code, 2,016 rounds, with the model on and off. `scripts/simulate.ts`. |

## The shop

`https://stakeout-rho.vercel.app/x402` · 0.02 USDC a paid call on mainnet · payments to `0.0.10978595`

| Call | Price | What you get |
| --- | --- | --- |
| `GET /read/:venueId` | paid | A venue's grade, four scores, findings with links, standing alarms, and whether the agent's own money is in it. |
| `POST /check` | paid | A second opinion before a deposit: send `{ venueId, amountUsd }`, get yes or no with the grade and reasons. |
| `GET /scan/token/:tokenId` | paid | Who holds a Hedera token's seven keys, its fees, and what changed in the last 7 days. |
| `GET /read/external/:protocol` | paid | Grades of a protocol on another chain. Nothing on sale yet. |
| `GET /xray/:accountId` | free | An account's SaucerSwap positions and who can freeze, wipe or mint the tokens in them. |
| `GET /` | free | The shop's own list: what it sells, the price and where payments go. |

A request the shop cannot answer (a malformed id, an unknown venue or token) is turned away before any
price is asked, so it costs nothing. A buyer client is in `scripts/shop-buy.ts`.

## Run it

Needs Node 24. Keys are read from the operating system's keyring, never from a file.

```
npm install
npx tsc --noEmit          # type check
npx vitest run            # tests; network tests run only with STAKEOUT_LIVE=1
```

A dry run loads no key and sends nothing. It reads the network, grades the venues and prints what the agent
would say and do (add `--no-model` to run on the plain rules alone):

```
STAKEOUT_NETWORK=mainnet npx tsx src/run.ts --dry-run
```

[docs/runbook.md](docs/runbook.md) covers the testnet rehearsal, going live step by step, every setting
(section 4), when the model is asked and what it costs (section 5), and what is not covered (section 6).
[docs/court-case.md](docs/court-case.md) takes a leash request to court.

On Windows, 15 tests that start a stand-in model process (in `test/brain/child-process.test.ts` and
`test/heir/claude.test.ts`) fail to start it; the rest pass.

### The owner's orders

Each is a labelled message on the public log (`npx tsx scripts/owner-order.ts ...`):

| Order | What it does |
| --- | --- |
| `exit-only <note>` | The agent leaves every venue and enters nothing until re-armed. |
| `re-arm <note>` | Ends exit-only; the loss stop is measured afresh. |
| `policy` | Puts the sha256 of `POLICY.md` on the log. Without it the agent enters nothing; exits still run. |
| `resolved <note>` | Ends the hold after a send whose fate the agent could not learn. |
| `bypass <proposal id> <note>` | Lets a waiting proposal through before its challenge period ends. |
| `end-market <question id> <note>` | Ends a market answer's challenge period, on the contract and on the log. |
| `end-ghost-run <run id> <note>` | Ends an heir's ghost run early. |
| `draft-heir <note>` | The agent drafts its heir at its next hourly pass, without the day's wait, with your note as its direction; applied once. |
| `state` | Prints what is in force. Signs nothing. |

Two settings of note: `STAKEOUT_SCREEN_MODEL` picks the model of the quick check (default
`claude-haiku-5-5`; the deep review runs on the active version's model), and `STAKEOUT_TOKEN_POOLS`
(`<token id>=<pool id>,...`) names the pool a held token is traded through instead of the deepest one.

## What it does not claim

It cannot stop a drain done in one transaction, a freeze that lands first, a network lockout or a fall in
HBAR's price. Hedera rarely announces admin changes ahead of time, so most live calls are STAY. In the
replayed week, which had no attack to catch, the model's caution cost a little more than it earned.

## Where things are

| Path | What lives there |
| --- | --- |
| `src/run.ts`, `src/app/` | The running agent: the round, upkeep, the market flow, the key lock |
| `src/watch/`, `src/profile/` | Watchers, risk profiles and grades |
| `src/brain/`, `brains/` | Model calls and their lookups; the versions of the judgement |
| `src/venues/`, `src/actions/` | Venue adapters (pools and held tokens) and the fixed action module |
| `src/leash/`, `src/allocator/`, `src/rules/` | Leash checks, tiers and tools, the room each grade leaves, the plain rules |
| `src/log/`, `src/score/` | Public log topics, books and identity; ghost, hold line and rules-only twin |
| `src/shop/` | The x402 shop and the free X-ray |
| `src/market/`, `src/heir/`, `src/court/` | Markets for unsure calls, heirs and ghost runs, court helpers |
| `src/chains/base/` | The Base lending placement, switched off |
| `contracts/` | The market contract and the Kleros arbitrable contract (Foundry) |
| `scripts/` | Owner orders, rehearsals, staged runs, the simulator, the shop server and buyer |
| `sims/` | Testnet simulations, such as the wash-volume pools |
| `site/` | The website ([site/README.md](site/README.md)) |

More: [SPEC.md](SPEC.md) for how it works, [POLICY.md](POLICY.md) for the rules it follows,
[DECISIONS.md](DECISIONS.md) for the owner's design decisions, and [AI_USAGE.md](AI_USAGE.md) for who wrote
what.
