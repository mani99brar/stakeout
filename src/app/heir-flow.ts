// The heir: a new version of the judgement runs as a ghost beside the live one, sees every live
// decision, and takes over only after its comparison was posted and the challenge period passed.
// The agent tells the cycle about each live decision and moves it on once a round.
import { join } from 'node:path';
import { brainFromVersion } from '../brain/claude-brain.js';
import type { CaseOutcome } from '../heir/compare.js';
import { HeirCycle } from '../heir/cycle.js';
import { BrainStore } from '../heir/store.js';
import { proposalStanding } from '../log/governance.js';
import type { Decision, DecisionInput, ProposalState } from '../types.js';
import type { Agent, Situation } from './agent.js';

export class HeirFlow {
  private cycle: HeirCycle | null = null;
  private latest: Situation | null = null;

  constructor(private readonly agent: Agent) {}

  /** The cycle is made on first use, so an agent with the heir switched off never touches the store. */
  private cycleNow(): HeirCycle | null {
    const { parts } = this.agent;
    if (parts.dryRun || !parts.log || !parts.roles) return null;
    if (this.cycle) return this.cycle;
    const log = {
      // Ghost calls and the comparison go out through the agent's own publish, so a drill round labels them too.
      publish: (msg: Parameters<Agent['publish']>[0]) => this.agent.publish(msg),
      read: parts.log.read.bind(parts.log),
    };
    this.cycle = new HeirCycle({
      store: new BrainStore(parts.brainsDir),
      log,
      brainFor: (version) => brainFromVersion(version, parts.brain),
      outcomes: async (trialCase) => this.outcome(trialCase.input),
      stateOf: async (proposalId): Promise<ProposalState> => {
        const standing = this.latest?.gov ? proposalStanding(this.latest.gov, proposalId) : undefined;
        return standing?.state ?? 'waiting';
      },
      stateFile: join(parts.dataDir, 'heir', 'cycle.json'),
      ownerAccount: parts.roles.owner,
      ...(parts.tune.ghostSettleMs !== undefined ? { settleMs: parts.tune.ghostSettleMs } : {}),
      now: parts.now,
    });
    if (this.cycle.droppedOnStart) this.agent.note(`heir: ${this.cycle.droppedOnStart}`);
    return this.cycle;
  }

  private async outcome(input: DecisionInput): Promise<CaseOutcome[] | null> {
    return this.latest ? outcomesSince(input, this.latest) : null;
  }

  async saw(input: DecisionInput, decision: Decision, mode: 'screen' | 'review'): Promise<void> {
    const cycle = this.cycleNow();
    if (!cycle || cycle.where !== 'ghost') return;
    try {
      const trial = await cycle.saw(input, decision, mode);
      if (trial) {
        this.agent.report.modelCalls += 1;
        this.agent.note('heir: the candidate was shown the same records as the live version');
      }
    } catch (err) {
      this.agent.note(`heir: the candidate could not be shown this decision: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async tick(s: Situation): Promise<void> {
    this.latest = s;
    const cycle = this.cycleNow();
    if (!cycle || cycle.where === 'idle') return;
    try {
      const result = await cycle.tick();
      if (result.did === 'waiting' && result.phase === 'ghost') return;
      this.agent.note(`heir: ${result.did}${'comparison' in result ? ` (live ${result.comparison.scoreFrom.toFixed(2)}, candidate ${result.comparison.scoreTo.toFixed(2)}, ${result.comparison.scored.length} case(s) scored)` : ''}${'result' in result && !result.result.switched ? `: ${result.result.why}` : ''}`);
    } catch (err) {
      this.agent.note(`heir: the cycle could not move on: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Starts the ghost run of a stored candidate that was written from the live version and not tried yet. */
  async startNext(s: Situation): Promise<void> {
    this.latest = s;
    const cycle = this.cycleNow();
    if (!cycle || cycle.where !== 'idle') return;
    const store = new BrainStore(this.agent.parts.brainsDir);
    const live = store.activeHash();
    for (const hash of store.list()) {
      if (hash === live || this.agent.state.heirTried.includes(hash)) continue;
      let candidate;
      try {
        candidate = store.get(hash);
      } catch {
        continue;
      }
      if (candidate.meta.parent !== live) continue;
      this.agent.state.heirTried.push(hash);
      this.agent.save();
      try {
        const run = await cycle.begin(hash);
        this.agent.note(`heir: ghost run ${run.runId} started for version ${hash.slice(0, 12)}; it ends at ${run.endsAt.toISOString()} unless the owner ends it early on the public log`);
      } catch (err) {
        this.agent.note(`heir: the ghost run of ${hash.slice(0, 12)} could not start: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
  }

  get phase(): string {
    return this.cycle?.where ?? 'idle';
  }
}

/**
 * What happened after a case, for the comparison: one outcome for every venue the agent held at the case,
 * each venue once. The figures are an estimate from prices: each position left alone against the same money
 * taken out, over the time since the case. Null while nothing can be said yet.
 */
export function outcomesSince(input: DecisionInput, latest: Pick<Situation, 'at' | 'positions'>): CaseOutcome[] | null {
  const hours = (Date.parse(latest.at) - Date.parse(input.now)) / 3_600_000;
  if (!(hours > 0)) return null;
  const held = input.positions.filter((p, i, all) => p.open && all.findIndex((q) => q.venueId === p.venueId) === i);
  if (held.length === 0) return null;
  return held.map((then) => {
    const now = latest.positions.find((p) => p.venueId === then.venueId);
    return {
      venueId: then.venueId,
      inPnlUsd: now?.open ? now.valueUsd - then.valueUsd : 0,
      outPnlUsd: 0,
      moveCostUsd: 0.25,
      horizonHours: hours,
      basis: `The position's dollar value then and now, read from the venue; ${hours.toFixed(2)} hours apart.`,
      estimate: true,
    };
  });
}
