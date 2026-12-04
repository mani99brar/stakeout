// The live version's record, as the writer reads it: how each of its own calls turned out.
//
// This module reads nothing itself. It is handed the calls on the public log, the books the agent kept at
// the moment of each call, the price series the agent records every round, and a time; it returns the
// record and says which calls it left out and why.
//
// Which calls count: only the live version's own judgement. A call counts when the model decided it and
// its stamp names the live version in full (prompt, thresholds, and its model or a quick-check model). A
// plain rule's call fires the same whichever version is live, a ghost's call is not on the calls list at
// all, and a call of an earlier version belongs to that version's record, so none of them is in here.
//
// How a call is scored, once `scoreAfterMs` has passed since it was made (never before):
//   - LEAVE or PARTIAL that took money out: the book as the exit left it against the same book left alone
//     (the ghost), along the price series, less the exit's network fee. Saved more than nothing: right.
//     Saved nothing or cost money: a false alarm.
//   - STAY with money placed: the ghost is the call itself, so it is weighed against the exit it did not
//     make: the placement taken out at the call (a pool's tokens held as they came out, a held token sold
//     for dollars at the call's price) less what leaving would have cost. If leaving would have come out
//     ahead, the STAY is a miss; otherwise it was right.
//   - `savedUsd` always reads the same way: what the call did better than the other choice, in dollars.
//     Negative means the call cost money (a false alarm's lost fees and fees paid, a miss's loss).
// Drills: on a test network a call made in a drill round is scored like any other and marked as a drill, so
// the writer can tell that it answered a labelled rehearsal finding; on the main network it is left out.
// Left out, and counted as left out, wherever the record cannot say: a drill on the main network, a RE-ENTER (the book after an entry is not kept), a LEAVE or PARTIAL
// under which no exit went through, a STAY with nothing placed, a call with no book kept, several exits under
// one call, and a call whose stretch of the price series has a gap or cannot be valued.
import { SCREEN_MODELS } from '../brain/settings.js';
import { LIMITS } from '../config.js';
import { type Book, type SeriesPoint, type TokenTable, placementTokens, priceOf, bookValueUsd, scoreMove } from '../score/index.js';
import type { BrainConfig, PublishedCall } from '../types.js';
import { hashOf } from './canon.js';
import { stampedBy } from './version.js';
import type { CallOutcome, TrackRecord } from './writer.js';

/** A book the agent kept at the moment of one call, so the call can be scored later. */
export interface KeptBook {
  seq: number; // the call it belongs to
  at: string; // the round's time; the price series has a point at it
  venueId: string;
  kind: 'exit' | 'stay';
  before: Book; // the whole book just before the call acted
  after?: Book; // exits only: the book the exit made, built from its receipt
  costUsd: number; // exits: the network fee paid; stays: what leaving would have cost (an estimate)
}

export interface RecordInput {
  live: BrainConfig; // the version in the seat
  calls: readonly PublishedCall[];
  books: readonly KeptBook[];
  series: readonly SeriesPoint[];
  tokens: TokenTable;
  dollarToken: string; // what a held token is counted as sold for when a STAY is weighed against leaving
  now: string;
  scoreAfterMs?: number; // default LIMITS.heirScoreAfterMs
  screenModels?: readonly string[];
  scoreDrills?: boolean; // true on a test network only: a drill round's calls are scored and marked as drills
}

export interface BuiltRecord {
  record: TrackRecord;
  leftOut: { seq: number; why: string }[]; // the live version's calls the record cannot score
  pending: number[]; // its calls whose scoring time has not come yet
  fingerprint: string; // which calls were scored and how; the same record is not drafted from twice
}

/** The most a series point may sit after the call it starts from: three rounds. */
const START_SLACK_MS = 15 * 60_000;
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;
const usd = (n: number): string => `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`;

/** True when the call is the live version's own judgement. */
export function isLiveVersionCall(call: PublishedCall['call'], live: BrainConfig, screenModels: readonly string[] = SCREEN_MODELS): boolean {
  return call.decidedBy.by === 'model' && stampedBy(call.decidedBy, live, screenModels);
}

/** The stretch of the series from the call to its scoring time, or why there is none (null: not yet). */
function stretch(series: readonly SeriesPoint[], at: string, scoreAfterMs: number, now: number): SeriesPoint[] | string | null {
  const from = Date.parse(at);
  const due = from + scoreAfterMs;
  if (now < due) return null;
  const start = series.findIndex((p) => Date.parse(p.at) >= from);
  if (start < 0 || Date.parse(series[start]!.at) - from > START_SLACK_MS) return 'the price record has no point at the call';
  const end = series.findIndex((p, i) => i > start && Date.parse(p.at) >= due);
  if (end < 0) return now < due + scoreAfterMs ? null : 'the price record stops before its scoring time';
  if (Date.parse(series[end]!.at) > due + scoreAfterMs) return 'the price record has a gap at its scoring time';
  return series.slice(start, end + 1);
}

/** The book with one placement taken out at the first point: a pool's tokens held, a held token sold for dollars. */
export function takenOut(book: Book, venueId: string, point: SeriesPoint, tokens: TokenTable, dollarToken: string): Book {
  const placement = book.placements.find((p) => p.venueId === venueId)!;
  const rest = book.placements.filter((p) => p !== placement);
  if (placement.kind === 'pool') return { placements: rest, idle: [...book.idle, ...placementTokens(placement, point)] };
  const value = bookValueUsd({ placements: [placement], idle: [] }, point, tokens);
  const decimals = tokens[dollarToken]?.decimals;
  if (decimals === undefined) throw new Error(`decimals not known for ${dollarToken}`);
  const amount = BigInt(Math.floor((value / priceOf(point, dollarToken)) * 10 ** decimals));
  return { placements: rest, idle: [...book.idle, { token: dollarToken, amount }] };
}

/** Builds the record of the live version from what the agent keeps. Pure: the same input gives the same record. */
export function buildTrackRecord(input: RecordInput): BuiltRecord {
  const scoreAfterMs = input.scoreAfterMs ?? LIMITS.heirScoreAfterMs;
  const now = Date.parse(input.now);
  const series = [...input.series].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const mine = input.calls
    .filter((c) => isLiveVersionCall(c.call, input.live, input.screenModels))
    .sort((a, b) => a.call.seq - b.call.seq);

  const outcomes: CallOutcome[] = [];
  const leftOut: BuiltRecord['leftOut'] = [];
  const pending: number[] = [];
  for (const { call, ref } of mine) {
    const out = (why: string): void => void leftOut.push({ seq: call.seq, why });
    if (call.drill === true && input.scoreDrills !== true) {
      out('a drill on the main network: it answered a labelled rehearsal finding, not the market');
      continue;
    }
    if (call.word === 'RE-ENTER') {
      out('an entry is not scored: the book after it is not kept');
      continue;
    }
    // A book belongs to a call by its number, venue and time: a call that never reached the log leaves a book
    // under a number the next call may take, at another time.
    const kept = input.books.filter((b) => b.seq === call.seq && b.venueId === call.venueId && Date.parse(b.at) === Date.parse(call.at));
    const exits = kept.filter((b) => b.kind === 'exit');
    const stays = kept.filter((b) => b.kind === 'stay');
    let book: KeptBook;
    if (call.word === 'STAY') {
      if (stays.length === 0) {
        out('no book was kept for it: nothing was placed there, or it was said before books were kept');
        continue;
      }
      book = stays[0]!;
      if (!book.before.placements.some((p) => p.venueId === call.venueId)) {
        out('nothing was placed there when it was said');
        continue;
      }
    } else {
      if (exits.length === 0) {
        out('no exit went through under it');
        continue;
      }
      if (exits.length > 1) {
        out('several exits went through under it, so no one book shows what it did');
        continue;
      }
      book = exits[0]!;
    }

    const span = stretch(series, book.at, scoreAfterMs, now);
    if (span === null) {
      pending.push(call.seq);
      continue;
    }
    if (typeof span === 'string') {
      out(span);
      continue;
    }

    try {
      const evidence = [{ what: `call #${call.seq} on the public log`, url: ref.url }, ...call.evidence];
      if (book.kind === 'exit') {
        const m = scoreMove({ before: book.before, after: book.after!, series: span, tokens: input.tokens, costUsd: book.costUsd });
        const savedUsd = round4(m.savedUsd);
        outcomes.push({
          call,
          result: m.savedUsd > 0 ? 'right' : 'false-alarm', // on the figure before rounding, so the sign decides
          savedUsd,
          note:
            `${m.hours.toFixed(1)} hours after it, the book as the exit left it was worth ${usd(m.actualUsd)} and the same book left alone ${usd(m.ghostUsd)}; ` +
            `after ${usd(m.costUsd)} in fees the exit ${m.savedUsd > 0 ? 'saved' : 'cost'} ${usd(Math.abs(savedUsd))}.` +
            (m.feesKnown ? '' : ' Pool fees the position would have earned are not counted (the price record holds no fee counters).'),
          evidence,
        });
      } else {
        const outBook = takenOut(book.before, call.venueId, span[0]!, input.tokens, input.dollarToken);
        const m = scoreMove({ before: book.before, after: outBook, series: span, tokens: input.tokens, costUsd: book.costUsd });
        const savedUsd = round4(-m.savedUsd); // what staying did better than leaving
        outcomes.push({
          call,
          result: m.savedUsd > 0 ? 'miss' : 'right',
          savedUsd,
          note:
            `${m.hours.toFixed(1)} hours after it, the position left in place stood at ${usd(m.ghostUsd)} for the whole book, against ${usd(m.actualUsd)} had it been taken out, ` +
            `and leaving would have cost about ${usd(m.costUsd)}; staying ${m.savedUsd > 0 ? 'lost' : 'did better by'} ${usd(Math.abs(savedUsd))}.` +
            (m.feesKnown ? '' : ' Pool fees the position earned are not counted (the price record holds no fee counters).'),
          evidence,
        });
      }
    } catch (err) {
      out(`it could not be valued: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // The period is that of the calls the record scored: the first and the last of them.
  const times = outcomes.map((o) => o.call.at).sort();
  return {
    record: { from: times[0] ?? input.now, to: times.at(-1) ?? input.now, outcomes },
    leftOut,
    pending,
    fingerprint: hashOf(outcomes.map((o) => ({ seq: o.call.seq, result: o.result }))),
  };
}

/** The counts a draft message carries. */
export function recordCounts(built: BuiltRecord): { from: string; to: string; scored: number; misses: number; falseAlarms: number; leftOut: number } {
  const { outcomes } = built.record;
  return {
    from: built.record.from,
    to: built.record.to,
    scored: outcomes.length,
    misses: outcomes.filter((o) => o.result === 'miss').length,
    falseAlarms: outcomes.filter((o) => o.result === 'false-alarm').length,
    leftOut: built.leftOut.length,
  };
}
