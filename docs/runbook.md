# Runbook

For the owner. It covers three things: trying the agent without risk, the rehearsal on testnet, and
going live on mainnet. Every command is run from the repository's top folder.

Words used here:

- **Keyring entry**: the name under which a private key sits in the operating system's keyring. Commands
  take the name, never the key. Below, `<service>` is your keyring service name, and `<agent-entry>` and
  `<owner-entry>` are the entries of the agent's key and of your own key.
- **Leash**: the limits you sign. The agent cannot move money outside them.
- **Call**: the message the agent publishes before each move: STAY, PARTIAL, LEAVE or RE-ENTER.

Fees on Hedera are set in dollars and paid in HBAR, so the HBAR figures below move with HBAR's price.
They were measured on testnet in December 2026, at about $0.05 per HBAR.

## 1. Try it with no key and no risk

A dry run loads no key and sends nothing. It reads the network, grades the venues, and prints what the
agent would say and do.

```
STAKEOUT_NETWORK=mainnet npx tsx src/run.ts --dry-run
```

With no topics set up yet it tries the starting leash of the design record ($500 in all) and assumes the
agent holds $500 of USDC and 25 HBAR for fees. To try your own numbers, write them to a file and pass it:

```
STAKEOUT_NETWORK=mainnet npx tsx src/run.ts --dry-run --leash my-leash.json
```

Cost: nothing on the network. It makes one or two model calls on your Claude login; add `--no-model` to
run on the plain rules alone.

## 2. The rehearsal on testnet

`scripts/rehearsal.ts` runs the real agent through one story on Hedera testnet: your first leash, the
agent adopting or opening a position, a quiet round, a round where the model cannot tell (question,
market, half out, bets, the close, the answer), an alarm and LEAVE, the way back in, a request for a
longer leash, the books, two sales in the shop, an heir's ghost run, and the final exit on your
exit-only order.

You need four funded testnet accounts with their keys in the keyring: the agent, the owner (also the
market's arbitrator), and two accounts that bet and buy. The agent's account needs a few dollars of
testnet USDC. The plan allows for about 17 test HBAR in all and shows who needs how much; the run of
December 2026 spent 14.4.

First the plan, which sends nothing:

```
STAKEOUT_NETWORK=testnet STAKEOUT_KEYRING_SERVICE=<service> \
STAKEOUT_AGENT_KEY=<agent-entry> STAKEOUT_OWNER_KEY=<owner-entry> \
STAKEOUT_MARKET_BETTOR_KEYS=<bettor-entry-1>,<bettor-entry-2> \
STAKEOUT_CLAUDE_LOGIN=own-login npx tsx scripts/rehearsal.ts --plan
```

Then the same command without `--plan`. It takes about 25 minutes, ten of them waiting for the market
to close.

- Everything it does is written to `data/rehearsal/journal.json`: each step, each round's messages, and
  every transaction with its HashScan link.
- If it stops, run the same command again. Finished steps are skipped.
- A step that sends a transaction from outside the agent (funding, the topics, the market's deployment, a
  bet, a claim, a purchase, one of the owner's messages) is marked before it sends. If the run dies inside
  such a step, the next run names the step and stops. Look at the accounts on HashScan, then add
  `--clear <step>` if nothing landed or `--done <step>` if it did (`--done market=0.0.N` for the market).
  The agent's own rounds need no mark: the agent never repeats a move it has already made.
- It stops by itself before it would spend more than 21 HBAR or make more than 24 model calls.
- When it ends, the agent is out of the pool and under your exit-only order. To run the whole story
  again, move `data/rehearsal` aside first: the next run then makes new topics and a new market.
- The testnet pool is nearly empty and grades D on its real record, so the rehearsal loads a drill: a
  labelled profile and labelled findings. Every message of a drill round says it is a drill. Drills are
  refused on mainnet. A drill profile's `waive` list names the real findings it sets aside (the rehearsal
  waives `depth`, the pool-size floor); any other real blocking finding, such as a paused token or a frozen
  pool account, still makes the venue D for that round.

### A staged run on venues of your own

To watch the agent on test pools you deployed yourself, state one starting grade for all of them and
run the judgement on a staged copy of the live version:

```
STAKEOUT_NETWORK=testnet STAKEOUT_DATA_DIR=<a new folder> npx tsx scripts/staged-run.ts \
  --note "<what this run is, with its date>" hedera:saucerswap-v2:0.0.A hedera:saucerswap-v2:0.0.B
```

It reads no key and sends nothing. It writes `drill.json` (every venue stated at the same grade, word
for word, with the pool-size floor waived) and a judgement store `brains-staged/` whose prompt says the
run is staged and that every finding not marked DRILL is real. It prints the two settings to give the
agent, `STAKEOUT_DRILL_FILE` and `STAKEOUT_BRAINS_DIR`. Use a new data folder and new topics for each
staged run, and list exactly those venues in its first leash. Every message of a staged round says it is
a drill.

## 3. Going live on mainnet

These are your steps. Nothing in the repository runs them for you, and none of them has been run on
mainnet. On testnet the commands of steps 3, 5 and 9 were run as far as their checks (wrong key, wrong
version, topics already made, mainnet without the confirming word), and `owner-order.ts` published a
bypass; the messages they send are the same ones the rehearsal's owner sent. Each signing command needs
`STAKEOUT_CONFIRM_MAINNET=yes` beside `STAKEOUT_NETWORK=mainnet`; without it the command refuses before it
reads any key.

The commands below show the settings each one needs, written out in full. To avoid typing them each
time, put them in a file named `.env` in the top folder (copy `.env.example`); it holds names and
account ids only, never a key. Nothing reads that file by itself: load it into your shell with
`set -a; . ./.env; set +a`, and the example service unit reads it through `EnvironmentFile`.

### Step 1. Make the agent's key

The agent's key must be a new one that holds nothing else. This makes one and puts it straight into the
keyring without showing it:

```
openssl rand -hex 32 | secret-tool store --label="stakeout agent" service <service> key <agent-entry>
```

Then ask for its address:

```
STAKEOUT_KEYRING_SERVICE=<service> npx tsx scripts/owner-address.ts <agent-entry>
```

Cost: nothing. Your own key (the owner's) must be a different key in a different entry. The agent can
never sign its own leash.

### Step 2. Fund it

From your own wallet, send to the address of step 1:

- HBAR for fees. The agent keeps 5 HBAR aside that it never places (`STAKEOUT_FEE_RESERVE_HBAR`). Send
  at least 25 HBAR: one entry into a pool costs about 6 HBAR and one exit about 1.7. A move of several
  transactions starts only when the HBAR held pays for every step at the most the network may ask (a swap
  must find about 3 HBAR in the account before it is sent), and an entry only when leaving every placement
  afterwards stays paid for.
- The USDC it is to place, up to the total of your leash.

Send the HBAR first, then the USDC. An account made by a first transfer should accept tokens without a
separate step. This was not tried on mainnet: if your wallet refuses the USDC, stop and ask before trying
anything else.

The first transfer creates the account (the sender pays about $0.05 for that). Then read its account id:

```
STAKEOUT_NETWORK=mainnet STAKEOUT_KEYRING_SERVICE=<service> npx tsx scripts/whoami.ts <agent-entry>
```

This reads only. Write the id down as `STAKEOUT_AGENT_ACCOUNT`.

### Step 3. Create the topics

The agent writes to three topics: its calls, its books, and the governance topic that you and the
arbitrator also write to.

```
STAKEOUT_NETWORK=mainnet STAKEOUT_CONFIRM_MAINNET=yes STAKEOUT_KEYRING_SERVICE=<service> \
STAKEOUT_AGENT_KEY=<agent-entry> npx tsx scripts/owner-topics.ts
```

Cost: three topic creations, about $0.02 each (about 1.2 HBAR in all), paid by the agent's account. The
ids are saved to `data/log-topics.mainnet.json`. Keep that file.

### Step 4. Deploy the market

The contract the agent opens a question on when it cannot tell. Its three roles are fixed for good when
it is deployed, so look at the dry run first:

```
STAKEOUT_NETWORK=mainnet STAKEOUT_MARKET_ALLOW_MAINNET=yes STAKEOUT_KEYRING_SERVICE=<service> \
STAKEOUT_MARKET_DEPLOYER_KEY=<owner-entry> STAKEOUT_MARKET_AGENT=<agent account id> \
STAKEOUT_MARKET_OWNER=<your account id> STAKEOUT_MARKET_ARBITRATOR=<arbitrator account id> \
npx tsx scripts/market-deploy.ts --dry-run
```

Then the same without `--dry-run`. Cost: about 2.5 HBAR (about $0.13), paid by the account of
`STAKEOUT_MARKET_DEPLOYER_KEY`. Paying gives no role. It prints `STAKEOUT_MARKET_CONTRACT=0.0.N`; put
that line in `.env`.

You can skip this step: leave `market` out of `STAKEOUT_FEATURES`. An unsure round then takes half out
without asking anyone.

### Step 5. Sign the first leash

Write your limits to a file. This is the starting leash of the design record; change the numbers to
your own:

```
{
  "version": 1,
  "network": "mainnet",
  "allowedVenues": ["hedera:saucerswap-v2:0.0.3964804", "hedera:saucerswap-v2:0.0.10418141"],
  "maxTotalUsd": 500,
  "maxUsdByGrade": { "A": 500, "B": 300, "C": 100, "D": 0 },
  "maxMovingUsd": 300,
  "securityFloor": 60,
  "dataBudgetUsdPerDay": 1,
  "paidSources": [],
  "lossStopPct": 6,
  "exitOnly": false
}
```

Try it first, signing nothing (section 1), then sign it:

```
STAKEOUT_NETWORK=mainnet STAKEOUT_CONFIRM_MAINNET=yes STAKEOUT_KEYRING_SERVICE=<service> \
STAKEOUT_OWNER_KEY=<owner-entry> STAKEOUT_OWNER_ACCOUNT=<your account id> \
STAKEOUT_ARBITRATOR_ACCOUNT=<arbitrator account id> STAKEOUT_AGENT_ACCOUNT=<agent account id> \
npx tsx scripts/owner-leash.ts my-leash.json
```

Cost: one log message, under $0.01, paid by your account. Until this is done the agent only watches and
publishes grades; it moves nothing.

`lossStopPct` 6 means: when the whole book (every placement and every moving token it holds, HBAR
included) is worth 6% less than when the leash was last armed, the agent leaves every placement, sells
every moving token for USDC in slices, keeps the fee reserve, and goes exit-only until you re-arm.

**Holding a token.** A token is a placement like a pool, except that it earns no fees: the model may buy
it on its own judgement of its grade, price, record and what it has read. Add its id to `allowedVenues` as
`hedera:token:<token id>`, for example `"hedera:token:0.0.731861"` for SAUCE. It is graded and capped
like a pool, counts as moving money under `maxMovingUsd`, and is bought on the model's RE-ENTER with the
one money its trading pool pairs it with: the HBAR the book already holds (from an earlier exit) or idle
USDC. The agent never swaps USDC into HBAR to buy a token. The trading pool is the deepest SaucerSwap V2
pool that pairs the token with USDC or HBAR; to name one, set `STAKEOUT_TOKEN_POOLS=<token id>=<pool
id>` (several, comma-separated). The loss stop sells a held token too.

### Step 5b. Put the policy's fingerprint on the log

The agent acts only under the policy it was started with. Put the fingerprint (sha256) of `POLICY.md`
on the governance topic once, and again whenever you change the file:

```
STAKEOUT_NETWORK=mainnet STAKEOUT_CONFIRM_MAINNET=yes STAKEOUT_KEYRING_SERVICE=<service> \
STAKEOUT_OWNER_KEY=<owner-entry> STAKEOUT_OWNER_ACCOUNT=<your account id> \
STAKEOUT_ARBITRATOR_ACCOUNT=<arbitrator account id> STAKEOUT_AGENT_ACCOUNT=<agent account id> \
npx tsx scripts/owner-order.ts policy
```

Cost: one log message. While the fingerprint is missing or differs from the agent's file, the agent only
watches: it grades and publishes, says why in its notes, and moves nothing, the loss stop included.

### Step 6. Start

The model runs on your Claude plan. Make a long-lived token once with `claude setup-token` and give it
to the agent's process as `CLAUDE_CODE_OAUTH_TOKEN` (in the service's environment, not in a file in the
repository).

One round first, to see it:

```
STAKEOUT_NETWORK=mainnet STAKEOUT_CONFIRM_MAINNET=yes STAKEOUT_KEYRING_SERVICE=<service> \
STAKEOUT_AGENT_KEY=<agent-entry> STAKEOUT_OWNER_ACCOUNT=<your account id> \
STAKEOUT_ARBITRATOR_ACCOUNT=<arbitrator account id> STAKEOUT_TEAM_WALLETS=<your account ids, or none> \
STAKEOUT_FEATURES=market STAKEOUT_MARKET_CONTRACT=<0.0.N> npx tsx src/run.ts --once
```

`STAKEOUT_TEAM_WALLETS` must be set: it lists the accounts (yours and your team's) whose purchases in the
shop are tests and not revenue. Write `none` if there are none.

Then the same without `--once`: it runs a round every five minutes (`STAKEOUT_ROUND_MS`) until stopped.
To keep it running, use the example unit in `ops/stakeout.service.example`.

What it costs to run:

- A message on the log: under $0.01. A quiet round writes none.
- An entry into a pool: about 6 HBAR (about $0.30): a swap and its allowance, an allowance for the
  position, the position, and the pool's own charge for a new position (about 1 HBAR). An exit: about 1.7
  HBAR (about $0.08). Collecting fees: about 1.5 HBAR. Buying a held token with HBAR: about 0.4 HBAR;
  selling it: about 2.7 HBAR with its allowance.
- A market: about 0.3 HBAR to open and settle, plus the reward the agent puts in, which is never more
  than `STAKEOUT_MAX_REWARD_USD`.
- The model: a quiet round asks nothing. Otherwise one quick check, and a deep review only when the
  quick check asks for one or says RE-ENTER. How often it is asked is in section 5.

On mainnet every extra part is off unless you name it in `STAKEOUT_FEATURES`: `market`, `heir`, `shop`,
`leash-requests`.

### Step 7. Watch

- The public log: the three topics on HashScan (`https://hashscan.io/mainnet/topic/<id>`).
- What is in force, read from the log with no key:

  ```
  STAKEOUT_NETWORK=mainnet STAKEOUT_OWNER_ACCOUNT=<your account id> \
  STAKEOUT_ARBITRATOR_ACCOUNT=<arbitrator account id> STAKEOUT_AGENT_ACCOUNT=<agent account id> \
  npx tsx scripts/log-state.ts
  ```

- That the process is alive: `data/heartbeat.mainnet.json` is rewritten every round, with the time, what
  was said and what moved. If its time is more than two rounds old, the agent is not running.
- What it would do right now, without touching it: the dry run of section 1, with
  `STAKEOUT_AGENT_ACCOUNT` set so that it reads the real account.

### Step 8. Stop

Send the process SIGTERM (`systemctl --user stop stakeout`, or Ctrl-C in a terminal). It finishes the
round's transaction that is in flight, sends nothing new, and exits. Stopping does not take money out: positions stay
where they are.

A restart never repeats a move. The agent rebuilds what it knows from the public log and the chain, and
keeps a list of finished actions in `data/`.

### Step 9. The emergency order

To take everything out and keep it out:

```
STAKEOUT_NETWORK=mainnet STAKEOUT_CONFIRM_MAINNET=yes STAKEOUT_KEYRING_SERVICE=<service> \
STAKEOUT_OWNER_KEY=<owner-entry> STAKEOUT_OWNER_ACCOUNT=<your account id> \
STAKEOUT_ARBITRATOR_ACCOUNT=<arbitrator account id> STAKEOUT_AGENT_ACCOUNT=<agent account id> \
npx tsx scripts/owner-order.ts exit-only "why"
```

Cost: one log message. At its next round the agent publishes LEAVE for every venue it is in, exits, and
enters nothing from then on. The agent must be running for this: the order is carried out by the agent,
not by the command. If the agent is stopped, start it; under exit-only it can only leave.

The same command with `re-arm "why"` in place of `exit-only "why"` lets it enter again. `resolved
"what you found"` ends a hold: when a send was under way as the process stopped and the agent could not
learn its fate from the mirror node (or found money moved with no receipt), it holds every money move,
says so once on the log, and waits for this order. Look at the transactions its incident names first.
`end-market <question id> "why"` ends the challenge period of a market's answer early, on the market
contract and as a labelled bypass on the log; the agent publishes the answer only once both agree. `state` prints
what is in force and signs nothing (it still loads your key; `scripts/log-state.ts` reads the same with
no key). `bypass <proposal id> "why"` lets a waiting proposal of the agent
through before its challenge period ends, and `end-ghost-run <run id> "why"` ends an heir's ghost run
early. `draft-heir "why"` has the agent draft its heir at its next hourly pass, without the day's wait or
the count of scored calls; each order is applied once, and refused with a note, not kept for later, when it
cannot be acted on (no leash, exit-only, a trial under way, an untried draft, or no scored call yet). The
draft only goes on trial.

## 4. Settings

`.env.example` lists every setting with a line on what it does. The ones that matter most:

| Setting | What it does |
| --- | --- |
| `STAKEOUT_NETWORK` | `testnet` unless set to `mainnet`. |
| `STAKEOUT_CONFIRM_MAINNET` | Must be `yes` for anything that signs on mainnet. A dry run does not need it. |
| `STAKEOUT_FEATURES` | Which extra parts are on: `market`, `heir`, `shop`, `leash-requests`. On mainnet only the ones named. |
| `STAKEOUT_FEE_RESERVE_HBAR` | HBAR the agent keeps for fees and never places. Default 5. |
| `STAKEOUT_ROUND_MS` | Time between rounds. Default five minutes. |
| `STAKEOUT_TEAM_WALLETS` | Accounts whose purchases in the shop are booked as tests, not revenue. |
| `STAKEOUT_DRILL_FILE` | A labelled drill for rehearsals. Refused on mainnet. |
| `STAKEOUT_SCREEN_MODEL` | The model of the quick check: `claude-haiku-5-5` (default), `claude-sonnet-5-5`, `claude-opus-5-5` or `claude-fable-5-2`. The deep review always runs on the model of the active version in `brains/`. Every call names the model that answered. |
| `STAKEOUT_TOKEN_POOLS` | `<token id>=<pool id>,...`: the trading pool of a held token, instead of the deepest one found. |
| `STAKEOUT_MIN_MOVE_USD` | The smallest move. An entry with less room than this is not made. Policy value on mainnet. |

One process signs with one key: a lock file in the data folder (`agent.<network>.<account>.lock`) stops a
second one at start. A lock left by a process that died is taken over.

The shorter waits for rehearsals (`STAKEOUT_HOURLY_MS`, `STAKEOUT_MARKET_WINDOW_SEC` and the others in
that block of `.env.example`) are ignored on mainnet: the agent says so in a line at start-up and keeps
the policy's values.

## 5. When the model is asked, and what it costs

The model decides where money goes; code only sizes and sends. Each time it is asked it sees every venue
the leash allows, with its steady grade, four scores, the money placed there, the room the leash leaves,
the idle money, the fees to expect and what a move costs, and answers each venue with one word and
reasons. RE-ENTER is how money goes in, the first entry too. Code refuses an entry under the smallest
move, a third re-centring of one venue within a day, an entry inside the wait after a non-price LEAVE,
and a top-up of an open pool position. With no answer from the model, nothing is entered; the plain rules
can only take money out.

It is asked at once when a finding is unusual or worse, or when something it weighs changed (the leash,
a steady grade, a position opened or closed, room appearing or going, an entry becoming possible or not,
the idle money by steps of the smallest move, a question opened). Otherwise at most once an hour, and
only if a score or a placed amount moved; and every six hours when nothing at all changed.

One quick check, measured with `scripts/brain-try.ts` on 4 December 2026 on the owner's own login:

| Quick-check model | Seconds | Answer on the canned input |
| --- | --- | --- |
| `claude-haiku-5-5` | 6.6 | once STAY, once unsure (half out, a market asked) |
| `claude-opus-5-5` | 3.8 | STAY both times |

The books count a model-cost estimate as a cost, at list price, labelled as an estimate: on the owner's
Claude plan nothing is billed per call.

## 6. What is not covered

- A send whose fate is unknown holds money moves until you look; nothing books money that moved with no
  receipt. After `resolved`, HBAR or tokens such a send left in the account are outside the book until a
  later move books them.
- Exit-only, a missing or different policy fingerprint, and a hold stop the model; while the policy
  differs or a hold stands, neither the loss stop nor an exit-only order is carried out.
- A held token is bought only with money its trading pool takes (HBAR the book holds, or USDC); no swap
  outside the venue prepares an entry.
- A pool position is never topped up: a second position would not be read. To add money the model
  leaves first and re-enters.
- A late-call report whose publish fails is not retried, and a late exit's call that never landed is not
  published again; such an exit counts against a promise after an hour.
- A cut to the total or moving cap does not by itself reduce placements already held; a grade that falls
  does.
- Idle dollar tokens other than USDC count in the book but are not used to pay for entries.
- A costly false alarm is known from the agent's own files; a fresh data folder loses the older ones.
- Moving tokens other than HBAR that sit idle in the account (not as a held-token venue) are not in the
  book's value, so the loss stop does not measure them, though its sale sells them.
- Not run live yet: a Kleros "broke" ruling cutting the leash, the `resolved`, `end-market` and `draft-heir`
  orders, the agent drafting its own heir, and a held token's buy and sale (the testnet rehearsal of it ran,
  but the model kept the money out).
- The heir's record scores STAY and exits only: an entry is left out (the book after it is not kept), and
  pool fees are not counted in it (the price record holds no fee counters).
