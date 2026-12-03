import { describe, expect, it } from 'vitest';
import { answerValue, type AskSettings, planAsk } from '../../src/brain/value.js';

const settings: AskSettings = { marketCostUsd: 0.5, rewardShare: 0.5, maxRewardUsd: 25 };

describe('what a better answer is worth', () => {
  it('is the money at risk times the chance the fear is right, less the fees lost by leaving', () => {
    const v = answerValue({ moneyAtRiskUsd: 500, chanceFearIsRight: 0.2, feesLostByLeavingUsd: 3.2 });
    expect(v.valueUsd).toBeCloseTo(96.8, 10);
  });

  it('shows the working as text', () => {
    const v = answerValue({ moneyAtRiskUsd: 500, chanceFearIsRight: 0.2, feesLostByLeavingUsd: 3.2 });
    expect(v.working).toBe('$500.00 at risk x 20% chance the fear is right = $100.00; less $3.20 in fees lost by leaving = $96.80');
  });

  it('can be worth nothing or less', () => {
    expect(answerValue({ moneyAtRiskUsd: 100, chanceFearIsRight: 0.01, feesLostByLeavingUsd: 5 }).valueUsd).toBeCloseTo(-4, 10);
    expect(answerValue({ moneyAtRiskUsd: 0, chanceFearIsRight: 0.9, feesLostByLeavingUsd: 0 }).valueUsd).toBe(0);
  });

  it('refuses numbers that make no sense', () => {
    expect(() => answerValue({ moneyAtRiskUsd: -1, chanceFearIsRight: 0.5, feesLostByLeavingUsd: 0 })).toThrow(RangeError);
    expect(() => answerValue({ moneyAtRiskUsd: 100, chanceFearIsRight: 1.5, feesLostByLeavingUsd: 0 })).toThrow(RangeError);
    expect(() => answerValue({ moneyAtRiskUsd: 100, chanceFearIsRight: Number.NaN, feesLostByLeavingUsd: 0 })).toThrow(RangeError);
    expect(() => answerValue({ moneyAtRiskUsd: 100, chanceFearIsRight: 0.5, feesLostByLeavingUsd: -2 })).toThrow(RangeError);
    expect(() => answerValue({ moneyAtRiskUsd: Number.POSITIVE_INFINITY, chanceFearIsRight: 0.5, feesLostByLeavingUsd: 0 })).toThrow(RangeError);
  });
});

describe('whether to ask a market', () => {
  const value = (usd: number) => ({ valueUsd: usd, working: 'the working' });

  it('asks only when the value is more than a market costs', () => {
    expect(planAsk(value(0.5), settings).worthAsking).toBe(false); // equal is not more
    expect(planAsk(value(0.49), settings).worthAsking).toBe(false);
    expect(planAsk(value(-10), settings).worthAsking).toBe(false);
    expect(planAsk(value(40), settings).worthAsking).toBe(true);
  });

  it('offers a share of what is left after the cost, under its cap', () => {
    expect(planAsk(value(40.5), settings).rewardUsd).toBe(20); // (40.5 - 0.5) x 0.5
    expect(planAsk(value(1000), settings).rewardUsd).toBe(25); // the cap
  });

  it('offers nothing when it does not ask', () => {
    expect(planAsk(value(0.3), settings).rewardUsd).toBe(0);
  });

  it('does not ask when the reward would round to nothing', () => {
    expect(planAsk(value(0.51), settings)).toMatchObject({ worthAsking: false, rewardUsd: 0 });
  });

  it('keeps the working and the comparison in the note', () => {
    expect(planAsk(value(40.5), settings).valueNote).toBe(
      'the working. That is more than the $0.50 a market costs. Reward offered: $20.00, less than the value.',
    );
    expect(planAsk(value(0.2), settings).valueNote).toBe('the working. That is not more than the $0.50 a market costs, so no market.');
  });

  it('does not ask on settings or values that are not numbers', () => {
    expect(planAsk(value(Number.NaN), settings).worthAsking).toBe(false);
    expect(planAsk(value(Number.POSITIVE_INFINITY), settings).worthAsking).toBe(false);
    expect(planAsk(value(40), { ...settings, marketCostUsd: Number.NaN }).worthAsking).toBe(false);
    expect(planAsk(value(40), { ...settings, rewardShare: 1 }).worthAsking).toBe(false);
    expect(planAsk(value(40), { ...settings, rewardShare: 0 }).worthAsking).toBe(false);
    expect(planAsk(value(40), { ...settings, maxRewardUsd: Number.NaN }).worthAsking).toBe(false);
  });

  it('does not ask when the reward and the cost together would only equal the value', () => {
    // A share this close to 1 leaves a one-cent reward on a one-cent margin: $0.01 + $1.00 is the whole $1.01.
    const plan = planAsk(value(1.01), { marketCostUsd: 1, rewardShare: 0.9999999999999999, maxRewardUsd: 25 });
    expect(plan.worthAsking).toBe(false);
    expect(plan.rewardUsd).toBe(0);
  });

  it('always proposes a reward that is less than the value, and reward plus cost under the value', () => {
    let asked = 0;
    for (const cost of [0, 0.01, 0.5, 3, 40]) {
      for (const share of [0.01, 0.25, 0.5, 0.99, 0.999999]) {
        for (const cap of [0.01, 1, 25, 1e9]) {
          for (let cents = 1; cents <= 200_000; cents = Math.ceil(cents * 1.37)) {
            const v = cents / 100;
            const plan = planAsk(value(v), { marketCostUsd: cost, rewardShare: share, maxRewardUsd: cap });
            if (!plan.worthAsking) {
              expect(plan.rewardUsd).toBe(0);
              continue;
            }
            asked++;
            expect(v).toBeGreaterThan(cost);
            expect(plan.rewardUsd).toBeGreaterThan(0);
            expect(plan.rewardUsd).toBeLessThan(v);
            expect(plan.rewardUsd + cost).toBeLessThan(v);
            expect(plan.rewardUsd).toBeLessThanOrEqual(cap);
          }
        }
      }
    }
    expect(asked).toBeGreaterThan(500);
  });
});
