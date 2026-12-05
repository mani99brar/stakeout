// Snap-backs: the four things that shorten the leash at once, with no waiting period.
//
//   the loss stop fired     exit-only
//   a guilty ruling         exit-only
//   a costly false alarm    every cap halved
//   a broken promise        back to the leash from before that grant
//
// Each function returns the new, shorter leash. None of them can lengthen anything: a cap only falls,
// the list of venues only shrinks, the security floor only rises, and exit-only is never switched off.
// Only the owner re-arms.
//
// These are the rules on the lowest tier of the leash's ladder. Above it the running agent drops the leash one
// tier for any of the four instead, and earns the tier back by its record (src/leash/tiers.ts).
import { toolsOfBoth } from '../leash/tools.js';
import type { Call, Evidence, Grade, Leash } from '../types.js';

const GRADES: Grade[] = ['A', 'B', 'C', 'D'];

function next(leash: Leash, change: Partial<Leash>): Leash {
  return { ...leash, ...change, version: leash.version + 1 };
}

/** The loss stop fired: the agent may leave venues and never enter one. */
export function afterLossStop(leash: Leash): Leash {
  return next(leash, { exitOnly: true });
}

/** The arbitrator ruled against the agent: the same. */
export function afterGuiltyRuling(leash: Leash): Leash {
  return next(leash, { exitOnly: true });
}

export interface AlarmCheck {
  call: Pick<Call, 'word' | 'evidence' | 'drill'>;
  // What the exit saved against the ghost, in dollars, from scoreMove(). Negative means it cost money.
  savedUsd: number;
  // The set amount. An exit that cost more than this, with no public record behind it, is a costly false alarm.
  maxCostUsd: number;
}

/**
 * True when at least one evidence item links to something anyone can open: a web address, http or https.
 * It does not check that the record says what the call claims; that is for whoever reads the call.
 */
export function hasPublicRecord(evidence: Evidence[]): boolean {
  return evidence.some((e) => {
    try {
      const { protocol, hostname } = new URL(e.url.trim());
      return (protocol === 'https:' || protocol === 'http:') && hostname !== '';
    } catch {
      return false;
    }
  });
}

const MICRO_USD = 1_000_000;

/**
 * A costly false alarm is an exit (LEAVE or PARTIAL) that cited no public record and cost more than the
 * set amount against the ghost. "More than" is strict: an exit that cost exactly the amount is not one.
 * The two figures are compared in whole millionths of a dollar, so float noise in the score cannot tip
 * an exit that cost exactly the amount over the line. A labelled drill is a rehearsal the owner
 * approved, not an alarm.
 *
 * Only the decision behind the exit is judged: its word, its evidence and what it cost. When its call
 * reached the public log plays no part, so an exit whose call was published late is judged exactly as
 * the same exit published on time, and a late call alone never halves a cap.
 */
export function isCostlyFalseAlarm({ call, savedUsd, maxCostUsd }: AlarmCheck): boolean {
  if (!Number.isFinite(savedUsd)) throw new Error(`savedUsd is not a number: ${savedUsd}`);
  if (!Number.isFinite(maxCostUsd) || maxCostUsd < 0) throw new Error(`maxCostUsd must be zero or more: ${maxCostUsd}`);
  if (call.drill) return false;
  if (call.word !== 'LEAVE' && call.word !== 'PARTIAL') return false;
  if (hasPublicRecord(call.evidence)) return false;
  return Math.round(-savedUsd * MICRO_USD) > Math.round(maxCostUsd * MICRO_USD);
}

// Half of a cap. A cap that is not above zero is returned as it is: halving a negative number would raise it.
const halved = (cap: number): number => (cap > 0 ? cap / 2 : cap);

/** A costly false alarm: every cap is halved. The venue list, the floor and the stop stay as they are. */
export function afterCostlyFalseAlarm(leash: Leash): Leash {
  const maxUsdByGrade = { ...leash.maxUsdByGrade };
  for (const g of GRADES) maxUsdByGrade[g] = halved(leash.maxUsdByGrade[g]);
  return next(leash, {
    maxTotalUsd: halved(leash.maxTotalUsd),
    maxUsdByGrade,
    maxMovingUsd: halved(leash.maxMovingUsd),
    dataBudgetUsdPerDay: halved(leash.dataBudgetUsdPerDay),
  });
}

/** Checks the alarm and halves the caps if it is a costly false one; otherwise returns the leash untouched. */
export function costlyFalseAlarm(leash: Leash, check: AlarmCheck): Leash {
  return isCostlyFalseAlarm(check) ? afterCostlyFalseAlarm(leash) : leash;
}

function tighterStop(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b); // the smaller percentage fires sooner
}

/** Field by field, the tighter of two leashes. The version number is taken from the first. */
export function shorterOf(a: Leash, b: Leash): Leash {
  if (a.network !== b.network) throw new Error(`leashes are for different networks: ${a.network} and ${b.network}`);
  const maxUsdByGrade = { ...a.maxUsdByGrade };
  for (const g of GRADES) maxUsdByGrade[g] = Math.min(a.maxUsdByGrade[g], b.maxUsdByGrade[g]);
  // A tool stays only where both leashes give it. Where neither carries lists, the result carries none.
  const tools = toolsOfBoth(a, b);
  return {
    ...(tools ? { tools } : {}),
    version: a.version,
    network: a.network,
    allowedVenues: a.allowedVenues.filter((v) => b.allowedVenues.includes(v)),
    maxTotalUsd: Math.min(a.maxTotalUsd, b.maxTotalUsd),
    maxUsdByGrade,
    maxMovingUsd: Math.min(a.maxMovingUsd, b.maxMovingUsd),
    securityFloor: Math.max(a.securityFloor, b.securityFloor),
    dataBudgetUsdPerDay: Math.min(a.dataBudgetUsdPerDay, b.dataBudgetUsdPerDay),
    paidSources: a.paidSources.filter((s) => b.paidSources.includes(s)),
    lossStopPct: tighterStop(a.lossStopPct, b.lossStopPct),
    exitOnly: a.exitOnly || b.exitOnly,
  };
}

/**
 * A promise made in a leash request was broken: the leash goes back to what it was before that grant.
 * If something else cut the leash since the grant, that cut stands too: the result is the tighter of the
 * leash now and the leash before the grant, so going back can never hand a cap back.
 */
export function afterBrokenPromise(now: Leash, beforeGrant: Leash): Leash {
  if (beforeGrant.version >= now.version) {
    throw new Error(`the leash before the grant (v${beforeGrant.version}) must be older than the leash now (v${now.version})`);
  }
  return next(shorterOf(now, beforeGrant), {});
}
