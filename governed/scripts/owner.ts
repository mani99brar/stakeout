// The owner's own step on the real account after the first run: cancel a request that is on hold.
//
//   GOVERNED_OWNER_KEY=<keyring entry> GOVERNED_AGENT_KEY=<keyring entry> \
//   GOVERNED_BROADCASTER_KEY=<keyring entry> GOVERNED_RECOVERY_ADDRESS=<address> \
//   npx tsx scripts/owner.ts cancel <request number> "<why, in one sentence>"
//
// The owner sends the cancel itself; nobody else is needed. The step is added to the record of the real run.
// A request the relay carried is cancelled with `relay.ts cancel` instead, so the relay can tell the topic.
import { book, cancelHeld, guardAs } from './lib/flow.js';
import { RECORD_FILE, liveContext } from './lib/live-context.js';

const [command, number, why] = process.argv.slice(2);
if (command !== 'cancel' || !number || !/^\d+$/.test(number) || !why) throw new Error('usage: owner.ts cancel <request number> "<why>"');

const ctx = await liveContext();
const txId = BigInt(number);
const held = await guardAs(ctx, ctx.owner).getTransaction(txId);
if (Number(held.status) !== 1) throw new Error(`request ${txId} is not on hold`);
if (held.params.target.toLowerCase() !== book(ctx).toLowerCase()) throw new Error(`request ${txId} does not call the leash book`);
const done = await cancelHeld(ctx, `cancelled-${txId}`, txId, why);
console.log(`cancelled request ${txId}: ${ctx.record.explorer}/tx/${done.tx}`);
console.log(`record: ${RECORD_FILE}`);
