// Every kind of line the books carry, and a builder for each kind that another part hands over.
//
//   side          source                    what it is
//   revenue       pool-fees                 fees collected from a pool position
//   revenue       check-sale, watch-sale    a paid risk read sold by the shop to an outside payer
//   cost          network-fee               the Hedera fee of a transaction the agent paid for
//   cost          venue-fee                 a fee the venue itself charged (SaucerSwap's fee to mint a position)
//   cost          failed-action             what a transaction that failed still cost: it moved nothing and was charged
//   cost          market-reward             the reward the agent paid into a market's winners' pot
//   cost          data-purchase             paid data
//   cost          facilitator-fee           a fee kept by the payment facilitator
//   not-revenue   team-test                 a payment from a team wallet
//   not-revenue   unidentified-payer        a payment whose payer could not be told from a team wallet
//   not-revenue   unconfirmed-sale          a sale the public record did not confirm
//   not-revenue   owner-funding             money the owner put in
//   not-revenue   bond-return               a bond that came back
//   disclosed     inference-on-owner-plan   an ESTIMATE of what the model calls would have cost; the owner's plan paid
//
// Revenue and cost make up operating profit. The other two sides are shown and left out of it.
//
// The shared BookLine type has no label for venue-fee, failed-action, market-reward,
// unidentified-payer or unconfirmed-sale yet, so the books keep their own wider type here.
// A shared BookEntry is always a valid LedgerEntry.
import { NETWORKS, type Network } from '../config.js';
import type { ActionReceipt, BookEntry, BookLine, BooksSnapshot, TokenAmount } from '../types.js';
import type { Mirror } from './mirror.js';
import { consensusToIso } from './time.js';

/** The labels the books add to the shared ones. */
export type ExtraBookLine =
  | { side: 'cost'; source: 'venue-fee' | 'failed-action' | 'market-reward' }
  | { side: 'not-revenue'; source: 'unidentified-payer' | 'unconfirmed-sale' };

export type LedgerLine = BookLine | ExtraBookLine;

/** What every line carries beside its label. */
export type LedgerFields = Omit<BookEntry, 'side' | 'source'>;

/** One line of the books. */
export type LedgerEntry = LedgerLine & LedgerFields;

/** A snapshot of the books. Its hash, totals and capital are what goes on the public log. */
export interface LedgerSnapshot extends Omit<BooksSnapshot, 'entries'> {
  entries: LedgerEntry[];
}

/** Every label, for anything that lists or checks them. */
export const LEDGER_LINES = {
  revenue: ['pool-fees', 'check-sale', 'watch-sale'],
  cost: ['network-fee', 'venue-fee', 'failed-action', 'market-reward', 'data-purchase', 'facilitator-fee'],
  'not-revenue': ['team-test', 'unidentified-payer', 'unconfirmed-sale', 'owner-funding', 'bond-return'],
  disclosed: ['inference-on-owner-plan'],
} as const satisfies { [S in LedgerLine['side']]: readonly Extract<LedgerLine, { side: S }>['source'][] };

/** The word a disclosed inference line must open its note with. */
export const ESTIMATE_LABEL = 'estimate';

// ---------- dollars, for display ----------

const TINYBAR_PER_HBAR = 100_000_000;
const MICRO = 1_000_000;
const round6 = (usd: number): number => Math.round(usd * MICRO) / MICRO;

/** The dollar value of an HBAR amount at a given price, to a millionth of a dollar. For display only. */
export function hbarToUsd(tinybar: bigint, usdPerHbar: number): number {
  if (!Number.isFinite(usdPerHbar) || usdPerHbar < 0) throw new Error(`an HBAR price must be zero or more dollars, got ${usdPerHbar}`);
  return round6((Number(tinybar) / TINYBAR_PER_HBAR) * usdPerHbar);
}

// ---------- builders ----------

interface Moved {
  at: string; // the transaction's consensus time, ISO 8601 UTC
  txId: string; // the transaction that moved the money
  url?: string;
  note?: string;
}
interface InHbar extends Moved {
  tinybar: bigint;
  usdPerHbar: number;
}
interface InToken extends Moved {
  token: 'USDC' | 'HBAR';
  amount: bigint; // smallest unit: 6 decimals for USDC, 8 for HBAR
  usd: number;
}

const hbarLine = (line: ExtraBookLine | BookLine, input: InHbar, counterparty?: string): LedgerEntry =>
  ({
    ...line,
    at: input.at,
    usd: hbarToUsd(input.tinybar, input.usdPerHbar),
    token: 'HBAR',
    amount: input.tinybar,
    txId: input.txId,
    ...(input.url ? { url: input.url } : {}),
    ...(counterparty ? { counterparty } : {}),
    ...(input.note ? { note: input.note } : {}),
  }) as LedgerEntry;

const tokenLine = (line: ExtraBookLine | BookLine, input: InToken, counterparty?: string): LedgerEntry =>
  ({
    ...line,
    at: input.at,
    usd: round6(input.usd),
    token: input.token,
    amount: input.amount,
    txId: input.txId,
    ...(input.url ? { url: input.url } : {}),
    ...(counterparty ? { counterparty } : {}),
    ...(input.note ? { note: input.note } : {}),
  }) as LedgerEntry;

/** The network fee of one transaction the agent paid for. */
export const networkFeeLine = (input: InHbar): LedgerEntry => hbarLine({ side: 'cost', source: 'network-fee' }, input);

/** A fee the venue itself charged, such as SaucerSwap's fee to mint a position. It is not part of the network fee. */
export const venueFeeLine = (input: InHbar & { venueId: string }): LedgerEntry =>
  hbarLine({ side: 'cost', source: 'venue-fee' }, { ...input, note: input.note ?? `fee charged by ${input.venueId}` });

/**
 * What a failed transaction still cost. A transaction that fails on chain moves nothing and is
 * charged its fee all the same; that fee is a cost and belongs in the books under its own label,
 * with the failed transaction's id. An action that was refused before anything was sent spent
 * nothing, has no transaction, and so has no line.
 */
export const failedActionLine = (input: InHbar & { what: string }): LedgerEntry =>
  hbarLine({ side: 'cost', source: 'failed-action' }, { ...input, note: input.note ?? `failed: ${input.what}` });

/**
 * The reward the agent paid into a market's winners' pot. Book it once the market has settled with
 * the reward paid out, under the settling transaction. While a market is open the reward is still
 * the agent's money held by the contract, and a reward that came back is no cost at all.
 */
export const marketRewardLine = (input: InHbar & { questionId: string; market?: string }): LedgerEntry =>
  hbarLine({ side: 'cost', source: 'market-reward' }, { ...input, note: input.note ?? `reward paid to the winners of ${input.questionId}` }, input.market);

/** Paid data. `seller` is the account that was paid. */
export const dataPurchaseLine = (input: InToken & { seller: string; what: string }): LedgerEntry =>
  tokenLine({ side: 'cost', source: 'data-purchase' }, { ...input, note: input.note ?? input.what }, input.seller);

/** Fees collected from a pool position, one line per token. */
export const poolFeesLine = (input: InToken & { venueId: string }): LedgerEntry =>
  tokenLine({ side: 'revenue', source: 'pool-fees' }, { ...input, note: input.note ?? `fees collected from ${input.venueId}` });

/** Money the owner put in. It is capital, never revenue. */
export const ownerFundingLine = (input: InToken & { from: string }): LedgerEntry =>
  tokenLine({ side: 'not-revenue', source: 'owner-funding' }, input, input.from);

/**
 * The model calls, which the owner's plan paid for. No money left the agent's account, so the line
 * has no transaction and stays outside the totals. Its figure is an estimate (what the same calls
 * would have cost at list prices, or however `basis` says it was worked out), and the note says so
 * in its first word.
 */
export function inferenceEstimateLine(input: { at: string; usd: number; basis: string }): LedgerEntry {
  if (input.basis.trim() === '') throw new Error('say how the estimate was worked out');
  return {
    side: 'disclosed',
    source: 'inference-on-owner-plan',
    at: input.at,
    usd: round6(input.usd),
    token: 'USDC',
    amount: 0n,
    note: `${ESTIMATE_LABEL}: ${input.basis.trim()}`,
  };
}

// ---------- lines from an action's receipt ----------

/** A receipt as the action module returns it, with the detail a pool action adds. */
export type BookableReceipt = ActionReceipt & {
  steps?: { what: string; txId: string; url: string; consensusAt: string; feeTinybar: bigint }[];
  venueFee?: TokenAmount;
};

/**
 * The book lines of one finished action:
 * - a network-fee line for each transaction the action sent (one for the whole action when the
 *   receipt does not list its steps),
 * - a venue-fee line when the venue charged one,
 * - for a `collect`, a pool-fees line for each token that came back.
 * The money an enter put in or an exit took out is capital and has no line.
 */
export function receiptLines(receipt: BookableReceipt, opts: { network: Network; usdPerHbar: number }): LedgerEntry[] {
  const { usdPerHbar } = opts;
  const lines: LedgerEntry[] = [];
  if (receipt.networkFee.token !== 'HBAR') throw new Error(`a Hedera network fee is paid in HBAR, not ${receipt.networkFee.token}`);

  const steps = receipt.steps ?? [];
  const listed = steps.reduce((sum, step) => sum + step.feeTinybar, 0n);
  if (steps.length > 0 && listed === receipt.networkFee.amount) {
    for (const step of steps) {
      if (step.feeTinybar === 0n) continue;
      lines.push(
        networkFeeLine({ at: step.consensusAt, tinybar: step.feeTinybar, usdPerHbar, txId: step.txId, url: step.url, note: `${receipt.action} at ${receipt.venueId}: ${step.what}` }),
      );
    }
  } else if (receipt.networkFee.amount > 0n) {
    // No step list, or one that does not add up to the fee the receipt states: the stated fee is booked whole.
    lines.push(
      networkFeeLine({ at: receipt.consensusAt, tinybar: receipt.networkFee.amount, usdPerHbar, txId: receipt.txId, url: receipt.url, note: `${receipt.action} at ${receipt.venueId}` }),
    );
  }

  if (receipt.venueFee && receipt.venueFee.amount > 0n) {
    if (receipt.venueFee.token !== 'HBAR') throw new Error(`a venue fee in ${receipt.venueFee.token} cannot be booked yet: the books hold HBAR and USDC`);
    lines.push(venueFeeLine({ at: receipt.consensusAt, tinybar: receipt.venueFee.amount, usdPerHbar, txId: receipt.txId, url: receipt.url, venueId: receipt.venueId }));
  }

  if (receipt.action === 'collect') {
    const { usdc, whbar } = NETWORKS[opts.network].tokens;
    const base = { at: receipt.consensusAt, txId: receipt.txId, url: receipt.url, venueId: receipt.venueId };
    // HBAR and its wrapped token are one asset, so a fee paid out in either is one HBAR line.
    let hbar = 0n;
    for (const got of receipt.received) {
      if (got.amount <= 0n) continue;
      if (got.token === 'HBAR' || got.token === whbar) hbar += got.amount;
      // USDC is taken at one dollar, as everywhere in the books.
      else if (got.token === usdc) lines.push(poolFeesLine({ ...base, token: 'USDC', amount: got.amount, usd: Number(got.amount) / MICRO }));
      else throw new Error(`fees collected in ${got.token} cannot be booked yet: the books hold HBAR and USDC`);
    }
    if (hbar > 0n) lines.push(poolFeesLine({ ...base, token: 'HBAR', amount: hbar, usd: hbarToUsd(hbar, usdPerHbar) }));
  }
  return lines;
}

// ---------- the fee of a transaction that failed ----------

/**
 * Reads what one transaction was charged, from its public record. A failed transaction returns no
 * receipt to build lines from, only its id; this gives the fee and the consensus time that
 * failedActionLine() needs. Resolves with undefined while the mirror node does not show the
 * transaction yet (it trails the network by a few seconds), so ask again.
 */
export async function readChargedFee(
  mirror: Pick<Mirror, 'get'>,
  txId: string,
): Promise<{ tinybar: bigint; consensusAt: string; result: string } | undefined> {
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(txId);
  if (!m) throw new Error(`not a Hedera transaction id: ${txId}`);
  let body: unknown;
  try {
    body = await mirror.get(`/api/v1/transactions/${m[1]}-${m[2]}-${m[3]}`);
  } catch (err) {
    if (typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 404) return undefined;
    throw err;
  }
  const records = (body as { transactions?: unknown } | null)?.transactions;
  if (!Array.isArray(records) || records.length === 0) return undefined;
  type Row = { charged_tx_fee?: unknown; consensus_timestamp?: unknown; result?: unknown; nonce?: unknown; scheduled?: unknown };
  const rows = records as Row[];
  // Records made inside the transaction (nonce above 0) share its id and are charged nothing themselves.
  const top = rows.find((r) => (r.nonce ?? 0) === 0 && r.scheduled !== true) ?? rows[0]!;
  if (typeof top.consensus_timestamp !== 'string' || typeof top.result !== 'string') return undefined;
  let tinybar = 0n;
  for (const row of rows) {
    const fee = row.charged_tx_fee;
    if (typeof fee === 'number' && Number.isSafeInteger(fee) && fee >= 0) tinybar += BigInt(fee);
    else if (typeof fee === 'string' && /^\d+$/.test(fee)) tinybar += BigInt(fee);
    else return undefined; // a record without a readable fee: say "not known" before a wrong figure
  }
  return { tinybar, consensusAt: consensusToIso(top.consensus_timestamp), result: top.result };
}
