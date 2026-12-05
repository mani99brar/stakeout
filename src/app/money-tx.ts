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
