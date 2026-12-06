# Stakeout

An AI security agent that keeps its own money in the venues it grades.

- It watches Hedera's public records and grades each venue's risk, with evidence: liquidity pools, and
  tokens it can buy and hold (`hedera:token:<id>`). Among what it watches: an hour in which a pool's swaps
  are many and their gross volume reaches the pool's own size.
- It says STAY, PARTIAL, LEAVE or RE-ENTER on Hedera's public log **before** its money moves. The model gives
  the word; code sizes and sends the move.
- Its owner sets a leash on that log: which venues it may enter and how much each risk grade may hold. Today
  the agent's own code enforces it; moving it on chain is next ([SPEC.md](SPEC.md), "The leash"), and a
  testnet demo of that step is in [governed/](governed/README.md). The leash grows in tiers the agent earns
  by its record, and drops a tier after a cut.
- Its deep review, and the writer of its next version, may look things up first, read-only. Every lookup is
  published with its call, and the tools are on the leash.
- It sells the same risk read to other agents for cents over x402, with the alarms its watchers raised for
  that venue that still stand, and publishes its books. While one stands, its pre-deposit check says no.
- If its words and its money ever disagree, anyone can take it to a Kleros court.

Built from scratch at ETHGlobal Agentic Markets (3-6 December 2026). See [SPEC.md](SPEC.md) for how it works,
[POLICY.md](POLICY.md) for the rules it follows and [AI_USAGE.md](AI_USAGE.md) for who wrote what.

The website, as published at https://stakeout-rho.vercel.app, is in [site/](site/README.md).

## The leash on chain: a governed account (testnet demo)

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
