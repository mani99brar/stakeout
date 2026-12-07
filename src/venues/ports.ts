// The two doors a venue adapter uses to reach Hedera, as narrow interfaces so tests can stand in for them.
//
// Reads go through the mirror node: its REST records, and its contract-call simulation.
// Writes go through the native API with the signer's own client. Nothing here uses the JSON-RPC relay,
// so every HBAR amount in this folder is in tinybars.
import type { Network } from '../config.js';

export interface CallRequest {
  to: string; // 0x address
  data: string; // 0x calldata
  from?: string; // 0x address the call is simulated as; matters where the contract checks its caller
  valueTinybar?: bigint; // HBAR sent with the call
  gas?: number;
}

/** Read-only view of the chain. */
export interface ChainReader {
  readonly network: Network;
  /** GET on the mirror node REST API. `path` starts with "/api/v1/". Throws NotFound on 404. */
  get<T>(path: string): Promise<T>;
  /** Simulates a contract call against the latest state and returns its raw result. Throws CallReverted. */
  call(req: CallRequest): Promise<string>;
}

export class NotFound extends Error {
  constructor(what: string) {
    super(`not found on the mirror node: ${what}`);
    this.name = 'NotFound';
  }
}

export class CallReverted extends Error {
  constructor(
    readonly reason: string,
    readonly data: string,
  ) {
    super(`contract call reverted: ${reason}`);
    this.name = 'CallReverted';
  }
}

/** What one finished transaction did to the signer's own account, read from its record. */
export interface TxOutcome {
  txId: string; // 0.0.N@seconds.nanos
  consensusAt: string; // ISO 8601, from the consensus timestamp
  url: string; // HashScan link
  feeTinybar: bigint; // the whole network fee charged, gas included
  hbarDelta: bigint; // net change of the signer's HBAR, fee included (negative = paid out)
  tokenDeltas: Record<string, bigint>; // net change per fungible token id
  nfts: { tokenId: string; serial: number; direction: 'in' | 'out' }[];
  callResult: string | null; // 0x return data for a contract call
  gasUsed: number;
}

/**
 * The transaction failed on chain, was refused before it ran, or got no answer. A failed contract call still
 * pays for its gas. `refusedAtPrecheck` is true only when the node or relay itself refused it before it ran
 * (see ./precheck.ts): then it certainly moved nothing. With no txId and no such refusal, its fate is unknown.
 */
export class TxFailed extends Error {
  constructor(
    readonly status: string,
    readonly reason: string,
    readonly txId: string | null,
    readonly refusedAtPrecheck: boolean = false,
  ) {
    super(`transaction failed: ${status}${reason ? ` (${reason})` : ''}${txId ? ` ${txId}` : ''}`);
    this.name = 'TxFailed';
  }
}

/** Signs and sends for exactly one account. Its account is the only place an adapter ever sends money back to. */
export interface TxSender {
  readonly network: Network;
  readonly accountId: string; // 0.0.N
  readonly evmAddress: string; // 0x alias of that account
  contractCall(req: { contractId: string; data: string; gas: number; payableTinybar?: bigint }): Promise<TxOutcome>;
  /** Sets the allowance of one fungible token for one spender to exactly `amount` (0 removes it). */
  approveToken(req: { tokenId: string; spenderId: string; amount: bigint }): Promise<TxOutcome>;
  associateTokens(tokenIds: string[]): Promise<TxOutcome>;
}

/** An adapter turned an action down before sending anything. */
export class VenueRefused extends Error {
  constructor(
    readonly code:
      | 'wrong-venue'
      | 'no-signer'
      | 'bad-amounts'
      | 'missing-minimum'
      | 'bad-range'
      | 'position-open'
      | 'no-position'
      | 'position-out-of-range'
      | 'position-changed'
      | 'read-failed'
      | 'nothing-to-collect'
      | 'not-supported'
      | 'spender-not-allowed'
      | 'contract-not-allowed'
      | 'wrong-ledger'
      | 'venue-fee-too-high'
      | 'simulation-failed'
      | 'mainnet-not-armed'
      | 'queue-misuse',
    message: string,
  ) {
    super(message);
    this.name = 'VenueRefused';
  }
}
