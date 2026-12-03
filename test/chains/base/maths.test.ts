import { describe, expect, it } from 'vitest';
import { capInUnits, fractionOf, isFractionBps, MAX_UINT256, minBig, oraclePriceUsd, rayToPct, usdValue, utilisationBps } from '../../../src/chains/base/maths.js';

describe('fractions of a position', () => {
  it('takes half, all and one basis point', () => {
    expect(fractionOf(1_000_000n, 5_000)).toBe(500_000n);
    expect(fractionOf(1_000_000n, 10_000)).toBe(1_000_000n);
    expect(fractionOf(1_000_000n, 1)).toBe(100n);
  });
  it('rounds down, never up', () => {
    expect(fractionOf(999n, 5_000)).toBe(499n);
    expect(fractionOf(3n, 3_333)).toBe(0n);
    expect(fractionOf(1n, 9_999)).toBe(0n);
  });
  it('stays exact far beyond what a float can hold', () => {
    const big = 123_456_789_012_345_678_901_234_567_890n;
    expect(fractionOf(big, 2_500)).toBe(big / 4n);
    expect(fractionOf(MAX_UINT256 / 10_000n, 10_000)).toBe(MAX_UINT256 / 10_000n);
  });
  it('refuses fractions that are not whole basis points from 1 to 10000', () => {
    for (const bad of [0, -1, 10_001, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(isFractionBps(bad)).toBe(false);
      expect(() => fractionOf(100n, bad)).toThrow(RangeError);
    }
    for (const bad of ['5000', 5000n, null, undefined]) expect(isFractionBps(bad)).toBe(false);
    expect(() => fractionOf(-1n, 5_000)).toThrow(RangeError);
  });
});

describe('reserve figures', () => {
  it('works out utilisation from debt and what is left to withdraw', () => {
    expect(utilisationBps(0n, 0n)).toBe(0);
    expect(utilisationBps(0n, 5n)).toBe(0);
    expect(utilisationBps(5n, 0n)).toBe(10_000);
    expect(utilisationBps(75n, 25n)).toBe(7_500);
    // Figures of the size the live reserve shows: 161.3M borrowed, 16.4M available.
    expect(utilisationBps(161_296_717_974_149n, 16_358_667_971_394n)).toBe(9_079);
    expect(() => utilisationBps(-1n, 1n)).toThrow(RangeError);
  });
  it('turns a ray rate into a yearly percentage', () => {
    expect(rayToPct(0n)).toBe(0);
    expect(rayToPct(10n ** 27n)).toBe(100);
    expect(rayToPct(40_321_032_356_419_116_491_223_667n)).toBe(4.032103);
    expect(() => rayToPct(-1n)).toThrow(RangeError);
  });
  it('reads the supply cap in smallest units, with 0 meaning no cap', () => {
    expect(capInUnits(0n, 6)).toBeNull();
    expect(capInUnits(230_000_000n, 6)).toBe(230_000_000_000_000n);
  });
});

describe('dollar values', () => {
  it('prices a token from the 8-decimal oracle quote', () => {
    expect(oraclePriceUsd(100_000_000n)).toBe(1);
    expect(oraclePriceUsd(99_977_445n)).toBe(0.99977445);
  });
  it('values an amount to the micro-dollar', () => {
    expect(usdValue(0n, 6, 100_000_000n)).toBe(0);
    expect(usdValue(1_000_000n, 6, 100_000_000n)).toBe(1);
    expect(usdValue(250_000_000n, 6, 99_977_445n)).toBe(249.943612);
    expect(usdValue(1n, 6, 100_000_000n)).toBe(0.000001);
    // 177.65M USDC at 0.99977445 dollars. The expected figure was worked out apart from this code, with whole-number division.
    expect(usdValue(177_650_829_917_046n, 6, 99_977_445n)).toBe(177_610_760.772358);
    expect(() => usdValue(-1n, 6, 1n)).toThrow(RangeError);
  });
  it('picks the smaller of two amounts', () => {
    expect(minBig(1n, 2n)).toBe(1n);
    expect(minBig(2n, 1n)).toBe(1n);
  });
});
