// Where the money should sit: a target for every venue, worked out from the risk profiles, the owner's
// leash and what is held now. The same inputs always give the same answer.
//
// Better grades are filled first, each up to the cap the leash gives its grade, until the total cap or the
// money runs out. Placements whose value moves share one extra cap. Whatever is left waits as cash.
// A target is a plan in dollars; the action module turns it into token amounts and the leash check
// still judges every single action.
import type { Grade, Leash, PositionState, PriceExposure, RiskProfile } from '../types.js';
import { latestPositions, latestProfiles } from '../leash/value.js';

export interface AllocationInput {
  leash: Leash;
  profiles: RiskProfile[];
  positions: PositionState[];
  /** Everything the agent may place: what its positions hold plus the cash in its own account, in dollars. */
  capitalUsd: number;
}

export interface Target {
  venueId: string;
  grade: Grade | null; // null: no profile
  exposure: PriceExposure | 'unknown';
  currentUsd: number;
  targetUsd: number;
  changeUsd: number; // above zero: put in; below zero: take out
  why: string;
}

export interface Allocation {
  targets: Target[]; // every allowed or held venue, best first
  steadyUsd: number; // target money in dollar-only placements
  movingUsd: number; // target money in placements whose value moves
  placedUsd: number;
  cashUsd: number; // what waits in the agent's own account
}

const GRADE_ORDER: Record<Grade, number> = { A: 0, B: 1, C: 2, D: 3 };
// Money is counted in whole cents so that sums are exact. Rounding is always down: never a cent over a cap.
const cents = (usd: number): number => (Number.isFinite(usd) && usd > 0 ? Math.floor(usd * 100 + 1e-6) : 0);
// What is held is rounded up instead, so that held + change never passes a cap by a fraction of a cent.
const centsUp = (usd: number): number => (Number.isFinite(usd) && usd > 0 ? Math.ceil(usd * 100 - 1e-6) : 0);
const dollars = (c: number): number => c / 100;

export function allocate(input: AllocationInput): Allocation {
  const { leash } = input;
  const profiles = latestProfiles(input.profiles);
  const positions = latestPositions(input.positions);
  const held = (id: string): number => centsUp(positions.get(id)?.valueUsd ?? 0);

  const ids = new Set<string>(leash.allowedVenues);
  for (const [id, p] of positions) if (p.open || p.valueUsd > 0) ids.add(id);

  // Why a venue may hold nothing, or undefined when it may hold money.
  const barred = (id: string): string | undefined => {
    if (!leash.allowedVenues.includes(id)) return 'the leash does not list it';
    const p = profiles.get(id);
    if (!p) return 'it has no risk profile';
    if (p.venue.network !== leash.network) return 'it is on another network than the leash';
    if (!(p.scores.security >= leash.securityFloor)) return "its security score is under the leash's floor";
    if (p.grade === 'D') return 'it is graded D';
    return undefined;
  };

  const open = [...ids].filter((id) => barred(id) === undefined);
  open.sort((a, b) => {
    const pa = profiles.get(a)!;
    const pb = profiles.get(b)!;
    return (
      GRADE_ORDER[pa.grade] - GRADE_ORDER[pb.grade] ||
      pb.scores.profit - pa.scores.profit ||
      pb.scores.security - pa.scores.security ||
      (a < b ? -1 : a > b ? 1 : 0)
    );
  });

  let budget = Math.min(cents(leash.maxTotalUsd), cents(input.capitalUsd));
  let movingRoom = cents(leash.maxMovingUsd);
  const targets: Target[] = [];
  let steady = 0;
  let moving = 0;

  for (const id of open) {
    const p = profiles.get(id)!;
    const isMoving = p.venue.exposure !== 'steady';
    const now = held(id);
    const cap = cents(leash.maxUsdByGrade[p.grade]);
    let target = Math.min(cap, budget, isMoving ? movingRoom : Infinity);
    let why = 'grade ' + p.grade + ': up to $' + dollars(cap).toFixed(2);
    if (target < cap) why += target === budget ? ', held back by the total cap or the money there is' : ', held back by the cap on moving placements';
    // Exit-only: it may leave, never enter, so no target rises above what is held now.
    if (leash.exitOnly !== false && target > now) {
      target = now;
      why = 'the leash is exit-only: nothing is added';
    }
    budget -= target;
    if (isMoving) {
      movingRoom -= target;
      moving += target;
    } else {
      steady += target;
    }
    targets.push({ venueId: id, grade: p.grade, exposure: p.venue.exposure, currentUsd: dollars(now), targetUsd: dollars(target), changeUsd: dollars(target - now), why });
  }

  // Venues that may hold nothing: whatever is there comes out.
  const closed = [...ids].filter((id) => barred(id) !== undefined).sort();
  for (const id of closed) {
    const p = profiles.get(id);
    const now = held(id);
    targets.push({
      venueId: id,
      grade: p?.grade ?? null,
      exposure: p?.venue.exposure ?? 'unknown',
      currentUsd: dollars(now),
      targetUsd: 0,
      changeUsd: dollars(-now),
      why: 'no money here: ' + barred(id),
    });
  }

  const placed = steady + moving;
  return {
    targets,
    steadyUsd: dollars(steady),
    movingUsd: dollars(moving),
    placedUsd: dollars(placed),
    cashUsd: dollars(Math.max(0, cents(input.capitalUsd) - placed)),
  };
}
