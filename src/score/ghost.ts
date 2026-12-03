// The ghost and the hold line.
//
//   ghost  the starting placements left untouched: same liquidity, same ranges, fees piling up uncollected
//   hold   the starting tokens taken out of every venue and simply held
//
// Both are lines of dollar values over the same series, so the agent's real book can be laid beside them.
import { sumByToken } from '../rules/sale.js';
import type { TokenAmount } from '../types.js';
import {
  accrueFees,
  amountsUsd,
  bookTokens,
  bookValueUsd,
  checkSeries,
  type Book,
  type SeriesPoint,
  type TokenTable,
} from './book.js';

export interface LinePoint {
  at: string;
  valueUsd: number; // the whole book, fees included
  feesUsd: number; // pool fees earned since the first point, at this point's prices
}

export interface Line {
  points: LinePoint[];
  feesKnown: boolean; // false if any stretch lacked fee data: the line then understates fees
  end: Book; // the book as it stands at the last point
}

/** Moves the book one step along the series: every pool placement collects its share of the fees. */
export function stepFees(book: Book, prev: SeriesPoint, cur: SeriesPoint): { book: Book; earned: TokenAmount[]; known: boolean } {
  let known = true;
  const earned: TokenAmount[] = [];
  const placements = book.placements.map((p) => {
    if (p.kind !== 'pool') return p;
    const a = accrueFees(p, prev, cur);
    known &&= a.known;
    earned.push({ token: p.token0, amount: a.fees0 }, { token: p.token1, amount: a.fees1 });
    return { ...p, fees0: p.fees0 + a.fees0, fees1: p.fees1 + a.fees1 };
  });
  return { book: { placements, idle: book.idle }, earned, known };
}

/** The dollar value over time of the starting placements left untouched. */
export function ghostLine(start: Book, series: SeriesPoint[], tokens: TokenTable): Line {
  checkSeries(series);
  let book = start;
  let earned: TokenAmount[] = [];
  let feesKnown = true;
  const points: LinePoint[] = [];
  for (let i = 0; i < series.length; i++) {
    const point = series[i]!;
    if (i > 0) {
      const step = stepFees(book, series[i - 1]!, point);
      book = step.book;
      earned = sumByToken([...earned, ...step.earned]);
      feesKnown &&= step.known;
    }
    points.push({ at: point.at, valueUsd: bookValueUsd(book, point, tokens), feesUsd: amountsUsd(earned, point, tokens) });
  }
  return { points, feesKnown, end: book };
}

/** The dollar value over time of just holding the tokens the book stood for at the first point. */
export function holdLine(start: Book, series: SeriesPoint[], tokens: TokenTable): Line {
  checkSeries(series);
  const held = bookTokens(start, series[0]!);
  const points = series.map((point) => ({ at: point.at, valueUsd: amountsUsd(held, point, tokens), feesUsd: 0 }));
  return { points, feesKnown: true, end: { placements: [], idle: held } };
}
