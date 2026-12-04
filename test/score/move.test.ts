import { describe, expect, it } from 'vitest';
import { costlyFalseAlarm, isCostlyFalseAlarm } from '../../src/rules/snapback.js';
import type { Book } from '../../src/score/book.js';
import { capitalLines, scoreMove } from '../../src/score/move.js';
import type { BooksSnapshot, Call } from '../../src/types.js';
import { leash } from '../rules/fixtures.js';
import { book, HOLD, L, P0, P1, placement, point, poolPoint, series, tokens, USDC, USDT, WHBAR } from './fixtures.js';

// The agent held 10,000 WHBAR and sold it all for 469 USDC when HBAR was at $0.047
// (worth $470 at that price, so the sale itself lost $1).
const before: Book = { placements: [{ kind: 'holding', venueId: HOLD, holdings: [{ token: WHBAR, amount: 1_000_000_000_000n }] }], idle: [] };
const after: Book = { placements: [], idle: [{ token: USDC, amount: 469_000_000n }] };
const at = (h: number): string => `2026-12-04T${String(10 + h).padStart(2, '0')}:00:00Z`;

describe('scoreMove, worked by hand', () => {
  it('scores an exit that saved money', () => {
    // Two hours later HBAR is at $0.04. Ghost: 10,000 * 0.04 = 400. Actual: 469. Network fee: $0.02.
    // saved = 469 - 0.02 - 400 = 68.98
    const s = scoreMove({ before, after, series: [point(at(0), 0.047), point(at(2), 0.04)], tokens, costUsd: 0.02 });
    expect(s.from).toBe(at(0));
    expect(s.to).toBe(at(2));
    expect(s.hours).toBe(2);
    expect(s.ghostUsd).toBeCloseTo(400, 9);
    expect(s.actualUsd).toBeCloseTo(469, 9);
    expect(s.costUsd).toBe(0.02);
    expect(s.savedUsd).toBeCloseTo(68.98, 9);
    expect(s.lossAvoidedUsd).toBeCloseTo(69, 9);
    expect(s.feesGivenUpUsd).toBe(0);
    expect(s.feesKnown).toBe(true);
  });

  it('scores an exit that cost money', () => {
    // HBAR goes to $0.06 instead. Ghost: 600. Actual: 469. saved = 469 - 0.02 - 600 = -131.02
    const s = scoreMove({ before, after, series: [point(at(0), 0.047), point(at(2), 0.06)], tokens, costUsd: 0.02 });
    expect(s.savedUsd).toBeCloseTo(-131.02, 9);
    expect(s.lossAvoidedUsd).toBeCloseTo(-131, 9);
  });

  it('scores the move itself when there is no time after it: what the exit lost on the way out', () => {
    const s = scoreMove({ before, after, series: [point(at(0), 0.047)], tokens });
    expect(s.savedUsd).toBeCloseTo(-1, 9);
    expect(s.hours).toBe(0);
    expect(s.feesGivenUpPerHourUsd).toBe(0);
  });

  it('counts the pool fees a leave gave up, shared as if the position had stayed', () => {
    // The worked position (see the ghost test) is pulled at 10:00 and its tokens held:
    // 381.960309 USDC (281.960309 from the pool + 100 idle) and 5,885.3056328 WHBAR.
    // One hour later HBAR is at $0.05 and the tick is 76020.
    //   actual = 381.960309 + 5,885.3056328 * 0.05 = 676.225591
    //   ghost principal = 409.637917 + 3,275.69295772 * 0.05 + 100 = 673.422565
    //   ghost fees: the counters show 0.25 USDC and 5 WHBAR per L. The agent is gone and the pool holds 3L of
    //       other liquidity, so the ghost is credited 3/4: 0.1875 USDC + 3.75 WHBAR = 0.1875 + 0.1875 = $0.375
    //   ghost = 673.422565 + 0.375 = 673.797565
    //   loss avoided = 676.225591 - 673.422565 = 2.803026   (the position sold WHBAR as it rose)
    //   saved = 2.803026 - 0.375 - 0.01 fee = 2.418026
    const left: Book = { placements: [], idle: [{ token: USDC, amount: 381_960_309n }, { token: WHBAR, amount: 588_530_563_280n }] };
    const later = point(P1.at, 0.05, poolPoint(76020, 250_000n, 500_000_000n, { liquidity: 3n * L, agentLiquidity: 0n }));
    const s = scoreMove({ before: book, after: left, series: [P0, later], tokens, costUsd: 0.01 });
    expect(s.actualUsd).toBeCloseTo(676.225591, 4);
    expect(s.ghostUsd).toBeCloseTo(673.797565, 4);
    expect(s.lossAvoidedUsd).toBeCloseTo(2.803026, 4);
    expect(s.feesGivenUpUsd).toBeCloseTo(0.375, 9);
    expect(s.feesGivenUpPerHourUsd).toBeCloseTo(0.375, 9);
    expect(s.savedUsd).toBeCloseTo(2.418026, 4);
    expect(s.savedUsd).toBeCloseTo(s.lossAvoidedUsd - s.feesGivenUpUsd - s.costUsd, 9);
  });

  it('scores a half exit: the half that stayed keeps earning', () => {
    // Half the liquidity stays (the agent's real position, so no sharing: it earns half of 0.25 USDC and 5 WHBAR).
    // The ghost keeps all of L: the pool would hold L/2 more, 50L against 50.5L, so it is credited
    // 0.25 * 50/50.5 USDC and 5 * 50/50.5 WHBAR.
    const half: Book = {
      placements: [{ ...placement, liquidity: L / 2n }],
      idle: [{ token: USDC, amount: 100_000_000n + 140_980_154n }, { token: WHBAR, amount: 294_265_281_640n }],
    };
    const later = point(P1.at, 0.05, poolPoint(76020, 250_000n, 500_000_000n, { liquidity: 50n * L, agentLiquidity: L / 2n }));
    const s = scoreMove({ before: book, after: half, series: [P0, later], tokens });
    const ghostFees = (0.25 + 5 * 0.05) * (50 / 50.5);
    expect(s.feesGivenUpUsd).toBeCloseTo(ghostFees - 0.25, 5);
    // Half of the position's $2.803026 of drift was avoided.
    expect(s.lossAvoidedUsd).toBeCloseTo(2.803026 / 2, 3);
  });

  it('says when fee data was missing', () => {
    const blind = point(P1.at, 0.05, poolPoint(76020, 0n, 0n, { feeGrowthGlobal0X128: undefined, feeGrowthGlobal1X128: undefined }));
    expect(scoreMove({ before: book, after, series: [P0, blind], tokens }).feesKnown).toBe(false);
  });

  it('refuses a bad cost, a missing price and an empty series', () => {
    expect(() => scoreMove({ before, after, series: [point(at(0), 0.047)], tokens, costUsd: -1 })).toThrow();
    expect(() => scoreMove({ before, after, series: [point(at(0), 0.047)], tokens, costUsd: Number.NaN })).toThrow();
    expect(() => scoreMove({ before, after, series: [], tokens })).toThrow();
    expect(() => scoreMove({ before, after, series: [{ at: at(0), priceUsd: { [USDC]: 1 }, pools: {} }], tokens })).toThrow(/price/);
  });
});

describe('from a score to a snap-back', () => {
  const exit = (evidence: Call['evidence']): Pick<Call, 'word' | 'evidence'> => ({ word: 'LEAVE', evidence });
  const costly = scoreMove({ before, after, series: [point(at(0), 0.047), point(at(2), 0.06)], tokens, costUsd: 0.02 });
  const saved = scoreMove({ before, after, series: [point(at(0), 0.047), point(at(2), 0.04)], tokens, costUsd: 0.02 });

  it('halves the caps for an exit with no record that cost more than the set amount', () => {
    expect(isCostlyFalseAlarm({ call: exit([]), savedUsd: costly.savedUsd, maxCostUsd: 100 })).toBe(true);
    expect(costlyFalseAlarm(leash(), { call: exit([]), savedUsd: costly.savedUsd, maxCostUsd: 100 }).maxTotalUsd).toBe(250);
  });

  it('leaves the leash alone when the same exit cost less than the amount, or saved money', () => {
    const l = leash();
    expect(costlyFalseAlarm(l, { call: exit([]), savedUsd: costly.savedUsd, maxCostUsd: 200 })).toBe(l);
    expect(costlyFalseAlarm(l, { call: exit([]), savedUsd: saved.savedUsd, maxCostUsd: 0 })).toBe(l);
  });
});

describe('capital lines for the books', () => {
  it('fills the hold, ghost and twin figures of a books snapshot', () => {
    const capital: BooksSnapshot['capital'] = capitalLines({
      start: book,
      series,
      tokens,
      nowUsd: 640,
      twin: { lossStopPct: 6, network: 'mainnet', dollarTokens: [USDT], saleCostBps: 20 },
    });
    expect(Object.keys(capital).sort()).toEqual(['ghostUsd', 'holdUsd', 'nowUsd', 'startUsd', 'twinUsd']);
    expect(capital.startUsd).toBeCloseTo(664.454979, 4);
    expect(capital.nowUsd).toBe(640);
    expect(capital.holdUsd).toBeCloseTo(629.143146, 4);
    expect(capital.ghostUsd).toBeCloseTo(607.071193, 4);
    expect(capital.twinUsd).toBeCloseTo(606.05765, 4);
  });

  it('refuses an empty series or a figure that is not a number', () => {
    const twin = { lossStopPct: null, network: 'mainnet' as const, dollarTokens: [], saleCostBps: 0 };
    expect(() => capitalLines({ start: book, series: [], tokens, nowUsd: 1, twin })).toThrow();
    expect(() => capitalLines({ start: book, series, tokens, nowUsd: Number.NaN, twin })).toThrow();
  });
});
