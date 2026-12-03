import { describe, expect, it } from 'vitest';
import { accrueFees, bookFromPositions, bookTokens, bookValueUsd, checkSeries, placementTokens, tickOf } from '../../src/score/book.js';
import { sqrtRatioAtTick } from '../../src/score/clmath.js';
import { ghostLine, holdLine } from '../../src/score/ghost.js';
import type { PositionState } from '../../src/types.js';
import { book, G, HOLD, L, P0, P1, P2, placement, point, POOL, poolPoint, series, tokens, USDC, USDT, WHBAR } from './fixtures.js';

const near = (got: bigint, want: bigint): void => {
  // The range bounds come from the pool's own tick maths, which can differ from the worked decimals
  // in the last of 31 digits: allow one smallest unit.
  expect(got - want <= 1n && want - got <= 1n, `${got} is not within one unit of ${want}`).toBe(true);
};

describe('the ghost, worked by hand', () => {
  // The position: liquidity L = 274,877,906,944 over ticks 75480..77400, plus 100 USDC idle.
  //   sqrt(lower) = 1.0001^(75480/2) = 43.5457152950      sqrt(upper) = 1.0001^(77400/2) = 47.9331107449
  //   1/sqrt(upper) = 0.020862405641
  //
  // 10:00  tick 76440, sqrt 45.6867770115, 1/sqrt 0.021888171270, HBAR $0.048
  //   USDC  = L * (1/sqrt - 1/sqrt(upper)) = L * 0.001025765629 = 281,960,309 units  = 281.960309 USDC
  //   WHBAR = L * (sqrt - sqrt(lower))     = L * 2.1410617165   = 588,530,563,280    = 5,885.3056328 WHBAR
  //   value = 281.960309 + 5,885.3056328 * 0.048 + 100 idle = 281.960309 + 282.494670 + 100 = 664.454979
  //
  // 11:00  tick 76020, sqrt 44.7374054508, 1/sqrt 0.022352659702, HBAR $0.050 (HBAR rose, so the pool sold WHBAR)
  //   USDC  = L * (0.022352659702 - 0.020862405641) = 409,637,917 units   = 409.637917 USDC
  //   WHBAR = L * (44.7374054508 - 43.5457152950)   = 327,569,295,772     = 3,275.69295772 WHBAR
  //   fees: the counters rose by 250,000 and 500,000,000 steps of 2^90 = 0.25 USDC and 5 WHBAR = 0.25 + 0.25 = $0.50
  //   value = 409.637917 + 3,275.69295772 * 0.05 + 0.50 + 100 = 409.637917 + 163.784648 + 0.50 + 100 = 673.922565
  //   hold  = 281.960309 + 5,885.3056328 * 0.05 + 100 = 676.225591
  //
  // 12:00  tick 77760, above the range, HBAR $0.042 (HBAR fell, so the position is all WHBAR)
  //   WHBAR = L * (sqrt(upper) - sqrt(lower)) = L * 4.3873954499 = 1,205,998,078,210 = 12,059.9807821 WHBAR
  //   fees: the counters rose by another 100,000 and 200,000,000 steps, but the position was in range at
  //         11:00 and out at 12:00, so it is credited half: 0.05 USDC and 1 WHBAR.
  //         Total fees 0.30 USDC and 6 WHBAR = 0.30 + 6 * 0.042 = $0.552
  //   value = 12,059.9807821 * 0.042 + 0.552 + 100 = 506.519193 + 0.552 + 100 = 607.071193
  //   hold  = 281.960309 + 5,885.3056328 * 0.042 + 100 = 629.143146
  const ghost = ghostLine(book, series, tokens);
  const hold = holdLine(book, series, tokens);

  it('holds the worked token amounts at each moment', () => {
    const at = (p: typeof P0) => placementTokens(placement, p).map((t) => t.amount);
    near(at(P0)[0]!, 281_960_309n);
    near(at(P0)[1]!, 588_530_563_280n);
    near(at(P1)[0]!, 409_637_917n);
    near(at(P1)[1]!, 327_569_295_772n);
    expect(at(P2)[0]).toBe(0n);
    near(at(P2)[1]!, 1_205_998_078_210n);
  });

  it('values the untouched position at each moment', () => {
    expect(ghost.points.map((p) => p.at)).toEqual([P0.at, P1.at, P2.at]);
    expect(ghost.points[0]!.valueUsd).toBeCloseTo(664.454979, 4);
    expect(ghost.points[1]!.valueUsd).toBeCloseTo(673.922565, 4);
    expect(ghost.points[2]!.valueUsd).toBeCloseTo(607.071193, 4);
  });

  it('counts the fees exactly', () => {
    expect(ghost.points.map((p) => p.feesUsd)[0]).toBe(0);
    expect(ghost.points[1]!.feesUsd).toBeCloseTo(0.5, 9);
    expect(ghost.points[2]!.feesUsd).toBeCloseTo(0.552, 9);
    expect(ghost.feesKnown).toBe(true);
    expect(ghost.end.placements[0]).toMatchObject({ fees0: 300_000n, fees1: 600_000_000n, liquidity: L });
  });

  it('draws the hold line from the starting tokens', () => {
    expect(hold.points[0]!.valueUsd).toBeCloseTo(664.454979, 4);
    expect(hold.points[1]!.valueUsd).toBeCloseTo(676.225591, 4);
    expect(hold.points[2]!.valueUsd).toBeCloseTo(629.143146, 4);
    expect(hold.points.every((p) => p.feesUsd === 0)).toBe(true);
  });

  it('starts the ghost and the hold line at the same value', () => {
    expect(ghost.points[0]!.valueUsd).toBe(hold.points[0]!.valueUsd);
  });

  it('leaves the starting book untouched', () => {
    expect(placement.fees0).toBe(0n);
    expect(book.placements[0]).toBe(placement);
  });
});

describe('fees a placement earns between two moments', () => {
  it('earns the whole rise while in range at both ends', () => {
    expect(accrueFees(placement, P0, P1)).toEqual({ fees0: 250_000n, fees1: 500_000_000n, known: true });
  });

  it('earns half when it is in range at one end only, leaving or entering', () => {
    expect(accrueFees(placement, P1, P2)).toEqual({ fees0: 50_000n, fees1: 100_000_000n, known: true });
    const back = point('2026-12-04T13:00:00Z', 0.05, poolPoint(76020, 450_000n, 900_000_000n));
    expect(accrueFees(placement, P2, back)).toEqual({ fees0: 50_000n, fees1: 100_000_000n, known: true });
  });

  it('earns nothing while out of range at both ends', () => {
    const later = point('2026-12-04T13:00:00Z', 0.042, poolPoint(77760, 999_000n, 999_000_000n));
    expect(accrueFees(placement, P2, later)).toEqual({ fees0: 0n, fees1: 0n, known: true });
  });

  it('shares the fees when the placement is not really in the pool', () => {
    // The agent left. The pool's other liquidity is 3L; had the ghost stayed there would be 4L,
    // so the ghost is credited 3/4 of what the counter shows: 187,500 and 375,000,000.
    const gone = point(P1.at, 0.05, poolPoint(76020, 250_000n, 500_000_000n, { liquidity: 3n * L, agentLiquidity: 0n }));
    expect(accrueFees(placement, P0, gone)).toEqual({ fees0: 187_500n, fees1: 375_000_000n, known: true });
  });

  it('scales the other way when the agent really holds more than the placement', () => {
    // The agent doubled to 2L of the pool's 3L. With only the ghost's L there would be 2L in range,
    // so each unit would have earned 3/2 as much: 375,000 and 750,000,000.
    const doubled = point(P1.at, 0.05, poolPoint(76020, 250_000n, 500_000_000n, { liquidity: 3n * L, agentLiquidity: 2n * L }));
    expect(accrueFees(placement, P0, doubled)).toEqual({ fees0: 375_000n, fees1: 750_000_000n, known: true });
  });

  it('says so when the fee counters are missing, instead of guessing', () => {
    const blind = point(P1.at, 0.05, poolPoint(76020, 0n, 0n, { feeGrowthGlobal0X128: undefined, feeGrowthGlobal1X128: undefined }));
    expect(accrueFees(placement, P0, blind)).toEqual({ fees0: 0n, fees1: 0n, known: false });
    const line = ghostLine(book, [P0, blind], tokens);
    expect(line.feesKnown).toBe(false);
    expect(line.points[1]!.feesUsd).toBe(0);
    expect(line.points[1]!.valueUsd).toBeCloseTo(673.422565, 4); // the worked value without the $0.50 of fees
  });

  it('keeps fees that were already uncollected at the start, without counting them as earned', () => {
    const withFees = { placements: [{ ...placement, fees0: 1_000_000n, fees1: 0n }], idle: [] };
    const line = ghostLine(withFees, [P0, P1], tokens);
    expect(line.points[0]!.valueUsd).toBeCloseTo(564.454979 + 1, 4);
    expect(line.points[1]!.feesUsd).toBeCloseTo(0.5, 9);
    expect(line.end.placements[0]).toMatchObject({ fees0: 1_250_000n });
  });
});

describe('bad data never looks like a result', () => {
  it('throws on a missing, negative or non-numeric price rather than valuing a token at zero', () => {
    const noPrice = { ...P1, priceUsd: { [USDC]: 1 } };
    expect(() => ghostLine(book, [P0, noPrice], tokens)).toThrow(/price/);
    expect(() => holdLine(book, [P0, noPrice], tokens)).toThrow(/price/);
    expect(() => ghostLine(book, [P0, { ...P1, priceUsd: { [USDC]: 1, [WHBAR]: Number.NaN } }], tokens)).toThrow(/price/);
    expect(() => ghostLine(book, [P0, { ...P1, priceUsd: { [USDC]: 1, [WHBAR]: -1 } }], tokens)).toThrow(/price/);
  });

  it('throws when a token has no known decimals', () => {
    expect(() => ghostLine(book, series, { [USDC]: { decimals: 6 } })).toThrow(/decimals/);
  });

  it('throws when the series has no state for a pool the book is in', () => {
    expect(() => ghostLine(book, [P0, point(P1.at, 0.05)], tokens)).toThrow(/pool state/);
  });

  it('throws on an empty series, one out of order, or one with a repeated or unreadable time', () => {
    expect(() => ghostLine(book, [], tokens)).toThrow();
    expect(() => ghostLine(book, [P1, P0], tokens)).toThrow(/time order/);
    expect(() => ghostLine(book, [P0, P0], tokens)).toThrow(/time order/);
    expect(() => checkSeries([{ ...P0, at: 'ten' }])).toThrow();
    expect(() => holdLine(book, [P1, P0], tokens)).toThrow();
  });

  it('throws when the agent is said to hold more of the pool than the pool has in range', () => {
    const wrong = point(P1.at, 0.05, poolPoint(76020, 0n, 0n, { liquidity: L, agentLiquidity: 2n * L }));
    expect(() => ghostLine(book, [P0, wrong], tokens)).toThrow(/liquidity/);
  });
});

describe('books of other shapes', () => {
  const holdings = { placements: [{ kind: 'holding' as const, venueId: HOLD, holdings: [{ token: WHBAR, amount: 1_000_000_000_000n }] }], idle: [{ token: USDC, amount: 100_000_000n }] };
  const prices = [point('2026-12-04T10:00:00Z', 0.05), point('2026-12-04T11:00:00Z', 0.047), point('2026-12-04T12:00:00Z', 0.03)];

  it('values a plain holding: 10,000 WHBAR and 100 USDC', () => {
    // 10,000 * 0.05 + 100 = 600; 10,000 * 0.047 + 100 = 570; 10,000 * 0.03 + 100 = 400
    const values = ghostLine(holdings, prices, tokens).points.map((p) => p.valueUsd);
    expect(values[0]).toBeCloseTo(600, 9);
    expect(values[1]).toBeCloseTo(570, 9);
    expect(values[2]).toBeCloseTo(400, 9);
  });

  it('gives a book with no pool the same ghost and hold line', () => {
    expect(ghostLine(holdings, prices, tokens).points).toEqual(holdLine(holdings, prices, tokens).points);
  });

  it('adds a token up across placements and the idle pile', () => {
    const both = { placements: [placement, holdings.placements[0]!], idle: [{ token: WHBAR, amount: 5n }] };
    const total = bookTokens(both, P2).find((t) => t.token === WHBAR)!.amount;
    near(total, 1_205_998_078_210n + 1_000_000_000_000n + 5n);
    expect(bookValueUsd({ placements: [], idle: [] }, P0, tokens)).toBe(0);
  });

  it('works the tick out of the sqrt price when the pool point has none', () => {
    expect(tickOf({ sqrtPriceX96: sqrtRatioAtTick(76440), liquidity: 0n, agentLiquidity: 0n })).toBe(76440);
    expect(tickOf({ sqrtPriceX96: sqrtRatioAtTick(76440) - 1n, liquidity: 0n, agentLiquidity: 0n })).toBe(76439);
    expect(tickOf({ sqrtPriceX96: sqrtRatioAtTick(76440), tick: 5, liquidity: 0n, agentLiquidity: 0n })).toBe(5);
  });
});

describe('a book from live positions', () => {
  const pool: PositionState = {
    venueId: POOL,
    at: P0.at,
    open: true,
    holdings: [
      { token: USDC, amount: 281_960_309n },
      { token: WHBAR, amount: 588_530_563_280n },
    ],
    unclaimed: [
      { token: WHBAR, amount: 9n },
      { token: USDC, amount: 4n },
    ],
    valueUsd: 564.45,
    range: { tokenSerial: 3, tickLower: 75480, tickUpper: 77400, liquidity: L, inRange: true },
  };
  const held: PositionState = { venueId: HOLD, at: P0.at, open: true, holdings: [{ token: WHBAR, amount: 50n }], unclaimed: [{ token: WHBAR, amount: 1n }], valueUsd: 0 };

  it('turns a pool position into its liquidity and range, with fees in token order', () => {
    const made = bookFromPositions([pool, held, { ...held, venueId: 'closed', open: false }], { [POOL]: { token0: USDC, token1: WHBAR } }, [
      { token: USDC, amount: 1n },
      { token: USDC, amount: 2n },
    ]);
    expect(made.placements).toEqual([
      { ...placement, fees0: 4n, fees1: 9n },
      { kind: 'holding', venueId: HOLD, holdings: [{ token: WHBAR, amount: 51n }] },
    ]);
    expect(made.idle).toEqual([{ token: USDC, amount: 3n }]);
  });

  it('reads fees reported as HBAR as fees of the wrapped side of the pool', () => {
    // The pool adapter reports the HBAR side as 'HBAR'; the pool's own token order names the wrapped token.
    const reported = { ...pool, unclaimed: [{ token: 'HBAR', amount: 9n }, { token: USDC, amount: 4n }] };
    const order = { [POOL]: { token0: USDC, token1: WHBAR } };
    expect(bookFromPositions([reported], order, [], WHBAR).placements).toEqual([{ ...placement, fees0: 4n, fees1: 9n }]);
    // Without the wrapped id the two names cannot be matched, and that is said rather than counted as no fees.
    expect(() => bookFromPositions([reported], order)).toThrow(/not one of the pool/);
  });

  it('refuses a pool whose token order it was not told, and fees in a foreign token', () => {
    expect(() => bookFromPositions([pool], {})).toThrow(/token order/);
    const odd = { ...pool, unclaimed: [{ token: USDT, amount: 1n }] };
    expect(() => bookFromPositions([odd], { [POOL]: { token0: USDC, token1: WHBAR } })).toThrow(/not one of the pool/);
  });
});

describe('fee growth units', () => {
  it('one step of 2^90 pays liquidity 2^38 one smallest unit', () => {
    expect((L * G) >> 128n).toBe(1n);
  });
});
