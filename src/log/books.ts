// The books: every revenue and cost line, kept as JSON lines on disk, with a hash and totals
// published to the books topic so the file cannot be quietly rewritten afterwards.
//
// Two rules from the policy live here and are applied twice, when a line is added and again when a
// snapshot is built, so a hand-edited file cannot slip past them:
// - A payment from a team wallet is booked as a test, never as revenue.
// - No money line goes in without the id of the transaction that moved the money.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BookEntry, BooksSnapshot, LogMessage, LogRef, PublicLog } from '../types.js';
import { decodeJson, encodeJson, hashOf } from './codec.js';
import { BookEntrySchema, TEXT_MAX } from './schema.js';
import { isoToNanos } from './time.js';

export const DEFAULT_BOOKS_FILE = 'data/books.jsonl';

const normal = (account: string): string => account.trim().toLowerCase();

/** True when `account` (0.0.N or 0x address) is on the team list. List both forms of each team wallet. */
export function isTeamWallet(account: string | undefined, teamWallets: readonly string[]): boolean {
  if (!account) return false;
  const wanted = normal(account);
  return teamWallets.some((wallet) => normal(wallet) === wanted);
}

/** How a payment for a check or a watch is booked: revenue from an outsider, a test from the team. */
export function classifyPayment(
  payment: { from: string; source: 'check-sale' | 'watch-sale' },
  teamWallets: readonly string[],
): { side: 'revenue'; source: 'check-sale' | 'watch-sale' } | { side: 'not-revenue'; source: 'team-test' } {
  return isTeamWallet(payment.from, teamWallets)
    ? { side: 'not-revenue', source: 'team-test' }
    : { side: 'revenue', source: payment.source };
}

const TEAM_NOTE = 'paid by a team wallet: booked as a test, not as revenue';

function applyTeamRule(entry: BookEntry, teamWallets: readonly string[]): BookEntry {
  if (entry.side !== 'revenue' || !isTeamWallet(entry.counterparty, teamWallets)) return entry;
  const { side: _side, source, ...rest } = entry;
  const label = `${TEAM_NOTE} (was ${source})`;
  // The label must fit: a long note gives way to it, so the relabelled line still reads back.
  const note = entry.note ? `${entry.note.slice(0, TEXT_MAX - label.length - 2)}; ${label}` : label;
  return { ...rest, side: 'not-revenue', source: 'team-test', note };
}

function check(entry: BookEntry): BookEntry {
  const parsed = BookEntrySchema.safeParse(entry);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`not a book line: ${issue ? `${issue.path.join('.') || 'line'}: ${issue.message}` : 'unknown shape'}`);
  }
  const line = parsed.data;
  if (line.amount < 0n || line.usd < 0) throw new Error('a book line holds a positive amount; its side says which way the money went');
  if (line.side !== 'disclosed' && !line.txId) throw new Error(`a ${line.side} line needs the id of the transaction that moved the money`);
  if (line.side === 'revenue' && line.source !== 'pool-fees' && !line.counterparty) {
    throw new Error('a sale needs the paying account, so a team wallet can be told from a customer');
  }
  return line;
}

const lineKey = (entry: BookEntry): string => `${entry.side}|${entry.source}|${entry.txId ?? ''}|${entry.token}`;

const micro = (usd: number): number => Math.round(usd * 1_000_000);

/** Revenue, cost and the difference. Tests, bond returns, owner funding and disclosed lines are left out of all three. */
export function totalsOf(entries: readonly BookEntry[]): BooksSnapshot['totals'] {
  let revenue = 0;
  let cost = 0;
  for (const entry of entries) {
    if (entry.side === 'revenue') revenue += micro(entry.usd);
    else if (entry.side === 'cost') cost += micro(entry.usd);
  }
  return { revenueUsd: revenue / 1_000_000, costUsd: cost / 1_000_000, operatingProfitUsd: (revenue - cost) / 1_000_000 };
}

/** The fingerprint that goes on the books topic: sha-256 over the snapshot's canonical JSON. */
export const snapshotHash = (snapshot: BooksSnapshot): string => hashOf(snapshot);

export function booksMessage(snapshot: BooksSnapshot): Extract<LogMessage, { type: 'books' }> {
  return { v: 1, type: 'books', hash: snapshotHash(snapshot), totals: snapshot.totals, capital: snapshot.capital, at: snapshot.at };
}

/** Publishes the hash and totals of a snapshot. The lines themselves stay in the file anyone can be handed. */
export async function publishBooks(log: PublicLog, snapshot: BooksSnapshot): Promise<{ ref: LogRef; hash: string }> {
  const msg = booksMessage(snapshot);
  return { ref: await log.publish(msg), hash: msg.hash };
}

export class Books {
  readonly file: string;
  private readonly teamWallets: readonly string[];

  constructor(opts: { file?: string; teamWallets: readonly string[] }) {
    this.file = opts.file ?? DEFAULT_BOOKS_FILE;
    this.teamWallets = [...opts.teamWallets];
  }

  /** Every line in the file. A line that cannot be read stops the read: books with a hole are not books. */
  all(): BookEntry[] {
    if (!existsSync(this.file)) return [];
    const entries: BookEntry[] = [];
    const lines = readFileSync(this.file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (line.trim() === '') return;
      try {
        entries.push(check(decodeJson(line) as BookEntry));
      } catch (err) {
        throw new Error(`${this.file} line ${index + 1}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    return entries;
  }

  /** Adds one line and returns it as stored (a team wallet's payment comes back relabelled as a test). */
  add(entry: BookEntry): BookEntry {
    // The line is checked again in the form all() will read back from the file. One line that
    // cannot be read stops every later snapshot, so such a line is refused before it is written.
    const line = check(decodeJson(encodeJson(applyTeamRule(check(entry), this.teamWallets))) as BookEntry);
    if (line.txId && this.all().some((existing) => lineKey(existing) === lineKey(line))) {
      throw new Error(`this ${line.side} line for transaction ${line.txId} is already in the books`);
    }
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, encodeJson(line) + '\n');
    return line;
  }

  /** The lines from `periodStart` up to and including `at`, with their totals. */
  snapshot(input: { at: string; periodStart: string; capital: BooksSnapshot['capital'] }): BooksSnapshot {
    const from = isoToNanos(input.periodStart);
    const to = isoToNanos(input.at);
    if (from === null || to === null || from > to) throw new Error('a snapshot needs a period start and an end, in that order, as ISO 8601 UTC times');
    const entries = this.all()
      .filter((entry) => {
        const at = isoToNanos(entry.at);
        return at !== null && at >= from && at <= to;
      })
      .map((entry) => applyTeamRule(entry, this.teamWallets));
    return { at: input.at, periodStart: input.periodStart, entries, totals: totalsOf(entries), capital: input.capital };
  }
}
