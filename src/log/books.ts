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
import { ESTIMATE_LABEL, isUnpriced, type LedgerEntry, type LedgerSnapshot } from './book-lines.js';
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
 * actions, market rewards, data, facilitator), and so does the estimate of the model's calls: an
 * agent that is to pay its own way must count its thinking, even while the owner's plan pays for
 * it. That line stays labelled an estimate at list price. Tests, unidentified and unconfirmed
 * payments, bond returns and owner funding are left out of all three.
 */
export function totalsOf(entries: readonly LedgerEntry[]): LedgerSnapshot['totals'] {
  let revenue = 0;
  let cost = 0;
  for (const entry of entries) {
    if (entry.side === 'revenue') revenue += micro(entry.usd);
    else if (entry.side === 'cost' || entry.side === 'disclosed') cost += micro(entry.usd);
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

// ---------- the summary and the statement ----------

/**
 * The books in a dozen figures. Money the owner put in and the team's own test payments are
 * shown and kept out of revenue, cost and net.
 */
export interface BooksSummary {
  /** Everything earned: sales to outside payers plus pool fees. */
  revenueUsd: number;
  /** The part of revenue that came from sales, each with a known paying account that is not the team. */
  salesUsd: number;
  /** The part of revenue that came from pool fees. Their payers are the pools' traders, who are not counted one by one. */
  poolFeesUsd: number;
  /**
   * How many different accounts paid for a sale. Team wallets and payers that could not be told from
   * the team are not among them. Accounts are told apart by the id on the line: the shop writes the
   * paying account's id as the public record of the payment gives it, so one account has one id. A
   * line written by hand with the same account's address instead would count as a second payer.
   */
  outsidePayers: number;
  /** Money that left the agent's account: every cost label, without the model estimate. */
  costUsd: number;
  /** Revenue less costUsd. */
  netUsd: number;
  /** An ESTIMATE of what the model calls cost at list price. The owner's plan paid, so it is not in costUsd. */
  inferenceEstimateUsd: number;
  /** costUsd plus the inference estimate: what running the agent took, whoever paid. The published cost total. */
  spentUsd: number;
  /** Revenue less spentUsd: the operating profit of the published totals. */
  netAfterInferenceUsd: number;
  /** Money the owner put in: capital, never revenue. */
  ownerFundingUsd: number;
  /** Payments from team wallets: tests, never revenue. */
  teamTestsUsd: number;
  /** The other lines kept out of revenue: payers that could not be identified, unconfirmed sales, bonds returned. */
  otherNotRevenueUsd: number;
  /** Lines booked at zero dollars because their token had no price. While this is above zero the dollar figures are short by those lines. */
  unpricedLines: number;
}

/**
 * Sums a set of lines into the summary. Hand it a snapshot's entries: those have had every payer
 * put to the team list again, so a team payment is never counted here either.
 */
export function summaryOf(entries: readonly LedgerEntry[]): BooksSummary {
  const sum = { sales: 0, poolFees: 0, cost: 0, inference: 0, funding: 0, tests: 0, other: 0 };
  const payers = new Set<string>();
  let unpricedLines = 0;
  for (const entry of entries) {
    const millionths = micro(entry.usd);
    if (isUnpriced(entry)) unpricedLines += 1;
    if (entry.side === 'revenue') {
      if (entry.source === 'pool-fees') sum.poolFees += millionths;
      else {
        sum.sales += millionths;
        if (entry.counterparty) payers.add(entry.counterparty.toLowerCase());
      }
    } else if (entry.side === 'cost') sum.cost += millionths;
    else if (entry.side === 'disclosed') sum.inference += millionths;
    else if (entry.source === 'owner-funding') sum.funding += millionths;
    else if (entry.source === 'team-test') sum.tests += millionths;
    else sum.other += millionths;
  }
  const revenue = sum.sales + sum.poolFees;
  const spent = sum.cost + sum.inference;
  const usd = (millionths: number): number => millionths / 1_000_000;
  return {
    revenueUsd: usd(revenue),
    salesUsd: usd(sum.sales),
    poolFeesUsd: usd(sum.poolFees),
    outsidePayers: payers.size,
    costUsd: usd(sum.cost),
    netUsd: usd(revenue - sum.cost),
    inferenceEstimateUsd: usd(sum.inference),
    spentUsd: usd(spent),
    netAfterInferenceUsd: usd(revenue - spent),
    ownerFundingUsd: usd(sum.funding),
    teamTestsUsd: usd(sum.tests),
    otherNotRevenueUsd: usd(sum.other),
    unpricedLines,
  };
}

/** Dollars for a sentence: cents, or as many places as a figure under a cent needs to show at all. */
function dollars(usd: number): string {
  const abs = Math.abs(usd);
  const text = abs === 0 || abs >= 0.01 ? abs.toFixed(2) : abs.toFixed(6).replace(/0+$/, '');
  return (usd < 0 ? '-$' : '$') + text;
}

/**
 * The one-line statement the agent can publish each hour:
 *
 *   earned $X from N payers who are not the team, spent $Y, of which model inference $Z (an estimate)
 *
 * "Spent" is what running the agent took, whoever paid: the costs that left its account plus the
 * estimate of its model calls, which the owner's plan paid. So Z is part of Y, and Y is the
 * published cost total plus Z. The payers counted are the accounts that bought something; pool
 * fees come from traders nobody can count, so where there are any the sentence shows them apart.
 * Lines without a price are counted at zero, and the sentence says how many there are.
 */
export function statementLine(summary: BooksSummary): string {
  const n = summary.outsidePayers;
  const payers = `${n} ${n === 1 ? 'payer who is' : 'payers who are'} not the team`;
  const earned =
    summary.poolFeesUsd > 0
      ? `earned ${dollars(summary.revenueUsd)}: ${dollars(summary.salesUsd)} from ${payers} and ${dollars(summary.poolFeesUsd)} in pool fees`
      : `earned ${dollars(summary.revenueUsd)} from ${payers}`;
  const count = summary.unpricedLines;
  const unpriced = count > 0 ? `; ${count} ${count === 1 ? 'line has' : 'lines have'} no price and ${count === 1 ? 'counts' : 'count'} as zero` : '';
  return `${earned}, spent ${dollars(summary.spentUsd)}, of which model inference ${dollars(summary.inferenceEstimateUsd)} (an estimate)${unpriced}`;
}

/** The fingerprint that goes on the books topic: sha-256 over the snapshot's canonical JSON. */
export const snapshotHash = (snapshot: LedgerSnapshot): string => hashOf(snapshot);

/** The books message for a snapshot, with the hourly statement line when one is given. */
export function booksMessage(snapshot: LedgerSnapshot, statement?: string): Extract<LogMessage, { type: 'books' }> {
  return { v: 1, type: 'books', hash: snapshotHash(snapshot), totals: snapshot.totals, capital: snapshot.capital, at: snapshot.at, ...(statement ? { statement: statement.slice(0, 500) } : {}) };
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

  /** The summary and the statement line for a period, from the same lines a snapshot of that period holds. */
  async statement(input: { at: string; periodStart: string }): Promise<{ summary: BooksSummary; line: string }> {
    const flat = { startUsd: 0, nowUsd: 0, holdUsd: 0, ghostUsd: 0, twinUsd: 0 };
    const summary = summaryOf((await this.snapshot({ ...input, capital: flat })).entries);
    return { summary, line: statementLine(summary) };
  }
}
