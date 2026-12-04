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
agent holds $500 of USDC. To try your own numbers, write them to a file and pass it:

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
  refused on mainnet.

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
  at least 25 HBAR: one entry costs about 3.5 HBAR and one exit about 1.6.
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
  "lossStopPct": 15,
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
- An entry into a pool: about 3.5 HBAR (about $0.18): a swap, an allowance, the position and the pool's
  own fee for a new position. An exit: about 1.6 HBAR (about $0.08). Collecting fees: about 1.5 HBAR.
- A market: about 0.3 HBAR to open and settle, plus the reward the agent puts in, which is never more
  than `STAKEOUT_MAX_REWARD_USD`.
- The model: a quiet round asks nothing. Otherwise one quick check, and a deep review only when the
  quick check asks for one. At least one check an hour.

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

The same command with `re-arm "why"` in place of `exit-only "why"` lets it enter again. `state` prints
what is in force and signs nothing (it still loads your key; `scripts/log-state.ts` reads the same with
no key). `bypass <proposal id> "why"` lets a waiting proposal of the agent
through before its challenge period ends, and `end-ghost-run <run id> "why"` ends an heir's ghost run
early.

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

The shorter waits for rehearsals (`STAKEOUT_HOURLY_MS`, `STAKEOUT_MARKET_WINDOW_SEC` and the others in
that block of `.env.example`) are ignored on mainnet: the agent says so in a line at start-up and keeps
the policy's values.
