// A grade with memory. A profile's own letter is what one read gives; it flips whenever a score
// wanders across a line, and each flip moves money, at a cost in fees that a small position
// takes weeks to earn back. `steadyGrade` turns the run of reads into the letter money follows:
//
//   - Up, only after the score has stayed above a line by the margin for a stated time.
//   - Down, only after the score has been below a line by the margin on two reads in a row.
//   - To D at once, with no margin and no wait, on a finding that blocks: a frozen or paused
//     token, a dollar token off its dollar, a drained protocol, a nearly empty pool.
//   - Not at all on a read that is not current (an input could not be read). The letter and the
//     scores of the last current read are held for a stated time; after that the cautious read
//     is followed, downward only.
//
// The raw letter and score stay in the profile for the public record. Everything here is pure:
// the previous state and a profile go in, the next state comes out, and the state is plain JSON
// so that it survives a restart.
import type { Grade, RiskProfile, Scores, Thresholds } from '../types.js';
import type { GradedProfile, OpenFinding } from './score.js';
import { checkThresholds, gradeFor, weightedScore } from './thresholds.js';

export interface SteadyRules {
  marginPoints: number; // how far past a line the score must be before the letter moves
  upAfterMs: number; // an upward move needs reads past the line, in a row, spanning at least this long
  downAfterReads: number; // a downward move needs this many reads past the line in a row
  holdNotCurrentMs: number; // how long the letter and scores are held while reads are not current
  unsureForMs: number; // how long after it is first seen a finding that needs judging makes the venue "unsure"
}

/** The rules in force. The margin starts at 3 points, the width of the old unsure band. */
export const STEADY_RULES: SteadyRules = {
  marginPoints: 3,
  upAfterMs: 30 * 60_000,
  downAfterReads: 2,
  holdNotCurrentMs: 6 * 60 * 60_000,
  unsureForMs: 6 * 60 * 60_000,
};

export interface SteadyGrade {
  v: 1;
  venueId: string;
  grade: Grade; // the letter money follows
  since: string; // when that letter was set
  at: string; // the read this state was last worked out from
  why: string; // one plain sentence: what this read did to the letter, and why
  /** What the last read alone gave, for the record. */
  raw: { grade: Grade; weighted: number; scores: Scores; current: boolean; blocked: boolean };
  /** The scores money follows: the read's own when it is current, the last current read's while a hold lasts. */
  scores: Scores;
  lastCurrent?: { at: string; weighted: number; scores: Scores };
  heldSince?: string; // set while reads are not current: when the first of that run was made
  /** A move that has begun to show and is not yet confirmed. */
  pending?: { direction: 'up' | 'down'; to: Grade; since: string; reads: number };
  /** Findings that need judging, each with when it was first seen. `open` is false once a read no longer shows it. */
  judging: { id: string; what: string; since: string; open: boolean }[];
  /**
   * True while a finding that needs judging is new: first seen less than `unsureForMs` ago and
   * still open. A finding that has stood longer is no longer news; it is already in the scores.
   * Where the score sits never makes a venue unsure.
   */
  unsure: boolean;
}

const RANK: Record<Grade, number> = { A: 3, B: 2, C: 1, D: 0 };
const better = (a: Grade, b: Grade): boolean => RANK[a] > RANK[b];
const nearer = (a: Grade, b: Grade, to: Grade): Grade => (Math.abs(RANK[a] - RANK[to]) <= Math.abs(RANK[b] - RANK[to]) ? a : b);
const minutes = (ms: number): string => `${Math.round(ms / 60_000)} minutes`;
const hours = (ms: number): string => `${+(ms / 3_600_000).toFixed(1)} hours`;

/** The score a letter needs before money moves up to it, and the score under which money leaves it. */
export function steadyLines(grade: Grade, thresholds: Thresholds, rules: SteadyRules = STEADY_RULES): { upAt?: number; downBelow?: number } {
  const g = thresholds.gradeAtLeast;
  const next: Record<Grade, number | undefined> = { A: undefined, B: g.A, C: g.B, D: g.C };
  const own: Record<Grade, number | undefined> = { A: g.A, B: g.B, C: g.C, D: undefined };
  const up = next[grade];
  const down = own[grade];
  return { ...(up !== undefined ? { upAt: up + rules.marginPoints } : {}), ...(down !== undefined ? { downBelow: down - rules.marginPoints } : {}) };
}

/**
 * A state to start from when only the letter in force is known, for example the last one
 * published on the log before a restart. `at` is when that letter was set and must be earlier
 * than the next read. It carries no measured scores (they are zeros here, and never used): it is
 * only ever the `previous` of the next call to `steadyGrade`.
 */
export function steadyFromLetter(venueId: string, grade: Grade, at: string): SteadyGrade {
  if (!Number.isFinite(Date.parse(at))) throw new Error(`steadyFromLetter: not a time: ${at}`);
  const none: Scores = { security: 0, price: 0, profit: 0, sentiment: 0 };
  return {
    v: 1,
    venueId,
    grade,
    since: at,
    at,
    why: `Carried over: grade ${grade} was the letter in force.`,
    raw: { grade, weighted: 0, scores: none, current: false, blocked: false },
    scores: none,
    judging: [],
    unsure: false,
  };
}

/**
 * The letter to act on after one more read.
 *
 * `previous` is what this function returned for the same venue last time (undefined on the first
 * read). `profile` is the new read: a graded profile, or any risk profile, whose weighted score is
 * then worked out from its four scores. A read older than `previous` changes nothing.
 */
export function steadyGrade(previous: SteadyGrade | undefined, profile: RiskProfile | GradedProfile, thresholds: Thresholds, rules: SteadyRules = STEADY_RULES): SteadyGrade {
  checkThresholds(thresholds);
  const venueId = profile.venue.id;
  if (previous && previous.venueId !== venueId) throw new Error(`steadyGrade: the previous state is for ${previous.venueId}, the profile is for ${venueId}`);
  const at = profile.at;
  const now = Date.parse(at);
  if (!Number.isFinite(now)) throw new Error(`steadyGrade: the profile of ${venueId} has no usable time`);
  if (previous && now <= Date.parse(previous.at)) return previous;

  const graded = profile as Partial<GradedProfile>;
  const weighted = typeof graded.weighted === 'number' && Number.isFinite(graded.weighted) ? graded.weighted : weightedScore(profile.scores, thresholds);
  // SPEC rule 9: a finding that blocks makes the grade D whatever the weights say, with no delay.
  const blocked = graded.forcedD === true || profile.factors.some((f) => f.concern === 'blocking');
  const current = graded.current !== false;
  const m = rules.marginPoints;

  // Findings that need judging keep the time they were first seen. One that has gone is kept
  // (closed) until its window has passed, so that a finding flickering on and off is not new each time.
  const open: OpenFinding[] = blocked ? [] : (graded.needsJudging ?? []);
  const judging: SteadyGrade['judging'] = open.map((o) => ({ id: o.id, what: o.what, since: previous?.judging.find((j) => j.id === o.id)?.since ?? at, open: true }));
  for (const j of previous?.judging ?? []) {
    if (!judging.some((x) => x.id === j.id) && now - Date.parse(j.since) < rules.unsureForMs) judging.push({ ...j, open: false });
  }
  const unsure = judging.some((j) => j.open && now - Date.parse(j.since) < rules.unsureForMs);

  const base = {
    v: 1 as const,
    venueId,
    at,
    raw: { grade: profile.grade, weighted, scores: profile.scores, current, blocked },
    judging,
    unsure,
  };
  const lastCurrent = current ? { at, weighted, scores: profile.scores } : previous?.lastCurrent;
  const keep = lastCurrent ? { lastCurrent } : {};

  if (blocked) {
    return {
      ...base,
      ...keep,
      grade: 'D',
      since: previous?.grade === 'D' ? previous.since : at,
      why: 'Grade D at once: a finding that blocks is on record, and no margin or wait applies to it.',
      scores: profile.scores,
    };
  }

  if (!previous) {
    // A first read starts on the cautious side of every line: the letter whose line the score
    // clears by the margin. Entering is a move up from nothing, and it follows the same rule.
    const grade = gradeFor(weighted - m, thresholds);
    return {
      ...base,
      ...keep,
      grade,
      since: at,
      why: `First read: ${weighted} clears the line for ${grade === 'D' ? 'no letter above D' : grade} by the margin of ${m} points.${current ? '' : ' The read is not current, so its scores are cautious guesses.'}`,
      scores: profile.scores,
      ...(current ? {} : { heldSince: at }),
    };
  }

  const letter = previous.grade;
  const stay = { grade: letter, since: previous.since };

  if (!current) {
    // A read with an input missing says nothing new. It never raises the letter, it does not
    // count toward a move, and a move that had begun to show starts over after it. While the
    // hold lasts money follows the scores of the last current read. The hold has an end,
    // counted from that last current read: unknown for long enough is treated as unknown.
    const heldSince = previous.heldSince ?? at;
    const heldFor = now - Date.parse(previous.lastCurrent?.at ?? heldSince);
    if (heldFor < rules.holdNotCurrentMs) {
      return {
        ...base,
        ...keep,
        ...stay,
        why: `Held at ${letter}: this read is not current (an input could not be read), so it moves nothing. The hold ends ${hours(rules.holdNotCurrentMs)} after the last current read.`,
        scores: previous.lastCurrent?.scores ?? profile.scores,
        heldSince,
      };
    }
    const cautious = gradeFor(weighted, thresholds);
    const lower = better(letter, cautious);
    return {
      ...base,
      ...keep,
      grade: lower ? cautious : letter,
      since: lower ? at : previous.since,
      why: lower
        ? `Down to ${cautious}: no current read for ${hours(heldFor)}, so the cautious read (${weighted}) is followed.`
        : `Still ${letter}: no current read for ${hours(heldFor)}; the cautious read (${weighted}) does not put it lower.`,
      scores: profile.scores,
      heldSince,
    };
  }

  // A current read. The letter moves up only past a line plus the margin, down only past a line
  // minus the margin, and in both cases only once the move has been confirmed.
  const upTo = gradeFor(weighted - m, thresholds);
  const downTo = gradeFor(weighted + m, thresholds);
  const direction: 'up' | 'down' | undefined = better(upTo, letter) ? 'up' : better(letter, downTo) ? 'down' : undefined;
  if (!direction) {
    const lines = steadyLines(letter, thresholds, rules);
    const room = [lines.upAt !== undefined ? `up at ${lines.upAt}` : '', lines.downBelow !== undefined ? `down under ${lines.downBelow}` : ''].filter(Boolean).join(', ');
    return { ...base, ...keep, ...stay, why: `Still ${letter}: the score (${weighted}) has not cleared a line by the margin of ${m} points (${room}).`, scores: profile.scores };
  }

  const target = direction === 'up' ? upTo : downTo;
  const run = previous.pending?.direction === direction ? previous.pending : undefined;
  const reads = (run?.reads ?? 0) + 1;
  const since = run?.since ?? at;
  // Over a run of reads the move goes only as far as every read agreed on.
  const to = run ? nearer(run.to, target, letter) : target;
  const lasted = now - Date.parse(since);
  const confirmed = direction === 'down' ? reads >= rules.downAfterReads : reads >= 2 && lasted >= rules.upAfterMs;
  if (confirmed) {
    return {
      ...base,
      ...keep,
      grade: to,
      since: at,
      why:
        direction === 'up'
          ? `Up from ${letter} to ${to}: the score (${weighted}) has stayed above the ${to} line by ${m} points for ${minutes(lasted)}.`
          : `Down from ${letter} to ${to}: the score (${weighted}) has been below the ${letter} line by ${m} points on ${reads} reads in a row.`,
      scores: profile.scores,
    };
  }
  return {
    ...base,
    ...keep,
    ...stay,
    why:
      direction === 'up'
        ? `Still ${letter}: the score (${weighted}) is above the ${to} line by ${m} points, for ${minutes(lasted)} so far; it moves up after ${minutes(rules.upAfterMs)}.`
        : `Still ${letter}: the score (${weighted}) is below the ${letter} line by ${m} points on this read; one more such read moves it to ${to}.`,
    scores: profile.scores,
    pending: { direction, to, since, reads },
  };
}

/** A profile as money and the model should read it, with the read's own letter and scores kept beside. */
export type SteadiedProfile<P extends RiskProfile> = P & {
  rawGrade: Grade; // the letter this read alone gives
  rawScores: Scores; // the scores this read alone gives
  unsure: boolean; // a new finding is waiting to be judged
  steady: SteadyGrade;
};

/**
 * The profile to hand to everything that acts: the allocator, the leash check, the plain rules
 * and the model. Its `grade` is the steady letter and its `scores` are the ones money follows;
 * the raw letter, the raw scores and the full steady state ride along for the public record.
 */
export function forMoney<P extends RiskProfile>(profile: P, steady: SteadyGrade): SteadiedProfile<P> {
  if (steady.venueId !== profile.venue.id) throw new Error(`forMoney: the steady grade is for ${steady.venueId}, the profile is for ${profile.venue.id}`);
  const same = steady.grade === profile.grade;
  const lead = same ? '' : `Acting on grade ${steady.grade}, in force since ${steady.since}; this read alone gives ${profile.grade}. ${steady.why} `;
  return {
    ...profile,
    grade: steady.grade,
    scores: steady.scores,
    summary: `${lead}${profile.summary}`,
    unsure: steady.unsure,
    rawGrade: profile.grade,
    rawScores: profile.scores,
    steady,
  };
}
