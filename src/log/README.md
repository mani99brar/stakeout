# The public log, the leash in force and the books

Each file and script explains itself in its header. This page only says where to look.

| File | What it holds |
| --- | --- |
| `hcs-log.ts` | `HcsLog`: the three topics, who may write to each, `publish()` and `read()` |
| `mirror.ts` | mirror node reads: paging, chunked messages, how far the mirror node has caught up |
| `errors.ts` | `LogSlowError` and `LogMessageError`; it loads nothing, so any part can import it |
| `governance.ts` | `reduceGovernance()` and, at its top, the rules for what is in force; `proposalStanding()` |
| `standing.ts` | `readGovernance()` and `readProposalStanding()`: one read of the topic, no key |
| `schema.ts` | the run-time shape of every message, and which topic carries it |
| `team-wallets.ts` | the one reader of the team list, for the shop and the books |
| `book-lines.ts` | every kind of book line, a builder for each, and the lines of an action's receipt |
| `books.ts` | the books file, snapshots, and the rule that the team's payments are never revenue |
| `identity.ts` | the agent's on-chain identity |
| `codec.ts`, `time.ts` | JSON that is safe for `bigint`; consensus times with nanoseconds |
| `topics.ts`, `cli.ts` | topic ids and the settings every script reads from the environment |
| `samples.ts` | example messages for rehearsals and tests |

| Script | Who runs it |
| --- | --- |
| `scripts/log-create-topics.ts` | the agent, once |
| `scripts/log-first-leash.ts` | the owner |
| `scripts/log-ruling.ts` | the arbitrator |
| `scripts/log-bypass.ts` | the owner |
| `scripts/log-state.ts` | anyone; it needs no key |
| `scripts/log-books.ts` | the agent |
| `scripts/log-identity.ts` | the agent |
| `scripts/log-demo.ts` | the agent, on testnet, as a rehearsal |
