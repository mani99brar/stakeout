// The heir: a new version of the judgement runs as a ghost beside the live one, sees every live
// decision, and takes over only after its comparison was posted and the challenge period passed.
// The agent tells the cycle about each live decision and moves it on once a round.
//
// The agent also drafts its own heir. At the hourly pass, once a day at most, when enough of the live
// version's calls are scored and some were wrong, it asks the writer for a candidate from that record, keeps
// it, and says so on the public log; the next step then starts its ghost run. The owner's public order
// `draft-heir` asks for a draft at once, without the day's wait or the count.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainFromVersion } from '../brain/claude-brain.js';
import { DEFAULT_SETTINGS } from '../brain/settings.js';
import { LIMITS, NETWORKS } from '../config.js';
import { type AskClaude, type ClaudeAnswer, askClaude } from '../heir/claude.js';
import type { CaseOutcome } from '../heir/compare.js';
import { HeirCycle } from '../heir/cycle.js';
import { type BuiltRecord, buildTrackRecord, recordCounts } from '../heir/record.js';
import { BrainStore, type StoredVersion } from '../heir/store.js';
import { writeCandidate } from '../heir/writer.js';
import { proposalStanding } from '../log/governance.js';
import type { Decision, DecisionInput, CandidateRecord, ProposalState } from '../types.js';
import type { Agent, Situation } from './agent.js';
import type { Parts } from './parts.js';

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

  /**
   * The hourly step before `startNext`: drafts a candidate when one is due, or when the owner ordered one.
   * Nothing here moves money; the draft is only kept and announced. A dry run drafts nothing.
   */
  async draftNext(s: Situation): Promise<void> {
    this.latest = s;
    const cycle = this.cycleNow();
    if (!cycle) return;
    try {
      await this.draftWith(s, cycle);
    } catch (err) {
      this.agent.note(`heir: no draft this pass: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async draftWith(s: Situation, cycle: HeirCycle): Promise<void> {
    const { parts, state } = this.agent;
    const d = (state.ownDrafts ??= { since: s.at });
    if (d.unannounced && !(await this.announce(s))) return;

    // The owner's orders since the agent began keeping drafts, not yet applied. Several count as one.
    const orders = (s.gov?.ownerNotes ?? []).filter(
      (n) => n.what === 'draft-heir' && n.ref.sequenceNumber > (d.ordersThrough ?? 0) && Date.parse(n.ref.consensusAt) >= Date.parse(d.since),
    );
    const order = orders.at(-1);
    if (cycle.where !== 'idle') {
      if (order) this.agent.note(`heir: the owner's order to draft (message #${order.ref.sequenceNumber}) waits: a trial is under way`);
      return;
    }
    const store = new BrainStore(parts.brainsDir);
    const live = store.active();
    if (this.untriedChildOf(store, live.hash)) {
      if (order) this.agent.note(`heir: the owner's order to draft (message #${order.ref.sequenceNumber}) waits: a draft of the live version is kept and not tried yet`);
      return;
    }
    const built = this.record(s, live);

    if (order) {
      d.ordersThrough = Math.max(...orders.map((o) => o.ref.sequenceNumber));
      this.agent.save();
      if (built.record.outcomes.length === 0) {
        this.agent.note(
          `heir: the owner's order to draft (message #${order.ref.sequenceNumber}) is refused: none of the live version's calls is scored yet ` +
            `(${built.pending.length} waiting for their time, ${built.leftOut.length} left out)`,
        );
        return;
      }
      await this.draft(s, store, live, built, order.ref.sequenceNumber);
      return;
    }

    const due = Date.parse(d.lastAt ?? d.since) + LIMITS.heirWriteEveryHours * parts.tune.hourlyMs;
    if (Date.parse(s.at) < due) return;
    const scored = built.record.outcomes;
    if (scored.length < LIMITS.heirMinScoredCalls) return;
    if (!scored.some((o) => o.result !== 'right')) return; // every call was right: nothing to draft from, and no model call
    if (built.fingerprint === d.lastRecord) return; // a draft was already tried on exactly this record
    await this.draft(s, store, live, built);
  }

  /** The live version's record, from the calls on the log, the books kept at them and the price series. */
  private record(s: Situation, live: StoredVersion): BuiltRecord {
    const { agent } = this;
    return buildTrackRecord({
      live: live.config,
      calls: agent.record.calls,
      books: agent.upkeep.heirBooks(),
      series: agent.upkeep.seriesSoFar(),
      tokens: agent.upkeep.tokenTable(s),
      dollarToken: NETWORKS[agent.parts.network].tokens.usdc,
      now: s.at,
    });
  }

  private untriedChildOf(store: BrainStore, liveHash: string): boolean {
    return store.list().some((hash) => {
      if (hash === liveHash || this.agent.state.heirTried.includes(hash)) return false;
      try {
        return store.get(hash).meta.parent === liveHash;
      } catch {
        return false;
      }
    });
  }

  /** Asks the writer once. The attempt is on disk before the model is asked: it is never retried on the same record. */
  private async draft(s: Situation, store: BrainStore, live: StoredVersion, built: BuiltRecord, order?: number): Promise<void> {
    const { agent } = this;
    const { parts, state } = agent;
    const d = state.ownDrafts!;
    d.lastAt = s.at;
    d.lastRecord = built.fingerprint;
    agent.save();
    const counts = recordCounts(built);
    agent.note(
      `heir: drafting the next version from ${counts.scored} scored call(s): ${counts.misses} miss(es), ${counts.falseAlarms} false alarm(s), ${counts.leftOut} left out` +
        (order !== undefined ? ` (the owner's order, message #${order})` : ''),
    );
    const ask = parts.heirAsk ?? writerAsk(parts);
    let answer: ClaudeAnswer | undefined;
    let asked = false;
    const result = await writeCandidate({
      parent: live,
      record: built.record,
      policy: parts.policy.text,
      writerModel: live.model,
      store,
      now: parts.now,
      // The round waits for the writer: it gets no longer than a deep review.
      timeoutMs: parts.brain.settings?.reviewTimeoutMs ?? DEFAULT_SETTINGS.reviewTimeoutMs,
      ask: async (a) => {
        asked = true;
        answer = await ask(a);
        return answer;
      },
    });
    if (asked) agent.report.modelCalls += 1;
    if (answer) await agent.upkeep.bookWriterCall(s, answer, result.ok ? 'a draft kept' : 'a draft dropped');
    if (!result.ok || !result.stored) {
      const why = result.ok ? 'the draft was not kept' : result.dropped.join('; ');
      d.last = { at: s.at, ok: false, why: why.slice(0, 1000) };
      agent.save();
      agent.note(`heir: no draft this time, and none is tried again on this record: ${why}`);
      return;
    }
    const hash = result.stored.hash;
    d.last = { at: s.at, ok: true, why: result.why.slice(0, 1000), hash };
    d.unannounced = { hash, why: result.why, record: counts, ...(order !== undefined ? { order } : {}) };
    agent.save();
    agent.note(`heir: kept the draft ${hash.slice(0, 12)} (${result.changed.join(', ')} changed): ${result.why}`);
    await this.announce(s);
  }

  /** Says on the public log that a draft was kept. True once it is there; tried again at the next pass otherwise. */
  private async announce(s: Situation): Promise<boolean> {
    const { agent } = this;
    const d = agent.state.ownDrafts;
    const pending = d?.unannounced;
    if (!d || !pending) return true;
    const store = new BrainStore(agent.parts.brainsDir);
    let draft: StoredVersion;
    try {
      draft = store.get(pending.hash);
    } catch (err) {
      d.unannounced = undefined;
      agent.save();
      agent.note(`heir: the kept draft ${pending.hash.slice(0, 12)} can no longer be read and is not announced: ${err instanceof Error ? err.message : String(err)}`);
      return true;
    }
    const parent = draft.meta.parent && store.has(draft.meta.parent) ? store.get(draft.meta.parent) : null;
    if (!parent) {
      d.unannounced = undefined;
      agent.save();
      agent.note(`heir: the kept draft ${pending.hash.slice(0, 12)} has no parent in the store and is not announced`);
      return true;
    }
    const record: CandidateRecord = pending.record;
    try {
      await agent.publish({
        v: 1,
        type: 'heir-candidate',
        version: draft.config,
        parent: parent.config,
        why: pending.why.length > 1500 ? pending.why.slice(0, 1497) + '...' : pending.why,
        record,
        ...(pending.order !== undefined ? { order: pending.order } : {}),
        at: s.at,
      });
    } catch (err) {
      agent.note(`heir: the draft ${pending.hash.slice(0, 12)} is kept but its message did not reach the log; tried again at the next pass: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    d.unannounced = undefined;
    agent.save();
    return true;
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
      if (this.agent.state.ownDrafts?.unannounced?.hash === hash) continue; // a draft is tried only once it is public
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

/** The writer's way to the model: the `claude` tool, with the same login choice as the brain. */
function writerAsk(parts: Parts): AskClaude {
  const settings = parts.brain.settings ?? {};
  const bin = settings.bin ?? DEFAULT_SETTINGS.bin;
  if ((settings.login ?? DEFAULT_SETTINGS.login) === 'own-login') return (a) => askClaude({ ...a, bin });
  // A token login: an empty config directory of its own, so nothing of a user's settings or memory loads.
  return async (a) => {
    const dir = mkdtempSync(join(tmpdir(), 'stakeout-writer-'));
    try {
      return await askClaude({ ...a, bin, configDir: dir });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
