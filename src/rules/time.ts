// One way to read a time. The record carries two formats: ISO 8601 strings with a time zone, and Hedera
// consensus timestamps written as "seconds.nanos". Both become nanoseconds since the Unix epoch.
//
// Anything else throws. A time that fails to parse must never reach a comparison: comparing NaN is
// silently false, and "no late call found" would then read as a clean record.

const ISO = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;
const CONSENSUS = /^(\d{1,12})\.(\d{1,9})$/;
const NANOS_PER_SECOND = 1_000_000_000n;
const NANOS_PER_HOUR = 3600n * NANOS_PER_SECOND;

export function toNanos(time: string): bigint {
  if (typeof time !== 'string') throw new Error(`not a time: ${String(time)}`);
  const iso = ISO.exec(time);
  if (iso) {
    const ms = Date.parse(iso[1]! + iso[3]!);
    // Date.parse rolls 30 February over into March; a date that does not exist is refused instead.
    const day = Number(iso[1]!.slice(8, 10));
    const month = Number(iso[1]!.slice(5, 7));
    const daysInMonth = new Date(Date.UTC(Number(iso[1]!.slice(0, 4)), month, 0)).getUTCDate();
    if (Number.isNaN(ms) || day < 1 || day > daysInMonth) throw new Error(`not a real date: ${time}`);
    const fraction = BigInt((iso[2] ?? '').padEnd(9, '0'));
    return BigInt(ms) * 1_000_000n + fraction;
  }
  const consensus = CONSENSUS.exec(time);
  if (consensus) return BigInt(consensus[1]!) * NANOS_PER_SECOND + BigInt(consensus[2]!.padEnd(9, '0'));
  throw new Error(`not a time this code can read (want ISO 8601 with a zone, or seconds.nanos): ${time}`);
}

/** Negative when a is earlier than b, zero when equal, positive when later. */
export function compareTimes(a: string, b: string): number {
  const d = toNanos(a) - toNanos(b);
  return d < 0n ? -1 : d > 0n ? 1 : 0;
}

export function isBefore(a: string, b: string): boolean {
  return toNanos(a) < toNanos(b);
}

/** The moment `hours` after `time`, in nanoseconds since the epoch. Whole seconds of precision on the hours. */
export function nanosAfterHours(time: string, hours: number): bigint {
  if (!Number.isFinite(hours) || hours < 0) throw new Error(`hours must be zero or more: ${hours}`);
  return toNanos(time) + BigInt(Math.round(hours * 3600)) * NANOS_PER_SECOND;
}

/** Hours from a to b as a float, for display and per-hour rates. */
export function hoursBetween(a: string, b: string): number {
  return Number(toNanos(b) - toNanos(a)) / Number(NANOS_PER_HOUR);
}
