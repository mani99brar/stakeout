// Owner tool for a staged run on testnet: writes the drill file and seeds the staged judgement store for a
// list of venues. It reads no key and sends nothing. The leash is still signed with scripts/owner-leash.ts.
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_DATA_DIR=<folder> npx tsx scripts/staged-run.ts \
//     --note "Staged on Hedera testnet, on contracts the team deployed, 5 Dec 2026" \
//     hedera:saucerswap-v2:0.0.A hedera:saucerswap-v2:0.0.B
//
//   --grade A|B|C   the starting grade stated for every venue (default B)
//   --waive a,b      the real findings set aside for the run, by key (default depth: no test pool meets the
//                    pool-size floor). A waived finding is not shown to the model and cannot force grade D.
//                    Test USDC is no dollar and reads far off $1 on testnet, so a run that is to enter a
//                    USDC pool there also needs peg.
//
// It prints the two settings the agent then needs: STAKEOUT_DRILL_FILE and STAKEOUT_BRAINS_DIR.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { stagedDrill, stageJudgement, type StagedGrade } from '../src/app/staged.js';
import { netFromEnv } from '../src/config.js';
import type { FactorKey } from '../src/types.js';

const network = netFromEnv();
if (network !== 'testnet') throw new Error('a staged run is for testnet only: set STAKEOUT_NETWORK=testnet');
const args = process.argv.slice(2);
let note = '';
let grade: StagedGrade = 'B';
let waive: FactorKey[] | undefined;
const venues: string[] = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i]!;
  if (a === '--note') note = args[++i] ?? '';
  else if (a === '--grade') {
    const g = args[++i];
    if (g !== 'A' && g !== 'B' && g !== 'C') throw new Error('--grade takes A, B or C');
    grade = g;
  } else if (a === '--waive') {
    // The keys are checked with the rest of the drill, as the agent will check them.
    waive = (args[++i] ?? '').split(',').map((k) => k.trim()).filter(Boolean) as FactorKey[];
    if (waive.length === 0) throw new Error('--waive takes finding keys, separated by commas');
  } else if (a.startsWith('--')) throw new Error(`staged-run does not know ${a}`);
  else venues.push(a);
}
if (!process.env.STAKEOUT_DATA_DIR) throw new Error('set STAKEOUT_DATA_DIR to the run\'s own folder: a staged run never shares one with another run');
const dataDir = resolve(process.env.STAKEOUT_DATA_DIR);
mkdirSync(dataDir, { recursive: true });
const drillFile = join(dataDir, 'drill.json');
const brainsDir = join(dataDir, 'brains-staged');
if (existsSync(drillFile)) throw new Error(`${drillFile} is already there: a staged run's venues are stated once. Use a new folder for a new run.`);

const drill = stagedDrill(network, venues, { grade, note, ...(waive ? { waive } : {}) });
const judgement = stageJudgement(network, brainsDir, { at: new Date().toISOString(), note });
writeFileSync(drillFile, `${JSON.stringify(drill, null, 2)}\n`, { flag: 'wx' });

console.log(`drill file: ${drillFile} (${venues.length} venue(s), each stated at grade ${grade}, real findings set aside: ${(waive ?? ['depth']).join(', ')})`);
console.log(`judgement: version ${judgement.hash.slice(0, 12)} in ${brainsDir}${judgement.created ? '' : ' (already there, left as it is)'}`);
console.log('Give the agent these two settings, beside its own:');
console.log(`STAKEOUT_DRILL_FILE=${drillFile}`);
console.log(`STAKEOUT_BRAINS_DIR=${brainsDir}`);
console.log(`The first leash must list exactly these venues: ${venues.join(', ')}`);
