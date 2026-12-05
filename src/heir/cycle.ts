// One heir cycle from end to end, for the agent's main loop to drive with three calls:
//
//   begin(hash)            start the ghost run of a stored candidate
//   saw(input, decision)   after every live decision: show the candidate the same input
//   tick()                 now and then: close the run, post the comparison, and switch once it is in force
//
// The cycle keeps its place in a small state file, so a restart in the middle of a six-hour run loses nothing.
// Everything it may touch is handed in: a store, a log, a way to build a Brain from a version, a source of
// outcomes and a way to ask what state a proposal is in.
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Brain, Decision, DecisionInput, LeashTools, Proposal, PublicLog } from '../types.js';
import { canonical, fromCanonical } from './canon.js';
import { CHALLENGE_MS, type Comparison, type OutcomeSource, type Scorer, compareVersions, publishProposal } from './compare.js';
import { GHOST_RUN_MS, GhostRun, type Start, type TrialCase } from './ghost.js';
import { replayInputs, withReplayOutcomes } from './replays.js';
import { type BrainStore, type StoredVersion, writeAtomic } from './store.js';
import { type ProposalStateOf, type TakeoverResult, takeOver } from './takeover.js';
import type { BrainVersion } from './version.js';

export interface CycleDeps {
  store: BrainStore;
  log: PublicLog;
  /**
   * Builds a Brain that answers as that version. Pass `(v) => brainFromVersion(v, options)` from
   * src/brain/claude-brain.ts, with the same options the live Brain was built with, so that a candidate is
   * tried on exactly the code and settings it would run with.
   */
  brainFor: (version: BrainVersion) => Brain;
  /**
   * The lookup tools a candidate asks for that the leash in force does not give, read when the comparison is
   * made. They go into the handover as owed. Absent: the comparison names none.
   */
  toolsOwed?: (candidateHash: string) => LeashTools | undefined;
  outcomes: OutcomeSource; // outcomes of live cases; replays bring their own
  stateOf: ProposalStateOf;
  stateFile: string; // where the cycle keeps its place, e.g. data/heir/cycle.json
  ownerAccount?: string; // 0.0.N; when given, the owner's public bypass can end a ghost run early
  scorer?: Scorer;
  ghostMs?: number; // default six hours; may be longer, never shorter
  /**
   * How long after the run ends the cycle waits for outcomes that are not known yet, before it compares on
   * the cases it has. Default one hour. Without this wait, a run whose outcomes arrive late would be decided
   * by its replays alone, or dropped for want of cases.
   */
  settleMs?: number;
  challengeMs?: number; // default four hours; may be longer, never shorter
  now?: () => Date;
}

export type Phase = 'idle' | 'ghost' | 'proposed';

export type TickResult =
  | { phase: 'idle'; did: 'nothing' }
  | { phase: 'ghost'; did: 'waiting'; endsAt: string }
  | { phase: 'ghost'; did: 'settling'; pending: string[]; until: string } // the run is over; some outcomes are not in yet
  | { phase: 'idle'; did: 'dropped'; comparison: Comparison } // the candidate did not score better
  | { phase: 'proposed'; did: 'proposed'; comparison: Comparison }
  | { phase: 'proposed'; did: 'waiting'; proposalId: string }
  | { phase: 'idle'; did: 'rejected'; proposalId: string }
  // A takeover that was refused for good leaves the cycle idle, with the reason in `result.why`.
  | { phase: 'idle' | 'proposed'; did: 'takeover'; result: TakeoverResult };

interface Saved {
  phase: Phase;
  candidateHash: string | null;
  run: string | null; // a GhostRun snapshot
  proposal: Proposal | null;
}

export class HeirCycle {
  private phase: Phase = 'idle';
  private run: GhostRun | null = null;
  private proposal: Proposal | null = null;
  /** Why the cycle saved before this start was given up on while loading, or null if there was nothing to give up. */
  readonly droppedOnStart: string | null = null;

  constructor(private readonly deps: CycleDeps) {
    // The policy sets both waiting periods. The owner's public bypass is the only way to end one early.
    if (deps.ghostMs !== undefined && !(deps.ghostMs >= GHOST_RUN_MS)) {
      throw new Error("a ghost run lasts at least six hours; only the owner's public bypass ends one early");
    }
    if (deps.challengeMs !== undefined && !(deps.challengeMs >= CHALLENGE_MS)) {
      throw new Error("a challenge period lasts at least four hours; only the owner's public bypass ends one early");
    }
    let text: string;
    try {
      text = readFileSync(deps.stateFile, 'utf8');
    } catch {
      return; // no state file: a fresh start
    }
    const saved = fromCanonical(text) as Saved;
    if (saved.run !== null && saved.candidateHash !== null) {
      let candidate: StoredVersion;
      try {
        candidate = deps.store.get(saved.candidateHash);
      } catch (err) {
        // A candidate that can no longer be read can never take over. Give the cycle up here: throwing
        // would stop the agent at every start, and keeping the state would block every later heir.
        this.droppedOnStart = `the candidate of the saved cycle could not be read: ${err instanceof Error ? err.message : String(err)}`;
        rmSync(deps.stateFile, { force: true });
        return;
      }
      this.run = GhostRun.resume(saved.run, { candidate, candidateBrain: deps.brainFor(candidate), log: deps.log, now: deps.now });
    }
    this.phase = saved.phase;
    this.proposal = saved.proposal;
  }

  get where(): Phase {
    return this.phase;
  }

  /** The ghost run under way, if any. */
  get ghostRun(): GhostRun | null {
    return this.run;
  }

  private save(): void {
    if (this.phase === 'idle') {
      rmSync(this.deps.stateFile, { force: true });
      return;
    }
    const saved: Saved = {
      phase: this.phase,
      candidateHash: this.run?.candidate.hash ?? null,
      run: this.run?.snapshot() ?? null,
      proposal: this.proposal,
    };
    mkdirSync(dirname(this.deps.stateFile), { recursive: true });
    writeAtomic(this.deps.stateFile, canonical(saved));
  }

  private reset(): void {
    this.phase = 'idle';
    this.run = null;
    this.proposal = null;
    this.save();
  }

  /**
   * Starts the ghost run of a candidate already in the store. The candidate must have been written from the
   * version that is active now. With `replayPolicy`, the labelled replays are put to both versions first.
   */
  async begin(candidateHash: string, opts: { replayPolicy?: string } = {}): Promise<GhostRun> {
    if (this.phase !== 'idle') throw new Error(`an heir cycle is already under way (${this.phase})`);
    const { store, log, now } = this.deps;
    const live = store.active();
    const candidate = store.get(candidateHash);
    if (candidate.meta.parent !== live.hash) throw new Error('the candidate was not written from the active version');
    const stamp = (now ?? (() => new Date()))().toISOString().slice(0, 19).replace(/[-:]/g, '');
    const run = new GhostRun({
      runId: `ghost-${stamp}-${candidate.hash.slice(0, 8)}`,
      live: live.config,
      candidate,
      candidateBrain: this.deps.brainFor(candidate),
      log,
      now,
      durationMs: this.deps.ghostMs,
    });
    this.run = run;
    this.phase = 'ghost';
    this.save();
    if (opts.replayPolicy !== undefined) {
      await run.replay(replayInputs(opts.replayPolicy), this.deps.brainFor(live));
      this.save();
    }
    return run;
  }

  /**
   * Call after every live decision, with the decision exactly as the live Brain returned it (not the cut-down
   * copy that goes on the log as a call). Outside a ghost run it does nothing.
   */
  async saw(input: DecisionInput, liveDecision: Decision, start: Start): Promise<TrialCase | null> {
    if (this.phase !== 'ghost' || this.run === null || this.run.isOver()) return null;
    const trialCase = await this.run.observe(input, liveDecision, start);
    this.save();
    return trialCase;
  }

  /** Moves the cycle on if it can be moved. Safe to call as often as you like. */
  async tick(): Promise<TickResult> {
    const { store, log, now } = this.deps;
    if (this.phase === 'ghost' && this.run !== null) {
      const run = this.run;
      if (this.deps.ownerAccount !== undefined && (await run.endEarlyOnBypass(this.deps.ownerAccount)) !== null) this.save();
      if (!run.isOver()) return { phase: 'ghost', did: 'waiting', endsAt: run.endsAt.toISOString() };
      const comparison = await compareVersions({
        run,
        outcomes: withReplayOutcomes(this.deps.outcomes),
        scorer: this.deps.scorer,
        challengeMs: this.deps.challengeMs,
        now,
        toolsOwed: this.deps.toolsOwed?.(run.candidate.hash),
      });
      const settleUntil = run.endsAt.getTime() + (this.deps.settleMs ?? 60 * 60_000);
      if (comparison.pending.length > 0 && (now ?? (() => new Date()))().getTime() < settleUntil) {
        return { phase: 'ghost', did: 'settling', pending: comparison.pending, until: new Date(settleUntil).toISOString() };
      }
      if (comparison.proposal === null) {
        this.reset();
        return { phase: 'idle', did: 'dropped', comparison };
      }
      await publishProposal(comparison, log); // if the log refuses, the cycle stays here and the next tick tries again
      this.proposal = comparison.proposal;
      this.phase = 'proposed';
      this.save();
      return { phase: 'proposed', did: 'proposed', comparison };
    }
    if (this.phase === 'proposed' && this.proposal !== null) {
      const proposal = this.proposal;
      const state = await this.deps.stateOf(proposal.id);
      if (state === 'rejected') {
        this.reset();
        return { phase: 'idle', did: 'rejected', proposalId: proposal.id };
      }
      if (state !== 'in-force') return { phase: 'proposed', did: 'waiting', proposalId: proposal.id };
      const result = await takeOver({ proposal, stateOf: async () => state, store, log, now });
      // Only a log that would not take the messages is worth another try. Any other refusal is final (the
      // version is gone, changed or stale), so the cycle ends here and a new candidate can be tried.
      if (result.switched || result.retry !== true) this.reset();
      return { phase: this.phase, did: 'takeover', result };
    }
    return { phase: 'idle', did: 'nothing' };
  }
}
