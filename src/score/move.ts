// scoreMove(): what one call saved or cost against the ghost, in dollars.
//
// The ghost of a move is the book as it stood just before the move, left untouched. The move is scored
// by running that book and the book the move produced along the same stretch of the market and taking
// the difference at the end. Positive means the call saved money; negative means it cost money.
import { hoursBetween } from '../rules/time.js';
import type { BooksSnapshot } from '../types.js';
import { bookValueUsd, type Book, type SeriesPoint, type TokenTable } from './book.js';
import { ghostLine, holdLine } from './ghost.js';
import { twinLine, type TwinOptions } from './twin.js';

export interface MoveInput {
  before: Book; // the book just before the move: this is the ghost
  after: Book; // the book just after it, built from what the move's receipts say came back
  series: SeriesPoint[]; // first point: the moment of the move; last point: the moment of scoring
  tokens: TokenTable;
  costUsd?: number; // what the move cost in network fees, if `after` does not already show it
}

export interface MoveScore {
  from: string;
  to: string;
  hours: number;
  ghostUsd: number; // the untouched book at the end
  actualUsd: number; // the moved book at the end
  costUsd: number;
  savedUsd: number; // actualUsd - costUsd - ghostUsd, which is also lossAvoidedUsd - feesGivenUpUsd - costUsd
  // The two parts a call states beforehand in `expects`, measured afterwards:
  lossAvoidedUsd: number; // how much better the moved book's tokens held their value, fees aside
  feesGivenUpUsd: number; // pool fees the ghost earned that the moved book did not
  feesGivenUpPerHourUsd: number;
  feesKnown: boolean; // false if fee data was missing: the fee figures are then too low
}

export function scoreMove(input: MoveInput): MoveScore {
  const costUsd = input.costUsd ?? 0;
  if (!Number.isFinite(costUsd) || costUsd < 0) throw new Error(`costUsd must be zero or more: ${costUsd}`);
  const ghost = ghostLine(input.before, input.series, input.tokens);
  const actual = ghostLine(input.after, input.series, input.tokens);
  const g = ghost.points[ghost.points.length - 1]!;
  const a = actual.points[actual.points.length - 1]!;
  const from = input.series[0]!.at;
  const hours = hoursBetween(from, g.at);
  const feesGivenUpUsd = g.feesUsd - a.feesUsd;
  return {
    from,
    to: g.at,
    hours,
    ghostUsd: g.valueUsd,
    actualUsd: a.valueUsd,
    costUsd,
    savedUsd: a.valueUsd - costUsd - g.valueUsd,
    lossAvoidedUsd: a.valueUsd - a.feesUsd - (g.valueUsd - g.feesUsd),
    feesGivenUpUsd,
    feesGivenUpPerHourUsd: hours > 0 ? feesGivenUpUsd / hours : 0,
    feesKnown: ghost.feesKnown && actual.feesKnown,
  };
}

/**
 * The capital lines for the books: where the starting book stands now if held, if left untouched, and if
 * run by the plain rules alone, beside what the agent's real book is worth (`nowUsd`, from live reads).
 */
export function capitalLines(input: {
  start: Book;
  series: SeriesPoint[];
  tokens: TokenTable;
  nowUsd: number;
  twin: TwinOptions;
}): BooksSnapshot['capital'] {
  const last = <T>(xs: T[]): T => xs[xs.length - 1]!;
  if (!Number.isFinite(input.nowUsd)) throw new Error(`nowUsd is not a number: ${input.nowUsd}`);
  const startUsd = bookValueUsd(input.start, input.series[0] ?? failEmpty(), input.tokens);
  return {
    startUsd,
    nowUsd: input.nowUsd,
    holdUsd: last(holdLine(input.start, input.series, input.tokens).points).valueUsd,
    ghostUsd: last(ghostLine(input.start, input.series, input.tokens).points).valueUsd,
    twinUsd: last(twinLine(input.start, input.series, input.tokens, { startUsd, ...input.twin }).points).valueUsd,
  };
}

function failEmpty(): never {
  throw new Error('the series is empty');
}
