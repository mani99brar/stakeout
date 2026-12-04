import { describe, expect, it } from 'vitest';
import type { Book } from '../../src/score/book.js';
import { ghostLine } from '../../src/score/ghost.js';
import { twinLine, type TwinOptions } from '../../src/score/twin.js';
import { book, HOLD, P0, P1, P2, point, poolPoint, series, tokens, USDC, USDT, WHBAR } from './fixtures.js';

const opts = (change: Partial<TwinOptions> = {}): TwinOptions => ({ lossStopPct: 6, network: 'mainnet', dollarTokens: [USDT], saleCostBps: 20, ...change });

// 10,000 WHBAR held in a venue, 100 USDC idle.
const holdings: Book = {
  placements: [{ kind: 'holding', venueId: HOLD, holdings: [{ token: WHBAR, amount: 1_000_000_000_000n }] }],
  idle: [{ token: USDC, amount: 100_000_000n }],
};
const hour = (h: number): string => `2026-12-04T${String(10 + h).padStart(2, '0')}:00:00Z`;
const prices = (...usd: number[]) => usd.map((p, i) => point(hour(i), p));

describe('the twin and the loss stop, worked by hand', () => {
  // Start: 10,000 * 0.05 + 100 = $600. A 6% stop puts the floor at 600 * 0.94 = $564.
  //   HBAR $0.047:  10,000 * 0.047 + 100 = 570       above the floor: nothing happens
  //   HBAR $0.0464: 10,000 * 0.0464 + 100 = 564      at the floor: the stop fires
  //       sale: 10,000 WHBAR * 0.0464 = $464, less 20 basis points = 463.072 USDC
  //       book: 100 + 463.072 = 563.072 USDC
  //   HBAR $0.03:   the twin holds dollars: still 563.072. The ghost holds WHBAR: 10,000 * 0.03 + 100 = 400.
  const line = twinLine(holdings, prices(0.05, 0.047, 0.0464, 0.03), tokens, opts());

  it('follows the ghost until the stop, then holds dollars', () => {
    const values = line.points.map((p) => p.valueUsd);
    expect(values[0]).toBeCloseTo(600, 9);
    expect(values[1]).toBeCloseTo(570, 9);
    expect(values[2]).toBeCloseTo(563.072, 6);
    expect(values[3]).toBeCloseTo(563.072, 6);
    expect(ghostLine(holdings, prices(0.05, 0.047, 0.0464, 0.03), tokens).points[3]!.valueUsd).toBeCloseTo(400, 9);
  });

  it('ends with nothing but dollars', () => {
    expect(line.stopFired).toBe(true);
    expect(line.end).toEqual({ placements: [], idle: [{ token: USDC, amount: 563_072_000n }] });
  });

  it('records the stop as one rule decision at the moment it fired', () => {
    expect(line.events).toHaveLength(1);
    expect(line.events[0]).toMatchObject({ at: hour(2), rule: 'loss-stop', decision: { venueId: HOLD, word: 'LEAVE', kind: 'price', decidedBy: { by: 'rule', rule: 'loss-stop' } } });
  });

  it('does not fire a hair above the floor', () => {
    // 10,000 * 0.04641 + 100 = 564.10
    const above = twinLine(holdings, prices(0.05, 0.04641, 0.04641), tokens, opts());
    expect(above.stopFired).toBe(false);
    expect(above.events).toEqual([]);
    expect(above.points[2]!.valueUsd).toBeCloseTo(564.1, 9);
  });

  it('never sells when the stop is switched off', () => {
    const off = twinLine(holdings, prices(0.05, 0.03, 0.01), tokens, opts({ lossStopPct: null }));
    expect(off.stopFired).toBe(false);
    expect(off.points[2]!.valueUsd).toBeCloseTo(200, 9);
    expect(off.end).toEqual(holdings);
  });

  it('measures the stop from a stated start when given one', () => {
    // Measured from $650 the floor is $611, so $600 is already under it at the first moment.
    const early = twinLine(holdings, prices(0.05, 0.06), tokens, opts({ startUsd: 650 }));
    expect(early.events[0]!.at).toBe(hour(0));
    // 10,000 * 0.05 * 0.998 + 100 = 599
    expect(early.points[1]!.valueUsd).toBeCloseTo(599, 6);
  });

  it('charges a network fee for the pull and for the sale', () => {
    const charged = twinLine(holdings, prices(0.05, 0.0464), tokens, opts({ moveCostUsd: 0.05 }));
    expect(charged.costUsd).toBeCloseTo(0.1, 9);
    expect(charged.points[1]!.valueUsd).toBeCloseTo(563.072 - 0.1, 6);
  });

  it('does not sell dollar tokens', () => {
    const mixed: Book = { placements: [{ kind: 'holding', venueId: HOLD, holdings: [{ token: USDT, amount: 50_000_000n }, { token: WHBAR, amount: 1_000_000_000_000n }] }], idle: [] };
    // start 50 + 500 = 550, floor 517; at $0.0467: 50 + 467 = 517 fires; sale 467 * 0.998 = 466.066
    const out = twinLine(mixed, prices(0.05, 0.0467), tokens, opts());
    expect(out.end.idle).toEqual([
      { token: USDT, amount: 50_000_000n },
      { token: USDC, amount: 466_066_000n },
    ]);
  });
});

describe('the twin and the range rule', () => {
  it('matches the ghost while in range, then pulls when the price leaves the range', () => {
    // With the stop off, the only rule is the range. At 12:00 the tick (77760) is above the range, so the
    // twin pulls: it then holds the same tokens the ghost's position holds, worth the ghost's $607.071193.
    const twin = twinLine(book, series, tokens, opts({ lossStopPct: null }));
    const ghost = ghostLine(book, series, tokens);
    expect(twin.points[0]!.valueUsd).toBeCloseTo(664.454979, 4);
    expect(twin.points[1]!.valueUsd).toBeCloseTo(673.922565, 4);
    expect(twin.points[2]!.valueUsd).toBeCloseTo(607.071193, 4);
    expect(twin.points).toEqual(ghost.points);
    expect(twin.events).toHaveLength(1);
    expect(twin.events[0]).toMatchObject({ at: P2.at, rule: 'range', decision: { word: 'LEAVE', kind: 'price', decidedBy: { by: 'rule', rule: 'range' } } });
    expect(twin.end.placements).toEqual([]);
    const idle = Object.fromEntries(twin.end.idle.map((t) => [t.token, t.amount]));
    expect(idle[USDC]).toBe(100_300_000n); // 100 idle + 0.30 of fees
    expect(idle[WHBAR]! - 1_206_598_078_210n <= 1n && 1_206_598_078_210n - idle[WHBAR]! <= 1n).toBe(true); // 12,059.98 + 6 of fees
  });

  it('stays out afterwards: no re-entry, and no more fees, when the price comes back', () => {
    const back = point('2026-12-04T13:00:00Z', 0.05, poolPoint(76020, 950_000n, 1_900_000_000n));
    const twin = twinLine(book, [...series, back], tokens, opts({ lossStopPct: null }));
    const ghost = ghostLine(book, [...series, back], tokens);
    expect(twin.end.placements).toEqual([]);
    expect(twin.events).toHaveLength(1);
    expect(twin.points[3]!.feesUsd).toBeCloseTo(0.3 + 6 * 0.05, 9); // the fees it had earned by the pull, at the new price
    expect(ghost.points[3]!.feesUsd).toBeGreaterThan(twin.points[3]!.feesUsd);
    // It holds 100.30 USDC and 12,065.9807821 WHBAR at $0.05: 100.30 + 603.299039 = 703.599039
    expect(twin.points[3]!.valueUsd).toBeCloseTo(703.599039, 4);
  });

  it('lets the loss stop outrank the range rule when both fire at once', () => {
    // At 12:00 the book is worth 607.07, under the 6% floor of 664.454979 * 0.94 = 624.587681.
    //   sale: 12,065.9807821 WHBAR * 0.042 = 506.771193, less 20 basis points = 505.757650 USDC
    //   book: 100 + 0.30 + 505.757650 = 606.057650 USDC
    const twin = twinLine(book, series, tokens, opts());
    expect(twin.stopFired).toBe(true);
    expect(twin.events.map((e) => e.decision?.decidedBy)).toEqual([{ by: 'rule', rule: 'loss-stop' }]);
    expect(twin.points[2]!.valueUsd).toBeCloseTo(606.05765, 4);
    expect(twin.end.placements).toEqual([]);
    expect(twin.end.idle).toHaveLength(1);
    expect(twin.end.idle[0]!.token).toBe(USDC);
    expect(Number(twin.end.idle[0]!.amount - 606_057_650n)).toBeLessThanOrEqual(1);
    expect(Number(twin.end.idle[0]!.amount - 606_057_650n)).toBeGreaterThanOrEqual(-1);
  });

  it('still stops after a range pull: the tokens it is holding are sold when the book reaches the floor', () => {
    // A 15% stop puts the floor at 664.454979 * 0.85 = 564.786732. At 12:00 the book is 607.07: no stop,
    // the range rule pulls. At 13:00 HBAR is $0.035 and the twin holds 100.30 USDC and 12,065.9807821 WHBAR:
    //   100.30 + 12,065.9807821 * 0.035 = 522.609327, under the floor: the stop fires
    //   sale: 422.309327 less 20 basis points = 421.464709 USDC; book: 100.30 + 421.464709 = 521.764709
    const fall = point('2026-12-04T13:00:00Z', 0.035, poolPoint(77760, 350_000n, 700_000_000n));
    const twin = twinLine(book, [...series, fall], tokens, opts({ lossStopPct: 15 }));
    expect(twin.events.map((e) => [e.at, e.rule])).toEqual([
      [P2.at, 'range'],
      [fall.at, 'loss-stop'],
    ]);
    expect(twin.events[1]!.decision).toBeNull(); // no open placement was left to leave
    expect(twin.stopFired).toBe(true);
    expect(twin.points[3]!.valueUsd).toBeCloseTo(521.764709, 4);
    expect(twin.end.idle.map((t) => t.token)).toEqual([USDC]);
  });

  it('does nothing while every placement is in range and the book is above the stop', () => {
    const twin = twinLine(book, [P0, P1], tokens, opts());
    expect(twin.events).toEqual([]);
    expect(twin.stopFired).toBe(false);
    expect(twin.end.placements).toHaveLength(1);
  });
});

describe('twin inputs', () => {
  it('refuses a sale cost or a move cost that makes no sense', () => {
    expect(() => twinLine(book, series, tokens, opts({ saleCostBps: -1 }))).toThrow();
    expect(() => twinLine(book, series, tokens, opts({ saleCostBps: 10_000 }))).toThrow();
    expect(() => twinLine(book, series, tokens, opts({ saleCostBps: Number.NaN }))).toThrow();
    expect(() => twinLine(book, series, tokens, opts({ moveCostUsd: -1 }))).toThrow();
    expect(() => twinLine(book, series, { [WHBAR]: { decimals: 8 } }, opts())).toThrow(/decimals/);
    expect(() => twinLine(book, [], tokens, opts())).toThrow();
  });
});
