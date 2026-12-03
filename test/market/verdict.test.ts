import { describe, expect, it } from 'vitest';
import type { Question } from '../../src/types.js';
import { marketVerdict, type MarketPots } from '../../src/market/client.js';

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

  it('by default one tinybar on YES in an empty market forces a leave', () => {
    expect(marketVerdict(question(60), pots(1n, 0n)).verdict).toBe('leave');
  });

  it('binds only on a pot of at least the smallest size asked for', () => {
    const opts = { minTotal: 1_000n };
    expect(marketVerdict(question(60), pots(999n, 0n), opts).verdict).toBe('no-force');
    expect(marketVerdict(question(60), pots(1_000n, 0n), opts).verdict).toBe('leave');
    expect(marketVerdict(question(60), pots(500n, 500n), opts).verdict).toBe('no-force');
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
      const threshold = Math.floor(next() * 100) + 1;
      const yes = BigInt(Math.floor(next() * 1_000_000));
      const no = BigInt(Math.floor(next() * 1_000_000));
      const closed = next() > 0.2;
      const v = marketVerdict(question(threshold), pots(yes, no, closed));

      expect(['leave', 'no-force']).toContain(v.verdict);
      const shouldLeave = closed && yes + no > 0n && yes * 100n >= BigInt(threshold) * (yes + no);
      expect(v.verdict === 'leave').toBe(shouldLeave);
    }
  });
});
