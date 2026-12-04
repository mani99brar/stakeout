// Drills: labelled findings and profiles a rehearsal may load on a test network, so that the agent
// has something to react to. Mainnet refuses them. A round that used any of them says so on every
// message it writes.
import { existsSync, readFileSync } from 'node:fs';
import type { Network } from '../config.js';
import type { Evidence, FactorKey, Grade, RiskFactor, RiskProfile, Scores, Signal } from '../types.js';

export interface DrillProfile {
  venueId: string;
  grade: Grade;
  scores: Scores;
  summary: string;
  factors?: RiskFactor[];
  // The keys of real findings this drill sets aside, so that they neither override the stated grade nor reach
  // the model. On testnet that is 'depth': no test pool meets the pool-size floor. A real blocking finding
  // whose key is not here still acts.
  waive?: FactorKey[];
}

export interface Drill {
  note: string; // what this rehearsal is, in plain words
  signals: Signal[];
  profiles: DrillProfile[];
}

export const DRILL_MARK = 'DRILL (a rehearsal, not a real finding):';

const GRADES: readonly string[] = ['A', 'B', 'C', 'D'];
const FACTOR_KEYS: readonly FactorKey[] = ['token-admin-keys', 'contract-control', 'pause-state', 'oracle', 'history', 'depth', 'activity', 'peg', 'network'];
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isEvidence = (v: unknown): v is Evidence => isRecord(v) && typeof v.what === 'string' && typeof v.url === 'string';
const CONCERNS: readonly string[] = ['none', 'low', 'medium', 'high', 'blocking'];
const isFactor = (v: unknown): v is RiskFactor =>
  isRecord(v) && (FACTOR_KEYS as readonly unknown[]).includes(v.key) && typeof v.finding === 'string' && CONCERNS.includes(String(v.concern)) && Array.isArray(v.evidence) && v.evidence.every(isEvidence);

/** Checks a drill and marks every piece of it. Throws on mainnet, whatever the drill holds. */
export function checkDrill(network: Network, raw: unknown): Drill {
  if (network !== 'testnet') throw new Error('drills load on a test network only; mainnet refuses them');
  if (!isRecord(raw) || raw.drill !== true) throw new Error('a drill file must say "drill": true');
  const note = typeof raw.note === 'string' && raw.note.trim() !== '' ? raw.note.trim() : 'a rehearsal';
  const signals: Signal[] = [];
  for (const s of Array.isArray(raw.signals) ? raw.signals : []) {
    if (!isRecord(s) || typeof s.id !== 'string' || typeof s.summary !== 'string' || typeof s.at !== 'string') throw new Error('a drill signal needs an id, a time and a summary');
    if (s.severity !== 'routine' && s.severity !== 'unusual' && s.severity !== 'alarm') throw new Error(`drill signal ${s.id}: unknown severity`);
    const evidence = Array.isArray(s.evidence) ? s.evidence.filter(isEvidence) : [];
    signals.push({
      id: s.id.startsWith('drill:') ? s.id : `drill:${s.id}`,
      at: s.at,
      watcher: 'drill',
      ...(typeof s.venueId === 'string' ? { venueId: s.venueId } : {}),
      severity: s.severity,
      summary: s.summary.startsWith(DRILL_MARK) ? s.summary : `${DRILL_MARK} ${s.summary}`,
      evidence,
    });
  }
  const profiles: DrillProfile[] = [];
  for (const p of Array.isArray(raw.profiles) ? raw.profiles : []) {
    if (!isRecord(p) || typeof p.venueId !== 'string' || typeof p.summary !== 'string' || !GRADES.includes(String(p.grade)) || !isRecord(p.scores)) {
      throw new Error('a drill profile needs a venue id, a grade, four scores and a summary');
    }
    const scores = p.scores as Record<string, unknown>;
    for (const key of ['security', 'price', 'profit', 'sentiment']) {
      const n = scores[key];
      if (typeof n !== 'number' || !(n >= 0 && n <= 100)) throw new Error(`drill profile ${p.venueId}: ${key} must be a score from 0 to 100`);
    }
    if (p.factors !== undefined && (!Array.isArray(p.factors) || !p.factors.every(isFactor))) {
      throw new Error(`drill profile ${p.venueId}: factors must be findings, each with a key (${FACTOR_KEYS.join(', ')}), a finding, a concern and evidence`);
    }
    if (p.waive !== undefined && (!Array.isArray(p.waive) || !p.waive.every((k) => (FACTOR_KEYS as readonly unknown[]).includes(k)))) {
      throw new Error(`drill profile ${p.venueId}: waive must list finding keys (${FACTOR_KEYS.join(', ')})`);
    }
    profiles.push({
      venueId: p.venueId,
      grade: p.grade as Grade,
      scores: scores as unknown as Scores,
      summary: p.summary.startsWith(DRILL_MARK) ? p.summary : `${DRILL_MARK} ${p.summary}`,
      ...(Array.isArray(p.factors) ? { factors: p.factors as RiskFactor[] } : {}),
      ...(Array.isArray(p.waive) ? { waive: [...new Set(p.waive as FactorKey[])] } : {}),
    });
  }
  return { note, signals, profiles };
}

/** Reads the drill file, or returns null when none is named or it is not there. */
export function loadDrill(network: Network, file: string | null): Drill | null {
  if (file === null) return null;
  if (network !== 'testnet') throw new Error('drills load on a test network only; mainnet refuses them');
  if (!existsSync(file)) return null;
  return checkDrill(network, JSON.parse(readFileSync(file, 'utf8')));
}

/** The real blocking findings a drill does not waive. While any stands, the drill's grade is not used. */
export function unwaivedBlocking(real: RiskProfile, drill: DrillProfile): RiskFactor[] {
  const waived = new Set(drill.waive ?? []);
  return real.factors.filter((f) => f.concern === 'blocking' && !waived.has(f.key));
}

/**
 * The venue's profile as the drill states it. The venue's reference, the time and the stake stay the real ones,
 * and so do the read's estimates (fee income, volatility, depth): a drill states a grade, not what the venue
 * earns, and without them the model would be shown no fee income at all.
 *
 * A real blocking finding the drill does not waive (a paused token, a frozen pool account) still acts: the
 * real profile is used for that round, its grade, scores and every real finding, with the drill's factors,
 * marked as the drill's, shown beside them. Otherwise the model is shown the drill's factors, marked as the
 * drill's, together with the real findings the drill does not waive.
 */
export function drillProfile(real: RiskProfile, drill: DrillProfile): RiskProfile {
  const stated = (drill.factors ?? []).map((f) => (f.finding.startsWith(DRILL_MARK) ? f : { ...f, finding: `${DRILL_MARK} ${f.finding}` }));
  if (unwaivedBlocking(real, drill).length > 0) return stated.length === 0 ? real : { ...real, factors: [...stated, ...real.factors] };
  const waived = new Set(drill.waive ?? []);
  const estimates = (real as { estimates?: unknown }).estimates;
  return {
    ...(estimates === undefined ? {} : { estimates }),
    venue: real.venue,
    at: real.at,
    grade: drill.grade,
    scores: drill.scores,
    summary: drill.summary,
    factors: [...stated, ...real.factors.filter((f) => !waived.has(f.key))],
    hasStake: real.hasStake,
    stakeNote: real.stakeNote,
  };
}
