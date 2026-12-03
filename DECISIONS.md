# Design decisions

The product, each mechanism and every limit below were decided by the owner in design sessions on 3 and 4
December 2026, held as question-and-answer rounds. His answers are quoted as he gave them. This file is the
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
