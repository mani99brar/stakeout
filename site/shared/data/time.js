// Hedera consensus times carry nanoseconds ("1796330176.589009529"). The log's own times are ISO 8601 UTC
// strings. These helpers convert between the two without losing the nanoseconds and compare them as whole
// nanoseconds (BigInt), the same way the agent's own code does.

const CONSENSUS = /^(\d{1,12})\.(\d{9})$/;
const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
const NS = 1000000000n;

export function consensusToNanos(ts) {
  const m = CONSENSUS.exec(ts);
  if (!m) throw new Error(`not a consensus timestamp: ${ts}`);
  return BigInt(m[1]) * NS + BigInt(m[2]);
}

export function nanosToIso(ns) {
  if (ns < 0n) throw new Error('negative time');
  const whole = new Date(Number(ns / NS) * 1000).toISOString();
  return `${whole.slice(0, 19)}.${(ns % NS).toString().padStart(9, '0')}Z`;
}

/** ISO 8601 UTC ("...Z", up to nine fractional digits) to whole nanoseconds, or null when it is not such a time. */
export function isoToNanos(iso) {
  if (typeof iso !== 'string') return null;
  const m = ISO.exec(iso);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (new Date(ms).toISOString().slice(0, 19) !== iso.slice(0, 19)) return null;
  const fraction = (m[7] ?? '').padEnd(9, '0');
  return BigInt(ms / 1000) * NS + BigInt(fraction);
}

export const consensusToIso = (ts) => nanosToIso(consensusToNanos(ts));

export function toNanos(when) {
  if (when instanceof Date) {
    if (Number.isNaN(when.getTime())) throw new Error('not a valid Date');
    return BigInt(when.getTime()) * 1000000n;
  }
  if (typeof when === 'number') {
    if (!Number.isFinite(when)) throw new Error('time is not a finite number');
    return BigInt(Math.trunc(when)) * 1000000n;
  }
  const ns = isoToNanos(when);
  if (ns === null) throw new Error(`not an ISO 8601 UTC time: ${String(when)}`);
  return ns;
}

/** Milliseconds since the epoch for an ISO time or a consensus timestamp; NaN when neither. */
export function msOf(value) {
  if (typeof value !== 'string') return NaN;
  if (CONSENSUS.test(value)) return Number(consensusToNanos(value) / 1000000n);
  const ns = isoToNanos(value);
  return ns === null ? NaN : Number(ns / 1000000n);
}
