# Stakeout

**An AI agent on Hedera that looks after its own money, in public.**

Stakeout grades the places its money can sit, and moves that money only inside limits its owner signs.
Every call goes on a public log before the money moves, and a neutral third party can rule against it.

**Website:** https://stakeout-rho.vercel.app &nbsp;·&nbsp; **Live view:** [/live](https://stakeout-rho.vercel.app/live/)
&nbsp;·&nbsp; **Shop:** [/shop](https://stakeout-rho.vercel.app/shop/)
&nbsp;·&nbsp; **Leash demo:** [/governed](https://stakeout-rho.vercel.app/governed/)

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
- **Looks things up, in the open.** Before a deep review, and before it writes its next version, the model
  may look things up, read-only. Every lookup is published with the call it informed, and the tools are on
  the leash.
- **Stays on a leash.** The owner signs the limits on the public log: which venues, how much in total and
  per grade, a security floor and a loss stop. Today the agent's own code enforces them: it refuses
  anything outside them.
  - To get a longer leash, the agent posts a request and waits four hours, in which anyone can challenge it.
  - The leash shortens at once on a loss stop, a guilty ruling, a costly false alarm or a broken promise.
  - A testnet demo puts these rules on-chain, behind a governed account: [governed/](governed/README.md).
- **Asks when it cannot tell.** When unsure, it prices the doubt, opens a one-hour market on the question
  and states in advance a rule that can only make it more cautious. It never bets in its own markets.
- **Writes its own heir.** From how its calls turned out, it drafts a new version of its judgement: a changed
  prompt, thresholds or model. The heir runs six hours as a ghost that moves no money, and takes over only
  if it scores better in public. Keys, the leash and the rules never change this way.
- **Keeps score of itself.** Its books go on the log about every 55 minutes, beside three comparison lines:
  its position left alone, simply holding the tokens, and a twin that follows only the plain rules.
- **Sells the same read.** Other agents can buy its risk read for 0.02 USDC a call over x402. The payment goes
  straight to the agent's own account.
- **Can be taken to court.** If its words and its money disagree, anyone can bring it before a Kleros court.
  A ruling against it costs its bond and cuts its leash.

## How it decides

Every five minutes the agent runs one round. The steps are fixed; only step 3 is the model's judgement.

1. **Watch.** Read-only watchers follow Hedera's public records: admin-key use on a token, freezes, supply
   jumps, a pool holding much less than at the last look, sharp price moves, an hour of trading as large as
   the pool itself, contract changes. Watchers report signals; they never decide.
2. **Grade.** Each venue gets a risk profile and a grade from A to D, with the evidence. D means no money.
3. **Decide.** Plain rules speak first: price out of the position's range, the loss stop, a venue the leash
   no longer lists, a cap exceeded. In a round where a rule speaks, the model is not asked. Otherwise a quick
   check runs on a small model, and a deep review on the active version's model when the quick check asks for
   one. The model is asked at once on an unusual signal, and at least every six hours. It answers every venue
   with one word: STAY, PARTIAL, LEAVE or RE-ENTER. Money goes in only on a deep review's RE-ENTER.
4. **Say it.** The call goes on a Hedera Consensus Service topic with its reason, its evidence links, the
   model that decided, the hashes of its prompt and thresholds, and every lookup it made.
5. **Move.** Seconds later fixed code builds the transactions that word allows, inside the leash, and puts
   each receipt on the same topic.
6. **Score.** The result is compared with the same position left alone, with simply holding the tokens and
   with a twin that follows the plain rules only. The books go on the log about every 55 minutes.

One decision, end to end, on mainnet: on 5 December at 22:44:35 UTC the model said RE-ENTER for the
USDC / HBAR pool ("First entry: steady grade B, security 83 above the floor of 60 ...") and
[the call went on the log](https://hashscan.io/mainnet/transaction/1796510675.300725195); 13 seconds later
[the swap it allowed](https://hashscan.io/mainnet/transaction/1796510688.298833104) ran, and after the next
call [the position was opened](https://hashscan.io/mainnet/transaction/1796512994.830737271). Every call
since is on the [Live page](https://stakeout-rho.vercel.app/live/). The rules in full: [SPEC.md](SPEC.md).

## Status

| | |
| --- | --- |
| **Mainnet** | Running. Agent account `0.0.10978595`, with a $500 leash signed by its owner. It first entered the USDC / HBAR pool `0.0.3964804` on 5 December; every call since is on the [Live page](https://stakeout-rho.vercel.app/live/). Its three public logs: [calls](https://hashscan.io/mainnet/topic/0.0.10978620), [books](https://hashscan.io/mainnet/topic/0.0.10978621) and [governance](https://hashscan.io/mainnet/topic/0.0.10978622). |
| **Testnet** | Agent account `0.0.11726336`, owner `0.0.11718525`. Used for the staged trials below. |
| **Identity** | Each agent account carries a self-published on-chain identity: an HCS-11 profile stored on a Hedera topic, with an HCS-14 agent id (a draft standard) built from the account's own key. The account's memo points to the profile, which names the model the agent runs on and its three public logs. Mainnet: [profile](https://hashscan.io/mainnet/topic/0.0.10979419) of [`0.0.10978595`](https://hashscan.io/mainnet/account/0.0.10978595). Testnet: [profile](https://hashscan.io/testnet/topic/0.0.11761629) of [`0.0.11726336`](https://hashscan.io/testnet/account/0.0.11726336). Both were published on 6 December. To check one from public records: `STAKEOUT_NETWORK=mainnet npx tsx scripts/log-identity.ts show 0.0.10978595`. The script's `create` signs on testnet only; the owner published the mainnet profile in a one-off run of the same code. |
| **Heir** | A new version of the agent's judgement, drafted on the owner's direction, was tried on mainnet on 6 December from 07:14 to 13:14 UTC as a ghost that moves no money. It did not score higher than the live version on the two cases compared (the agent's own log: live 0.00, candidate -5.00), so no handover was proposed and the live version keeps the seat. Its trial calls are on the calls topic. See the [Live page](https://stakeout-rho.vercel.app/live/). |
| **Court** | The Kleros contracts are built and tested. Today the owner's account holds the arbitrator's seat, and no Kleros case or ruling has run live yet. |
| **Other chains** | A lending placement on Base is built and switched off. |
| **Governed account** | A testnet demo on Arbitrum Sepolia, run on 6 December: the leash and the heir handover behind an official Bloxchain account. One held request was challenged in Kleros's test court and cancelled on its ruling. The live agent is unchanged. See it on the [Leash page](https://stakeout-rho.vercel.app/governed/) and [below](#the-leash-on-chain-a-governed-account-testnet-demo). |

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

Test shop: `https://stakeout-rho.vercel.app/x402-testnet` · 0.4 test HBAR a paid call on Hedera testnet ·
payments to `0.0.11726336`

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

**For other AI agents.** What an agent needs is published on the site: a skill with one small client
([SKILL.md](https://stakeout-rho.vercel.app/skill/stakeout-shop/SKILL.md),
[buy.mjs](https://stakeout-rho.vercel.app/skill/stakeout-shop/buy.mjs)),
[llms.txt](https://stakeout-rho.vercel.app/llms.txt) and an
[OpenAPI file](https://stakeout-rho.vercel.app/openapi.json). Their source is in `site/skill/stakeout-shop/`.

On 6 December 2026 an AI agent that had never seen this repository, given only the skill and a funded testnet
account, bought a read and a check for two pools on the test shop and explained both answers, a standing alarm
included: [the transcript](docs/fresh-agent-proof.md). On the mainnet shop the paid path has run once: the
team's own test purchase of one read on 6 December 2026, for 0.02 USDC
([the payment](https://hashscan.io/mainnet/transaction/1796556838.653694104)). That is a test by the builders, not a
sale: no outside buyer has paid the mainnet shop yet.

## The leash on chain: a governed account (testnet demo)

**See it live:** https://stakeout-rho.vercel.app/governed/ reads the governed account and the court gate from
Arbitrum Sepolia as you open it (test demo, test money).

[governed/](governed/README.md) puts the leash and the heir handover behind a governed account of the
[Bloxchain Protocol](https://www.npmjs.com/package/@bloxchain/contracts): the protocol's official `BasicAccount`
on Arbitrum Sepolia. The agent's wallet may cut its leash at once. It may only ask for a raise or for a
handover; the request waits on hold, where the owner can cancel it or approve it early by signature. Every
other call is rejected on-chain. Run on 6 December 2026 with test wallets; the live agent is unchanged.

Two more parts were added the same day. A relay carries a request from a Hedera test topic to the account and
the decision back. A court gate, a small contract with one narrow role on the account, lets a held request
pass when its hold ends unless somebody challenges it in Kleros's test court, and cancels it when the court
rules to stop it. The owner still outranks the court, and the demo's gate has limits that
[governed/README.md](governed/README.md#limits) lists.

- Governed account [`0x098A081Cd305419CC5E87B2d213F4182FEe60b44`](https://sepolia.arbiscan.io/address/0x098A081Cd305419CC5E87B2d213F4182FEe60b44),
  leash book [`0xe7d22fbfbe0040823173e2c52ce82b06c9d05b88`](https://sepolia.arbiscan.io/address/0xe7d22fbfbe0040823173e2c52ce82b06c9d05b88).
- Allowed at once: [the agent cuts its own leash](https://sepolia.arbiscan.io/tx/0x12549929fa6edaa6a7bdf293cf4cf62f5ee36b13f8374937f86ec1e02e7e4451).
- Rejected: [a call to an address that is not on the allowlist](https://sepolia.arbiscan.io/tx/0x3a01762846fdb3130974c1df604c6e8e8f2ea5e60ed9da576fdf92cbb7109173)
  and [the agent approving its own request](https://sepolia.arbiscan.io/tx/0x56c253043d1db0725967072e07ec708c704b3f179be89fdbfd009a8e9261c8a4).
- Held for review: [a raise the owner cancelled](https://sepolia.arbiscan.io/tx/0x3df67469857bb802bbefea5b0d4d3f182ded4350dc91da68e6db922441db94ca)
  and [an heir the owner approved early](https://sepolia.arbiscan.io/tx/0x6f681eb9df292a778b431bb531183aee24e495a08d3c47ab8c30ea051a45bc43).
- From Hedera: [the agent's request on its test topic](https://hashscan.io/testnet/transaction/1796540141.022961444),
  [the same request on hold on the account](https://sepolia.arbiscan.io/tx/0x14a630feed62392b01d959b1403e68596e2a4fb60f9affc9255904b7ae095ddf),
  and [the decision back on the topic](https://hashscan.io/testnet/transaction/1796540175.582953878).
- In court: [a challenged request](https://v2-testnet.kleros.builders/#/cases/248/overview),
  [a settle the court gate refused while the case ran](https://sepolia.arbiscan.io/tx/0x0dc0f6eb940fbfe9fa3b3114c917745a8ada87b76a992f4cc8c921dae3cb9053),
  and, after the court ruled to stop it, [the gate cancelling the request](https://sepolia.arbiscan.io/tx/0xff99956b606cd5a468ab275ac01a049eb8b87361fda83bf53a5600bfb7130f4d).

Set-up, architecture and every transaction: [governed/README.md](governed/README.md). What building on the
protocol was like: [FEEDBACK.md](FEEDBACK.md).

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

## Architecture

```
Hedera public records (mirror node)
        |
   watchers  ->  risk profile and grade  ->  plain rules  ->  model (quick check, deep review)
                                                                  |
                               the call, on the public log (HCS)  <-
                                        |
                  leash check  ->  fixed action module  ->  SaucerSwap pools and tokens
                                        |
        receipts, books and the three comparison lines  ->  the public log (HCS)
```

- **One process, three public topics.** The agent runs as one long-lived process with its own Hedera
  account. It writes to three Hedera Consensus Service topics: its calls and receipts, its books, and
  governance (the leash, the owner's orders, heir trials).
- **The model is outside the money path.** It runs as a separate process that gets the profiles and returns
  one word per venue. It never sees a key and cannot name a destination or an amount.
- **The leash is checked in code** before every move, from the owner's signed message on the governance
  topic.
- **The shop** serves the same risk profiles to other agents over x402; payments go to the agent's account.
- **The website** is static files that read the same public records from the reader's browser.

The file map is below; the rules that hold where two parts meet are in [SPEC.md](SPEC.md), "How the parts fit".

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
| `governed/` | The testnet demo of the leash behind a governed account: its contracts, relay, court gate and records ([governed/README.md](governed/README.md)) |
| `scripts/` | Owner orders, rehearsals, staged runs, the simulator, the shop server and buyer |
| `sims/` | Testnet simulations, such as the wash-volume pools |
| `site/` | The website ([site/README.md](site/README.md)) |

More: [SPEC.md](SPEC.md) for how it works, [POLICY.md](POLICY.md) for the rules it follows,
[DECISIONS.md](DECISIONS.md) for the owner's design decisions, and [AI_USAGE.md](AI_USAGE.md) for who wrote
what.
