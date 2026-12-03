// Hedera consensus timestamps carry nanoseconds ("1796330176.589009529"). The shared types hold
// times as ISO 8601 UTC strings, so this module converts between the two without losing the
// nanoseconds, and compares times as whole nanoseconds (bigint), never as floats.

const CONSENSUS = /^(\d{1,12})\.(\d{9})$/;
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
const NANOS_PER_SECOND = 1_000_000_000n;

/** "seconds.nanoseconds" -> whole nanoseconds since the epoch. Throws on any other shape. */
export function consensusToNanos(ts: string): bigint {
  const m = CONSENSUS.exec(ts);
  if (!m) throw new Error(`not a consensus timestamp: ${ts}`);
  return BigInt(m[1]!) * NANOS_PER_SECOND + BigInt(m[2]!);
}

/** Whole nanoseconds -> "seconds.nanoseconds", the form the mirror node and HashScan use. */
export function nanosToConsensus(ns: bigint): string {
  if (ns < 0n) throw new Error('negative time');
  return `${ns / NANOS_PER_SECOND}.${(ns % NANOS_PER_SECOND).toString().padStart(9, '0')}`;
}

/** Whole nanoseconds -> ISO 8601 UTC with all nine fractional digits. */
export function nanosToIso(ns: bigint): string {
  if (ns < 0n) throw new Error('negative time');
  const whole = new Date(Number(ns / NANOS_PER_SECOND) * 1000).toISOString(); // ...:ss.000Z
  return `${whole.slice(0, 19)}.${(ns % NANOS_PER_SECOND).toString().padStart(9, '0')}Z`;
}

/**
 * ISO 8601 UTC ("...Z", up to nine fractional digits) -> whole nanoseconds, or null when the text
 * is not such a time. Offsets other than Z are refused on purpose: one spelling, no ambiguity.
 */
export function isoToNanos(iso: unknown): bigint | null {
  if (typeof iso !== 'string') return null;
  const m = ISO.exec(iso);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  if (!Number.isFinite(ms) || ms < 0) return null;
  // Date.UTC rolls 31 February over into March; a real time survives the round trip unchanged.
  if (new Date(ms).toISOString().slice(0, 19) !== iso.slice(0, 19)) return null;
  const fraction = (m[7] ?? '').padEnd(9, '0');
  return BigInt(ms / 1000) * NANOS_PER_SECOND + BigInt(fraction);
}

export const consensusToIso = (ts: string): string => nanosToIso(consensusToNanos(ts));

export function isoToConsensus(iso: string): string {
  const ns = isoToNanos(iso);
  if (ns === null) throw new Error(`not an ISO 8601 UTC time: ${iso}`);
  return nanosToConsensus(ns);
}

/** A Date, epoch milliseconds or an ISO string -> whole nanoseconds. Throws when it is none of them. */
export function toNanos(when: Date | number | string): bigint {
  if (when instanceof Date) {
    if (Number.isNaN(when.getTime())) throw new Error('not a valid Date');
    return BigInt(when.getTime()) * 1_000_000n;
  }
  if (typeof when === 'number') {
    if (!Number.isFinite(when)) throw new Error('time is not a finite number');
    return BigInt(Math.trunc(when)) * 1_000_000n;
  }
  const ns = isoToNanos(when);
  if (ns === null) throw new Error(`not an ISO 8601 UTC time: ${String(when)}`);
  return ns;
}
