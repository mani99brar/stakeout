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
a drill, and the shop's paid read and check of a staged venue carry the run's note in `drill` (the check
also says among its reasons that the grade is stated, not earned).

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
every moving token for USDC in slices, keeps the fee reserve, and its leash drops one tier
([POLICY.md](../POLICY.md), section 5). This starting leash is tier 1, the lowest, so here it goes
exit-only until you re-arm.

**Holding a token.** A token is a placement like a pool, except that it earns no fees: the model may buy
it on its own judgement of its grade, price, record and what it has read. Add its id to `allowedVenues` as
`hedera:token:<token id>`, for example `"hedera:token:0.0.731861"` for SAUCE. It is graded and capped
like a pool, counts as moving money under `maxMovingUsd`, and is bought on the model's RE-ENTER with the
one money its trading pool pairs it with: the HBAR the book already holds (from an earlier exit) or idle
USDC. The agent never swaps USDC into HBAR to buy a token. The trading pool is the deepest SaucerSwap V2
pool that pairs the token with USDC or HBAR; to name one, set `STAKEOUT_TOKEN_POOLS=<token id>=<pool
id>` (several, comma-separated). The loss stop sells a held token too.

### Step 5b. Put the policy's fingerprint on the log

The agent enters only under the policy it was started with. Put the fingerprint (sha256) of `POLICY.md`
on the governance topic once, and again whenever you change the file:

```
STAKEOUT_NETWORK=mainnet STAKEOUT_CONFIRM_MAINNET=yes STAKEOUT_KEYRING_SERVICE=<service> \
STAKEOUT_OWNER_KEY=<owner-entry> STAKEOUT_OWNER_ACCOUNT=<your account id> \
STAKEOUT_ARBITRATOR_ACCOUNT=<arbitrator account id> STAKEOUT_AGENT_ACCOUNT=<agent account id> \
npx tsx scripts/owner-order.ts policy
```

Cost: one log message. While the fingerprint is missing or differs from the agent's file, the agent enters
nothing and says why in its notes; exits still run ([POLICY.md](../POLICY.md), at the top). Every edit to
`POLICY.md` changes its fingerprint. After an edit, restart the agent on the new file first, then run this
straight after, from the same checkout the agent runs and with the same `STAKEOUT_POLICY_FILE`. Never the
other way round: an agent still on the old text would see a fingerprint that differs from its own and enter
nothing until it restarts. Never from another checkout either: if the file there differs by one byte
(another commit, other line endings), its fingerprint does not match the agent's and entries stay shut.

### Step 6. Start

The model runs on your Claude plan. `STAKEOUT_CLAUDE_LOGIN` says how the agent's process logs in:

- `token`, the default: make a long-lived token once with `claude setup-token` and give it to the agent's
  process as `CLAUDE_CODE_OAUTH_TOKEN` (in the service's environment, not in a file in the repository). With
  `token` and no token, the model does not answer: the agent runs on the plain rules alone and enters
  nothing.
- `own-login`: the agent uses the Claude login of the account its process runs as.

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
- Adding to an open pool position: about 2.7 HBAR (about $0.13) where no swap is needed, measured once on
  testnet: an allowance (about 1 HBAR), the call (about 0.7 HBAR) and the pool's own charge, the same as for
  a new position (about 1 HBAR). With the swap that balances it first, about 5.2 HBAR, measured once on
  testnet: the swap and its allowance (about 2.6 HBAR) and then the same three. No addition has been made
  on mainnet, where the call for a new position used about twice the gas it used on testnet, so the call
  may cost more there.
- A market: about 0.3 HBAR to open and settle, plus the reward the agent puts in, which is never more
  than 0.4% of the total of the leash in force, rounded down to the cent ($2 under a $500 leash), and
  never more than `STAKEOUT_MAX_REWARD_USD` when that is set (0 there opens no market).
- The model: a quiet round asks nothing. Otherwise one quick check, and a deep review only when the
  quick check asks for one or says RE-ENTER. The deep review may first try with lookups, inside its own
  time limit. How often it is asked is in section 5.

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
- A line `position NFT <serial> is left alone` in the agent's output: someone else sent a pool position
  into the agent's account. The agent does not count it, value it or exit it. It is yours to look at.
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
learn its fate from the mirror node (or found money moved with no receipt), it holds entries and sales,
says so on the log, and waits for this order; positions are still left meanwhile ([POLICY.md](../POLICY.md),
section 5). Look at the transactions its incident names first. An exit or a collect the agent sent itself
that the mirror node shows went through is booked from the mirror node's record of that transaction,
marked as taken from the chain with no receipt and with its transaction id: check that book line against
the transaction on HashScan. Nothing else that moved with no receipt is booked, nor anything whose
record could not be read or whose transaction failed. `resolved` covers only what that incident
reported: if an exit sent under the hold also went through with no receipt, a second incident names it
and needs its own `resolved`.

An addition to an open pool position is an entry like any other: if it lands with its reply lost, the
agent holds as above and its incident names the send. Read the position on the chain before you send
`resolved`: on HashScan, whether that transaction went through, and that the account still holds the same
position NFT and no new one.

`end-market <question id> "why"` ends the challenge period of a market's answer early, on the market
contract and as a labelled bypass on the log; the agent publishes the answer only once both agree. `state` prints
what is in force and signs nothing (it still loads your key; `scripts/log-state.ts` reads the same with
no key). `bypass <proposal id> "why"` lets a waiting proposal of the agent
through before its challenge period ends, and `end-ghost-run <run id> "why"` ends an heir's ghost run
early. `draft-heir "direction"` has the agent draft its heir at its next hourly pass, without the day's
wait or the count of scored calls. The note is your direction for that draft ([POLICY.md](../POLICY.md),
section 6): the writer is shown its first 1000 characters, and a blank note gives no direction. Of several
pending orders the latest is used, and the draft's message says how many were folded into it. Each order is
applied once, and refused with a note, not kept for later, when it cannot be acted on (no leash, exit-only,
a trial under way, an untried draft, or no scored call yet). The note quotes your direction and says it was
not tried, so send the order again; it is in the agent's own notes, not on the public log. The draft only
goes on trial.

### Tiers and tools

The leash grows by tiers ([POLICY.md](../POLICY.md), section 5). With `leash-requests` in
`STAKEOUT_FEATURES`, the agent asks for the next tier by itself when its record of the last 6 hours has
earned it. You see a leash request on the log whose reason states the three figures. Challenge it inside
the challenge period if a figure is wrong; otherwise it comes into force by itself. If the agent never
asks, read its notes: each hour it says which test failed (`no request for tier N this hour: ...`). A note
about a network fee not in the books means the mirror node has not returned that fee yet.

After a loss stop, a ruling against the agent, a costly false alarm or a broken promise, the leash drops
one tier with no step from you. You re-arm only after your own exit-only order, or after a loss stop or a
ruling against the agent on the lowest tier. Every tier gives grade C 20% of its total, tier 1 included, so
on mainnet a drop to tier 1 lowers the caps to those of the starting leash, with $100 of the $500 for grade C.

On a test network the ladder's dollars are multiplied by `STAKEOUT_TIER_SCALE` (default 0.01, so tier 1 is
$5). Set it so the leash you signed stands on a tier: a leash under tier 1, such as a $3 leash at the
default scale, asks for tier 1 and has no tier to drop to.

The lookup tools are on the leash too ([POLICY.md](../POLICY.md), section 4). A leash file with no `tools`
keeps the lists in force; `owner-leash.ts` prints a `tools:` line before it signs, so read it. To cut
tools, sign a file that names both lists (`review` and `writer`); to cut down to the fixed set after a
grant, name the fixed lists. You cannot add a tool with a leash message: a tool you cut comes back only
through the agent's request.

### Updating the code

- Every edit to `POLICY.md` changes its fingerprint. After the agent restarts on the new file, post it
  again (step 5b); until then it enters nothing.
- Before the first run with lookups on, update every build that reads the agent's topics, a staged
  service included. An older build skips calls that carry `lookups` or `lookupsDropped`.
- The update is one-way. Do not roll the code back after the first call with lookups without checking the
  record the old build rebuilds, nor while a version whose `meta.json` holds `tools` is in the store or a
  leash with `tools` is in force: old code cannot read the first and ignores the second.
- After a CLI update, run `npx vitest run test/brain/lookups.test.ts` and one deep review with a lookup
  (`npx tsx scripts/brain-try.ts --review --with-doubt`). If the CLI's own list of documentation hosts grew,
  add the hosts to `CLI_OWN_HOSTS` in `src/brain/lookups.ts`. The list was read from claude 2.1.337.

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
| `STAKEOUT_CLAUDE_LOGIN` | `token` (the default) or `own-login`: how the model logs in (step 6). |
| `STAKEOUT_LOOKUPS` | Who may look things up: `both` (the default when blank), `review`, `writer` or `none`. It only switches a role's tools off; the leash says which tools. The quick check never looks anything up. |
| `STAKEOUT_LOOKUP_TIMEOUT_MS` | The most time a deep review spends on its try with lookups. Default a third of `STAKEOUT_REVIEW_TIMEOUT_MS`, never more than half. |
| `STAKEOUT_TIER_WINDOW_HOURS` | The window the record is judged over. Default 6; on mainnet only a longer one is used. |
| `STAKEOUT_TIER_SCALE` | Test networks only: what the tier ladder's dollars are multiplied by, from 0.0001 to 1. Default 0.01. |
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
move, more than two entries into one venue within a day, not counting its first ever (an addition to an
open pool position is an entry), an entry inside the wait after money left for a reason other than price
(all of it or part, by a LEAVE or a PARTIAL; the wait also runs where a PARTIAL's exit was sent or tried
and the agent's record does not show that nothing left), and an addition to a pool position that is out of
its range or within the allowed price move (0.5%) of its edge. Where the agent's own pool position is open
and in its range, a RE-ENTER adds the room the leash leaves to that same position, in its range, and never
more than the room the model was shown when it was asked; it never opens a second position. With no answer
from the model, nothing is entered; the plain rules can only take money
out. With nothing placed and nothing allowed in (a policy fingerprint that is missing or differs, or a
send in doubt), the model is not asked.

To see what the model looked up: the SAY line of a call ends with `[looked up: ...]` or `[looked up, in a
try that was dropped: ...]`. The answers file has the full list, and `lookupProblem` says why a try was
dropped.

It is asked at once when a finding is unusual or worse, or when something it weighs changed (the leash,
a steady grade, a position opened or closed, room appearing or going, an entry becoming possible or not,
the idle money by steps of the smallest move, a question opened). Otherwise at most once an hour, and
only if a score or a placed amount moved; and every six hours when nothing at all changed.

A LEAVE or a PARTIAL of the model's that did not go through (refused at the venue or by the network, a
call that could not be published, fees the account could not pay) is asked for again the next round, at
most six times for one venue. Each of those is one more model call and one more call on the log. A STAY in
between does not start the count again; an exit that goes through, or the position reading closed, does.
After six, the usual times above apply.

One quick check, measured with `scripts/brain-try.ts` on 4 December 2026 on the owner's own login:

| Quick-check model | Seconds | Answer on the canned input |
| --- | --- | --- |
| `claude-haiku-5-5` | 6.6 | once STAY, once unsure (half out, a market asked) |
| `claude-opus-5-5` | 3.8 | STAY both times |

The books count a model-cost estimate as a cost, at list price, labelled as an estimate: on the owner's
Claude plan nothing is billed per call.

## 6. What is not covered

- A send whose fate is unknown holds entries and sales until its fate is known or you mark it `resolved`;
  positions are still left. An exit or a collect the agent sent itself that the mirror node shows went
  through with no receipt is booked from the mirror node's record of that transaction, once, marked as
  taken from the chain with no receipt. Nothing is booked for a transaction it did not send, from a balance
  difference alone, or when the record cannot be read or the transaction failed. In those cases what moved
  stays outside the book until a later move books it, the book reads lower than it is, and the loss stop can
  fire with no real loss (a drop of one tier, or exit-only on the lowest tier). Two cases of an exit of its
  own are also still open: one that lands unseen while an earlier hold stands is booked only after you mark
  that hold `resolved`, and a round in which the mirror node does not list the transaction yet reads the book
  low; in both the loss stop can fire first. Other sends that land with no receipt are not booked at all: an
  entry's swap leaves the book reading low, and an enter, a token buy or a sale slice leaves it reading high,
  which can hide a real loss, until a later move.
- Exit-only stops the model. With nothing placed, a missing or different policy fingerprint or a hold means
  the model is not asked. With money placed it is still asked, and every word but RE-ENTER acts. The loss
  stop and an exit-only order are carried out in both cases; under a hold the loss stop's sale waits for
  `resolved`.
- Only a pool position the agent brought into its account itself counts as its own: the newest transfer of
  the position's NFT into the account must have been paid for by the account. A position anyone else sends
  in is left alone and said in the agent's output. While the mirror node cannot give a position NFT's
  history, or lists more than 2,000 position NFTs for the account, that pool reads as unreadable: in such a
  round nothing is entered anywhere, the loss stop is not measured, and a position in that pool cannot be
  left by the agent. Someone who pays for more than 2,000 positions sent into the account can hold the pool
  in that state; taking the money out is then your own step with the agent's key.
- A pool exit is planned from the pool's price read again at that moment, so that a price that moved while
  the model was thinking does not get the exit refused. If the price cannot be read again, the round's read
  is used, and the venue may refuse the exit; it is tried again the next round.
- An entry into the stable pool is valued from the pool's own record of its tokens' decimals. That path has
  not run on any network. An entry can still be refused after its swap when a cap binds to the cent, and the
  swapped token then stays in the account as idle money.
- The price series (`data/series.<network>.jsonl`) only keeps score. A line of it that cannot be read is
  dropped and the file written again; a failure to keep it does not stop a round.
- A held token is bought only with money its trading pool takes (HBAR the book holds, or USDC); no swap
  outside the venue prepares an entry.
- A RE-ENTER where the agent's own pool position is open and in its range adds to that same position, in
  its range; a second position is never opened. No addition is made while the price is out of the range or
  within the allowed price move of its edge, and to move the range the model leaves first and enters
  again. When the price gets that close to an edge or past it, or the position changes, between the swap
  and the addition, the addition is not sent and the swapped tokens wait in the account as idle money.
  Before the swap, code works out what the addition would place after it and sends nothing when that is
  under the smallest move; a price moved by others, a change in the venue's fee or a leash changed while
  the swap lands can still leave a swap with no addition. After a PARTIAL whose exit failed or whose
  outcome is not known, the wait before the next entry runs although nothing may have left.
- A late-call report whose publish fails is not retried, and a late exit's call that never landed is not
  published again; such an exit counts against a promise after an hour.
- Loss stops above the lowest tier compound with no step from you: each stop drops one tier, and once its
  sale is done the agent may enter again under the lower one. From tier 4 that is four stops before you are
  needed (with a 6% stop, about 22% of the book).
- What a tier opens beyond its money caps is not built yet ([POLICY.md](../POLICY.md), section 5).
- A lookup that hangs holds the deep review's answer for up to a third of its limit. A poisoned page can
  still argue for STAY where LEAVE was right, or for an entry; only the prompt, the plain rules, the
  watchers and the checks code makes before every entry stand against it.
- The shop's read and check carry an alarm only once the round that reported it has ended (the model's
  answer included), and a round that fails leaves the shop as it was. An alarm stands for the active
  judgement's `reenterAfterHours` from that round; a judgement store with 0 there (as `scripts/rehearsal.ts`
  makes) lets none stand. A shop run apart from the agent (`scripts/shop-serve.ts`) has no watchers: its
  answers carry no `alarms` and its check says it could not look.
- Idle dollar tokens other than USDC count in the book but are not used to pay for entries.
- A costly false alarm is known from the agent's own files; a fresh data folder loses the older ones.
- Moving tokens other than HBAR that sit idle in the account (not as a held-token venue) are not in the
  book's value, so the loss stop does not measure them, though its sale sells them.
- Not run live yet: a Kleros "broke" ruling cutting the leash, the `resolved`, `end-market` and `draft-heir`
  orders, the agent drafting its own heir, and a held token's buy and sale (the testnet rehearsal of it ran,
  but the model kept the money out). Nor: a hold with exits running under it, an exit ahead of a slow log
  whose receipt is lost, the booking from the chain of an exit or a collect whose receipt is lost, a
  `draft-heir` order with a direction and a real model following one, a tier request and a drop of one
  tier, a leash with `tools`, a draft's own host in a ghost run, and an addition to an open pool position
  on a model's own word. The steps of an addition ran once on testnet (7 December 2026,
  `scripts/rehearsal-top-up.ts --staged-word`): a swap, the read after it and the addition into the same
  position, under a RE-ENTER the rehearsal scripted and labelled as such, after the model, asked twice for
  that addition, said STAY both times. No addition has been made on mainnet.
- The heir's record scores STAY and exits only: an entry is left out (the book after it is not kept), and
  pool fees are not counted in it (the price record holds no fee counters).
