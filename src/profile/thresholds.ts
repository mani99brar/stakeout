// The judgement settings a grade is worked out from, and the one place a letter is assigned.
import type { Grade, Scores, Thresholds } from '../types.js';
import defaults from './thresholds.default.json' with { type: 'json' };

const SCORE_KEYS = ['security', 'price', 'profit', 'sentiment'] as const;

/** Throws with a plain reason when a thresholds object cannot be used. */
export function checkThresholds(t: Thresholds): Thresholds {
  let sum = 0;
  for (const k of SCORE_KEYS) {
    const w = t.weights?.[k];
    if (typeof w !== 'number' || !Number.isFinite(w) || w < 0 || w > 1) throw new Error(`thresholds: weight "${k}" must be a number from 0 to 1`);
    sum += w;
  }
  if (Math.abs(sum - 1) > 1e-6) throw new Error(`thresholds: weights must sum to 1, got ${sum}`);
  const g = t.gradeAtLeast;
  for (const k of ['A', 'B', 'C'] as const) {
    if (typeof g?.[k] !== 'number' || !Number.isFinite(g[k]) || g[k] < 0 || g[k] > 100) throw new Error(`thresholds: cut-off "${k}" must be a number from 0 to 100`);
  }
  if (!(g.A > g.B && g.B > g.C)) throw new Error('thresholds: cut-offs must fall from A to C');
  if (typeof t.unsureBand !== 'number' || !Number.isFinite(t.unsureBand) || t.unsureBand < 0) throw new Error('thresholds: unsureBand must be 0 or more');
  if (typeof t.reenterAfterHours !== 'number' || !Number.isFinite(t.reenterAfterHours) || t.reenterAfterHours < 0) throw new Error('thresholds: reenterAfterHours must be 0 or more');
  return t;
}

export const DEFAULT_THRESHOLDS: Thresholds = checkThresholds(defaults as Thresholds);

/** The four scores combined by weight, 0 to 100, kept to one decimal. */
export function weightedScore(scores: Scores, t: Thresholds): number {
  const raw = SCORE_KEYS.reduce((acc, k) => acc + scores[k] * t.weights[k], 0);
  return Math.round(raw * 10) / 10;
}

export function gradeFor(weighted: number, t: Thresholds): Grade {
  if (weighted >= t.gradeAtLeast.A) return 'A';
  if (weighted >= t.gradeAtLeast.B) return 'B';
  if (weighted >= t.gradeAtLeast.C) return 'C';
  return 'D';
}

/** True when the weighted score sits within the unsure band of any cut-off: the letter could go either way. */
export function nearCutOff(weighted: number, t: Thresholds): boolean {
  return (['A', 'B', 'C'] as const).some((k) => Math.abs(weighted - t.gradeAtLeast[k]) <= t.unsureBand);
}
