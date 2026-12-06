# Stakeout

An AI security agent that keeps its own money in the venues it grades.

- It watches Hedera's public records and grades each venue's risk, with evidence: liquidity pools, and
  tokens it can buy and hold (`hedera:token:<id>`). Among what it watches: an hour in which a pool's swaps
  are many and their gross volume reaches the pool's own size.
- It says STAY, PARTIAL, LEAVE or RE-ENTER on Hedera's public log **before** its money moves. The model gives
  the word; code sizes and sends the move.
- Its owner sets a leash on that log: which venues it may enter and how much each risk grade may hold. Today
  the agent's own code enforces it; moving it on chain is next ([SPEC.md](SPEC.md), "The leash"). The leash
  grows in tiers the agent earns by its record, and drops a tier after a cut.
- Its deep review, and the writer of its next version, may look things up first, read-only. Every lookup is
  published with its call, and the tools are on the leash.
- It sells the same risk read to other agents for cents over x402, with the alarms its watchers raised for
  that venue that still stand, and publishes its books. While one stands, its pre-deposit check says no.
- If its words and its money ever disagree, anyone can take it to a Kleros court.

Built from scratch at ETHGlobal Agentic Markets (3-6 December 2026). See [SPEC.md](SPEC.md) for how it works,
[POLICY.md](POLICY.md) for the rules it follows and [AI_USAGE.md](AI_USAGE.md) for who wrote what.

The website, as published at https://stakeout-rho.vercel.app, is in [site/](site/README.md).

## Running it

[docs/runbook.md](docs/runbook.md) covers a dry run with no key, the testnet rehearsal and going live, when
the model is asked (section 5) and what is not covered (section 6). [docs/court-case.md](docs/court-case.md)
takes a leash request to court.

The owner's orders, each a labelled message on the public log (`npx tsx scripts/owner-order.ts ...`):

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

Two settings of note (the rest are in the runbook, section 4): `STAKEOUT_SCREEN_MODEL` picks the model of
the quick check (default `claude-haiku-5-5`; the deep review runs on the active version's model), and
`STAKEOUT_TOKEN_POOLS` (`<token id>=<pool id>,...`) names the pool a held token is traded through instead of
the deepest one.

Status: rehearsed on testnet. Nothing has been signed on mainnet.
