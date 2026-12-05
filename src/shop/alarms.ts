// The agent's alarms, as the shop sells them beside a venue's profile.
//
// A watcher's signal is not part of a profile: a profile is graded from scores, and a signal goes to the
// model. A buyer who asks whether a venue is safe to deposit into must still hear of one. So the agent keeps
// every signal that is not routine and names a venue, as the watcher produced it, beside the time of the round
// in which its watcher reported it, and the shop puts the ones that still stand into the read and the check.
//
// How long one stands: the active judgement's `reenterAfterHours`, counted from that round. It is the
// shortest wait the agent's own policy keeps after an alarm before money goes back in (POLICY.md, section 2,
// RE-ENTER), so the shop never calls a venue clear sooner than the agent's own rule would let its own money
// back. A watcher that reports the same thing again (the swap check at most once an hour) gives a new signal,
// which stands from its own round. A network-wide signal names no venue and is left out.
import type { Evidence, Signal } from '../types.js';

/** A signal kept for the shop: the watcher's own fields, and the round in which the agent's watcher reported it. */
export interface KeptAlarm {
  id: string;
  at: string; // the watcher's own time for the record
  watcher: string;
  venueId: string;
  severity: 'unusual' | 'alarm';
  summary: string;
  evidence: Evidence[];
  reportedAt: string; // the round in which the agent's watcher reported it: the alarm stands from here
}

/** One alarm that stands, as a buyer gets it. */
export interface StandingAlarm {
  watcher: string;
  severity: 'unusual' | 'alarm';
  reportedAt: string;
  standsUntil: string;
  summary: string;
  evidence: Evidence[];
  id: string;
  at: string;
  venueId: string;
}

/** The most alarms kept for the shop. Past it the oldest unusual ones go first, then the oldest alarms. */
export const KEPT_ALARMS_MAX = 200;

const HOUR_MS = 3_600_000;
const endOf = (a: KeptAlarm, hours: number): number => Date.parse(a.reportedAt) + hours * HOUR_MS;

const isEvidence = (e: unknown): e is Evidence => typeof e === 'object' && e !== null && typeof (e as Evidence).what === 'string' && typeof (e as Evidence).url === 'string';

/** True for a kept alarm read back from disk whole. A damaged one is dropped rather than sold. */
function isKept(a: unknown): a is KeptAlarm {
  if (typeof a !== 'object' || a === null) return false;
  const k = a as Record<string, unknown>;
  return (
    ['id', 'at', 'watcher', 'venueId', 'summary', 'reportedAt'].every((f) => typeof k[f] === 'string') &&
    (k.severity === 'unusual' || k.severity === 'alarm') &&
    Number.isFinite(Date.parse(k.reportedAt as string)) &&
    Array.isArray(k.evidence) &&
    k.evidence.every(isEvidence)
  );
}

/**
 * The kept list after a round: the alarms whose time has passed taken out, and this round's signals that are
 * not routine and name a venue added, with the round's time. A signal already kept stays as it was. `dropped`
 * names the ones that still stood but had to go to keep the list within `max`.
 */
export function keepAlarms(kept: unknown, fresh: readonly Signal[], reportedAt: string, hours: number, max = KEPT_ALARMS_MAX): { kept: KeptAlarm[]; dropped: string[] } {
  const now = Date.parse(reportedAt);
  const out = (Array.isArray(kept) ? kept : []).filter(isKept).filter((a) => endOf(a, hours) > now);
  const ids = new Set(out.map((a) => a.id));
  for (const s of fresh) {
    if (s.severity === 'routine' || !s.venueId || ids.has(s.id)) continue;
    out.push({ id: s.id, at: s.at, watcher: s.watcher, venueId: s.venueId, severity: s.severity, summary: s.summary, evidence: s.evidence, reportedAt });
    ids.add(s.id);
  }
  const over = out.length - max;
  if (over <= 0) return { kept: out, dropped: [] };
  const order = [...out.filter((a) => a.severity !== 'alarm'), ...out.filter((a) => a.severity === 'alarm')];
  const dropped = new Set(order.slice(0, over).map((a) => a.id));
  return { kept: out.filter((a) => !dropped.has(a.id)), dropped: [...dropped] };
}

/** The alarms that stand for one venue at `now`, the latest reported first. */
export function standingFor(kept: readonly KeptAlarm[], venueId: string, now: Date, hours: number): StandingAlarm[] {
  const at = now.getTime();
  return kept
    .filter((a) => a.venueId === venueId && endOf(a, hours) > at)
    .sort((a, b) => Date.parse(b.reportedAt) - Date.parse(a.reportedAt))
    .map((a) => ({
      watcher: a.watcher,
      severity: a.severity,
      reportedAt: a.reportedAt,
      standsUntil: new Date(endOf(a, hours)).toISOString(),
      summary: a.summary,
      evidence: a.evidence,
      id: a.id,
      at: a.at,
      venueId: a.venueId,
    }));
}
