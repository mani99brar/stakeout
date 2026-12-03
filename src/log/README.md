# The public log, the leash in force and the books

Stakeout says each move on a public log before it makes it. This folder holds that log, the rules that decide
which limits are in force, the books, and the agent's on-chain identity.

## Three topics

| Topic | Carries | Who can write |
| --- | --- | --- |
| calls | calls, receipts, questions, profiles, incidents, config fingerprints | the agent only |
| books | the hash and totals of each books snapshot | the agent only |
| governance | policy, leash, proposals, challenges, rulings, bypasses, owner orders | anyone |

The network enforces "the agent only": those two topics carry the agent's key as submit key. No topic has an
admin key, so no one can delete a topic or change who may write to it.

Anyone can write to the governance topic, so anyone can challenge. For the same reason, nothing in a message
body says who sent it. The sender is the account that paid for the message, as the mirror node reports it.

## Files

| File | What it does |
| --- | --- |
| `hcs-log.ts` | `HcsLog`: `publish()` checks, routes, chunks and can give up after a deadline (`LogSlowError`); `read()` pages the mirror node and rebuilds chunked messages |
| `mirror.ts` | mirror node reads: paging, chunk assembly, and how far the mirror node has caught up |
| `governance.ts` | `reduceGovernance()`: one pure function from the governance messages to what is in force |
| `schema.ts` | run-time shapes of every message, kept equal to `src/types.ts` by the compiler |
| `books.ts` | book lines as JSON lines, snapshots, the team-wallet rule |
| `identity.ts` | HCS-11 profile, HCS-1 file, HCS-14 agent id |
| `codec.ts`, `time.ts` | JSON that is safe for `bigint`; consensus times with nanoseconds |
| `topics.ts`, `cli.ts`, `samples.ts` | topic ids, script setup, example messages for rehearsals |

## What is in force

`reduceGovernance(entries, { owner, arbitrator, agent, network, now })` replays the governance topic. Its rules
are written at the top of `governance.ts`. In short:

- The first leash is the owner's. A shorter leash from the agent or the owner counts at once.
- A longer leash needs the agent's proposal. It comes into force when its challenge period ends with no
  challenge, when the arbitrator upholds it, or when the owner bypasses the wait.
- The wait is counted from the proposal's consensus time and is never shorter than the configured period
  (four hours unless set otherwise), whatever the proposal says about itself.
- If the leash changes while a leash request is pending, the request lapses.
- Exit-only is ended only by the owner's re-arm.
- Messages from other accounts, malformed messages and out-of-order messages are listed as ignored.

Pass `now` as the mirror node's horizon (`HcsLog.horizon()`), not the wall clock. A challenge sent just before
a period ends takes a few seconds to reach the mirror node, and the horizon is the time up to which a read is
complete.

## Scripts

Every script reads its settings from the environment. Keys are named, never passed: a variable holds the name
of a keyring entry. Scripts that sign run on testnet only.

| Variable | Meaning |
| --- | --- |
| `STAKEOUT_NETWORK` | `testnet` or `mainnet` |
| `STAKEOUT_KEYRING_SERVICE` | the keyring service that holds the keys |
| `STAKEOUT_AGENT_KEY`, `STAKEOUT_OWNER_KEY`, `STAKEOUT_ARBITRATOR_KEY` | keyring entry names |
| `STAKEOUT_AGENT_ACCOUNT`, `STAKEOUT_OWNER_ACCOUNT`, `STAKEOUT_ARBITRATOR_ACCOUNT` | the three role accounts (`0.0.N`); the agent defaults to the account that created the topics |
| `STAKEOUT_TOPIC_CALLS`, `STAKEOUT_TOPIC_BOOKS`, `STAKEOUT_TOPIC_GOVERNANCE` | topic ids; default to `data/log-topics.<network>.json` |
| `STAKEOUT_CHALLENGE_PERIOD_MS` | the challenge period; four hours when unset |
| `STAKEOUT_TEAM_WALLETS` | comma-separated team wallets, for the books |

| Script | Who runs it | What it does |
| --- | --- | --- |
| `scripts/log-create-topics.ts` | agent | creates the three topics once and saves their ids |
| `scripts/log-first-leash.ts [leash.json]` | owner | signs the first leash |
| `scripts/log-ruling.ts <proposal> <uphold\|reject> <note>` | arbitrator | rules on a challenged proposal |
| `scripts/log-bypass.ts <proposal> <note>` | owner | ends a waiting period early, as a labelled public message |
| `scripts/log-state.ts [--json]` | anyone | prints what is in force; needs no key |
| `scripts/log-books.ts --capital file.json` | agent | publishes a books snapshot's hash and totals |
| `scripts/log-identity.ts quote\|create\|show` | agent | the on-chain identity |
| `scripts/log-demo.ts open\|finish` | agent | a rehearsal of every message type on testnet |

## The books

`Books` keeps one JSON line per book line in `data/books.jsonl`. A payment from a listed team wallet is booked
as a test and never as revenue; the rule runs when a line is added and again when a snapshot is built. A money
line without a transaction id is refused. The books topic carries each snapshot's sha-256 hash (over its
canonical JSON) and totals, so the file can be handed to anyone and checked against the topic.

## Identity

The agent's account memo is `hcs-11:hcs://1/<topic>`. That topic holds the profile as an HCS-1 file. The
profile's `uaid` is `uaid:did:<did:key of the account's public key>;uid=0;registry=self;nativeId=hedera:<network>:<account>`.
`scripts/log-identity.ts show <account>` follows that trail from public records and checks that the key in
the id is the key the network holds for the account.
