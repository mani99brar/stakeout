// A drill states a venue's grade and scores; what the real read found about its earnings stays.
import { describe, expect, it } from 'vitest';
import { drillProfile } from '../../src/app/drill.js';
import { POOL, profile } from '../leash/fixtures.js';

describe('a drilled profile', () => {
  it("takes the drill's grade, scores and summary and keeps the read's estimates, so fee income is not shown as nothing", () => {
    const real = { ...profile(POOL, 'D', 'moving'), estimates: { feeAprPct: 4.4, tvlUsd: 1009 } };
    const scores = { security: 80, price: 70, profit: 60, sentiment: 80 };
    const drilled = drillProfile(real, { venueId: POOL, grade: 'B', scores, summary: 'DRILL (a rehearsal, not a real finding): graded B' }) as typeof real;
    expect(drilled.grade).toBe('B');
    expect(drilled.scores).toEqual(scores);
    expect(drilled.estimates).toEqual({ feeAprPct: 4.4, tvlUsd: 1009 });
    expect(drilled.venue).toBe(real.venue);
  });

  it('adds no estimates where the read had none', () => {
    const drilled = drillProfile(profile(POOL, 'B', 'moving'), { venueId: POOL, grade: 'B', scores: { security: 80, price: 70, profit: 60, sentiment: 80 }, summary: 's' });
    expect('estimates' in drilled).toBe(false);
  });
});
