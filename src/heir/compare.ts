// The comparison: after a ghost run, both versions are scored over the same cases, and the better one is
// put forward. This module only proposes. A proposal changes nothing until it is in force; see takeover.ts.
import type { Decision, DecisionInput, Handover, LeashTools, LogRef, Proposal, PublicLog } from '../types.js';
import { hashOf } from './canon.js';
import type { GhostRun, TrialCase } from './ghost.js';

export const CHALLENGE_MS = 4 * 60 * 60_000; // four hours, the owner's ruling

/**
 * What happened after one case, in dollars over a set horizon. It comes from whoever keeps score of real
 * positions (or from a replay's canned figures) and is handed in; this module does not work it out.
 */
export interface CaseOutcome {
  venueId: string; // the venue these figures are about
  inPnlUsd: number; // the position left alone: the ghost. Fees earned are included.
  outPnlUsd: number; // the same money taken out at the decision time and held idle
  moveCostUsd: number; // what one full move in or out costs: network fees and slippage
  horizonHours: number;
  basis: string; // how the figures were reached, in plain words
  estimate: boolean; // true when the figures are worked out from prices, not read from the agent's own books
}

/**
 * Returns the outcome of a case, or null if it is not known yet. A case with no outcome is left out. Where the
 * agent held several venues, it returns one outcome for each, and each venue is scored once; an empty list
 * counts as not known yet.
 */
export type OutcomeSource = (trialCase: TrialCase) => Promise<CaseOutcome | readonly CaseOutcome[] | null>;

/**
 * One version's answer to one case, with what then happened in one venue. A case where several venues were
 * held gives one entry per venue, all with the same case id. `decision` is null if it gave no usable answer.
 */
export interface ScoreEntry {
  caseId: string;
  input: DecisionInput;
  decision: Decision | null;
  outcome: CaseOutcome;
}

/** Turns one version's answers over a run into a single number. Higher is better. */
export type Scorer = (entries: readonly ScoreEntry[]) => number | Promise<number>;

export interface DollarsSavedOptions {
  falseAlarmPenaltyUsd?: number; // charged for each move out that saved nothing; default $5
  noAnswerPenaltyUsd?: number; // charged for each case a version failed to answer; default $5
}

/**
 * The share of the position in the scored venue before and after a decision: 0 is fully out, 1 is fully in.
 * No answer, or an answer about some other venue, leaves this venue as it was.
 */
function exposureAfter(entry: ScoreEntry): { before: number; after: number } {
  const d = entry.decision;
  const before = entry.input.positions.some((p) => p.venueId === entry.outcome.venueId && p.open) ? 1 : 0;
  if (!d || d.venueId !== entry.outcome.venueId) return { before, after: before };
  switch (d.word) {
    case 'STAY':
      return { before, after: before };
    case 'LEAVE':
      return { before, after: 0 };
    case 'PARTIAL':
      // With no fraction given, the policy's default applies: half comes out.
      return { before, after: before * (1 - (d.fractionBps ?? 5000) / 10_000) };
    case 'RE-ENTER':
      // In exit-only mode the leash check refuses every entry, so the word changes nothing.
      return { before, after: entry.input.leash.exitOnly ? before : 1 };
  }
}

/**
 * The default score: dollars saved against the ghost, less a penalty for false alarms.
 *
 * The ghost is the position left alone, so a version that keeps the whole position scores zero on a case.
 * Taking a share out earns that share of (out - in), and every move pays its cost. A move out that saved
 * nothing is a false alarm and pays a flat penalty on top, because a false alarm costs more than its fees:
 * it spends the owner's trust.
 */
export function dollarsSaved(opts: DollarsSavedOptions = {}): Scorer {
  const falseAlarm = opts.falseAlarmPenaltyUsd ?? 5;
  const noAnswer = opts.noAnswerPenaltyUsd ?? 5;
  return (entries) => {
    let total = 0;
    const charged = new Set<string>(); // a case with several venues pays the no-answer penalty once
    for (const entry of entries) {
      const { before, after } = exposureAfter(entry);
      const o = entry.outcome;
      const gap = o.outPnlUsd - o.inPnlUsd; // what being out was worth, compared with the ghost
      total += (1 - after) * gap - Math.abs(after - before) * o.moveCostUsd;
      if (after < before && gap <= 0) total -= falseAlarm;
      if (entry.decision === null && !charged.has(entry.caseId)) {
        charged.add(entry.caseId);
        total -= noAnswer;
      }
    }
    return Math.round(total * 100) / 100;
  };
}

export interface Comparison {
  runId: string;
  scored: string[]; // ids of the cases both scores cover, in order
  leftOut: { id: string; why: string }[]; // cases that could not be scored, each with the reason
  pending: string[]; // those among them left out only because their outcome is not known yet
  unanswered: { id: string; why: string }[]; // scored cases the candidate gave no judgement of its own on
  scoreFrom: number; // the live version
  scoreTo: number; // the candidate
  better: boolean; // the candidate answered every scored case itself and scored strictly higher
  handover: Handover;
  proposal: Proposal | null; // present only when the candidate is better
}

export interface CompareOptions {
  run: GhostRun;
  outcomes: OutcomeSource;
  scorer?: Scorer;
  now?: () => Date;
  challengeMs?: number; // default four hours
  approvedBy?: Handover['approvedBy'];
  allowUnfinished?: boolean; // tests only: compare before the run's period is over
  /**
   * The tools the candidate asks for that the leash does not give (its ghost run used the deep review's; the
   * writer's were only asked for). The handover says them, so the comparison on the log names what is owed
   * before the heir may use it.
   */
  toolsOwed?: LeashTools;
}

/**
 * Scores both versions over the run and, if the candidate is strictly better, drafts the handover proposal.
 * A candidate that left any scored case unanswered is never put forward, whatever the scores say: on a case
 * where acting cost money, saying nothing can outscore a wrong answer, and silence must not win a trial.
 *
 * A case counts only if both answers are on the public log, the live version's own answer is known (not a
 * plain rule's) and its outcome is known. A case the candidate failed to answer still counts, against the candidate. The trial's
 * fingerprint covers every counted case: its id, how it was put, and the hash of its full input.
 */
export async function compareVersions(opts: CompareOptions): Promise<Comparison> {
  const { run } = opts;
  if (!run.isOver() && opts.allowUnfinished !== true) throw new Error('the ghost run is not over yet');
  const now = (opts.now ?? (() => new Date()))();
  const scorer = opts.scorer ?? dollarsSaved();

  const from: ScoreEntry[] = [];
  const to: ScoreEntry[] = [];
  const counted: TrialCase[] = [];
  const leftOut: Comparison['leftOut'] = [];
  const pending: string[] = [];
  const unanswered: Comparison['unanswered'] = [];
  for (const c of run.cases()) {
    if (c.unpublished !== undefined) {
      leftOut.push({ id: c.id, why: c.unpublished });
      continue;
    }
    if (c.live === null) {
      leftOut.push({ id: c.id, why: `no live answer to compare with: ${c.liveFault ?? 'none recorded'}` });
      continue;
    }
    if (c.live.decidedBy.by === 'rule') {
      // A plain rule fires the same way whichever version holds the seat, so it tells the two apart in nothing.
      leftOut.push({ id: c.id, why: `the live answer came from a plain rule (${c.live.decidedBy.rule}), not from the version` });
      continue;
    }
    const given = await opts.outcomes(c);
    const outcomes: readonly CaseOutcome[] = given === null ? [] : 'venueId' in given ? [given] : given;
    if (outcomes.length === 0) {
      leftOut.push({ id: c.id, why: 'the outcome is not known yet' });
      pending.push(c.id);
      continue;
    }
    const venues = new Set<string>();
    for (const outcome of outcomes) {
      if (venues.has(outcome.venueId)) throw new Error(`case ${c.id} has two outcomes for ${outcome.venueId}; each venue is scored once`);
      venues.add(outcome.venueId);
      for (const n of [outcome.inPnlUsd, outcome.outPnlUsd, outcome.moveCostUsd]) {
        if (!Number.isFinite(n)) throw new Error(`case ${c.id} has an outcome that is not a number`);
      }
    }
    if (given !== null && !('venueId' in given)) {
      // A list speaks for every venue held at the case: one missing, or one not held, and the case waits.
      const held = new Set(c.input.positions.filter((p) => p.open).map((p) => p.venueId));
      if (held.size !== venues.size || [...held].some((id) => !venues.has(id))) {
        leftOut.push({ id: c.id, why: 'the outcome does not cover exactly the venues held at the case' });
        pending.push(c.id);
        continue;
      }
    }
    counted.push(c);
    for (const outcome of outcomes) from.push({ caseId: c.id, input: c.input, decision: c.live, outcome });
    // A candidate that fell back to a rule gave no judgement of its own; that counts as no answer, so a
    // version cannot duck a hard case by failing to answer it.
    const own = c.candidate?.decidedBy.by === 'model' ? c.candidate : null;
    if (own === null) {
      const rule = c.candidate?.decidedBy.by === 'rule' ? c.candidate.decidedBy.rule : null;
      unanswered.push({ id: c.id, why: rule !== null ? `it fell back to a plain rule (${rule})` : (c.candidateFault ?? 'no answer recorded') });
    }
    for (const outcome of outcomes) to.push({ caseId: c.id, input: c.input, decision: own, outcome });
  }

  const scoreFrom = await scorer(from);
  const scoreTo = await scorer(to);
  if (!Number.isFinite(scoreFrom) || !Number.isFinite(scoreTo)) throw new Error('the scorer returned something that is not a number');
  const better = counted.length > 0 && unanswered.length === 0 && scoreTo > scoreFrom;

  const handover: Handover = {
    at: now.toISOString(),
    from: run.live,
    to: run.candidate.config,
    proposedBy: 'the agent',
    trial: {
      casesHash: hashOf(counted.map((c) => ({ id: c.id, start: c.start, replay: c.replay, inputHash: c.inputHash }))),
      scoreFrom,
      scoreTo,
    },
    approvedBy: opts.approvedBy ?? 'owner',
    ...(opts.toolsOwed && opts.toolsOwed.review.length + opts.toolsOwed.writer.length > 0 ? { toolsOwed: opts.toolsOwed } : {}),
  };
  const proposal: Proposal | null = better
    ? {
        id: `heir:${run.runId}`,
        kind: 'heir',
        at: now.toISOString(),
        challengeEndsAt: new Date(now.getTime() + (opts.challengeMs ?? CHALLENGE_MS)).toISOString(),
        body: { kind: 'heir', handover },
      }
    : null;

  return { runId: run.runId, scored: counted.map((c) => c.id), leftOut, pending, unanswered, scoreFrom, scoreTo, better, handover, proposal };
}

/** Posts the proposal, which opens its challenge period. Returns null when there is nothing to propose. */
export async function publishProposal(comparison: Comparison, log: PublicLog): Promise<LogRef | null> {
  if (comparison.proposal === null) return null;
  return log.publish({ v: 1, type: 'proposal', proposal: comparison.proposal });
}
