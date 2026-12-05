// Owner command: sign a leash. The first one arms the agent; a later one that raises no limit is a
// cut and counts at once. (A leash that raises a limit is not signed this way: the agent proposes
// it and it waits out the challenge period.)
//
//   STAKEOUT_NETWORK=mainnet STAKEOUT_CONFIRM_MAINNET=yes STAKEOUT_KEYRING_SERVICE=<service> \
//     STAKEOUT_OWNER_KEY=<keyring entry> STAKEOUT_OWNER_ACCOUNT=0.0.A STAKEOUT_ARBITRATOR_ACCOUNT=0.0.B \
//     STAKEOUT_AGENT_ACCOUNT=0.0.C npx tsx scripts/owner-leash.ts <leash.json>
//
// With no file, on testnet only, it signs the starting leash of the design record. On mainnet the
// file is required: the owner signs numbers the owner has read.
// Try a leash first without signing anything: npx tsx src/run.ts --dry-run --leash <leash.json>
//
// Cost: one log message, under $0.01, paid by the owner's account.
import { readFileSync } from 'node:fs';
import { firstLeash } from '../src/log/samples.js';
import { toolWords } from '../src/leash/tools.js';
import { LeashSchema } from '../src/log/schema.js';
import { readGovernance } from '../src/log/standing.js';
import { ownerDesk, refuseOptions } from './owner-lib.js';

const args = process.argv.slice(2);
refuseOptions(args);
if (args.length > 1) throw new Error('usage: owner-leash.ts [<leash.json>]');
const file = args[0];
const desk = await ownerDesk();
try {
  if (!file && desk.network === 'mainnet') throw new Error('on mainnet name the leash file: owner-leash.ts <leash.json>');
  const before = await readGovernance(desk.log, desk.roles, desk.periodMs);
  const next = (before.leash?.leash.version ?? 0) + 1;
  const leash = LeashSchema.parse(file ? JSON.parse(readFileSync(file, 'utf8')) : firstLeash(desk.network));
  if (leash.network !== desk.network) throw new Error(`this leash is for ${leash.network}, not ${desk.network}`);
  if (leash.version !== next) throw new Error(`the leash in force is version ${next - 1}, so this one must say "version": ${next}`);
  // A file that names no tools keeps the lists in force (the log reads it so). Said here before signing.
  const inForce = before.leash?.leash.tools;
  const toolsLine = leash.tools ? toolWords(leash.tools) || 'none' : inForce ? `the lists in force stay (${toolWords(inForce) || 'none'}); the file names none` : 'the fixed set (the file names none)';
  console.log(`tools: ${toolsLine}`);
  console.log(`signing leash version ${leash.version} on ${desk.network}: total $${leash.maxTotalUsd}, by grade A/B/C $${leash.maxUsdByGrade.A}/$${leash.maxUsdByGrade.B}/$${leash.maxUsdByGrade.C}, moving $${leash.maxMovingUsd}, floor ${leash.securityFloor}, loss stop ${leash.lossStopPct === null ? 'off' : `${leash.lossStopPct}%`}, exit-only ${leash.exitOnly ? 'ON' : 'off'}`);
  const ref = await desk.log.publish({ v: 1, type: 'leash', leash });
  await desk.log.waitUntilReadable(ref, 60_000);
  console.log(`signed by ${desk.signer.accountId}: message #${ref.sequenceNumber}`);
  console.log(ref.url);
  await desk.show();
} finally {
  desk.close();
}
