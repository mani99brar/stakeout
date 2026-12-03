// Deploys the UnsureMarket contract (contracts/src/market/UnsureMarket.sol).
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_KEYRING_SERVICE=<service> STAKEOUT_AGENT_KEY=<entry> \
//   STAKEOUT_MARKET_ARBITRATOR=<0.0.N or 0x…> STAKEOUT_MARKET_OWNER=<0.0.N or 0x…> \
//   npx tsx scripts/market-deploy.ts [--dry-run]
//
// The agent, the arbitrator, the owner and the paying account are named separately. The three
// roles are fixed for good at deployment, so each is looked up on the mirror node and shown before
// anything is sent.
//   STAKEOUT_MARKET_AGENT       the account that opens questions and proposes answers.
//   STAKEOUT_MARKET_ARBITRATOR  the account or contract that rules on challenged answers.
//   STAKEOUT_MARKET_OWNER       the account that may end a challenge period early.
//   STAKEOUT_MARKET_DEPLOYER_KEY  keyring entry of the account that pays for the deployment
//                               (defaults to the agent's entry). Paying gives no role.
//
// The agent may be left out only on testnet and only when no separate paying account is named:
// the paying account, which is then the agent's own, becomes the agent. With a separate payer the
// agent must be named, so a funding account never ends up holding the agent's role.
//
// Mainnet. The contract will hold real money, and deploying it there is the owner's step. This script
// refuses mainnet unless STAKEOUT_MARKET_ALLOW_MAINNET=yes is set, and on mainnet all three roles
// must be named.
//
// --dry-run resolves the roles, compiles, estimates the cost and sends nothing.
import { netFromEnv, weiToTinybar } from '../src/config.js';
import { signerFromKeyring } from '../src/hedera.js';
import { KEY_NAMES } from '../src/keys.js';
import { buildMarketArtifact, checkRoles, deployMarket, estimateMarketDeploy } from '../src/market/deploy.js';
import { deployPlan } from '../src/market/rehearsal.js';
import { ethersMarketPort, relayGasPrice } from '../src/market/evm.js';
import { balanceTinybar, contractEntity, contractUrl, resolveAccount, txRecord, type ResolvedAccount } from '../src/market/mirror.js';

const hbar = (tinybar: bigint): string => `${tinybar / 100_000_000n}.${(tinybar % 100_000_000n).toString().padStart(8, '0')} HBAR`;

const network = netFromEnv();
const dryRun = process.argv.includes('--dry-run');
if (network === 'mainnet' && process.env.STAKEOUT_MARKET_ALLOW_MAINNET !== 'yes') {
  console.error(
    'Refusing to deploy to mainnet. This contract will hold real money and deploying it is the owner\'s step.\n' +
      'To go ahead, set STAKEOUT_MARKET_ALLOW_MAINNET=yes and name all three roles.',
  );
  process.exit(1);
}

// Who pays and who holds each role is settled before any key is read.
const plan = deployPlan(process.env, network, KEY_NAMES.agent);

const deployer = await signerFromKeyring(network, plan.payerKey);
try {
  console.log(`network    ${network}`);
  console.log(`payer      ${deployer.accountId} ${deployer.evmAddress}${plan.payerNamedApart ? ' (named apart from the agent)' : ''}`);

  const resolved: Record<'agent' | 'arbitrator' | 'owner', ResolvedAccount> = {
    agent: await resolveAccount(network, plan.agent === 'the-payer' ? deployer.evmAddress : plan.agent.account),
    arbitrator: await resolveAccount(network, plan.arbitrator),
    owner: await resolveAccount(network, plan.owner),
  };
  for (const [role, r] of Object.entries(resolved)) {
    console.log(`${role.padEnd(11)}${r.accountId} ${r.evmAddress} (${r.kind}${r.keyType ? `, ${r.keyType}` : ''})`);
    if (r.kind === 'account' && r.keyType !== 'ECDSA_SECP256K1') {
      console.log(`           note: this account has no ECDSA key, so it can only call the contract through Hedera's native API`);
    }
  }
  const roles = checkRoles({
    agent: resolved.agent.evmAddress,
    arbitrator: resolved.arbitrator.evmAddress,
    owner: resolved.owner.evmAddress,
  });
  const payerRoles = (['agent', 'arbitrator', 'owner'] as const).filter((r) => roles[r].toLowerCase() === deployer.evmAddress.toLowerCase());
  console.log(`           the payer holds ${payerRoles.length === 0 ? 'no role' : `the role of ${payerRoles.join(' and ')}`}`);

  const artifact = buildMarketArtifact();
  const gas = await estimateMarketDeploy(deployer.evm, artifact, roles);
  const gasLimit = (gas * 12n) / 10n;
  const gasPrice = await relayGasPrice(deployer.evm.provider!);
  const balance = await balanceTinybar(network, deployer.accountId);
  console.log(`estimate   ${gas} gas, about ${hbar(weiToTinybar(gas * gasPrice))}; gas limit ${gasLimit}`);
  console.log(`balance    ${hbar(balance)}`);
  if (weiToTinybar(gasLimit * gasPrice) > balance) throw new Error('the deployer cannot cover the gas limit');
  if (dryRun) {
    console.log('dry run: nothing was sent');
  } else {
    const deployed = await deployMarket(deployer.evm, artifact, roles, gasLimit);
    const entity = await contractEntity(network, deployed.address);
    const record = await txRecord(network, deployed.hash);

    // Read the roles back from the chain: they can never be changed, so make sure they are right.
    const onChain = await ethersMarketPort(deployer.evm, deployed.address).roles();
    for (const role of ['agent', 'arbitrator', 'owner'] as const) {
      if (onChain[role].toLowerCase() !== roles[role].toLowerCase()) {
        throw new Error(`the deployed contract's ${role} is ${onChain[role]}, expected ${roles[role]}`);
      }
    }

    console.log(`contract   ${entity.contractId} ${deployed.address}`);
    console.log(`           ${contractUrl(network, entity.contractId)}`);
    console.log(`deploy tx  ${deployed.hash} (${record.result}, ${deployed.gasUsed} gas)`);
    console.log(`           ${record.url}`);
    console.log(`admin key  ${entity.adminKey === null ? 'none' : JSON.stringify(entity.adminKey)}`);
    console.log(`roles      confirmed on chain`);
    console.log(`spent      ${hbar(balance - (await balanceTinybar(network, deployer.accountId)))} (mirror node, may trail by a few seconds)`);
    console.log(`\nSTAKEOUT_MARKET_CONTRACT=${entity.contractId}`);
  }
} finally {
  deployer.native.close();
}
