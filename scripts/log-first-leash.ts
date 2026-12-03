// Owner command: sign the first leash. Reads the leash from a JSON file, or uses the balanced
// starting leash from the design record. Refuses when a leash is already in force, when the file
// does not hold a well-formed leash, or when the key in use is not the owner's.
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_OWNER_KEY=<keyring entry> STAKEOUT_OWNER_ACCOUNT=0.0.A \
//     STAKEOUT_ARBITRATOR_ACCOUNT=0.0.B npx tsx scripts/log-first-leash.ts [leash.json]
import { readFileSync } from 'node:fs';
import { challengePeriodFromEnv, describeState, openWriter, readGovernance, rolesFromEnv } from '../src/log/cli.js';
import { firstLeash } from '../src/log/samples.js';
import { LeashSchema } from '../src/log/schema.js';

const file = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
const { log, signer } = await openWriter('owner');
try {
  const roles = rolesFromEnv(log.network);
  if (signer.accountId !== roles.owner) throw new Error(`this key controls ${signer.accountId}, but the owner is ${roles.owner}`);
  const period = challengePeriodFromEnv();
  const before = await readGovernance(log, roles, period);
  if (before.leash) throw new Error(`a leash is already in force (version ${before.leash.leash.version}); to change it, cut it or have the agent propose`);

  const leash = LeashSchema.parse(file ? JSON.parse(readFileSync(file, 'utf8')) : firstLeash(log.network));
  if (leash.network !== log.network) throw new Error(`this leash is for ${leash.network}, not ${log.network}`);
  const ref = await log.publish({ v: 1, type: 'leash', leash });
  await log.waitUntilReadable(ref);
  console.log(`first leash signed by ${signer.accountId}: message #${ref.sequenceNumber} at ${ref.consensusAt}`);
  console.log(ref.url);
  for (const line of describeState(await readGovernance(log, roles, period))) console.log(line);
} finally {
  signer.native.close();
}
