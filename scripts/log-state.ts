// Prints what is in force on the governance topic right now: the leash, each proposal's state,
// the answers and handovers. Reads only public records and needs no key, so anyone can run it.
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_OWNER_ACCOUNT=0.0.A STAKEOUT_ARBITRATOR_ACCOUNT=0.0.B \
//     [STAKEOUT_AGENT_ACCOUNT=0.0.C] [STAKEOUT_CHALLENGE_PERIOD_MS=14400000] npx tsx scripts/log-state.ts [--json]
import { netFromEnv } from '../src/config.js';
import { challengePeriodFromEnv, describeState, openReader, readGovernance, rolesFromEnv } from '../src/log/cli.js';
import { encodeJson } from '../src/log/codec.js';

const network = netFromEnv();
const log = openReader(network);
const state = await readGovernance(log, rolesFromEnv(network), challengePeriodFromEnv());
if (process.argv.includes('--json')) console.log(encodeJson(state));
else {
  for (const line of describeState(state)) console.log(line);
  for (const skipped of state.ignored) console.log(`ignored #${skipped.ref.sequenceNumber} from ${skipped.payer}: ${skipped.why}`);
}
