// The first real run on Arbitrum Sepolia (a test network): mint the account, deploy the leash book, set the
// allowlist and the roles, then the actions that show the rules holding. It can be started again after a
// stop: every step that is already in the record is skipped.
//
//   GOVERNED_OWNER_KEY=<keyring entry> GOVERNED_AGENT_KEY=<keyring entry> \
//   GOVERNED_BROADCASTER_KEY=<keyring entry> GOVERNED_RECOVERY_ADDRESS=<address> \
//   npx tsx scripts/live.ts
import { parseEther } from 'viem';
import { fund, runAll, verify } from './lib/flow.js';
import { RECORD_FILE, liveContext } from './lib/live-context.js';

const ctx = await liveContext();
const finishedBefore = ctx.record.steps.rejectedSelfApprove !== undefined;
const balance = await ctx.publicClient.getBalance({ address: ctx.owner.address });
// The owner passes 0.004 to each of the two other wallets, then pays for the mint.
if (balance < parseEther('0.01') && !ctx.record.steps.mint) throw new Error(`the owner ${ctx.owner.address} needs 0.01 test ETH to start`);
await fund(ctx, parseEther('0.001'), parseEther('0.004'));
await runAll(ctx);
// The state the first run leaves is checked once, when it finishes. Later steps change it.
if (!finishedBefore) await verify(ctx);
ctx.save();
console.log(`record: ${RECORD_FILE}`);
