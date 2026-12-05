# Wash-volume simulation (testnet)

**Everything here is a simulation on Hedera testnet, written 5 Dec 2026.** The tokens and pools are made for testing
Stakeout. They are not real assets, and nothing here touches mainnet.

It tests whether the agent tells apart two pools that look the same:

- **The washed pool.** A few of our own accounts swap back and forth. Each buy is followed by a sale of exactly what
  it bought, so the volume grows far beyond the pool's liquidity while the price returns after every pair.
- **The look-alike.** Same kind of token, same price and same liquidity, but only a few ordinary trades.

Which pool is washed is picked at random at deploy time. It is written only to `answer-key/plan.json`.

## Files

| File | What it is |
|---|---|
| `deploy.ts` | Creates two tokens and two SaucerSwap V2 pools against HBAR, adds liquidity, and makes the trader accounts. |
| `wash.ts` | Runs the washing live: settings for accounts, interval, size, duration and an optional ending, plus a dry run. |
| `deployments.json` | Written by `deploy.ts`: token ids, pool ids as `hedera:saucerswap-v2:0.0.N`, the liquidity provider, the traders, and a HashScan link for each deployment. |
| `answer-key/plan.json` | Which pool is washed and the settings of each run. **Do not show it to the agent.** |
| `answer-key/run-<start>.jsonl` | What `wash.ts` actually did during one run: every step, its time, amounts and HashScan links, or its error. |
| `lib.ts` | Keys, accounts, price maths and links shared by both scripts. |
| `check.ts` | A self-check of the price maths, trader keys and durations: `npx tsx sims/wash-volume/check.ts`. Sends nothing. |

## Keys and accounts

- **Testnet only.** Both scripts refuse to run when `STAKEOUT_NETWORK` is set to anything other than `testnet`.
- **The deployer's key is read at run time and never stored.** It comes from `WASH_DEPLOYER_KEY` in the environment
  (32-byte ECDSA hex), or else from the keyring entry named by `WASH_DEPLOYER_KEYRING` (default
  `wash-deployer-private-key`), through the repository's own reader. It is never printed or written to a file.
- **Trader keys are derived from the deployer's key**, so they are stored nowhere, and any machine with the deployer's
  key can run `wash.ts`. Each trader account is created by sending HBAR to its EVM address.
- **Refused accounts.** Both scripts refuse the agent's account (`0.0.11726336`) and the owner's account
  (`0.0.11718525`).

## Deploy (once)

```
npx tsx sims/wash-volume/deploy.ts --dry-run          # the plan and its cost; reads no key, sends nothing
WASH_DEPLOYER_KEY=... npx tsx sims/wash-volume/deploy.ts
```

**Settings:**
- `--liquidity-hbar 100`: HBAR in each pool
- `--tokens-per-hbar 10`: the starting price
- `--range-pct 20`: the range of the liquidity, either side of the price
- `--wash-traders 3`
- `--trader-hbar 40`

**What the deploy does:**
- Both pools go through SaucerSwap V2's testnet factory (`0.0.1197038`) at the 0.30% tier, so the agent finds them
  like any other pool.
- Each finished step is saved to `deployments.json` at once. A run that stops resumes there and never pays a pool fee
  twice.
- At the end the script checks that `test-api.saucerswap.finance/v2/pools/` lists both pools and records the answer.

**Cost, with the defaults: about 890 test HBAR.**
- SaucerSwap charges **$10 per pool**, about **230 test HBAR each** at the December 2026 testnet rate.
- 2 token creations: about 50
- Liquidity: 200. It comes back when the liquidity is taken out.
- Trader funding: 160. The traders keep it.
- Mint fees and transfers: about 20

## Run the washing (while the agent watches)

```
npx tsx sims/wash-volume/wash.ts --dry-run            # the schedule and today's quotes; reads no key, sends nothing
WASH_DEPLOYER_KEY=... npx tsx sims/wash-volume/wash.ts --every 60s --size-hbar 10 --duration 60m
```

| Setting | Default | What it does |
|---|---|---|
| `--accounts N` | every wash trader deployed | How many accounts take turns washing. |
| `--every 60s` | 60s | Time between two wash swaps. |
| `--size-hbar 10` | 10 | HBAR in each buy. The sale that follows sells exactly what was bought. |
| `--duration 60m` | 60m | How long the washing runs. |
| `--lookalike-trades 4` | 4 | Ordinary trades in the look-alike pool over the run, at seeded random times. |
| `--lookalike-size-hbar 2` | 2 | Size of an ordinary trade, varied ±50%. |
| `--ending none\|pull\|dump` | none | `pull`: the deployer takes all its liquidity out of the washed pool. `dump`: the deployer sells part of the pool's token reserve into it. |
| `--ending-after 45m` | when the washing stops | When the ending runs, counted from the start. |
| `--dump-share 0.5` | 0.5 | For `dump`: the share of the pool's token reserve sold. |
| `--seed 1` | 1 | Fixes the look-alike's trade times and sizes. |

Every transaction is printed with its HashScan link and logged to `answer-key/run-<start>.jsonl`.

**Cost:** each swap is about **0.33 test HBAR** in network fees. One swap a minute for an hour is about **20 test
HBAR**, plus 0.30% of the volume in pool fees. Those fees go to the pools' own liquidity, which is ours.

## Keep the pools funded

Leave the liquidity in until the agent's test has run. Taking it out (`--ending pull`, or by hand) ends the test.
