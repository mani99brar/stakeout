// Deploys the market contract. The three roles are written into the contract for good, so they are
// checked here before anything is sent.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { concat, getAddress, Interface, type Wallet } from 'ethers';
import { MARKET_ABI } from './abi.js';
import { sendAndWait } from './evm.js';

const CONTRACTS_DIR = fileURLToPath(new URL('../../contracts/', import.meta.url));
const ARTIFACT = fileURLToPath(new URL('../../contracts/out/UnsureMarket.sol/UnsureMarket.json', import.meta.url));

/** Role addresses in 0x form, as the contract will see each role's msg.sender. */
export interface MarketRoles {
  agent: string;
  arbitrator: string;
  owner: string;
}

export interface MarketArtifact {
  abi: { type: string; name?: string; stateMutability?: string }[];
  bytecode: string; // creation code, 0x-prefixed
}

/** Reads the compiler's output for the contract, or returns null when the contracts have not been built. */
export function readMarketArtifact(): MarketArtifact | null {
  if (!existsSync(ARTIFACT)) return null;
  const json = JSON.parse(readFileSync(ARTIFACT, 'utf8')) as { abi: MarketArtifact['abi']; bytecode: { object: string } };
  return { abi: json.abi, bytecode: json.bytecode.object };
}

/** Compiles the contracts with Foundry so the bytecode deployed is the source in this repository. */
export function buildMarketArtifact(): MarketArtifact {
  // Output is captured, not shown: on failure it is part of the error that execFileSync throws.
  execFileSync('forge', ['build', '--root', CONTRACTS_DIR], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  const artifact = readMarketArtifact();
  if (!artifact) throw new Error(`forge build left no artifact at ${ARTIFACT}`);
  return artifact;
}

/** The same checks the constructor makes, so a bad set of roles costs nothing. */
export function checkRoles(roles: MarketRoles): MarketRoles {
  const agent = getAddress(roles.agent);
  const arbitrator = getAddress(roles.arbitrator);
  const owner = getAddress(roles.owner);
  const zero = '0x0000000000000000000000000000000000000000';
  if (agent === zero || arbitrator === zero || owner === zero) throw new Error('a role cannot be the zero address');
  if (agent === arbitrator || agent === owner) {
    throw new Error('the agent cannot also be the arbitrator or the owner: it would settle its own proposals');
  }
  return { agent, arbitrator, owner };
}

function deployData(artifact: MarketArtifact, roles: MarketRoles): string {
  const { agent, arbitrator, owner } = checkRoles(roles);
  // Creation code followed by the constructor's arguments.
  return concat([artifact.bytecode, new Interface(MARKET_ABI).encodeDeploy([agent, arbitrator, owner])]);
}

/** Asks the node how much gas the deployment needs. Sends nothing. */
export async function estimateMarketDeploy(wallet: Wallet, artifact: MarketArtifact, roles: MarketRoles): Promise<bigint> {
  if (!wallet.provider) throw new Error('the wallet has no provider');
  return wallet.provider.estimateGas({ from: wallet.address, data: deployData(artifact, roles) });
}

export async function deployMarket(
  wallet: Wallet,
  artifact: MarketArtifact,
  roles: MarketRoles,
  gasLimit: bigint,
): Promise<{ address: string; hash: string; gasUsed: bigint }> {
  const receipt = await sendAndWait(wallet, { data: deployData(artifact, roles), gasLimit });
  if (!receipt.contractAddress) throw new Error(`transaction ${receipt.hash} created no contract`);
  return { address: receipt.contractAddress, hash: receipt.hash, gasUsed: receipt.gasUsed };
}
