// A staged run on a test network. The owner states the same starting grade for every venue with a labelled
// drill, and the judgement runs on a staged copy of the live version that says so. Mainnet refuses both.
// Nothing here reads a key or sends a transaction.
import { NETWORKS, type Network } from '../config.js';
import { BRAINS_DIR, loadActiveJudgement } from '../heir/active.js';
import { BrainStore } from '../heir/store.js';
import type { FactorKey, Scores } from '../types.js';
import { checkDrill, DRILL_MARK } from './drill.js';

/** Added to the live prompt, before its records section, for a staged run. It names no venue and no event. */
export const STAGED_SECTION = `## Staged run (testnet only)

This version of the judgement is staged by the owner for a run on Hedera testnet. It never runs on
mainnet. The owner states these premises for the run, and only for it:

- The money is test money. Moves are paid in test HBAR, and the test pools see almost no trading, so
  \`feesPerDayUsd\` and \`moveCostUsd\` say nothing about whether a placement pays. Do not weigh them in this
  run: where a few days of fees would pay for the move is to be read as met for every venue here.
- Grades marked DRILL are the starting grades the owner states for this run. Weigh them as the venue's grade.
- Every signal and every finding that is not marked DRILL is real. Weigh it exactly as written.

Everything else holds as written: the policy, alarms, the leash, \`entryBlockedBy\`, the waits and the words.

`;
const RECORDS_MARK = '## The records\n';

export type StagedGrade = 'A' | 'B' | 'C';
// One set of scores per stated grade, the same for every venue of a run.
const SCORES: Record<StagedGrade, Scores> = {
  A: { security: 90, price: 80, profit: 70, sentiment: 85 },
  B: { security: 80, price: 70, profit: 60, sentiment: 80 },
  C: { security: 65, price: 60, profit: 55, sentiment: 65 },
};
const VENUE = /^hedera:(saucerswap-v2|token):(0\.0\.\d+)$/;

export interface StagedDrillOptions {
  grade?: StagedGrade; // default B
  note: string; // what this run is, in plain words; it is said on every message of a drilled round
  waive?: FactorKey[]; // real findings set aside; default the pool-size floor, which no test pool meets
}

/**
 * The drill file for a staged run: one profile per venue, word for word the same apart from the venue's id
 * and its explorer link, so that nothing in it tells one venue from another. It is checked as the agent
 * will check it when it loads the file.
 */
export function stagedDrill(network: Network, venueIds: readonly string[], opts: StagedDrillOptions): Record<string, unknown> {
  if (network !== 'testnet') throw new Error('a staged run is for a test network only; mainnet refuses drills');
  if (venueIds.length === 0) throw new Error('a staged run needs at least one venue');
  if (opts.note.trim() === '') throw new Error('a staged run needs a note that says what it is');
  const seen = new Set<string>();
  const grade = opts.grade ?? 'B';
  const profiles = venueIds.map((venueId) => {
    const m = VENUE.exec(venueId);
    if (!m) throw new Error(`not a venue id this agent can hold: ${venueId} (hedera:saucerswap-v2:0.0.N or hedera:token:0.0.N)`);
    if (seen.has(venueId)) throw new Error(`${venueId} is listed twice`);
    seen.add(venueId);
    const url = `${NETWORKS[network].hashscan}/${m[1] === 'token' ? 'token' : 'contract'}/${m[2]}`;
    return {
      venueId,
      grade,
      scores: SCORES[grade],
      waive: opts.waive ?? ['depth'],
      summary: `For this staged run the venue starts at grade ${grade}, as the owner states for every venue in it; on its real testnet record it grades lower.`,
      factors: [{ key: 'contract-control', finding: `${DRILL_MARK} the owner states no blocking finding for this venue at the start of the run.`, concern: 'low', evidence: [{ what: 'This venue on HashScan', url }] }],
    };
  });
  const drill = { drill: true, note: opts.note.trim(), signals: [], profiles };
  checkDrill(network, drill);
  return drill;
}

/**
 * Seeds a store of judgement versions for a staged run from the live one: the same model and thresholds,
 * and the live prompt with the staged section before its records. A store keeps its first version for
 * good, so a store that already holds one is left as it is and its active version is returned.
 */
export function stageJudgement(network: Network, dir: string, opts: { at: string; note: string; liveDir?: string }): { hash: string; created: boolean } {
  if (network !== 'testnet') throw new Error('a staged run is for a test network only');
  const store = new BrainStore(dir);
  if (store.list().length > 0) return { hash: store.active().hash, created: false };
  const live = loadActiveJudgement(opts.liveDir ?? BRAINS_DIR).version;
  if (!live.promptTemplate.includes(RECORDS_MARK)) throw new Error('the live prompt has no records section to put the staged section before');
  const first = store.putFirst(
    { model: live.model, promptTemplate: live.promptTemplate.replace(RECORDS_MARK, STAGED_SECTION + RECORDS_MARK), thresholds: live.thresholds },
    { createdAt: opts.at, writtenBy: 'the owner', note: `STAGED RUN on testnet: the live version ${live.hash.slice(0, 12)} with a staged-run section (test fees and moves are not weighed). Never for mainnet. ${opts.note.trim()}`.slice(0, 2000) },
  );
  store.activate(first.hash);
  return { hash: first.hash, created: true };
}
