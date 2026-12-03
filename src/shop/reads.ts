// What a buyer gets for a paid call. Every function here is pure: a profile goes in, a plain
// JSON body comes out. Nothing in this file grades a venue; grades come from the profile source.
import type { Evidence, Grade, RiskFactor, RiskProfile, Scores, VenueRef, VenueState } from '../types.js';

/** Where profiles come from. The grading side implements it; the shop only reads. */
export interface ProfileSource {
  get(venueId: string): Promise<RiskProfile | undefined>;
  list(): Promise<RiskProfile[]>;
}

export interface VenueRead {
  kind: 'venue-read';
  venueId: string;
  venue: VenueRef;
  gradedAt: string; // when the profile was made
  servedAt: string;
  grade: Grade;
  scores: Scores;
  summary: string;
  evidence: RiskFactor[]; // each finding with the public records behind it
  hasStake: boolean; // true only where the agent's own money is in this venue right now
  stakeNote: string;
}

/** What every read and check says where the agent's own money is not in the venue. */
export const NO_STAKE_NOTE = 'I have no money there; this is a read, not a stake.';

/**
 * The stake sentence a buyer sees. Without a stake it is always the fixed sentence above,
 * whatever note the profile carries, so the note can never contradict `hasStake: false`.
 */
export function stakeNoteOf(profile: RiskProfile): string {
  return profile.hasStake ? profile.stakeNote : NO_STAKE_NOTE;
}

export function venueRead(profile: RiskProfile, servedAt: string): VenueRead {
  return {
    kind: 'venue-read',
    venueId: profile.venue.id,
    venue: profile.venue,
    gradedAt: profile.at,
    servedAt,
    grade: profile.grade,
    scores: profile.scores,
    summary: profile.summary,
    evidence: profile.factors,
    hasStake: profile.hasStake,
    stakeNote: stakeNoteOf(profile),
  };
}

// ---------- the pre-deposit check ----------

/** The limits the check holds a deposit to. They are plain rules, not a model's judgement. */
export interface CheckRules {
  securityFloor: number; // a venue scoring under this on security gets a no
  maxShareOfVenuePct: number; // a deposit above this share of everything in the venue gets a no
}

export const DEFAULT_CHECK_RULES: CheckRules = { securityFloor: 60, maxShareOfVenuePct: 20 };

export interface CheckLine {
  rule: 'grade' | 'security-floor' | 'blocking-finding' | 'paused-now' | 'size';
  pass: boolean;
  detail: string;
}

export interface PreDepositCheck {
  kind: 'pre-deposit-check';
  venueId: string;
  amountUsd: number;
  answer: 'yes' | 'no';
  reasons: string[]; // why the answer is what it is; for a yes, what to keep an eye on
  checks: CheckLine[];
  decidedBy: { by: 'rule'; rules: CheckRules };
  grade: Grade;
  scores: Scores;
  gradedAt: string;
  servedAt: string;
  evidence: Evidence[]; // the records behind every failed check and every caution
  hasStake: boolean;
  stakeNote: string;
}

export interface CheckInput {
  profile: RiskProfile;
  amountUsd: number;
  servedAt: string;
  rules?: CheckRules;
  state?: VenueState; // the venue's size, when a reader for it is wired in
}

/**
 * Answers "should this many dollars go into this venue now?" from the venue's profile.
 * It says no when the grade is D, security is under the floor, a finding is marked blocking,
 * something in the venue is paused or frozen now, or the deposit would be too large a share of the venue.
 */
export function preDepositCheck(input: CheckInput): PreDepositCheck {
  const { profile, amountUsd, servedAt, state } = input;
  const rules = input.rules ?? DEFAULT_CHECK_RULES;
  const checks: CheckLine[] = [];
  const evidence: Evidence[] = [];
  const cautions: string[] = [];

  checks.push({
    rule: 'grade',
    pass: profile.grade !== 'D',
    detail: profile.grade === 'D' ? 'The venue is graded D, which means no money.' : `The venue is graded ${profile.grade}.`,
  });

  checks.push({
    rule: 'security-floor',
    pass: profile.scores.security >= rules.securityFloor,
    detail: `Security scores ${profile.scores.security} against a floor of ${rules.securityFloor}.`,
  });

  const blocking = profile.factors.filter((f) => f.concern === 'blocking');
  checks.push({
    rule: 'blocking-finding',
    pass: blocking.length === 0,
    detail: blocking.length === 0 ? 'No finding is marked blocking.' : blocking.map((f) => `${f.key}: ${f.finding}`).join(' '),
  });
  for (const f of blocking) evidence.push(...f.evidence);

  const paused = profile.factors.filter((f) => f.key === 'pause-state' && (f.concern === 'high' || f.concern === 'blocking'));
  checks.push({
    rule: 'paused-now',
    pass: paused.length === 0,
    detail: paused.length === 0 ? 'Nothing in the venue is reported paused or frozen.' : paused.map((f) => f.finding).join(' '),
  });
  for (const f of paused) if (f.concern !== 'blocking') evidence.push(...f.evidence);

  if (state && state.tvlUsd > 0) {
    const sharePct = (amountUsd / state.tvlUsd) * 100;
    checks.push({
      rule: 'size',
      pass: sharePct <= rules.maxShareOfVenuePct,
      detail: `$${amountUsd} would be ${sharePct.toFixed(2)}% of the $${Math.round(state.tvlUsd)} in the venue; the limit is ${rules.maxShareOfVenuePct}%.`,
    });
  } else if (state) {
    // A venue whose state shows nothing in it cannot take a deposit within any share limit.
    checks.push({
      rule: 'size',
      pass: false,
      detail: `The venue's latest state shows no value in it, so $${amountUsd} cannot be within ${rules.maxShareOfVenuePct}% of the venue.`,
    });
  } else {
    cautions.push('The venue\'s size was not available, so the deposit was not checked against it.');
  }

  // Findings that do not turn the answer by themselves but that a depositor should read.
  for (const f of profile.factors) {
    if (f.concern === 'high' && f.key !== 'pause-state') {
      cautions.push(`${f.key}: ${f.finding}`);
      evidence.push(...f.evidence);
    }
  }

  const failed = checks.filter((c) => !c.pass);
  const answer = failed.length === 0 ? 'yes' : 'no';
  const reasons = answer === 'no' ? failed.map((c) => c.detail) : [`All ${checks.length} checks passed.`, ...cautions];
  if (answer === 'no') reasons.push(...cautions);

  return {
    kind: 'pre-deposit-check',
    venueId: profile.venue.id,
    amountUsd,
    answer,
    reasons,
    checks,
    decidedBy: { by: 'rule', rules },
    grade: profile.grade,
    scores: profile.scores,
    gradedAt: profile.at,
    servedAt,
    evidence: dedupe(evidence),
    hasStake: profile.hasStake,
    stakeNote: stakeNoteOf(profile),
  };
}

function dedupe(evidence: Evidence[]): Evidence[] {
  const seen = new Set<string>();
  return evidence.filter((e) => {
    const key = `${e.url}\n${e.what}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---------- reads on other chains ----------

export interface ExternalRead {
  kind: 'external-read';
  protocol: string;
  servedAt: string;
  reads: VenueRead[];
  note: string;
}

/** The protocol part of a venue id: "base:aave-v3:USDC" -> "aave-v3". */
export function protocolOf(venueId: string): string | undefined {
  return venueId.split(':')[1]?.toLowerCase();
}

/** Every profile of one protocol on a chain other than Hedera. */
export function externalProfiles(all: RiskProfile[], protocol: string): RiskProfile[] {
  const wanted = protocol.toLowerCase();
  return all.filter((p) => p.venue.chain !== 'hedera' && protocolOf(p.venue.id) === wanted);
}

export function externalRead(protocol: string, profiles: RiskProfile[], servedAt: string): ExternalRead {
  const staked = profiles.some((p) => p.hasStake);
  return {
    kind: 'external-read',
    protocol: protocol.toLowerCase(),
    servedAt,
    reads: profiles.map((p) => venueRead(p, servedAt)),
    note: staked
      ? 'The agent has its own money in at least one of these venues; see hasStake on each read.'
      : 'The agent has no money in these venues: these are reads, not stakes.',
  };
}
