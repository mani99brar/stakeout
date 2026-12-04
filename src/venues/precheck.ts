// A send the network turned away at precheck never ran: nothing moved and no fee was charged. This file
// tells such a refusal apart from every other failure to send, which leaves the send's fate unknown.
//
// It is strict on purpose. Only a refusal the node itself returned for a reason that holds for every copy
// of the transaction counts: a balance too small for the fee, a fee offer too small, a bad signature, a
// payer that does not exist, a transaction that is malformed or too large. A timeout, a dropped connection,
// a node that is busy, a duplicate (an earlier copy may be on its way to consensus) or any other error
// stays unknown.
import { PrecheckStatusError } from '@hiero-ledger/sdk';

/** Precheck statuses that mean the transaction cannot run in this form on any node. */
export const NEVER_RAN = new Set([
  'INSUFFICIENT_PAYER_BALANCE',
  'INSUFFICIENT_TX_FEE',
  'INVALID_SIGNATURE',
  'PAYER_ACCOUNT_NOT_FOUND',
  'INVALID_TRANSACTION_BODY',
  'TRANSACTION_OVERSIZE',
  'MAX_GAS_LIMIT_EXCEEDED',
  'INSUFFICIENT_GAS',
]);

/**
 * The status of a precheck refusal returned by a node through the native API, or null for anything else.
 * The SDK raises PrecheckStatusError only once its own retries are spent: busy nodes, a node that is not
 * active and an expired transaction id are retried inside the SDK, and a lost connection is a different
 * error.
 */
export function sdkPrecheckRefusal(err: unknown): string | null {
  if (!(err instanceof PrecheckStatusError)) return null;
  const status = err.status?.toString();
  return status && NEVER_RAN.has(status) ? status : null;
}

/**
 * The reason of a precheck refusal returned by a Hedera JSON-RPC relay to eth_sendRawTransaction, as ethers
 * reports it, or null for anything else. The relay answers with a JSON-RPC error object when it turns a
 * transaction away before submitting it (too little balance, a nonce not yet due, a gas price under its
 * minimum) and with code -32003 "Transaction rejected: <status>" when the consensus node refused it before
 * it ran; only the statuses in NEVER_RAN count from the node. A nonce already used is not a refusal: an
 * earlier copy of the same transaction may be the one that used it. A duplicate, a busy node, a timeout, a
 * dropped connection, a server error page or an internal error of the relay is not a refusal either.
 */
export function relayPrecheckRefusal(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null;
  const e = err as { code?: unknown; info?: { error?: unknown; payload?: { method?: unknown } }; error?: unknown; payload?: { method?: unknown } };
  // ethers puts the relay's error object under `info.error` for the errors it names, and under `error`
  // (with the request under `payload`) for the ones it cannot name.
  const method = e.info?.payload?.method ?? e.payload?.method;
  if (method !== undefined && method !== 'eth_sendRawTransaction') return null;
  const rpc = (e.code === 'INSUFFICIENT_FUNDS' || e.code === 'NONCE_EXPIRED' ? e.info?.error : e.code === 'UNKNOWN_ERROR' ? e.error : undefined) as
    | { code?: unknown; message?: unknown }
    | undefined;
  if (!rpc || typeof rpc.code !== 'number' || typeof rpc.message !== 'string') return null;
  const message = rpc.message;
  if (rpc.code === -32000 && /^Insufficient funds for transfer$/.test(message)) return message;
  if (rpc.code === -32000 && /^Nonce too high\. /.test(message)) return message;
  if (rpc.code === -32009 && /^Gas price '.*' is below configured minimum gas price/.test(message)) return message;
  const status = rpc.code === -32003 ? /^Transaction rejected: ([A-Z_]+)\b/.exec(message)?.[1] : undefined;
  if (status !== undefined && NEVER_RAN.has(status)) return message;
  return null;
}
