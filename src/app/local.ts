// The little the agent keeps on its own disk between rounds. None of it is the record (the public
// log and the chain are); losing this file costs at most one extra model call and a later start
// for the loss stop's measure. It is written whole and atomically, and never in a dry run.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SteadyGrade } from '../profile/steady.js';
import type { KeptAlarm } from '../shop/alarms.js';
import type { CandidateRecord, Leash, LogRef, Lookup, Signal } from '../types.js';
import type { ActivityTally } from '../watch/activity.js';

/** The mark a send leaves on disk from just before it goes out until it is accounted for. */
export interface SendMark {
  callSeq: number;
  venueId: string;
  action: string;
  since: string;
  before?: number;
  // An exit's or a collect's own transaction id, when the network took the transaction and no receipt came
  // back. If the mirror node shows that very transaction went through, what it moved is booked from the chain.
  txId?: string;
}

export interface LocalState {
  // The loss stop's measure: the book's dollar value when the leash now in force was armed.
  armed?: { since: string; startUsd: number; book: string }; // `book` is the starting book, as JSON with bigints as strings
  lastModelAt?: string;
  lastModelPrint?: string; // what the situation looked like when the model was last asked
  lastModelFine?: string; // the same, in the finer grain of scores and money placed
  ownMove?: boolean; // the agent itself moved money since the model was last asked
  // Venue -> how many times the model was asked again because its LEAVE or PARTIAL there did not go through,
  // since an exit there last went through or the position was last read closed.
  exitReasks?: Record<string, number>;
  lastHourlyAt?: string;
  booksPeriodStart?: string;
  watchedUntil?: string;
  seenSignals: string[];
  pendingFees: { txId: string; what: string }[]; // transactions whose fee is not in the books yet
  bookHbarTinybar: string; // HBAR that came out of positions and belongs to the book, not to the fee money
  heldVenues: string[]; // venues a position was last seen open in; read every round until seen closed
  fundingSeenThrough?: string; // consensus time through which transfers from the owner were booked
  heirTried: string[]; // candidate versions whose ghost run was already started
  leashRequestAt?: string;
  // The tier gate's record. `tierSamples`: the capital lines of each published books message, with the fees
  // not yet collected. `tierExits`: every exit scored against staying put. `tierCheckedAt`: when the record
  // was last judged. `stopRebasedAt`: when the sale of a loss stop that dropped the leash one tier was done;
  // the loss stop is measured from the book's value at that time.
  tierSamples?: { at: string; since: string; nowUsd: number; holdUsd: number; unclaimedUsd: number }[];
  // `savedUsd` is null for an exit that could not be scored; `costUsd` is the exit's own network fee.
  tierExits?: { seq: number; at: string; savedUsd: number | null; costUsd?: number }[];
  // What the agent itself found that cuts the leash, whether or not the cut reached the log: the gate's clean
  // test reads these beside the cuts on the log.
  tierBlemishes?: { cause: string; at: string; what: string }[];
  // A cut that was decided and is not known to be on the log yet. Each leash sent for it is kept before it is
  // sent, with the version it was sent over, so a send whose fate is unknown is looked for on the log before
  // anything is cut again.
  cutOwed?: { cause: string; at: string; tries: { over: number; leash: Leash }[] }[];
  tierCheckedAt?: string;
  stopRebasedAt?: string;
  snapBacks: string[]; // what already shortened the leash, so no cause is applied twice
  // Markets the agent opened: the opening transaction, the reward it put in, and the alarms recorded while it ran.
  markets: Record<string, { openTx?: string; rewardTinybar?: string; alarms: { what: string; url: string; at?: string }[]; mismatch?: boolean }>;
  // Exits not yet scored against the ghost: the books just before and just after, as JSON with bigints as strings.
  exits: { seq: number; at: string; before: string; after: string; costUsd: number }[];
  // A send handed to the action module whose receipt is not on the log yet. Left on disk when the process
  // stops before it is accounted for; the next start learns its fate before money moves again.
  // `before`: how many receipts of the same call, action and venue were on the log when it went out, so a
  // receipt of an earlier slice under the same call never stands for this one.
  unsettled?: SendMark;
  // Further sends in doubt, oldest first. An exit may go out while an earlier send's fate is unknown; when
  // that exit's own fate is unknown too, its mark waits here behind the first.
  unsettledMore?: SendMark[];
  // Money moves held after a send whose fate is unknown, until the owner marks it resolved on the log.
  held?: { since: string; why: string; txIds: string[]; reported: boolean; venueId: string };
  // The transactions of earlier holds that the owner marked resolved (the newest 200): they never hold a later send.
  resolvedTxIds?: string[];
  // The agent's own exits and collects that went through with no receipt and were booked from the mirror node's
  // record of their transaction (the newest 200), so that a restart or a later round never books one twice.
  chainBooked?: string[];
  // The leash cuts published for costly false alarms: the public record a clean-record promise reads.
  falseAlarmCuts?: { seq: number; ref: LogRef }[];
  // Grants whose promise code could not settle, already put to the arbitrator on the log.
  arbitratorAsked?: string[];
  // When the books last reached the books topic.
  lastBooksAt?: string;
  // The loss stop fired and its sale is not finished: the arming it fired under, and the slices still to go.
  stopSale?: { since: string; slicesLeft: number };
  // The grade money follows, venue by venue, with the memory it is worked out from (plain JSON).
  steadyGrades?: Record<string, SteadyGrade>;
  // Signals that are not routine and that no check which answered has been shown yet, oldest first. They are
  // shown at the next check, and the model is asked at the next round while any wait.
  waitingSignals?: Signal[];
  // Signals that are not routine and name a venue, kept for the shop with the round that reported each, while
  // they stand (the active judgement's reenterAfterHours from that round); at most KEPT_ALARMS_MAX
  // (src/shop/alarms.ts). They move nothing: the shop's read and check carry them.
  shopAlarms?: KeptAlarm[];
  // The last look of the watchers that compare two looks, so that a restart loses no change.
  baselines?: WatchBaselines;
  // The books kept at the model's own calls (an exit's before and after, a STAY's before), so the heir's record
  // can score each call once its time has passed. Books as JSON with bigints as strings; the newest few hundred.
  heirBooks?: { seq: number; at: string; venueId: string; kind: 'exit' | 'stay'; before: string; after?: string; costUsd: number }[];
  // The agent's own drafts of an heir. `since`: when it began keeping this; owner's orders older than that are
  // not applied. `lastAt` and `lastRecord`: the last attempt and the record it was made from, written before
  // the writer is asked, so a failed or interrupted draft is never retried on the same record. `throughSeq`: the
  // newest scored call that attempt saw; a draft of its own needs enough scored calls newer than it. `ordersThrough`:
  // the last owner's order on the log already applied. `unannounced`: a kept draft whose message is not on the
  // log yet; it is not tried until it is.
  ownDrafts?: {
    since: string;
    lastAt?: string;
    lastRecord?: string;
    throughSeq?: number;
    ordersThrough?: number;
    last?: { at: string; ok: boolean; why: string; hash?: string };
    unannounced?: { hash: string; why: string; record: CandidateRecord; order?: number; changed?: ('prompt' | 'thresholds' | 'model')[]; lookups?: Lookup[]; lookupsDropped?: Lookup[] };
  };
}

/** What the watchers that compare two looks saw last. Amounts are strings of the token's smallest unit. */
export interface WatchBaselines {
  supply?: Record<string, { amount: string; at: string }>; // token id -> total supply
  // pool account -> its two balances, liquidity in range and sqrtPriceX96, as decimal strings
  pools?: Record<string, { at: string; reserve0: string; reserve1: string; liquidity: string; sqrtPriceX96: string }>;
  // venue id -> its price at the last look: a pool's sqrtPriceX96 as a decimal string, and each token's dollar price
  prices?: Record<string, { at: string; sqrtPriceX96?: string; priceUsd: Record<string, number> }>;
  // pool account -> the swap-activity watcher's tally of its last hour, one line a minute
  activity?: Record<string, ActivityTally>;
}

/** The baselines a dry run keeps between runs, in a file of their own. A file that cannot be read starts afresh. */
export function readBaselinesFile(file: string): WatchBaselines {
  return readBaselinesChecked(file).baselines;
}

/**
 * As readBaselinesFile, and says why it started afresh: the file is missing, or it could not be read as
 * baselines. The caller tells the round, so a first look that only sets the baselines is not taken for a quiet one.
 */
export function readBaselinesChecked(file: string): { baselines: WatchBaselines; problem?: 'missing' | 'unreadable' } {
  if (!existsSync(file)) return { baselines: {}, problem: 'missing' };
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { baselines: {}, problem: 'unreadable' };
    return { baselines: parsed as WatchBaselines };
  } catch {
    return { baselines: {}, problem: 'unreadable' };
  }
}

export const emptyState = (): LocalState => ({ seenSignals: [], pendingFees: [], bookHbarTinybar: '0', heldVenues: [], heirTried: [], snapBacks: [], markets: {}, exits: [] });

export function readState(file: string): LocalState {
  if (!existsSync(file)) return emptyState();
  try {
    return { ...emptyState(), ...(JSON.parse(readFileSync(file, 'utf8')) as Partial<LocalState>) };
  } catch {
    // A file that cannot be read is treated as lost, which is safe: see the note at the top.
    return emptyState();
  }
}

export function writeState(file: string, state: LocalState | Record<string, SteadyGrade> | WatchBaselines): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  renameSync(tmp, file);
}

/** JSON with bigints written as "123n" strings, for the starting book and the price series. */
export const bigJson = (value: unknown): string => JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v));
export const fromBigJson = <T>(text: string): T => JSON.parse(text, (_k, v: unknown) => (typeof v === 'string' && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v)) as T;

/** The grades' memory a dry run keeps between runs. A file that cannot be read starts the memory afresh. */
export function readSteadyFile(file: string): Record<string, SteadyGrade> {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, SteadyGrade>) : {};
  } catch {
    return {};
  }
}

export function writeSteadyFile(file: string, grades: Record<string, SteadyGrade>): void {
  writeState(file, grades);
}
