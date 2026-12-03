// Arbitrator command: rule on a challenged proposal. Refuses when the proposal is not waiting for
// a ruling, or when the key in use is not the arbitrator's.
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_ARBITRATOR_KEY=<keyring entry> STAKEOUT_OWNER_ACCOUNT=0.0.A \
//     STAKEOUT_ARBITRATOR_ACCOUNT=0.0.B npx tsx scripts/log-ruling.ts <proposal id> <uphold|reject> <note>
import { challengePeriodFromEnv, describeState, openWriter, readGovernance, rolesFromEnv } from '../src/log/cli.js';
import { proposalState } from '../src/log/governance.js';

const [proposalId, verdict, ...noteWords] = process.argv.slice(2);
const note = noteWords.join(' ');
if (!proposalId || (verdict !== 'uphold' && verdict !== 'reject') || !note) {
  throw new Error('usage: log-ruling.ts <proposal id> <uphold|reject> <note>');
}

const { log, signer } = await openWriter('arbitrator');
try {
  const roles = rolesFromEnv(log.network);
  if (signer.accountId !== roles.arbitrator) throw new Error(`this key controls ${signer.accountId}, but the arbitrator is ${roles.arbitrator}`);
  const period = challengePeriodFromEnv();
  const state = proposalState(await readGovernance(log, roles, period), proposalId);
  if (state !== 'challenged') throw new Error(`proposal ${proposalId} is ${state ?? 'unknown'}; only a challenged proposal can be ruled on`);

  const ref = await log.publish({ v: 1, type: 'ruling', proposalId, upheld: verdict === 'uphold', note, at: new Date().toISOString() });
  await log.waitUntilReadable(ref);
  console.log(`ruling (${verdict}) on ${proposalId} by ${signer.accountId}: message #${ref.sequenceNumber} at ${ref.consensusAt}`);
  console.log(ref.url);
  for (const line of describeState(await readGovernance(log, roles, period))) console.log(line);
} finally {
  signer.native.close();
}
