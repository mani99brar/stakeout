# How AI tools were used

**Design and direction: the team.** The product idea, each mechanism (the leash, the market for unsure
decisions, the heir, the ghost, the grades), the limits and the money rules were decided by the owner. His
decisions are recorded in [DECISIONS.md](DECISIONS.md), and [POLICY.md](POLICY.md) marks which lines are his
rulings.

**Implementation: written with AI assistance.** The source files under `src/`, `contracts/`, `scripts/`,
`test/`, `site/` (the website) and `governed/` (the governed-account demo) were written with Claude Code
(Anthropic), working from those decisions and under the owner's direction. Changes were reviewed with a second model (GPT) and by the team before going live. Commits made
this way carry a `Co-Authored-By: Claude` trailer.

**Operations: the team.** Funding the accounts, signing the leash, ruling on disputes and every step on
mainnet were done by the owner.

**At run time** the agent itself uses a Claude model to make its stay-or-leave decisions. Those calls run on
the owner's Claude plan, and the agent's published books show that as a disclosed line.
