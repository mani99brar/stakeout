import { describe, expect, it } from 'vitest';
import { answerValue, type AskSettings, leashRewardCapUsd, planAsk, REWARD_CAP_BPS_OF_LEASH } from '../../src/brain/value.js';
import { tier } from '../../src/leash/tiers.js';

const settings: AskSettings = { marketCostUsd: 0.5, rewardShare: 0.5, maxRewardUsd: 25 };
// A leash so large that its own cap ($4,000) is above the setting's $25: the tests that use it are about the
// other rules of the reward.
const WIDE = 1_000_000;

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
    expect(planAsk(value(0.5), settings, WIDE).worthAsking).toBe(false); // equal is not more
    expect(planAsk(value(0.49), settings, WIDE).worthAsking).toBe(false);
    expect(planAsk(value(-10), settings, WIDE).worthAsking).toBe(false);
    expect(planAsk(value(40), settings, WIDE).worthAsking).toBe(true);
  });

  it('offers a share of what is left after the cost, under its cap', () => {
    expect(planAsk(value(40.5), settings, WIDE).rewardUsd).toBe(20); // (40.5 - 0.5) x 0.5
    expect(planAsk(value(1000), settings, WIDE).rewardUsd).toBe(25); // the cap
  });

  it('offers nothing when it does not ask', () => {
    expect(planAsk(value(0.3), settings, WIDE).rewardUsd).toBe(0);
  });

  it('does not ask when the reward would round to nothing', () => {
    expect(planAsk(value(0.51), settings, WIDE)).toMatchObject({ worthAsking: false, rewardUsd: 0 });
  });

  it('keeps the working, the comparison and the cap that applied in the note', () => {
    const unset: AskSettings = { marketCostUsd: 0.5, rewardShare: 0.5 };
    expect(planAsk(value(40.5), unset, 500).valueNote).toBe(
      'the working. That is more than the $0.50 a market costs. Reward offered: $2.00, less than the value. The cap under this leash ($500.00 in all) is $2.00.',
    );
    expect(planAsk(value(40.5), { ...unset, maxRewardUsd: 0.05 }, 500).valueNote).toBe(
      'the working. That is more than the $0.50 a market costs. Reward offered: $0.05, less than the value. The cap is $0.05, set below the $2.00 that this leash ($500.00 in all) allows.',
    );
    expect(planAsk(value(0.2), settings, WIDE).valueNote).toBe('the working. That is not more than the $0.50 a market costs, so no market.');
  });

  it('does not ask on settings or values that are not numbers', () => {
    expect(planAsk(value(Number.NaN), settings, WIDE).worthAsking).toBe(false);
    expect(planAsk(value(Number.POSITIVE_INFINITY), settings, WIDE).worthAsking).toBe(false);
    expect(planAsk(value(40), { ...settings, marketCostUsd: Number.NaN }, WIDE).worthAsking).toBe(false);
    expect(planAsk(value(40), { ...settings, rewardShare: 1 }, WIDE).worthAsking).toBe(false);
    expect(planAsk(value(40), { ...settings, rewardShare: 0 }, WIDE).worthAsking).toBe(false);
    expect(planAsk(value(40), { ...settings, maxRewardUsd: Number.NaN }, WIDE).worthAsking).toBe(false);
  });

  it('does not ask when the reward and the cost together would only equal the value', () => {
    // A share this close to 1 leaves a one-cent reward on a one-cent margin: $0.01 + $1.00 is the whole $1.01.
    const plan = planAsk(value(1.01), { marketCostUsd: 1, rewardShare: 0.9999999999999999, maxRewardUsd: 25 }, WIDE);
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
            const plan = planAsk(value(v), { marketCostUsd: cost, rewardShare: share, maxRewardUsd: cap }, WIDE);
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

describe('the reward cap follows the leash in force', () => {
  const value = (usd: number) => ({ valueUsd: usd, working: 'the working' });
  // The default: no ceiling set, so the leash's share alone is the cap.
  const unset: AskSettings = { marketCostUsd: 0.5, rewardShare: 0.5 };
  const big = value(10_000); // worth far more than any cap below, so the cap is what binds

  it('is 0.4% of the leash total, rounded down to the cent', () => {
    expect(REWARD_CAP_BPS_OF_LEASH).toBe(40);
    expect(leashRewardCapUsd(500)).toBe(2);
    expect(leashRewardCapUsd(2_000)).toBe(8);
    expect(leashRewardCapUsd(125)).toBe(0.5);
    expect(leashRewardCapUsd(777.77)).toBe(3.11); // $3.11108
    expect(leashRewardCapUsd(2.5)).toBe(0.01);
    expect(leashRewardCapUsd(2.49)).toBe(0);
    for (const bad of [0, -500, Number.NaN, Number.POSITIVE_INFINITY]) expect(leashRewardCapUsd(bad)).toBe(0);
  });

  it('sets the reward: $2.00 under $500, $8.00 under $2,000, $0.50 under $125', () => {
    expect(planAsk(big, unset, 500)).toMatchObject({ worthAsking: true, rewardUsd: 2, rewardCapUsd: 2 });
    expect(planAsk(big, unset, 2_000)).toMatchObject({ worthAsking: true, rewardUsd: 8, rewardCapUsd: 8 });
    expect(planAsk(big, unset, 125)).toMatchObject({ worthAsking: true, rewardUsd: 0.5, rewardCapUsd: 0.5 });
    // Below the cap, the share of what is left is offered as before.
    expect(planAsk(value(2.5), unset, 500)).toMatchObject({ worthAsking: true, rewardUsd: 1, rewardCapUsd: 2 });
  });

  it('grows and shrinks with the tier ladder', () => {
    const mainnet = { scale: 1, windowHours: 6 };
    const caps = [1, 2, 3, 4, 5, 6].map((n) => planAsk(big, unset, tier(n, mainnet).maxTotalUsd).rewardUsd);
    expect(caps).toEqual([2, 4, 10, 20, 40, 80]);
  });

  it('takes the setting when it is below the leash\'s share, and the share when it is above', () => {
    expect(planAsk(big, { ...unset, maxRewardUsd: 0.05 }, 500)).toMatchObject({ worthAsking: true, rewardUsd: 0.05, rewardCapUsd: 0.05 });
    expect(planAsk(big, { ...unset, maxRewardUsd: 1.5 }, 2_000)).toMatchObject({ worthAsking: true, rewardUsd: 1.5, rewardCapUsd: 1.5 });
    expect(planAsk(big, { ...unset, maxRewardUsd: 25 }, 500)).toMatchObject({ worthAsking: true, rewardUsd: 2, rewardCapUsd: 2 });
  });

  it('opens no market when the setting is 0, whatever the leash', () => {
    for (const total of [125, 500, 2_000, 1e6]) {
      const plan = planAsk(big, { ...unset, maxRewardUsd: 0 }, total);
      expect(plan).toMatchObject({ worthAsking: false, rewardUsd: 0, rewardCapUsd: 0 });
      expect(plan.valueNote).toBe('the working. The reward cap is set to zero, so no market.');
    }
  });

  it('opens no market with no leash total to size the cap by, or one too small for a cent', () => {
    for (const total of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(planAsk(big, unset, total)).toMatchObject({ worthAsking: false, rewardUsd: 0 });
    }
    const tiny = planAsk(big, unset, 2);
    expect(tiny).toMatchObject({ worthAsking: false, rewardUsd: 0 });
    expect(tiny.valueNote).toBe('the working. The reward cap under this leash ($2.00 in all) rounds to nothing, so no market.');
  });

  it('lowers the cap of the next market at once when the leash is cut', () => {
    const before = planAsk(big, unset, 500);
    const after = planAsk(big, unset, 250);
    expect([before.rewardUsd, after.rewardUsd]).toEqual([2, 1]);
    expect(after.valueNote).toContain('The cap under this leash ($250.00 in all) is $1.00.');
  });

  it('keeps the reward under the value, and under both caps, for any value, leash and setting', () => {
    let asked = 0;
    for (const total of [0.5, 2, 2.5, 5, 125, 250, 500, 777.77, 1_000, 2_000, 20_000, 1e6]) {
      for (const ceiling of [undefined, 0.01, 0.05, 1, 25]) {
        for (const cost of [0, 0.01, 0.5, 3]) {
          for (const share of [0.01, 0.5, 0.99, 0.999999]) {
            for (let cents = 1; cents <= 500_000; cents = Math.ceil(cents * 1.37)) {
              const v = cents / 100;
              const plan = planAsk(value(v), { marketCostUsd: cost, rewardShare: share, ...(ceiling === undefined ? {} : { maxRewardUsd: ceiling }) }, total);
              if (!plan.worthAsking) {
                expect(plan.rewardUsd).toBe(0);
                continue;
              }
              asked++;
              expect(plan.rewardUsd).toBeGreaterThan(0);
              expect(plan.rewardUsd).toBeLessThan(v);
              expect(plan.rewardUsd + cost).toBeLessThan(v);
              // Never more than 0.4% of the leash, nor more than the setting.
              expect(plan.rewardUsd).toBeLessThanOrEqual((total * REWARD_CAP_BPS_OF_LEASH) / 10_000);
              expect(plan.rewardUsd).toBeLessThanOrEqual(plan.rewardCapUsd);
              expect(plan.rewardCapUsd).toBe(ceiling === undefined ? leashRewardCapUsd(total) : Math.min(ceiling, leashRewardCapUsd(total)));
              expect(plan.valueNote).toContain(`$${plan.rewardCapUsd.toFixed(2)}`);
            }
          }
        }
      }
    }
    expect(asked).toBeGreaterThan(5_000);
  });
});
