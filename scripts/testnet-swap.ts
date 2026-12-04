// Testnet only: the agent swaps some of its own HBAR for test USDC through the configured pool, so that a
// test agent has money to place. The test pools are thin, so it prints the price it reads and the least it
// will accept before it sends, and refuses a swap larger than 20 HBAR.
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_AGENT_KEY=<keyring entry> npx tsx scripts/testnet-swap.ts <hbar> [--plan]
//
//   --plan   prints the price and the least it would accept, reads no key and sends nothing.
import { NETWORKS, netFromEnv } from '../src/config.js';
import { signerFromKeyring, type Signer } from '../src/hedera.js';
import { KEY_NAMES } from '../src/keys.js';
import { HBAR, HederaSender, MirrorChain, SaucerV2Adapter } from '../src/venues/index.js';

const network = netFromEnv();
if (network !== 'testnet') throw new Error('this script moves money and runs on testnet only');
const args = process.argv.slice(2);
const planOnly = args.includes('--plan');
const unknown = args.find((a) => a.startsWith('--') && a !== '--plan');
if (unknown) throw new Error(`testnet-swap does not know ${unknown}. Nothing was read or sent.`);
const amountText = args.find((a) => !a.startsWith('--'));
const hbar = Number(amountText);
if (!amountText || !Number.isFinite(hbar) || hbar <= 0 || hbar > 20) throw new Error('usage: testnet-swap.ts <hbar, more than 0 and at most 20> [--plan]');
const amount = BigInt(Math.round(hbar * 1e8));
const cfg = NETWORKS.testnet;
const chain = new MirrorChain('testnet');

let signer: Signer | undefined;
try {
  if (!planOnly) signer = await signerFromKeyring('testnet', KEY_NAMES.agent);
  const pool = await SaucerV2Adapter.open({ chain, poolId: cfg.saucer.pool, ...(signer ? { sender: new HederaSender(signer, chain) } : {}) });
  const venue = await pool.readVenue();
  const price = venue.priceUsd[HBAR];
  console.log(`pool ${pool.ref.id}: HBAR at ${price?.toFixed(4)} USDC, depth $${venue.tvlUsd.toFixed(0)}`);
  const action = await pool.planSwap({ token: HBAR, amount });
  const least = Number(action.min.amount) / 1e6;
  console.log(`swap ${hbar} HBAR for at least ${least.toFixed(6)} USDC (${(least / hbar).toFixed(4)} USDC per HBAR)`);
  if (planOnly || !signer) {
    console.log('plan only: no key was read and nothing was sent');
  } else {
    const receipt = await pool.execute(action, 1);
    const got = receipt.received.find((r) => r.token === cfg.tokens.usdc)?.amount ?? 0n;
    console.log(`${signer.accountId} received ${(Number(got) / 1e6).toFixed(6)} USDC, network fee ${(Number(receipt.networkFee.amount) / 1e8).toFixed(4)} HBAR`);
    for (const step of receipt.steps) console.log(`  ${step.what}: ${step.url}`);
    if (got < action.min.amount) throw new Error('the USDC received is less than the least asked: look at the transactions above');
  }
} finally {
  signer?.native.close();
}
