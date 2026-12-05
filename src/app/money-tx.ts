// Which of the agent's own transactions, as the mirror node lists them, could have moved money.
//
// A contract call or an EVM transaction always could. A plain transfer could too, except one kind: the
// payment the SDK makes to a node for a query (a receipt or a record), which sends a few tinybars to the
// node that answers and the network fee to the network's fee account. Those are fees, not money moves.
// Any transfer that sends value anywhere else, or moves a token or an NFT, still counts.

/** One transaction as the mirror node's /api/v1/transactions lists it. Only the fields read here. */
export interface MirrorTxRow {
  transaction_id?: string;
  consensus_timestamp?: string;
  name?: string;
  result?: string;
  node?: string | null;
  transfers?: { account?: string; amount?: number }[];
  token_transfers?: unknown[];
  nft_transfers?: unknown[];
}

const MONEY_TX = new Set(['CONTRACTCALL', 'CRYPTOTRANSFER', 'ETHEREUMTRANSACTION']);

/**
 * Accounts of the network itself that collect fees: 0.0.802 is where every network fee went on testnet and
 * mainnet in December 2026 (read from the mirror node); 0.0.98, 0.0.800 and 0.0.801 are the network's older
 * fee account and its staking and node reward accounts.
 */
export const NETWORK_FEE_ACCOUNTS: ReadonlySet<string> = new Set(['0.0.98', '0.0.800', '0.0.801', '0.0.802']);

/**
 * The most a query payment may send out in all, to the node and the fee accounts together, and still count as
 * one: a query costs a small part of a cent. A larger sum to a fee account is a transfer, not a fee.
 */
export const QUERY_PAYMENT_MAX_TINYBAR = 100_000_000;

/** True when the transfer pays only a node's query fee and the network fee: no value went anywhere else. */
export function isQueryPayment(row: MirrorTxRow, account: string): boolean {
  if (row.name !== 'CRYPTOTRANSFER') return false;
  if ((row.token_transfers ?? []).length > 0 || (row.nft_transfers ?? []).length > 0) return false;
  if (!Array.isArray(row.transfers) || row.transfers.length === 0) return false;
  const node = typeof row.node === 'string' ? row.node : null;
  let paidOut = 0;
  for (const t of row.transfers) {
    if (typeof t?.account !== 'string' || typeof t.amount !== 'number' || !Number.isFinite(t.amount)) return false;
    if (t.amount <= 0 || t.account === account) continue;
    if (!NETWORK_FEE_ACCOUNTS.has(t.account) && (node === null || t.account !== node)) return false;
    paidOut += t.amount;
  }
  return paidOut <= QUERY_PAYMENT_MAX_TINYBAR;
}

/** True when this row of the agent's own transactions went through and could have moved money. */
export function movedMoney(row: MirrorTxRow, account: string): boolean {
  return MONEY_TX.has(row.name ?? '') && row.result === 'SUCCESS' && !isQueryPayment(row, account);
}

/** One form for a transaction id: the mirror node writes 0.0.N-secs-nanos, the SDK 0.0.N@secs.nanos. */
export const txKey = (id: string): string => id.replace('@', '-').replace(/\.(\d+)$/, '-$1');

/** What one transaction did to one account, as the mirror node's records of it show. */
export interface ChainEffect {
  name: string; // the kind of transaction, e.g. CONTRACTCALL
  consensusTimestamp: string; // seconds.nanoseconds
  feeTinybar: bigint; // the network fee charged for it
  hbarTinybar: bigint; // the account's HBAR change apart from that fee (negative: paid out)
  tokens: Record<string, bigint>; // the account's net change per token, none of them zero
}

/** A whole number of the smallest unit as the mirror node writes it, or null for anything else. */
function whole(value: unknown): bigint | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  return null;
}

/**
 * Reads what one transaction did to `account` from the records the mirror node's /api/v1/transactions/{id} lists
 * under its id, counted as the sender counts a receipt (src/venues/sender.ts and Runner.receipt): HBAR from the
 * transaction's own record only, which nets every HBAR movement of the whole transaction, and tokens from it and
 * the records made inside it (nonce above 0), one per token-service step. A failed duplicate beside the
 * transaction, and the records made inside that duplicate, are left out.
 *
 * Refused, with the reason, whenever the records do not settle it: none, or not exactly one top-level record that
 * went through, a transaction another account paid for, a record inside it that did not go through or does not
 * name its parent, an account that is not in the transfers at all, or a fee or an amount that is not a whole
 * number.
 */
export function chainEffect(records: unknown, account: string): { ok: true; effect: ChainEffect } | { ok: false; why: string } {
  const no = (why: string): { ok: false; why: string } => ({ ok: false, why });
  if (!Array.isArray(records) || records.length === 0) return no('the mirror node gave no records of it');
  type Row = Record<string, unknown>;
  const rows = records.filter((r): r is Row => typeof r === 'object' && r !== null);
  if (rows.length !== records.length) return no('a record of it is not an object');
  if (rows.some((r) => typeof r.nonce !== 'number')) return no('a record of it gives no nonce');
  const tops = rows.filter((r) => r.nonce === 0 && r.scheduled !== true);
  const through = tops.filter((r) => r.result === 'SUCCESS');
  if (through.length === 0) return no(`it did not go through (${tops.map((r) => String(r.result)).join(', ') || 'no top-level record'})`);
  if (through.length > 1) return no('more than one top-level record of it went through');
  const main = through[0]!;
  if (typeof main.consensus_timestamp !== 'string' || !/^\d{1,12}\.\d{9}$/.test(main.consensus_timestamp) || typeof main.name !== 'string') return no('its record gives no consensus time or kind');
  // The fee below is the payer's: a transaction another account paid for is not read as this account's.
  if (typeof main.transaction_id !== 'string' || !main.transaction_id.startsWith(`${account}-`)) return no(`it was not paid for by ${account}`);
  const inside = rows.filter((r) => r.nonce !== 0);
  if (inside.some((r) => typeof r.parent_consensus_timestamp !== 'string')) return no('a record made inside it does not name its parent');
  const own = inside.filter((r) => r.parent_consensus_timestamp === main.consensus_timestamp);
  if (own.some((r) => r.result !== 'SUCCESS')) return no('a record made inside it did not go through');

  // The fee is the transaction's own, as its receipt states it; a record made inside it is charged nothing.
  const feeTinybar = whole(main.charged_tx_fee);
  if (feeTinybar === null || feeTinybar < 0n) return no('the fee it was charged is not a whole number of tinybars');
  if (!Array.isArray(main.transfers)) return no('its record lists no HBAR transfers');
  let net: bigint | null = null;
  for (const t of main.transfers as Row[]) {
    if (t?.account !== account) continue;
    const amount = whole(t.amount);
    if (amount === null) return no('an HBAR amount in its record is not a whole number');
    net = (net ?? 0n) + amount;
  }
  if (net === null) return no(`${account} is not in its HBAR transfers`);
  const tokens: Record<string, bigint> = {};
  for (const r of [main, ...own]) {
    if (r.token_transfers === undefined) continue;
    if (!Array.isArray(r.token_transfers)) return no('a record of it lists its token transfers in a form not known');
    for (const t of r.token_transfers as Row[]) {
      if (t?.account !== account) continue;
      const amount = whole(t.amount);
      if (amount === null || typeof t.token_id !== 'string') return no('a token amount in its records is not a whole number of a named token');
      tokens[t.token_id] = (tokens[t.token_id] ?? 0n) + amount;
    }
  }
  for (const token of Object.keys(tokens)) if (tokens[token] === 0n) delete tokens[token];
  return { ok: true, effect: { name: main.name, consensusTimestamp: main.consensus_timestamp, feeTinybar, hbarTinybar: net + feeTinybar, tokens } };
}
