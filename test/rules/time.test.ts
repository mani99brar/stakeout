import { describe, expect, it } from 'vitest';
import { compareTimes, hoursBetween, isBefore, nanosAfterHours, toNanos } from '../../src/rules/time.js';

describe('reading times', () => {
  it('reads ISO 8601 with a zone, down to nanoseconds', () => {
    expect(toNanos('1970-01-01T00:00:01Z')).toBe(1_000_000_000n);
    expect(toNanos('1970-01-01T00:00:01.5Z')).toBe(1_500_000_000n);
    expect(toNanos('1970-01-01T00:00:01.000000001Z')).toBe(1_000_000_001n);
    expect(toNanos('1970-01-01T05:30:00+05:30')).toBe(0n);
    expect(toNanos('2028-02-29T00:00:00Z')).toBe(toNanos('2028-03-01T00:00:00Z') - 86_400_000_000_000n); // a leap day
  });

  it('reads a Hedera consensus timestamp', () => {
    expect(toNanos('1.000000001')).toBe(1_000_000_001n);
    expect(toNanos('1796378400.123456789')).toBe(1796378400_123456789n);
  });

  it('gives the same instant in both formats', () => {
    // 2026-12-04T10:00:00Z is 1796378400 seconds after the epoch
    expect(toNanos('2026-12-04T10:00:00Z')).toBe(toNanos('1796378400.000000000'));
    expect(compareTimes('2026-12-04T10:00:00.000000001Z', '1796378400.000000000')).toBe(1);
  });

  it('throws on anything it cannot read, instead of comparing NaN', () => {
    for (const bad of ['', 'yesterday', '2026-12-04', '2026-12-04T10:00:00', '2026-13-45T10:00:00Z', '2026-02-30T10:00:00Z', '2027-02-29T00:00:00Z', '1796378400', 'NaN']) {
      expect(() => toNanos(bad)).toThrow();
      expect(() => isBefore(bad, '2026-12-04T10:00:00Z')).toThrow();
    }
    expect(() => toNanos(undefined as unknown as string)).toThrow();
  });

  it('orders, adds and measures', () => {
    expect(isBefore('2026-12-04T10:00:00Z', '2026-12-04T10:00:00.001Z')).toBe(true);
    expect(isBefore('2026-12-04T10:00:00Z', '2026-12-04T10:00:00Z')).toBe(false);
    expect(compareTimes('2026-12-04T10:00:00Z', '2026-12-04T10:00:00Z')).toBe(0);
    expect(compareTimes('2026-12-04T09:00:00Z', '2026-12-04T10:00:00Z')).toBe(-1);
    expect(nanosAfterHours('2026-12-04T10:00:00Z', 24)).toBe(toNanos('2026-12-05T10:00:00Z'));
    expect(nanosAfterHours('2026-12-04T10:00:00Z', 0.5)).toBe(toNanos('2026-12-04T10:30:00Z'));
    expect(hoursBetween('2026-12-04T10:00:00Z', '2026-12-04T13:30:00Z')).toBe(3.5);
    expect(() => nanosAfterHours('2026-12-04T10:00:00Z', -1)).toThrow();
  });
});
