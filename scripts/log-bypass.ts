// Owner command: end a waiting period early. The bypass is a labelled public message; there is no
// silent way to do this. Refuses when the proposal is not waiting (a challenged proposal goes to
// the arbitrator), or when the key in use is not the owner's.
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_OWNER_KEY=<keyring entry> STAKEOUT_OWNER_ACCOUNT=0.0.A \
//     STAKEOUT_ARBITRATOR_ACCOUNT=0.0.B npx tsx scripts/log-bypass.ts <proposal id> <note> [--ghost-run]
import { challengePeriodFromEnv, describeState, openWriter, readGovernance, rolesFromEnv } from '../src/log/cli.js';
import { proposalState } from '../src/log/governance.js';

const args = process.argv.slice(2);
const ghostRun = args.includes('--ghost-run');
const [proposalId, ...noteWords] = args.filter((arg) => !arg.startsWith('--'));
const note = noteWords.join(' ');
if (!proposalId || !note) throw new Error('usage: log-bypass.ts <proposal id> <note> [--ghost-run]');

const { log, signer } = await openWriter('owner');
try {
  const roles = rolesFromEnv(log.network);
  if (signer.accountId !== roles.owner) throw new Error(`this key controls ${signer.accountId}, but the owner is ${roles.owner}`);
  const period = challengePeriodFromEnv();
  if (!ghostRun) {
    const state = proposalState(await readGovernance(log, roles, period), proposalId);
    if (state !== 'waiting') throw new Error(`proposal ${proposalId} is ${state ?? 'unknown'}; only a waiting proposal can be let through early`);
  }
  const ref = await log.publish({
    v: 1,
    type: 'bypass',
    target: ghostRun ? 'ghost-run' : 'challenge-period',
    proposalId,
    note,
    at: new Date().toISOString(),
  });
  await log.waitUntilReadable(ref);
  console.log(`bypass of the ${ghostRun ? 'ghost run' : 'challenge period'} for ${proposalId} by ${signer.accountId}: message #${ref.sequenceNumber} at ${ref.consensusAt}`);
  console.log(ref.url);
  for (const line of describeState(await readGovernance(log, roles, period))) console.log(line);
} finally {
  signer.native.close();
}
