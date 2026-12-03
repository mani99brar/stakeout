// The books: every revenue and cost line, kept as JSON lines on disk, with a hash and totals
// published to the books topic so the file cannot be quietly rewritten afterwards.
//
// The kinds of line are listed in book-lines.ts. Three rules from the policy live here and are
// applied twice, when a line is added and again when a snapshot is built, so a hand-edited file
// cannot slip past them:
// - A payment from a team wallet is booked as a test, never as revenue.
// - A payment whose payer cannot be told from a team wallet is not revenue either.
// - No money line goes in without the id of the transaction that moved the money.
//
// Who is the team is not decided here: the books ask the one team-wallet reader (team-wallets.ts),
// the same one the shop asks.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { LogMessage, LogRef, PublicLog } from '../types.js';
import { ESTIMATE_LABEL, type LedgerEntry, type LedgerSnapshot } from './book-lines.js';
import { decodeJson, encodeJson, hashOf } from './codec.js';
import { BookEntrySchema, TEXT_MAX } from './schema.js';
import type { PayerKind, TeamWallets } from './team-wallets.js';
import { isoToNanos } from './time.js';

export const DEFAULT_BOOKS_FILE = 'data/books.jsonl';

const TEAM_NOTE = 'paid by a team wallet: booked as a test, not as revenue';
const UNIDENTIFIED_NOTE = 'the payer could not be told from a team wallet: not counted as revenue';

/** Relabels a revenue line by who paid it. Lines that are not revenue, and revenue from an outsider, pass through. */
function relabel(entry: LedgerEntry, kind: PayerKind): LedgerEntry {
  if (entry.side !== 'revenue' || kind === 'outsider') return entry;
  const { side: _side, source, ...rest } = entry;
  const label = `${kind === 'team' ? TEAM_NOTE : UNIDENTIFIED_NOTE} (was ${source})`;
  // The label must fit: a long note gives way to it, so the relabelled line still reads back.
  const note = entry.note ? `${entry.note.slice(0, TEXT_MAX - label.length - 2)}; ${label}` : label;
  return { ...rest, side: 'not-revenue', source: kind === 'team' ? 'team-test' : 'unidentified-payer', note };
}

function check(entry: LedgerEntry): LedgerEntry {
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
  // A disclosed line has no transaction behind its figure, so it must not read like a measured one.
  if (line.side === 'disclosed' && !(line.note ?? '').trimStart().toLowerCase().startsWith(ESTIMATE_LABEL)) {
    throw new Error(`a disclosed line is an estimate and must say so: start its note with "${ESTIMATE_LABEL}:"`);
  }
  return line;
}

const lineKey = (entry: LedgerEntry): string => `${entry.side}|${entry.source}|${entry.txId ?? ''}|${entry.token}`;

const micro = (usd: number): number => Math.round(usd * 1_000_000);

/**
 * Revenue, cost and the difference. Every cost label counts as cost (network, venue, failed
 * actions, market rewards, data, facilitator). Tests, unidentified and unconfirmed payments, bond
 * returns, owner funding and disclosed lines are left out of all three.
 */
export function totalsOf(entries: readonly LedgerEntry[]): LedgerSnapshot['totals'] {
  let revenue = 0;
  let cost = 0;
  for (const entry of entries) {
    if (entry.side === 'revenue') revenue += micro(entry.usd);
    else if (entry.side === 'cost') cost += micro(entry.usd);
  }
  return { revenueUsd: revenue / 1_000_000, costUsd: cost / 1_000_000, operatingProfitUsd: (revenue - cost) / 1_000_000 };
}

/** Dollars per label, for a report that shows each kind of line on its own. Keys are "side/source". */
export function totalsByLine(entries: readonly LedgerEntry[]): Record<string, { lines: number; usd: number }> {
  const sums = new Map<string, { lines: number; micro: number }>();
  for (const entry of entries) {
    const key = `${entry.side}/${entry.source}`;
    const sum = sums.get(key) ?? { lines: 0, micro: 0 };
    sum.lines += 1;
    sum.micro += micro(entry.usd);
    sums.set(key, sum);
  }
  return Object.fromEntries([...sums.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, sum]) => [key, { lines: sum.lines, usd: sum.micro / 1_000_000 }]));
}

/** The fingerprint that goes on the books topic: sha-256 over the snapshot's canonical JSON. */
export const snapshotHash = (snapshot: LedgerSnapshot): string => hashOf(snapshot);

export function booksMessage(snapshot: LedgerSnapshot): Extract<LogMessage, { type: 'books' }> {
  return { v: 1, type: 'books', hash: snapshotHash(snapshot), totals: snapshot.totals, capital: snapshot.capital, at: snapshot.at };
}

/** Publishes the hash and totals of a snapshot. The lines themselves stay in the file anyone can be handed. */
export async function publishBooks(log: PublicLog, snapshot: LedgerSnapshot): Promise<{ ref: LogRef; hash: string }> {
  const msg = booksMessage(snapshot);
  return { ref: await log.publish(msg), hash: msg.hash };
}

export class Books {
  readonly file: string;
  private readonly team: Pick<TeamWallets, 'classify'>;

  constructor(opts: { file?: string; team: Pick<TeamWallets, 'classify'> }) {
    this.file = opts.file ?? DEFAULT_BOOKS_FILE;
    this.team = opts.team;
  }

  /** Whose payment a revenue line is. Only revenue with a payer is asked about; everything else passes as it is. */
  private async payerKind(entry: LedgerEntry): Promise<PayerKind> {
    if (entry.side !== 'revenue' || entry.counterparty === undefined) return 'outsider';
    try {
      return await this.team.classify(entry.counterparty);
    } catch {
      return 'unidentified';
    }
  }

  /** Every line in the file. A line that cannot be read stops the read: books with a hole are not books. */
  all(): LedgerEntry[] {
    if (!existsSync(this.file)) return [];
    const entries: LedgerEntry[] = [];
    const lines = readFileSync(this.file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (line.trim() === '') return;
      try {
        entries.push(check(decodeJson(line) as LedgerEntry));
      } catch (err) {
        throw new Error(`${this.file} line ${index + 1}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    return entries;
  }

  /**
   * Adds one line and resolves with it as stored. A sale paid by a team wallet comes back as a
   * `team-test`, and one whose payer could not be told from the team as an `unidentified-payer`;
   * neither is revenue.
   */
  async add(entry: LedgerEntry): Promise<LedgerEntry> {
    const checked = check(entry);
    const kind = await this.payerKind(checked);
    // The line is checked again in the form all() will read back from the file. One line that
    // cannot be read stops every later snapshot, so such a line is refused before it is written.
    // Nothing is awaited between the duplicate check and the write.
    const line = check(decodeJson(encodeJson(relabel(checked, kind))) as LedgerEntry);
    if (line.txId && this.all().some((existing) => lineKey(existing) === lineKey(line))) {
      throw new Error(`this ${line.side} line for transaction ${line.txId} is already in the books`);
    }
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, encodeJson(line) + '\n');
    return line;
  }

  /**
   * The lines from `periodStart` up to and including `at`, with their totals. Each revenue line's
   * payer is put to the team list again, so a line edited back to revenue in the file is not
   * counted. A payer the list cannot place right now (the lookup did not answer) is left out of
   * revenue for this snapshot.
   */
  async snapshot(input: { at: string; periodStart: string; capital: LedgerSnapshot['capital'] }): Promise<LedgerSnapshot> {
    const from = isoToNanos(input.periodStart);
    const to = isoToNanos(input.at);
    if (from === null || to === null || from > to) throw new Error('a snapshot needs a period start and an end, in that order, as ISO 8601 UTC times');
    const inPeriod = this.all().filter((entry) => {
      const at = isoToNanos(entry.at);
      return at !== null && at >= from && at <= to;
    });
    const entries: LedgerEntry[] = [];
    for (const entry of inPeriod) entries.push(relabel(entry, await this.payerKind(entry)));
    return { at: input.at, periodStart: input.periodStart, entries, totals: totalsOf(entries), capital: input.capital };
  }
}
