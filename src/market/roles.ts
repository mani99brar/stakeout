// The market contract fixes three roles when it is deployed: the agent that opens questions, the owner,
// and the arbitrator who rules on a disputed answer. The agent checks them at start against its own key
// and the accounts it is configured with. A market whose roles differ is not used at all: a question
// there could be answered or ruled by someone the owner never named.

export interface MarketRoles {
  agent: string;
  owner: string;
  arbitrator: string;
}

/** What differs between the roles on the contract and the ones expected, in plain words. Empty when all agree. */
export function roleProblems(onChain: MarketRoles, expected: { agent: string; owner: string | null; arbitrator: string | null }): string[] {
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  const out: string[] = [];
  if (!same(onChain.agent, expected.agent)) out.push(`it names ${onChain.agent} as its agent, not this key's account ${expected.agent}`);
  if (expected.owner === null) out.push('the owner account set for the agent has no EVM address to compare');
  else if (!same(onChain.owner, expected.owner)) out.push(`it names ${onChain.owner} as its owner, not the configured owner ${expected.owner}`);
  if (expected.arbitrator === null) out.push('the arbitrator account set for the agent has no EVM address to compare');
  else if (!same(onChain.arbitrator, expected.arbitrator)) out.push(`it names ${onChain.arbitrator} as its arbitrator, not the configured arbitrator ${expected.arbitrator}`);
  return out;
}
