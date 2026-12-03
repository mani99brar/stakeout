// Turns a settled payment into a line for the books.
//
// One paid call is one line. A payment from a team wallet is a test, never revenue. A payment is
// revenue only when the public record shows it reaching the account from a payer that can be
// named and that is known not to be the team; a facilitator's word alone is not enough.
//
// Who is the team is not decided here. The shop asks the same team-wallet reader the books ask
// (src/log/team-wallets.ts), and hands this file each payer's answer.
import { NETWORKS, type Network } from '../config.js';
import type { LedgerEntry } from '../log/book-lines.js';
import type { PayerKind } from '../log/team-wallets.js';
import type { ShopPrice } from './pricing.js';

/** A payment the facilitator reported as settled, before the books have seen it. */
export interface Sale {
  route: string; // the paid route that was bought, e.g. "GET /read/:venueId"
  path: string; // the path the buyer asked for
  txId: string; // Hedera transaction id, "0.0.N@seconds.nanos"
  payer?: string; // 0.0.N, as reported by the facilitator
  payTo: string;
  price: ShopPrice;
  settledAt: string; // the shop's clock when the facilitator answered
}

/** What the public record says about a payment. */
export interface Confirmation {
  consensusAt: string; // ISO time from the consensus timestamp
  consensusTimestamp: string; // "seconds.nanos"
  credited: bigint; // what reached payTo in the sale's asset
  payers: string[]; // accounts debited in the sale's asset, the fee payer left out for HBAR
}

/** Where a sale's line goes: the books' `add`. What it resolves with is not used. */
export type BookSink = (entry: LedgerEntry) => unknown;

/** "0.0.7@1700000000.000000001" -> "0.0.7-1700000000-000000001", the form mirror nodes and explorers use in a path. */
export function dashedTxId(txId: string): string {
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(txId);
  if (!m) throw new Error(`not a Hedera transaction id: ${txId}`);
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** HashScan link for a transaction: its own page when the consensus timestamp is known, else the lookup by id. */
export function txUrl(network: Network, txId: string, consensusTimestamp?: string): string {
  const base = NETWORKS[network].hashscan;
  return consensusTimestamp ? `${base}/transaction/${consensusTimestamp}` : `${base}/transactionsById/${dashedTxId(txId)}`;
}

/** Dollar value of an amount, for display only. HBAR needs a price; USDC is taken at one dollar. */
export function usdValue(price: ShopPrice, amount: bigint, hbarUsd: number | undefined): number | undefined {
  const units = Number(amount) / 10 ** price.decimals;
  if (price.token === 'USDC') return round6(units);
  return hbarUsd === undefined ? undefined : round6(units * hbarUsd);
}

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

export interface BookContext {
  network: Network;
  /** Whose account this is, as the team-wallet reader answered. An account it was not asked about is 'unidentified'. */
  payerKind: (accountId: string) => PayerKind;
  hbarUsd?: number; // dollars per HBAR, when the sale was in HBAR
  confirmation?: Confirmation; // absent when the mirror node did not show the payment in time
}

/** The accounts whose kind bookEntryFor() will ask for: everyone the record shows paying, and the payer the facilitator named. */
export function payersOf(sale: Sale, confirmation: Confirmation | undefined): string[] {
  return [...new Set([...(confirmation?.payers ?? []), ...(sale.payer ? [sale.payer] : [])])];
}

/** Builds the book line for one sale. Pure: every input is passed in. */
export function bookEntryFor(sale: Sale, ctx: BookContext): LedgerEntry {
  const notes: string[] = [`x402 sale of ${sale.route} (${sale.path})`];
  const conf = ctx.confirmation;

  // The public record names the payer; the facilitator's word is the fallback.
  let payer = sale.payer;
  if (conf) {
    if (conf.payers.length === 1) {
      if (payer && payer !== conf.payers[0]) notes.push(`facilitator named ${payer} as payer; the record shows ${conf.payers[0]}`);
      payer = conf.payers[0];
    } else if (!payer || !conf.payers.includes(payer)) {
      payer = undefined;
    }
  }

  let amount = sale.price.amount;
  if (!conf) {
    notes.push('the mirror node had not shown this payment when the line was written');
  } else if (conf.credited !== sale.price.amount) {
    amount = conf.credited;
    notes.push(`quoted ${sale.price.amount} but ${conf.credited} reached the account`);
  }

  const usd = usdValue(sale.price, amount, ctx.hbarUsd);
  if (usd === undefined) notes.push('no HBAR price was available, so the dollar value is shown as 0');

  // Any team wallet among the accounts the record shows paying makes the sale a test.
  const teamDebited = conf?.payers.find((id) => ctx.payerKind(id) === 'team');
  if (teamDebited !== undefined && (payer === undefined || ctx.payerKind(payer) !== 'team')) payer = teamDebited;
  const isTeam = payer !== undefined && ctx.payerKind(payer) === 'team';
  // And any paying account that could not be told from the team keeps the sale out of revenue.
  const unplaced = [...(conf?.payers ?? []), ...(payer ? [payer] : [])].find((id) => ctx.payerKind(id) === 'unidentified');

  let line: Pick<LedgerEntry, 'side' | 'source'>;
  if (isTeam) {
    line = { side: 'not-revenue', source: 'team-test' };
    notes.push('the payer is a team wallet');
  } else if (!conf) {
    line = { side: 'not-revenue', source: 'unconfirmed-sale' };
    notes.push('no public record confirmed this payment, so it is not counted as revenue');
  } else if (conf.credited <= 0n) {
    line = { side: 'not-revenue', source: 'unconfirmed-sale' };
    notes.push('the public record shows nothing reaching the account, so this is not counted as revenue');
  } else if (payer === undefined) {
    line = { side: 'not-revenue', source: 'unidentified-payer' };
    notes.push('the payer could not be identified, so this is not counted as revenue');
  } else if (unplaced !== undefined) {
    line = { side: 'not-revenue', source: 'unidentified-payer' };
    notes.push(`${unplaced} could not be told from a team wallet, so this is not counted as revenue`);
  } else {
    line = { side: 'revenue', source: 'check-sale' };
  }

  return {
    ...line,
    at: conf?.consensusAt ?? sale.settledAt,
    usd: usd ?? 0,
    token: sale.price.token,
    amount,
    txId: sale.txId,
    url: txUrl(ctx.network, sale.txId, conf?.consensusTimestamp),
    ...(payer ? { counterparty: payer } : {}),
    note: notes.join('; '),
  } as LedgerEntry;
}

/** JSON for one book line. Amounts are bigint, which JSON has no type for, so they are written as strings. */
export function bookEntryToJson(entry: LedgerEntry): string {
  return JSON.stringify(entry, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value));
}
