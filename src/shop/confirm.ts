// Checks a settled payment against the public record.
//
// A facilitator answers "settled" from the transaction's receipt. The mirror node holds the
// record: when it reached consensus, who was debited, and what reached the seller. The books
// take their time and their amount from that record.
import { NETWORKS, type Network } from '../config.js';
import type { Confirmation, Sale } from './book.js';
import { asArray, asBigInt, asString, field, httpGetJson, type GetJson } from './http.js';
import { HBAR_ASSET } from './pricing.js';

export type PaymentConfirmer = (sale: Sale) => Promise<Confirmation | undefined>;

/** Accounts the network itself pays staking rewards from; a debit there is not a buyer. */
const NETWORK_REWARD_ACCOUNTS = new Set(['0.0.800', '0.0.801']);

/** "0.0.7@1700000000.000000001" -> "0.0.7-1700000000-000000001", the form the mirror node's path takes. */
export function mirrorTxId(txId: string): string {
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(txId);
  if (!m) throw new Error(`not a Hedera transaction id: ${txId}`);
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** "1700000000.123456789" -> ISO 8601 UTC, to the millisecond. */
export function consensusToIso(timestamp: string): string {
  const m = /^(\d+)\.(\d{1,9})$/.exec(timestamp);
  if (!m) throw new Error(`not a consensus timestamp: ${timestamp}`);
  const millis = Number(m[1]) * 1000 + Math.floor(Number(m[2]!.padEnd(9, '0')) / 1e6);
  return new Date(millis).toISOString();
}

/** Reads one mirror-node transaction record into what the books need. Exported for tests. */
export function readRecord(record: unknown, sale: Sale): Confirmation | undefined {
  const consensusTimestamp = asString(field(record, 'consensus_timestamp'));
  if (!consensusTimestamp) return undefined;
  const feePayer = sale.txId.split('@')[0];
  const net = new Map<string, bigint>();
  const add = (account: unknown, amount: unknown, sign: 1n | -1n = 1n): void => {
    const id = asString(account);
    const value = asBigInt(amount);
    if (id === undefined || value === undefined) return;
    net.set(id, (net.get(id) ?? 0n) + sign * value);
  };

  if (sale.price.asset === HBAR_ASSET) {
    for (const t of asArray(field(record, 'transfers'))) add(field(t, 'account'), field(t, 'amount'));
    // A transfer can trigger a pending staking reward for an account it touches. That is not part of the sale.
    for (const t of asArray(field(record, 'staking_reward_transfers'))) add(field(t, 'account'), field(t, 'amount'), -1n);
  } else {
    for (const t of asArray(field(record, 'token_transfers'))) {
      if (field(t, 'token_id') === sale.price.asset) add(field(t, 'account'), field(t, 'amount'));
    }
  }

  const succeeded = field(record, 'result') === 'SUCCESS';
  const payers = [...net.entries()]
    .filter(([id, amount]) => amount < 0n && !NETWORK_REWARD_ACCOUNTS.has(id) && !(sale.price.asset === HBAR_ASSET && id === feePayer))
    .map(([id]) => id);
  return {
    consensusAt: consensusToIso(consensusTimestamp),
    consensusTimestamp,
    credited: succeeded ? (net.get(sale.payTo) ?? 0n) : 0n,
    payers: succeeded ? payers : [],
  };
}

export interface ConfirmOptions {
  getJson?: GetJson;
  waitMs?: number; // how long to keep asking; the mirror node trails consensus by several seconds
  everyMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** A confirmer that polls the public mirror node until the record appears or the wait runs out. */
export function mirrorConfirmer(network: Network, opts: ConfirmOptions = {}): PaymentConfirmer {
  const getJson = opts.getJson ?? httpGetJson();
  const waitMs = opts.waitMs ?? 30_000;
  const everyMs = opts.everyMs ?? 2_000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  return async (sale) => {
    const url = `${NETWORKS[network].mirror}/api/v1/transactions/${mirrorTxId(sale.txId)}`;
    for (let waited = 0; ; waited += everyMs) {
      try {
        const reply = await getJson(url);
        if (reply.status === 200) {
          // A scheduled or child record shares the id; the payment is the first record under it.
          const first = asArray(field(reply.json, 'transactions'))[0];
          const confirmation = readRecord(first, sale);
          if (confirmation) return confirmation;
        }
      } catch {
        // A slow or failing mirror node is treated like "not there yet".
      }
      if (waited >= waitMs) return undefined;
      await sleep(everyMs);
    }
  };
}

/** Dollars per HBAR from the network's own exchange rate (the rate fees are charged at). */
export async function networkHbarUsd(network: Network, getJson: GetJson = httpGetJson()): Promise<number | undefined> {
  try {
    const reply = await getJson(`${NETWORKS[network].mirror}/api/v1/network/exchangerate`);
    const rate = field(reply.json, 'current_rate');
    const cents = field(rate, 'cent_equivalent');
    const hbars = field(rate, 'hbar_equivalent');
    if (reply.status !== 200 || typeof cents !== 'number' || typeof hbars !== 'number' || hbars <= 0 || cents <= 0) return undefined;
    return cents / hbars / 100;
  } catch {
    return undefined;
  }
}
