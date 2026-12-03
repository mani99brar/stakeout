import { describe, expect, it } from 'vitest';
import type { Question } from '../../src/types.js';
import { marketVerdict, type MarketPots, type MarketVerdict } from '../../src/market/client.js';

const question = (leaveIfYesPctAtLeast: number): Question => ({
  id: 'q-1',
  venueId: 'hedera:saucerswap-v2:USDC-HBAR-1500',
  text: 'Will withdrawals from this venue be halted before the close?',
  opensAt: '2027-01-15T11:00:00.000Z',
  closesAt: '2027-01-15T12:00:00.000Z',
  settlesBy: 'the venue contract on HashScan',
  holdingCall: 'PARTIAL',
  rule: { yesMeans: 'danger', leaveIfYesPctAtLeast },
  answerValueUsd: 40,
  valueNote: 'working',
  rewardUsd: 5,
});

const pots = (yes: bigint, no: bigint, bettingClosed = true): MarketPots => ({ yes, no, reward: 0n, bettingClosed });

describe('marketVerdict', () => {
  it('forces a leave when YES closes at the stated share', () => {
    const v = marketVerdict(question(60), pots(60n, 40n));
    expect(v.verdict).toBe('leave');
    expect(v.yesPct).toBe(60);
  });

  it('forces a leave when YES closes above it', () => {
    expect(marketVerdict(question(60), pots(99n, 1n)).verdict).toBe('leave');
    expect(marketVerdict(question(60), pots(5n, 0n)).verdict).toBe('leave');
  });

  it('forces nothing when YES closes just below it', () => {
    const v = marketVerdict(question(60), pots(599_999n, 400_001n));
    expect(v.verdict).toBe('no-force');
    expect(v.why).toMatch(/below the stated 60%/);
  });

  it('forces nothing when nobody bet', () => {
    expect(marketVerdict(question(60), pots(0n, 0n))).toEqual({ verdict: 'no-force', yesPct: null, why: 'nobody bet' });
  });

  it('forces nothing when every bet is on NO', () => {
    expect(marketVerdict(question(60), pots(0n, 500n)).verdict).toBe('no-force');
  });

  it('forces nothing while betting is open, whatever the pots say', () => {
    const v = marketVerdict(question(60), pots(100n, 0n, false));
    expect(v.verdict).toBe('no-force');
    expect(v.why).toMatch(/still open/);
  });

  it('compares exactly at sizes where floating point would not', () => {
    const big = 10n ** 30n;
    expect(marketVerdict(question(60), pots(6n * big, 4n * big)).verdict).toBe('leave');
    expect(marketVerdict(question(60), pots(6n * big - 1n, 4n * big + 1n)).verdict).toBe('no-force');
  });

  it('handles a threshold with decimals', () => {
    expect(marketVerdict(question(62.5), pots(625n, 375n)).verdict).toBe('leave');
    expect(marketVerdict(question(62.5), pots(624n, 376n)).verdict).toBe('no-force');
  });

  it('a threshold of 100 needs every bet on YES', () => {
    expect(marketVerdict(question(100), pots(10n, 0n)).verdict).toBe('leave');
    expect(marketVerdict(question(100), pots(1_000_000_000n, 1n)).verdict).toBe('no-force');
  });

  it('one tinybar on YES in an empty market forces a leave', () => {
    expect(marketVerdict(question(60), pots(1n, 0n)).verdict).toBe('leave');
  });

  it('takes nothing but the published question and the pots, so no caller can switch a leave off', () => {
    expect(marketVerdict.length).toBe(2);
    // A caller that passes a smallest pot anyway changes nothing.
    const loose = marketVerdict as (...args: unknown[]) => MarketVerdict;
    expect(loose(question(60), pots(999n, 0n), { minTotal: 1_000n }).verdict).toBe('leave');
    expect(loose(question(60), pots(60n, 40n), { minTotal: 101n }).verdict).toBe('leave');
  });

  it('refuses a threshold finer than four decimals instead of rounding it', () => {
    // Rounded down, 0.00001% would be 0% and a market with no YES at all would force a leave.
    expect(() => marketVerdict(question(0.00001), pots(0n, 1n))).toThrow(/four decimal places/);
    expect(() => marketVerdict(question(60.00005), pots(60n, 40n))).toThrow(/four decimal places/);
    expect(() => marketVerdict(question(1 / 3), pots(1n, 2n))).toThrow(/four decimal places/);
  });

  it('applies a four-decimal threshold exactly', () => {
    expect(marketVerdict(question(60.0001), pots(600_000n, 400_000n)).verdict).toBe('no-force');
    expect(marketVerdict(question(60.0001), pots(600_001n, 399_999n)).verdict).toBe('leave');
    expect(marketVerdict(question(0.0001), pots(0n, 1n)).verdict).toBe('no-force');
    expect(marketVerdict(question(0.0001), pots(1n, 999_999n)).verdict).toBe('leave');
    expect(marketVerdict(question(0.0001), pots(1n, 1_000_000n)).verdict).toBe('no-force');
    // Figures that floating point cannot hold exactly still count as four decimals.
    for (const pct of [0.07, 0.1, 33.3333, 60.1, 99.9999]) {
      expect(() => marketVerdict(question(pct), pots(1n, 1n))).not.toThrow();
    }
  });

  it('rejects a malformed rule instead of guessing', () => {
    for (const pct of [0, -1, 100.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => marketVerdict(question(pct), pots(1n, 1n))).toThrow(/leaveIfYesPctAtLeast/);
    }
    const flipped = { ...question(60), rule: { yesMeans: 'safe', leaveIfYesPctAtLeast: 60 } } as unknown as Question;
    expect(() => marketVerdict(flipped, pots(1n, 1n))).toThrow(/YES as danger/);
    expect(() => marketVerdict(question(60), pots(-1n, 1n))).toThrow(/negative/);
  });

  it('only ever answers leave or no-force, and leave exactly when YES reaches the threshold', () => {
    // A small deterministic generator, so the sweep is the same on every run.
    let seed = 0x2545f491;
    const next = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x1_0000_0000;
    };
    for (let i = 0; i < 5000; i++) {
      // Thresholds from 0.0001% to 100%, in steps of 0.0001; every fifth one a whole number.
      const scaled = i % 5 === 0 ? (Math.floor(next() * 100) + 1) * 10_000 : Math.floor(next() * 1_000_000) + 1;
      const yes = BigInt(Math.floor(next() * 1_000_000));
      const no = BigInt(Math.floor(next() * 1_000_000));
      const closed = next() > 0.2;
      const v = marketVerdict(question(scaled / 10_000), pots(yes, no, closed));

      expect(['leave', 'no-force']).toContain(v.verdict);
      const shouldLeave = closed && yes + no > 0n && yes * 1_000_000n >= BigInt(scaled) * (yes + no);
      expect(v.verdict === 'leave').toBe(shouldLeave);
    }
  });
});
