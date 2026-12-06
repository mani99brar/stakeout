// The wallets, the network and an empty record for a rehearsal on a local copy of Arbitrum Sepolia.
// The keys are random and live only in this process. The owner is funded by the local node's own balance
// call. Nothing leaves this machine.
import { createPublicClient, createWalletClient, http, parseEther, type Chain } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { arbitrumSepolia } from 'viem/chains';
import type { Ctx, Party, RunRecord } from './flow.js';
import { AGENT_ROLE, HOLD_SECONDS } from './values.js';

export async function rehearsalContext(rpc: string): Promise<Ctx> {
  if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(rpc)) throw new Error('a rehearsal only talks to a node on this machine');
  const chain: Chain = { ...arbitrumSepolia, rpcUrls: { default: { http: [rpc] } } };
  const transport = http(rpc);
  const publicClient = createPublicClient({ chain, transport });
  if ((await publicClient.getChainId()) !== arbitrumSepolia.id) throw new Error('the local node is not a copy of Arbitrum Sepolia');

  const party = (): Party => {
    const account = privateKeyToAccount(generatePrivateKey());
    return { address: account.address, wallet: createWalletClient({ account, chain, transport }) };
  };
  const owner = party();
  const agent = party();
  const broadcaster = party();
  const recovery = privateKeyToAccount(generatePrivateKey()).address;
  // The local node asks a far higher fee per unit of gas than the real network, so the amounts in a
  // rehearsal are larger than the real run's. The gas each step uses is the same.
  await publicClient.request({ method: 'anvil_setBalance' as never, params: [owner.address, `0x${parseEther('1').toString(16)}`] as never });

  const record: RunRecord = {
    network: 'local copy of Arbitrum Sepolia',
    chainId: arbitrumSepolia.id,
    explorer: '',
    holdSeconds: Number(HOLD_SECONDS),
    owner: owner.address,
    agent: agent.address,
    broadcaster: broadcaster.address,
    recovery,
    agentRole: AGENT_ROLE,
    steps: {},
  };
  return { chain, publicClient, owner, agent, broadcaster, recovery, record, save: () => {}, say: (line) => console.log(line) };
}
