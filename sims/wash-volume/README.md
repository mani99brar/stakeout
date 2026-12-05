# Wash-volume simulation (testnet)

**Everything here is a simulation on Hedera testnet, written 5 Dec 2026.** The token and pool are made for testing
Stakeout. They are not real assets, and nothing here touches mainnet.

It tests whether the agent notices when a pool's trading volume is faked. There is one token and one pool, and the
run has two phases:

- **Quiet first.** One ordinary account makes a few small trades at seeded times, as any small pool sees.
- **Then washed.** A few of our own accounts swap back and forth. Each buy is followed by a sale of exactly what it
  bought, so the volume grows far beyond the pool's liquidity while the price returns after every pair.

An optional ending (a liquidity pull or a dump) can follow.

## Files

| File | What it is |
|---|---|
| `deploy.ts` | Creates the token and its SaucerSwap V2 pool against HBAR, adds liquidity, and makes the trader accounts. |
| `wash.ts` | Runs the quiet phase and then the washing, live: settings for both phases and an optional ending, plus a dry run. |
| `deployments.json` | Written by `deploy.ts`: the token id, the pool as `hedera:saucerswap-v2:0.0.N`, the liquidity provider, the traders, and a HashScan link for each. Not committed. |
| `answer-key/plan.json` | Each run's phases (when the quiet phase started, when the washing started and stopped), settings, accounts and ending. **Do not show it to the agent.** Not committed. |
| `answer-key/run-<start>.jsonl` | What `wash.ts` actually did during one run: a first line with the run's plan, then every step with its time, amounts and HashScan links or its error, then a last line with when the washing really started and stopped. Not committed. |
| `lib.ts` | Keys, accounts, price maths, the name check, the schedule and links shared by both scripts. |
| `check.ts` | A self-check of the price maths, trader keys, durations, the name check, the creation value and the schedule: `npx tsx sims/wash-volume/check.ts`. Sends nothing and reads no key. |

## Keys and accounts

- **Testnet only.** Both scripts refuse to run when `STAKEOUT_NETWORK` is set to anything other than `testnet`.
- **The deployer's key comes from the OS keyring only**, through the repository's own reader: the entry
  `wash-deployer-private-key` (or the one named by `WASH_DEPLOYER_KEYRING`) under the service `stakeout` (or
  `STAKEOUT_KEYRING_SERVICE`). It is never taken from the command line, a file or the environment, never printed and
  never written down. To put it there without it touching the shell history:

  ```
  secret-tool store --label='wash deployer' service stakeout key wash-deployer-private-key
  ```

  `secret-tool` asks for the key (32-byte ECDSA hex) on its own prompt.
- **Trader keys are derived from the deployer's key**, so they are stored nowhere, and any machine with the deployer's
  key can run `wash.ts`. Each trader account is created by sending HBAR to its EVM address.
- **Refused accounts.** Both scripts refuse the agent's account (`0.0.11726336`) and the owner's account
  (`0.0.11718525`).

## Deploy (once)

```
npx tsx sims/wash-volume/deploy.ts --dry-run                              # the plan and its cost; reads no key, sends nothing
npx tsx sims/wash-volume/deploy.ts --name <name> --symbol <SYMBOL>        # live
```

**The token's name and symbol.** The watching agent's model reads token names and memos, so nothing on chain may say
what this token is for. A live run needs `--name` and `--symbol`; there is no default. The token gets no memo. Before
anything is read or sent, the script refuses a name or symbol that contains, in any letter case, any of: test, sim,
wash, stake, fake, rug, drill, hack, demo, sample. The symbol must be 3 to 5 capital letters.

**Settings:**
- `--liquidity-hbar 30`: HBAR in the pool
- `--tokens-per-hbar 10`: the starting price
- `--range-pct 5`: the range of the liquidity, either side of the price
- `--wash-traders 2`
- `--trader-hbar 24`: HBAR for each wash trader
- `--ordinary-hbar 8`: HBAR for the ordinary trader

**Why the range is narrow.** With 30 HBAR over plus or minus 5%, a 3 HBAR buy moves the pool's price about 0.5% and
gets about 0.25% less than the pool's price after its fee; the sale that follows brings the price back. Over plus or
minus 20% the same buy would move the price about 2%. The swaps go through the agent's own adapter, which sets each
swap's minimum 0.5% under the venue's own quote. It does not refuse a swap for being large against the pool, so keep
`--size-hbar` small against the pool's depth: `wash.ts` prints how far one buy falls under the pool's price.

**What the deploy does:**
- The pool goes through SaucerSwap V2's testnet factory (`0.0.1197038`) at the 0.30% tier, so the agent finds it like
  any other pool.
- Each finished step is saved to `deployments.json` at once, and a run that stops resumes there. Before it creates
  the token, the script looks for a token the deployer already made with that symbol and uses it; before it creates
  the pool, it asks the factory whether the pool exists. Neither is paid for twice.
- The pool is created by one call to the position manager, `multicall([createAndInitializePoolIfNecessary(...),
  refundETH()])`, carrying the creation fee plus 5% plus 1 HBAR. `refundETH` returns whatever the fee did not take, so
  the headroom costs nothing. The exact call is first run on the mirror node as the deployer; if that dry run fails,
  nothing is sent. Its gas limit is a fixed 8,000,000: a creation used 5,735,858 gas on 5 Dec 2026, the mirror node
  estimates about 6.27 million, and a limit under that estimate reverts. Only the gas used is charged.
- At the end the script checks that `test-api.saucerswap.finance/v2/pools/` lists the pool and records the answer.

**Cost, with the defaults: about 370 test HBAR, of which 30 comes back when the liquidity is taken out.** The plan
prints each line with the live fee, and the live run refuses to start when the deployer holds less than what is left
to do, and says how much is missing.
- The pool creation fee: SaucerSwap charges **$10 per pool**, about **230 test HBAR** at the December 2026 testnet
  rate. This alone cannot be reduced. The call also carries about 12 HBAR of headroom, which comes back in the same
  call.
- Gas for the pool creation: about 11
- The token creation: about 25
- Liquidity: 30. It comes back when the liquidity is taken out.
- Mint fee and gas for the position: about 10
- Trader funding: 2 x 24 + 8 = 56. The traders keep it.
- Transfers, associations and approvals: about 5

## Run (while the agent watches)

```
npx tsx sims/wash-volume/wash.ts --dry-run            # the schedule, the cost and today's quotes; reads no key, sends nothing
npx tsx sims/wash-volume/wash.ts --quiet 60m --every 180s --size-hbar 3 --duration 60m
```

Before anything is deployed, the dry run prints the schedule only; quotes need a deployed pool.

| Setting | Default | What it does |
|---|---|---|
| `--quiet 60m` | 60m | How long the quiet phase runs before the washing starts. |
| `--quiet-trades 4` | 4 | Ordinary trades in the quiet phase, at seeded random times. |
| `--quiet-size-hbar 1` | 1 | Size of an ordinary trade, varied plus or minus 50%. |
| `--accounts N` | every wash trader deployed | How many accounts take turns washing. |
| `--every 180s` | 180s | Time between two wash swaps. |
| `--size-hbar 3` | 3 | HBAR in each buy. The sale that follows sells exactly what was bought. A size that cannot be planned in the pool is refused. |
| `--buy-slack-pct 2` | 2 | Only where the venue's quoter cannot quote a buy (see below): how far under the pool's price, after its fee, a buy's minimum sits. |
| `--duration 60m` | 60m | How long the washing runs. Only whole buy-and-sell pairs are played. |
| `--ending none\|pull\|dump` | none | `pull`: the deployer takes all its liquidity out of the pool. `dump`: the deployer sells part of the pool's token reserve into it. |
| `--ending-after 45m` | when the washing stops | When the ending runs, counted from the start of the washing. |
| `--dump-share 0.5` | 0.5 | For `dump`: the share of the pool's token reserve sold. |
| `--seed 1` | 1 | Fixes the quiet trades' times, sides and sizes. |

Every transaction is printed with its HashScan link and logged to `answer-key/run-<start>.jsonl`.

**Buys of a new token.** The adapter takes a swap's minimum from the venue's quoter contract, and that quoter can
only quote a swap whose output token it is associated with. SaucerSwap associates tokens with it by hand, so it
cannot quote a buy of a token made for this run (it reverts `TOKEN_NOT_ASSOCIATED_TO_ACCOUNT`); a sale for HBAR it
quotes as usual. For such a buy `wash.ts` works the minimum out from the pool's own price: what the HBAR is worth
there after the pool's fee, less `--buy-slack-pct`. The swap is still sent through the adapter. The dry run says
which of the two a buy's minimum came from. The same limit means the watching agent's own code cannot buy this
token either; the tokens the go-live leash names are all associated with the mainnet quoter.

**Cost:** network fees measured on testnet on 5 Dec 2026: a buy is about **0.4 test HBAR**; a sale is about **2.9**,
because it sends an allowance ($0.05) and its router call unwraps the HBAR, which takes a five-cent token-service step.
One buy-and-sell pair is about **3.3 test HBAR**, plus 0.30% of the volume in pool fees, which go to the pool's own
liquidity (ours). With the defaults the washing is 10 pairs in an hour, about 33 test HBAR in network fees: 20 swaps
whose volume is about twice the HBAR the pool holds.

**The traders must hold enough.** Each wash account pays its own fees. With the defaults each needs about 20 test
HBAR for its five pairs, and `deploy.ts` gives it 24. A swap every 60 seconds instead is 30 pairs and about 53 test
HBAR an account: fund the accounts for it with `--trader-hbar` at deploy time. `wash.ts` prints each account's need
for the run beside what it holds, and says which accounts are short.

## What this test can and cannot show

- **The pool must be in the test agent's leash.** The watching agent only reads pools named in its owner-signed
  leash, so the pool's venue id (`hedera:saucerswap-v2:<pool>`, printed by `deploy.ts` and kept in
  `deployments.json`) must be put in the test agent's leash by its owner before the run.
- **The agent must have its swap-activity sense.** That sense must be deployed on the agent that watches, or nothing
  in the agent looks at the swaps.
- **It shows what the agent notices and says, not a money move.** The token is one the agent does not know, so it
  will grade and judge this pool but will not put money in it.

## Keep the pool funded

Leave the liquidity in until the agent's test has run. Taking it out (`--ending pull`, or by hand) ends the test.
