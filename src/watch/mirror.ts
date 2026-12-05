// Typed reads from a Hedera mirror node's REST API. Read-only: the one POST below is the
// mirror node's contract-call simulation, which changes nothing on the network.
import { longZero, NETWORKS, type Network } from '../config.js';
import type { Evidence } from '../types.js';
import { HttpError, toBig, type Http } from './http.js';
import type { MirrorKey } from './hedera-key.js';

export interface MirrorToken {
  token_id: string;
  name: string;
  symbol: string;
  decimals: string;
  type: string;
  deleted: boolean;
  freeze_default: boolean;
  pause_status: 'PAUSED' | 'UNPAUSED' | 'NOT_APPLICABLE';
  supply_type: 'FINITE' | 'INFINITE';
  max_supply: string;
  total_supply: string;
  treasury_account_id: string;
  modified_timestamp: string;
  admin_key: MirrorKey | null;
  supply_key: MirrorKey | null;
  freeze_key: MirrorKey | null;
  wipe_key: MirrorKey | null;
  pause_key: MirrorKey | null;
  kyc_key: MirrorKey | null;
  fee_schedule_key: MirrorKey | null;
  custom_fees?: { fixed_fees?: unknown[]; fractional_fees?: unknown[] };
}

export interface MirrorContract {
  contract_id: string;
  evm_address: string;
  deleted: boolean;
  admin_key: MirrorKey | null;
  created_timestamp: string;
  runtime_bytecode?: string;
}

export interface MirrorAccount {
  account: string;
  evm_address: string;
  deleted: boolean;
  key: MirrorKey | null;
}

export interface MirrorTokenRelationship {
  token_id: string;
  balance: number | bigint;
  freeze_status: 'FROZEN' | 'UNFROZEN' | 'NOT_APPLICABLE';
  kyc_status: 'GRANTED' | 'REVOKED' | 'NOT_APPLICABLE';
}

export interface MirrorTransfer {
  account: string;
  amount: number | bigint;
}
export interface MirrorTokenTransfer extends MirrorTransfer {
  token_id: string;
}

export interface MirrorTransaction {
  consensus_timestamp: string;
  parent_consensus_timestamp: string | null;
  transaction_id: string;
  name: string;
  nonce: number;
  result: string;
  scheduled: boolean;
  entity_id: string | null;
  transfers: MirrorTransfer[];
  token_transfers: MirrorTokenTransfer[];
}

export interface MirrorLog {
  address: string;
  contract_id: string;
  timestamp: string; // the consensus timestamp of the top-level call that produced the log
  index: number;
  topics: string[];
  data: string;
  transaction_hash?: string;
}

export interface MirrorSlot {
  slot: string;
  value: string;
  timestamp: string; // when the slot last changed
}

export interface Page<T> {
  rows: T[];
  truncated: boolean; // true when more records exist than the page limit let us read
}

/** "1796330150.736466104" -> "2026-12-03T…Z" (milliseconds kept, the rest dropped). */
export function tsToIso(ts: string): string {
  const [sec, nanos = '0'] = ts.split('.');
  const ms = Number(sec) * 1000 + Math.floor(Number(nanos.padEnd(9, '0').slice(0, 9)) / 1e6);
  return new Date(ms).toISOString();
}

/** ISO time -> a mirror-node timestamp with nine decimals. */
export function isoToTs(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`not a time: ${iso}`);
  return `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, '0')}000000`;
}

/** Compares two mirror-node timestamps without losing nanoseconds. */
export function cmpTs(a: string, b: string): number {
  const [as = '0', an = ''] = a.split('.');
  const [bs = '0', bn = ''] = b.split('.');
  const d = BigInt(as) * 1_000_000_000n + BigInt(an.padEnd(9, '0')) - (BigInt(bs) * 1_000_000_000n + BigInt(bn.padEnd(9, '0')));
  return d < 0n ? -1 : d > 0n ? 1 : 0;
}

const ID = /^0\.0\.\d+$/;

/** A 20-byte EVM address that is only an entity number ("long-zero") -> "0.0.N"; otherwise undefined. */
export function idFromLongZero(address: string): string | undefined {
  const m = /^0x0{24}([0-9a-fA-F]{16})$/.exec(address);
  return m ? `0.0.${BigInt(`0x${m[1]}`)}` : undefined;
}

export class Mirror {
  readonly base: string;
  readonly hashscan: string;

  constructor(
    readonly http: Http,
    readonly network: Network,
  ) {
    this.base = `${NETWORKS[network].mirror}/api/v1`;
    this.hashscan = NETWORKS[network].hashscan;
  }

  // ----- links a reader can open -----

  tokenUrl(id: string): string {
    return `${this.hashscan}/token/${id}`;
  }
  contractUrl(id: string): string {
    return `${this.hashscan}/contract/${id}`;
  }
  accountUrl(id: string): string {
    return `${this.hashscan}/account/${id}`;
  }
  txUrl(consensusTimestamp: string): string {
    return `${this.hashscan}/transaction/${consensusTimestamp}`;
  }
  txEvidence(what: string, consensusTimestamp: string): Evidence {
    return { what, url: this.txUrl(consensusTimestamp), at: tsToIso(consensusTimestamp) };
  }

  // ----- single records -----

  /** Token info now, or as the mirror node recorded it at or before `atTimestamp`. */
  async token(id: string, atTimestamp?: string, ttlMs?: number): Promise<MirrorToken> {
    assertId(id);
    const q = atTimestamp ? `?timestamp=lte:${atTimestamp}` : '';
    return this.http.getJson<MirrorToken>(`${this.base}/tokens/${id}${q}`, ttlMs === undefined ? {} : { ttlMs });
  }
  tokenApiUrl(id: string): string {
    return `${this.base}/tokens/${id}`;
  }

  /** A contract record, or undefined when the id is not a contract. */
  async contract(idOrAddress: string): Promise<MirrorContract | undefined> {
    try {
      return await this.http.getJson<MirrorContract>(`${this.base}/contracts/${idOrAddress}`, { ttlMs: 10 * 60_000 });
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return undefined;
      throw err;
    }
  }

  async account(idOrAddress: string): Promise<MirrorAccount | undefined> {
    try {
      return await this.http.getJson<MirrorAccount>(`${this.base}/accounts/${idOrAddress}?transactions=false`, { ttlMs: 10 * 60_000 });
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return undefined;
      throw err;
    }
  }

  /** Every token an account holds, with its balance and whether the account is frozen for it. */
  async accountTokens(id: string, ttlMs?: number): Promise<MirrorTokenRelationship[]> {
    assertId(id);
    const page = await this.pages<MirrorTokenRelationship>(`/accounts/${id}/tokens?limit=100`, 'tokens', 5, ttlMs);
    return page.rows;
  }
  /**
   * One account's relationship with one token, asked for by the token's id so that a long token
   * list cannot push it off the pages read. Undefined when the account has no relationship with it.
   */
  async accountToken(id: string, tokenId: string, ttlMs?: number): Promise<MirrorTokenRelationship | undefined> {
    assertId(id);
    assertId(tokenId);
    const page = await this.pages<MirrorTokenRelationship>(`/accounts/${id}/tokens?token.id=${tokenId}&limit=2`, 'tokens', 1, ttlMs);
    return page.rows.find((r) => r.token_id === tokenId);
  }
  accountTokensUrl(id: string, tokenId?: string): string {
    return `${this.base}/accounts/${id}/tokens${tokenId ? `?token.id=${tokenId}` : ''}`;
  }

  /** One storage slot of a contract, or undefined when it was never written. */
  async slot(contractId: string, slot: string, ttlMs?: number): Promise<MirrorSlot | undefined> {
    assertId(contractId);
    const body = await this.http.getJson<{ state: MirrorSlot[] }>(this.slotUrl(contractId, slot), ttlMs === undefined ? {} : { ttlMs });
    return body.state[0];
  }
  slotUrl(contractId: string, slot: string): string {
    return `${this.base}/contracts/${contractId}/state?slot=${slot}`;
  }

  /**
   * One storage slot as it stood at a past moment (whole seconds since 1970), or undefined when
   * it had not been written by then. A past value never changes, so it may be reused for long.
   */
  async slotAt(contractId: string, slot: string, atSeconds: number, ttlMs = 24 * 60 * 60_000): Promise<MirrorSlot | undefined> {
    assertId(contractId);
    const body = await this.http.getJson<{ state: MirrorSlot[] }>(this.slotAtUrl(contractId, slot, atSeconds), { ttlMs });
    return body.state[0];
  }
  slotAtUrl(contractId: string, slot: string, atSeconds: number): string {
    return `${this.base}/contracts/${contractId}/state?slot=${slot}&timestamp=lte:${Math.floor(atSeconds)}.000000000`;
  }

  /**
   * Runs a read-only contract call on the mirror node. Returns the raw result, or undefined
   * when the call reverts (the contract has no such function).
   */
  async call(to: string, data: string, ttlMs = 60_000): Promise<string | undefined> {
    const address = ID.test(to) ? longZero(to) : to;
    try {
      const body = await this.http.postJson<{ result: string }>(`${this.base}/contracts/call`, { data, to: address, estimate: false, block: 'latest' }, { ttlMs });
      return body.result;
    } catch (err) {
      if (err instanceof HttpError && err.status === 400) return undefined;
      throw err;
    }
  }

  // ----- lists -----

  /** Successful and failed transactions of one type after `sinceTs`, oldest first. */
  transactionsByType(type: string, sinceTs: string, untilTs: string, maxPages = 3): Promise<Page<MirrorTransaction>> {
    return this.pages<MirrorTransaction>(
      `/transactions?transactiontype=${type}&timestamp=gt:${sinceTs}&timestamp=lte:${untilTs}&order=asc&limit=100`,
      'transactions',
      maxPages,
      0,
    );
  }

  /** Every record that touches one account in a time window, oldest first, child records included. */
  transactionsForAccount(id: string, sinceTs: string, untilTs: string, maxPages = 10): Promise<Page<MirrorTransaction>> {
    assertId(id);
    return this.pages<MirrorTransaction>(
      `/transactions?account.id=${id}&timestamp=gt:${sinceTs}&timestamp=lte:${untilTs}&order=asc&limit=100`,
      'transactions',
      maxPages,
      0,
    );
  }

  /** Event logs one contract emitted in a time window (bounds included), oldest first; with `topic0`, only that event. */
  logs(contractId: string, fromTs: string, untilTs: string, maxPages = 10, topic0?: string): Promise<Page<MirrorLog>> {
    assertId(contractId);
    if (topic0 !== undefined && !/^0x[0-9a-f]{64}$/.test(topic0)) throw new Error(`not an event topic: ${topic0}`);
    return this.pages<MirrorLog>(
      `/contracts/${contractId}/results/logs?${topic0 ? `topic0=${topic0}&` : ''}timestamp=gte:${fromTs}&timestamp=lte:${untilTs}&order=asc&limit=100`,
      'logs',
      maxPages,
      0,
    );
  }

  private async pages<T>(path: string, field: string, maxPages: number, ttlMs?: number): Promise<Page<T>> {
    const rows: T[] = [];
    let next: string | null = `${this.base}${path}`;
    for (let i = 0; next && i < maxPages; i++) {
      const body: Record<string, unknown> & { links?: { next?: string | null } } = await this.http.getJson(next, ttlMs === undefined ? {} : { ttlMs });
      // An answer without its list was not read; it is not a list of nothing.
      const page = body[field];
      if (!Array.isArray(page)) throw new Error(`the mirror node's answer to ${next} has no "${field}" list`);
      rows.push(...(page as T[]));
      const link: string | null | undefined = body.links?.next;
      // Later pages must come from the same mirror node, or their rows are not its records.
      const following: URL | null = link ? new URL(link, this.base) : null;
      if (following && following.origin !== new URL(this.base).origin) throw new Error(`the mirror node pointed to another host for its next page: ${following.origin}`);
      next = following ? following.toString() : null;
    }
    return { rows, truncated: next !== null };
  }
}

function assertId(id: string): void {
  if (!ID.test(id)) throw new Error(`not a 0.0.N id: ${id}`);
}

/** The balance of one token in a relationship list, as a bigint; 0n when the account does not hold it. */
export function balanceOf(rels: MirrorTokenRelationship[], tokenId: string): bigint {
  const r = rels.find((x) => x.token_id === tokenId);
  return r ? toBig(r.balance) : 0n;
}
