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
// A line names its token as 'USDC', 'HBAR' (the wrapped token counts as HBAR) or, for any other
// token, its id. Dollar figures come from prices the caller hands in; a token nobody gave a price
// for still gets its line, with the amount, zero dollars and a note that opens "price unknown".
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

/**
 * What every line carries beside its label. The shared type names two tokens; the books also hold
 * lines in any other token a venue pays out, named by its id (0.0.N on Hedera).
 */
export type LedgerFields = Omit<BookEntry, 'side' | 'source' | 'token'> & { token: string };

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

/** The words that open the note of a line whose token had no usable price: its dollars are zero, its amount is real. */
export const PRICE_UNKNOWN_LABEL = 'price unknown';

/** True for a line that was booked at zero dollars because its token had no usable price. */
export const isUnpriced = (entry: Pick<LedgerEntry, 'note'>): boolean => (entry.note ?? '').startsWith(PRICE_UNKNOWN_LABEL);

// ---------- dollars, for display ----------

const TINYBAR_PER_HBAR = 100_000_000;
const MICRO = 1_000_000;
const round6 = (usd: number): number => Math.round(usd * MICRO) / MICRO;

/** The dollar value of an HBAR amount at a given price, to a millionth of a dollar. For display only. */
export function hbarToUsd(tinybar: bigint, usdPerHbar: number): number {
  if (!Number.isFinite(usdPerHbar) || usdPerHbar < 0) throw new Error(`an HBAR price must be zero or more dollars, got ${usdPerHbar}`);
  return round6((Number(tinybar) / TINYBAR_PER_HBAR) * usdPerHbar);
}

// ---------- prices ----------

/**
 * The prices one batch of lines is valued at.
 *
 * HBAR has one price in the books, for costs and revenue alike: the network's own exchange rate
 * (readNetworkHbarUsd). A pool's HBAR price is not that figure, and on a thin pool it can be several
 * times off, so it must not be passed as `usdPerHbar`.
 */
export interface BookPricing {
  network: Network;
  /** Dollars per HBAR from the network's exchange rate. When absent, the map's 'HBAR' (or wrapped-token) entry is used. */
  usdPerHbar?: number;
  /** Dollars for one whole token, by token id. 'HBAR' and the network's wrapped-HBAR id are one asset here. */
  priceUsd?: Readonly<Record<string, number>>;
  /** How many decimals each token has, by token id: a number, or an object that carries one. Needed to value any token but HBAR and USDC. */
  decimals?: Readonly<Record<string, number | { decimals: number }>>;
}

/** A token amount as the books hold it: under the books' name for the token, with its dollar value. */
export interface BookValue {
  token: string; // 'USDC', 'HBAR', or the token's id
  amount: bigint;
  usd: number;
  /** Set when the amount could not be valued: why. The dollar figure is zero then. */
  priceUnknown?: string;
}

const usable = (price: unknown): price is number => typeof price === 'number' && Number.isFinite(price) && price > 0;

function lookup<T>(map: Readonly<Record<string, T>> | undefined, token: string): T | undefined {
  if (!map) return undefined;
  if (Object.hasOwn(map, token)) return map[token];
  // An address may be written in either case.
  const lower = token.toLowerCase();
  const key = Object.keys(map).find((k) => k.toLowerCase() === lower);
  return key === undefined ? undefined : map[key];
}

/** The name the books give a token: the native coin and its wrapped token are 'HBAR', the network's USDC is 'USDC', anything else keeps its id. */
export function bookToken(token: string, network: Network): string {
  const { usdc, whbar } = NETWORKS[network].tokens;
  if (token === 'HBAR' || token === whbar) return 'HBAR';
  if (token === 'USDC' || token === usdc) return 'USDC';
  return token;
}

/**
 * Values an amount of any token. It never throws: an amount whose token has no usable price, or
 * whose decimals were not given, comes back at zero dollars with the reason.
 * - HBAR and its wrapped token: at `usdPerHbar`, else at the map's entry for either name.
 * - The network's USDC: at one dollar, as everywhere in the books.
 * - Any other token: at the map's price for its id, with the decimals given for it.
 * A price that is not a number above zero counts as no price.
 */
export function valueOf(held: TokenAmount, pricing: BookPricing): BookValue {
  const token = bookToken(held.token, pricing.network);
  const unknown = (why: string): BookValue => ({ token, amount: held.amount, usd: 0, priceUnknown: why });
  let price: number | undefined;
  let decimals: number | undefined;
  if (token === 'HBAR') {
    const fromMap = lookup(pricing.priceUsd, 'HBAR') ?? lookup(pricing.priceUsd, NETWORKS[pricing.network].tokens.whbar);
    price = usable(pricing.usdPerHbar) ? pricing.usdPerHbar : fromMap;
    decimals = 8;
    if (!usable(price)) return unknown('no HBAR price was given');
  } else if (token === 'USDC') {
    price = 1;
    decimals = 6;
  } else {
    price = lookup(pricing.priceUsd, held.token);
    if (!usable(price)) return unknown(`no price was given for ${held.token}`);
    const given = lookup(pricing.decimals, held.token);
    decimals = typeof given === 'number' ? given : given?.decimals;
    if (typeof decimals !== 'number' || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return unknown(`the decimals of ${held.token} were not given`);
  }
  const usd = round6((Number(held.amount) / 10 ** decimals) * price);
  if (!Number.isFinite(usd)) return unknown(`the value of ${held.amount} of ${held.token} is not a number`);
  return { token, amount: held.amount, usd };
}

/**
 * Dollars per HBAR by the network's own exchange rate, read from the mirror node. This is the
 * figure Hedera itself prices its fees with. Resolves with undefined when the mirror node does not
 * answer or gives no rate; lines booked without it carry zero dollars and say the price was unknown.
 */
export async function readNetworkHbarUsd(mirror: { get(path: string): Promise<unknown> }): Promise<number | undefined> {
  let body: unknown;
  try {
    body = await mirror.get('/api/v1/network/exchangerate');
  } catch {
    return undefined;
  }
  const rate = (body as { current_rate?: { cent_equivalent?: unknown; hbar_equivalent?: unknown } } | null)?.current_rate;
  const cents = Number(rate?.cent_equivalent);
  const hbars = Number(rate?.hbar_equivalent);
  if (!usable(cents) || !usable(hbars)) return undefined;
  return cents / hbars / 100;
}

/**
 * Puts the prices for the books together: every venue's own prices for its tokens, with HBAR and
 * its wrapped token set to the network rate whatever a pool says. Later states win over earlier
 * ones; a price that is not a number above zero is left out.
 */
export function bookPrices(input: {
  network: Network;
  usdPerHbar: number | undefined;
  venuePrices?: readonly Readonly<Record<string, number>>[];
}): Record<string, number> {
  const { whbar } = NETWORKS[input.network].tokens;
  const prices: Record<string, number> = {};
  for (const venue of input.venuePrices ?? []) {
    for (const [token, usd] of Object.entries(venue)) if (usable(usd)) prices[token] = usd;
  }
  delete prices.HBAR;
  delete prices[whbar];
  if (usable(input.usdPerHbar)) {
    prices.HBAR = input.usdPerHbar;
    prices[whbar] = input.usdPerHbar;
  }
  return prices;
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
  /** The network's exchange rate (readNetworkHbarUsd). Without a usable one the line is booked at zero dollars and says so. */
  usdPerHbar: number | undefined;
}
interface InToken extends Moved {
  token: string; // 'USDC', 'HBAR', or the id of any other token
  amount: bigint; // smallest unit: 6 decimals for USDC, 8 for HBAR
  usd: number;
}

const unpricedNote = (why: string, note: string | undefined): string => `${PRICE_UNKNOWN_LABEL} (${why}), counted as $0${note ? `: ${note}` : ''}`;

/**
 * The token, amount, dollars and note of a line for any token amount, ready to spread into a
 * builder below. A token without a usable price keeps its amount, gets zero dollars, and its note
 * opens with the price-unknown label; nothing is refused.
 */
export function pricedFields(held: TokenAmount, pricing: BookPricing, note?: string): { token: string; amount: bigint; usd: number; note?: string } {
  const value = valueOf(held, pricing);
  const text = value.priceUnknown ? unpricedNote(value.priceUnknown, note) : note;
  return { token: value.token, amount: value.amount, usd: value.usd, ...(text ? { note: text } : {}) };
}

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

const hbarLine = (line: ExtraBookLine | BookLine, input: InHbar, counterparty?: string): LedgerEntry => {
  const { tinybar, usdPerHbar, ...moved } = input;
  // The network is not needed to value the native coin by a price handed in directly.
  return tokenLine(line, { ...moved, ...pricedFields({ token: 'HBAR', amount: tinybar }, { network: 'mainnet', usdPerHbar }, input.note) }, counterparty);
};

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
  /** Present on the receipt of a liquidity position. Only its presence is read here. */
  position?: unknown;
  /**
   * The position's uncollected fees that this action paid out, stated apart from the money taken
   * out. An exit pays both in one transfer, so only the venue can tell them apart; an empty list
   * says there were none.
   */
  feesCollected?: TokenAmount[];
};

/** Adds up amounts token by token, under the books' names, in the order the tokens first appear. Amounts of zero or less are left out. */
function perToken(amounts: readonly TokenAmount[], network: Network): Map<string, TokenAmount> {
  const sums = new Map<string, TokenAmount>();
  for (const held of amounts) {
    if (held.amount <= 0n) continue;
    const name = bookToken(held.token, network);
    const sum = sums.get(name);
    // The first id seen is kept, so a token other than HBAR and USDC is still priced by its own id.
    sums.set(name, { token: sum?.token ?? held.token, amount: (sum?.amount ?? 0n) + held.amount });
  }
  return sums;
}

const EXIT_FEES_NOT_STATED = 'pool fees that came out with this exit are not stated apart from the money taken out, so none are booked as revenue for it';

/**
 * The book lines of one finished action. Every receipt gives its lines: this never throws, and a
 * token without a usable price is booked with its amount, zero dollars and a price-unknown note.
 * - A network-fee line for each transaction the action sent (one for the whole action when the
 *   receipt does not list its steps).
 * - A venue-fee line when the venue charged one.
 * - For a `collect`, a pool-fees line for each token that came back, whatever the token.
 * - For an `exit`, a pool-fees line for each token of the fees the receipt states apart
 *   (`feesCollected`), never more than the exit returned of that token. When a liquidity
 *   position's receipt does not state them, the exit's fee line says so in its note and no
 *   revenue is booked: the split is not guessed.
 * The money an enter put in or an exit took out is capital and has no line.
 */
export function receiptLines(receipt: BookableReceipt, pricing: BookPricing): LedgerEntry[] {
  const { network } = pricing;
  const lines: LedgerEntry[] = [];
  const where = `${receipt.action} at ${receipt.venueId}`;
  const main = { at: receipt.consensusAt, txId: receipt.txId, url: receipt.url };
  const feeLine = (moved: Moved, held: TokenAmount): LedgerEntry => tokenLine({ side: 'cost', source: 'network-fee' }, { ...moved, ...pricedFields(held, pricing, moved.note) });

  // Each transaction's own fee, when the steps are listed and add up to the fee the receipt states.
  const steps = new Map<string, { what: string; txId: string; url: string; consensusAt: string; feeTinybar: bigint }>();
  for (const step of receipt.steps ?? []) {
    const seen = steps.get(step.txId);
    steps.set(step.txId, seen ? { ...seen, what: `${seen.what}; ${step.what}`, feeTinybar: seen.feeTinybar + step.feeTinybar } : step);
  }
  const listed = [...steps.values()].reduce((sum, step) => sum + step.feeTinybar, 0n);
  const feeInHbar = bookToken(receipt.networkFee.token, network) === 'HBAR';
  if (feeInHbar && steps.size > 0 && listed === receipt.networkFee.amount) {
    for (const step of steps.values()) {
      if (step.feeTinybar <= 0n) continue;
      lines.push(feeLine({ at: step.consensusAt, txId: step.txId, url: step.url, note: `${where}: ${step.what}` }, { token: 'HBAR', amount: step.feeTinybar }));
    }
  } else if (receipt.networkFee.amount > 0n) {
    // No step list, or one that does not add up to the fee the receipt states: the stated fee is booked whole.
    lines.push(feeLine({ ...main, note: where }, receipt.networkFee));
  }

  if (receipt.venueFee && receipt.venueFee.amount > 0n) {
    lines.push(tokenLine({ side: 'cost', source: 'venue-fee' }, { ...main, ...pricedFields(receipt.venueFee, pricing, `fee charged by ${receipt.venueId}`) }));
  }

  const feesLine = (held: TokenAmount, note: string): LedgerEntry => tokenLine({ side: 'revenue', source: 'pool-fees' }, { ...main, ...pricedFields(held, pricing, note) });
  if (receipt.action === 'collect') {
    // HBAR and its wrapped token are one asset, so a fee paid out in either is one HBAR line.
    for (const held of perToken(receipt.received, network).values()) lines.push(feesLine(held, `fees collected from ${receipt.venueId}`));
  } else if (receipt.action === 'exit' && receipt.feesCollected !== undefined) {
    const returned = perToken(receipt.received, network);
    for (const [name, stated] of perToken(receipt.feesCollected, network)) {
      const most = returned.get(name)?.amount ?? 0n;
      if (most <= 0n) continue; // fees in a token the exit returned none of cannot have come out with it
      const capped = stated.amount > most;
      const note = `fees that came out with the exit from ${receipt.venueId}` + (capped ? `; the receipt states ${stated.amount} in fees and only ${most} returned, so the smaller is booked` : '');
      lines.push(feesLine({ token: stated.token, amount: capped ? most : stated.amount }, note));
    }
  } else if (receipt.action === 'exit' && receipt.position !== undefined) {
    // Said on the fee line of the transaction that moved the money, or on the first fee line when none is of that transaction.
    const index = lines.reduce((found, line, i) => (line.source === 'network-fee' && (line.txId === receipt.txId || found === -1) ? i : found), -1);
    const line = lines[index];
    if (line) lines[index] = { ...line, note: `${line.note ?? where}; ${EXIT_FEES_NOT_STATED}` };
  }
  return lines;
}

// ---------- the cost of an action that did not go through ----------

/** One transaction that ran as part of an action. */
export interface RanStep {
  what: string;
  txId: string;
  consensusAt: string;
  feeTinybar: bigint;
  url?: string;
}

/**
 * The transactions an error says had run before the action stopped. An action can set an
 * allowance, then be refused or fail at its main call, then take the allowance back: those
 * transactions were charged although the action moved nothing. The error is read by shape, so any
 * error that carries `steps` works, whether each step is flat or holds its record under `outcome`.
 * An error with no readable steps gives an empty list.
 */
export function ranStepsOf(err: unknown): RanStep[] {
  const listed = (err as { steps?: unknown } | null | undefined)?.steps;
  if (!Array.isArray(listed)) return [];
  const steps: RanStep[] = [];
  for (const entry of listed as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { what, outcome } = entry as { what?: unknown; outcome?: unknown };
    const record = (typeof outcome === 'object' && outcome !== null ? outcome : entry) as { txId?: unknown; consensusAt?: unknown; feeTinybar?: unknown; url?: unknown };
    if (typeof record.txId !== 'string' || record.txId === '' || typeof record.consensusAt !== 'string' || typeof record.feeTinybar !== 'bigint') continue;
    steps.push({
      what: typeof what === 'string' && what !== '' ? what : 'a step of the action',
      txId: record.txId,
      consensusAt: record.consensusAt,
      feeTinybar: record.feeTinybar,
      ...(typeof record.url === 'string' && record.url !== '' ? { url: record.url } : {}),
    });
  }
  return steps;
}

/**
 * The book lines of an action that was refused or failed after some of its transactions had run:
 * one failed-action line for the fee of each transaction that did run. The transaction that
 * failed itself is not among an error's steps; its fee is read from its public record
 * (readChargedFee) and booked with failedActionLine(). Pass its id as `failedTxId` and it is left
 * out here even if a step names it.
 */
export function unfinishedActionLines(
  input: { action: string; venueId: string; steps: readonly RanStep[]; failedTxId?: string | null },
  pricing: BookPricing,
): LedgerEntry[] {
  const ran = new Map<string, RanStep>();
  for (const step of input.steps) {
    if (step.txId === input.failedTxId) continue;
    const seen = ran.get(step.txId);
    ran.set(step.txId, seen ? { ...seen, what: `${seen.what}; ${step.what}`, feeTinybar: seen.feeTinybar + step.feeTinybar } : step);
  }
  const lines: LedgerEntry[] = [];
  for (const step of ran.values()) {
    if (step.feeTinybar <= 0n) continue;
    const note = `failed: ${input.action} at ${input.venueId} did not go through; this step had run and was charged: ${step.what}`;
    lines.push(
      tokenLine(
        { side: 'cost', source: 'failed-action' },
        { at: step.consensusAt, txId: step.txId, ...(step.url ? { url: step.url } : {}), ...pricedFields({ token: 'HBAR', amount: step.feeTinybar }, pricing, note) },
      ),
    );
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
