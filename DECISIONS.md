# Design decisions

The product, each mechanism and every limit below were decided by the owner in design sessions on 3, 4, 5 and
7 December 2026, held as question-and-answer rounds. His answers are quoted as he gave them. This file is the
design record the code is built from.

| Topic | The owner's decision |
| --- | --- |
| The idea | "the agent will have all our ideas of leash, markets for unsure decisions, heir, ghost etc. but it will also have options for safer palcements and riskier placements and it will depend on the leash. The agent can invest in new protocols, withdraw based on sentiments on chain and off chain (like X) and stuff. We are building the security thing and the idea is to use the same for making money on protocols and stuff and also the steadier versions like pools across all chains" |
| Risk reads for sale | "Cant we risk profile and invest in protocols based on the leash and also provide risk analysis for these protocols in our x402?" |
| Where it runs | "Except the Kleros case all goes on Hedera mainnet" |
| Other chains | "i want it to use the funds it has on HBAR and bridge them or we fund its wallet for other chains but if it doesnt benefit for the hackathon then we can just build it and not enable it" |
| Who lengthens the leash | "it will propose to increase the leash and a challenge period if disputed will start which will be handled by the arbitrator Kleros ( for the hackathon will be me)" |
| What shortens the leash at once | "Loss stop fires, Guilty Kleros ruling, Costly false alarm, Broken promise" |
| What a grade measures | "SEcurity, price, profit probability and off chain sentiment" |
| Security as a floor | "Depends on the leash" |
| Where money goes when a grade drops | "Agent picks any allowed venue" |
| Challenge period and bond | A bond in the full design; four hours and no bond for the hackathon: "It should be 2 but for now it can be 1 so its easy to build for the hackathon" |
| Owner bypass | "We can have all the periods bypassable by an owner address which will be us" |
| What the market's result does | "Binding, by a rule set beforehand", and it "Binds only toward caution" |
| Kind of market | "Simple pot", on Hedera |
| Settling a market | The agent proposes the answer, a challenge period runs, the arbitrator settles a dispute |
| Market stakes | "It should depend the value of the knowledge, the money put into it should always be less than the actual monetary value the knowledge can provide" |
| While a market is open | "1 hour, half pulled out" |
| Who writes an heir | "The agent itself only" |
| How an heir takes over | "Better score, then challenge" |
| How an heir is tested | "we can have a ghost run of the new heir for a certain period where logs all teh decisoins on heder HCS and then comapre the ruling with Kleros"; the run lasts "6 hours" |
| Off-chain talk | "It should provide an impact on the internal risk formula and it will get better with time" |
| Data sources | "Starts with free sources and gets X based on teh leash" |
| What it sells | "A venue's risk read, A pre-deposit check, Reads on other chains" |
| The court case | "A disputed leash increase" |
| Kinds of placement | SaucerSwap V2 pools, and "I also want to try to invest in other protocol tokens" |
| The first leash | "the first leash starts as balanced and the bot can only use some amount and then it requests for more"; $500 usable, "and we will also fund the bot in phases" |
| Adding tokens | "It can propose leash increases and add multiple tokens in a single leash" |
| What must be live | "Positions and the leash, The x402 risk reads, The market for unsure decisions, The heir" |
| Capital | $2,000, then $5,000 |
| The agent's thinking | Runs on the owner's Claude plan through `claude -p` |
| Where the leash is enforced (5 Dec) | "option A is good for now and the idea being it moves to onchain enforcement": for the hackathon the agent's own code checks the leash and the bond sits at Kleros; an on-chain vault that holds the money comes next |
| How the leash grows (5 Dec) | "lets think of the leash will work and progress how much more pwoer the agent will get in future based on the results"; picked fixed tiers, published in advance |
| What earns the next tier (5 Dec) | Picked "A mix of all three": the agent beats just holding, is net positive, and has a clean record (no cut, broken promise or costly false alarm) over the window. Net positive counts pool fees minus network fees and losses: "yeah makes sense for this , with the model's cost reported beside it" (the model runs on the owner's plan and is not billed per call) |
| The tiers (5 Dec) | $500, $1,000, $2,500, $5,000, then doubling at each step; scaled down on testnet: "yeah the lash also sounds good to me" |
| What a tier unlocks (5 Dec) | "Riskier venues, Holding tokens, Other chains, Data and approvals, hiriing other x402 agents and more it should not be limited" |
| After a cut (5 Dec) | Picked "Drop a tier by itself": a cut drops the agent one tier, with no re-arm needed, and it earns the step back. This replaces two draft lines of POLICY.md: the loss stop "stays out until the owner re-arms" and a guilty ruling "drops to exit-only until the owner re-arms it" |
| How long a record must hold (5 Dec) | Picked "Short, for the demo" |
| A ceiling on the tiers (5 Dec) | "Nah the challenge flow is good and ideally everything is backed by Kleros": no ceiling; each step is the agent's request, its challenge period and Kleros if disputed |
| What is built before the deadline (5 Dec) | Picked the docs and a record gate: the agent asks for the next tier only when its record meets the bar |
| Exits under a policy problem or an unknown send (5 Dec) | "Exits always run": a policy fingerprint on the log that is missing or differs blocks entries only, and while a send's fate is unknown the agent may still leave; only the sale of what came out waits. This replaces two draft lines of POLICY.md: the agent "only watches and moves no money, not even to leave", and a hold stops "every money move, the loss stop included" |
| The owner's draft-heir note (5 Dec) | "Yes, public direction": the note of the owner's `draft-heir` order on the public log is his direction to the heir's writer, and the draft must try it. The agent still writes the draft; the ghost run and the challenge decide |
| Who may look things up (5 Dec) | Picked "Heir writer + deep review": both get read-only lookups (mirror node, SaucerSwap, HashScan, web search), each logged with the call. The quick check has none |
| The record's window (5 Dec) | 6 hours, a setting that can lengthen it. This sets the "Short, for the demo" above |
| The owner's own exit-only order (5 Dec) | Still needs his re-arm. Dropping one tier with no re-arm is for the four cuts only |
| Tools through the leash (5 Dec) | "the idea of it being self improving and iterating on itself should work by providing it more tools and access we will reach a smarter defi agent": lookup tools and sources are granted through the leash and asked for by a leash request, and an heir may try a new tool only in its ghost run |
| Smart agent, light code (5 Dec) | "the agent should be smart and it should be easy to safeguard it against more these kind of attacks ... instead of hand holding it and writing the entire code for it": code gives the agent senses (what it can see, and when to wake the model); the judgement's prompt says what a pattern means |
| Grade C on tier 1 (5 Dec) | "Keep grade C at $100": every tier gives grade C 20% of its total, tier 1 included, so tier 1 is the starting leash's own caps ($100 of the $500 for grade C on mainnet; a test network scales it down). What tier 2 adds is more pools. This replaces the lines that gave grade C money only "from tier 2" and had tier 2 add "grade C money" |
| Money that moved with no receipt (5 Dec) | "Count the money from the chain": when the agent learns from the mirror node that an exit or a collect it sent itself went through although it holds no receipt, it books what that transaction moved to and from its own account, and its fee, from the mirror node's record of that same transaction, once, marked as taken from the chain with no receipt and with the transaction id. Nothing is booked for a transaction it did not send, from a balance difference alone, or when the record cannot be read or the transaction failed; then the book may read low and the loss stop may fire, as before. The hold on entries and sales, the incident on the log and the owner's `resolved` are unchanged. This replaces the line "Nothing books money that moved with no receipt" |
| Loss stops in a row (5 Dec) | "Keep it": after a loss stop the agent drops one tier and, once its sale is done, may enter again, with no other wait and no limit on stops in a row |
| An entry after a lookup (5 Dec) | "Drop it": the rule that a RE-ENTER from a deep review with lookups counts only where the review, asked again without any lookup, also says RE-ENTER is removed, and no rule takes its place |
| Who adds a tool (5 Dec) | "Only through the agent's request": a lookup tool comes onto the leash only inside the agent's request for a tier |
| Which tier may ask for tools (5 Dec) | "Keep tier 2 and tier 3": more hosts for the heir's writer from tier 2, for the deep review from tier 3 |
| The owner's direction on a clean record (5 Dec) | Picked that a direction is tried also when every scored call was right, and "it can aim for more profit": the direction may aim at earning more, not only at correcting a miss. The draft still goes on trial only as a ghost run and takes the seat only through the public handover |
| Five smaller lines (5 Dec) | Kept as written: lookups of a try whose answer was dropped go on the public log, marked as dropped; a ghost run may read a host that only the draft named; a venue's fee, a market's reward and paid data are shown beside "net positive" and not counted in it; one event costs one tier; the rule that takes out money above the caps runs every round |
| The cap on a market's reward (5 Dec) | "the money paid for the answer should always be less than the value for the information. Capped at 2$ and it should update with the leash", given while choosing the cap for the first mainnet leash ($500 in all). Built as 0.4% of the total of the leash in force when the market is planned, rounded down to the cent: $2 under $500, $8 under $2,000, $0.50 under $125, so a tier earned raises it and a cut lowers it at once. The reward also stays less than the value. `STAKEOUT_MAX_REWARD_USD` can only lower the cap, and 0 there still opens no market. This replaces the fixed $25 default cap |
| Adding to an open pool position (7 Dec) | Picked "Add to the open position" over leaving and entering again larger, and "Up to the leash caps" for how much, with "it should decide which one profits the most": a RE-ENTER the model says for a pool where the agent's own position is open and in its range adds the room the leash leaves to that same position, in its existing range, and never opens a second position. Code sizes it as before, by the room the leash leaves, limited by what the agent holds, the HBAR kept for fees and the smallest move, and only the model's RE-ENTER puts money in: no rule adds money by itself. This replaces the condition of POLICY.md that RE-ENTER goes through only where "no pool position is open there", and the runbook's "A pool position is never topped up" |
