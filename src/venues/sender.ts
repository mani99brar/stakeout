// The real transaction sender: one keyring-backed account on Hedera's native API.
//
// It signs for this venue and nothing else: contract calls go to SaucerSwap's position manager or swap router
// only, allowances go to those two only and never cover the wrapped-HBAR token, and nothing is signed unless
// the client that would sign is on the network the signer says it is on.
//
// One at a time: every transaction goes through the account's queue (./key-queue.ts) and holds its turn until
// its receipt and record are in and the mirror node shows it. The queue is exposed as `queue`, so that another
// part that signs with the same key can put its own transactions through it.
//
// Why the native API and not the JSON-RPC relay: the transaction record comes straight from consensus with
// the fee, every HBAR and token movement and the contract's return data, and there is no nonce to keep in
// step with a mirror node that runs a few seconds behind.
import {
  AccountAllowanceApproveTransaction,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  ReceiptStatusError,
  TokenAssociateTransaction,
  TransactionRecordQuery,
  type TransactionRecord,
  type TransactionResponse,
} from '@hiero-ledger/sdk';
import { getBytes, hexlify } from 'ethers';
import { NETWORKS } from '../config.js';
import type { Signer } from '../hedera.js';
import { QueueMisuse, keyQueue, type KeyQueue } from './key-queue.js';
import { decodeRevert } from './mirror.js';
import { sdkPrecheckRefusal } from './precheck.js';
import { NotFound, TxFailed, VenueRefused, type ChainReader, type TxOutcome, type TxSender } from './ports.js';

export interface SenderOptions {
  /** Mainnet sends are refused unless this is set. Development never sets it. */
  armMainnet?: boolean;
  /** Longest wait for the mirror node to show a finished transaction, so the next read sees its effects. */
  mirrorWaitMs?: number;
  pause?: (ms: number) => Promise<void>;
  /** The queue this key's transactions go through. By default the one shared by every sender of this account. */
  queue?: KeyQueue;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const HBAR = 100_000_000n;
// The gas price in tinybars follows HBAR's exchange rate, so a price read long ago can make the fee offered
// too small to be accepted, which would block exits exactly when HBAR has fallen.
const GAS_PRICE_MAX_AGE_MS = 10 * 60_000;

export class HederaSender implements TxSender {
  readonly network: Signer['network'];
  readonly accountId: string;
  readonly evmAddress: string;
  /** The one queue of this key. Anything else that signs with the key should send through it too. */
  readonly queue: KeyQueue;
  private gasPriceRead: { tinybar: bigint; at: number } | null = null;

  constructor(
    private readonly signer: Signer,
    private readonly chain: ChainReader,
    private readonly opts: SenderOptions = {},
  ) {
    if (chain.network !== signer.network) throw new Error('signer and chain reader are on different networks');
    this.network = signer.network;
    this.accountId = signer.accountId;
    this.evmAddress = signer.evmAddress;
    this.queue = opts.queue ?? keyQueue(signer.network, signer.accountId);
  }

  async contractCall(req: { contractId: string; data: string; gas: number; payableTinybar?: bigint }): Promise<TxOutcome> {
    this.assertMaySend();
    const { positionManager, swapRouter } = NETWORKS[this.network].saucer;
    if (req.contractId !== positionManager && req.contractId !== swapRouter) {
      throw new VenueRefused('contract-not-allowed', `${req.contractId} is not the position manager or the swap router`);
    }
    const gasPrice = await this.gasPrice();
    // The fee offered must cover the whole gas limit; only the gas used is charged.
    const feeCap = (BigInt(req.gas) * gasPrice * 12n) / 10n + HBAR;
    const tx = new ContractExecuteTransaction()
      .setContractId(ContractId.fromString(req.contractId))
      .setGas(req.gas)
      .setFunctionParameters(getBytes(req.data))
      .setMaxTransactionFee(Hbar.fromTinybars(feeCap.toString()));
    if (req.payableTinybar !== undefined && req.payableTinybar > 0n) {
      tx.setPayableAmount(Hbar.fromTinybars(req.payableTinybar.toString()));
    }
    return this.settle(() => tx.execute(this.signer.native));
  }

  async approveToken(req: { tokenId: string; spenderId: string; amount: bigint }): Promise<TxOutcome> {
    this.assertMaySend();
    const cfg = NETWORKS[this.network];
    if (req.spenderId !== cfg.saucer.positionManager && req.spenderId !== cfg.saucer.swapRouter) {
      throw new VenueRefused('spender-not-allowed', `${req.spenderId} may not be given an allowance`);
    }
    if (req.tokenId === cfg.tokens.whbar) {
      throw new VenueRefused('spender-not-allowed', 'the wrapped-HBAR token is never given an allowance');
    }
    if (typeof req.amount !== 'bigint') throw new Error('an allowance is a whole number of the smallest unit');
    if (req.amount < 0n) throw new Error('allowance cannot be negative');
    const tx = new AccountAllowanceApproveTransaction().approveTokenAllowance(
      req.tokenId,
      this.accountId,
      req.spenderId,
      req.amount,
    );
    return this.settle(() => tx.execute(this.signer.native));
  }

  async associateTokens(tokenIds: string[]): Promise<TxOutcome> {
    this.assertMaySend();
    const tx = new TokenAssociateTransaction().setAccountId(this.accountId).setTokenIds(tokenIds);
    return this.settle(() => tx.execute(this.signer.native));
  }

  private assertMaySend(): void {
    if (this.network !== 'testnet' && this.opts.armMainnet !== true) {
      throw new VenueRefused('mainnet-not-armed', 'this sender is not armed for mainnet; it signs on testnet only');
    }
    // The signer's label is not proof: the client that signs must itself be on that network.
    const ledger = this.signer.native.ledgerId;
    if (!ledger || ledger.toString() !== this.network) {
      throw new VenueRefused('wrong-ledger', `the signing client is not on ${this.network}; nothing is signed`);
    }
  }

  private async gasPrice(): Promise<bigint> {
    const last = this.gasPriceRead;
    // Age is measured on the monotonic clock, so a change to the wall clock cannot keep an old price alive.
    if (last !== null && performance.now() - last.at < GAS_PRICE_MAX_AGE_MS) return last.tinybar;
    try {
      const body = await this.chain.get<{ fees?: { gas?: number; transaction_type?: string }[] }>('/api/v1/network/fees');
      const row = (body.fees ?? []).find((fee) => fee.transaction_type === 'ContractCall');
      if (!row || typeof row.gas !== 'number' || row.gas <= 0) throw new Error('mirror node gave no gas price for contract calls');
      this.gasPriceRead = { tinybar: BigInt(Math.ceil(row.gas)), at: performance.now() };
    } catch (err) {
      // An old price is better than not sending at all; the fee offered still carries its own headroom.
      if (last === null) throw err;
      return last.tinybar;
    }
    return this.gasPriceRead.tinybar;
  }

  /** Takes the key's turn, sends, and keeps the turn until the transaction has settled and can be read back. */
  private async settle(send: () => Promise<TransactionResponse>): Promise<TxOutcome> {
    try {
      return await this.queue.run(() => this.sendAndSettle(send));
    } catch (err) {
      // Called from inside another task of this key's queue: turned away before anything was signed, and
      // said so as a refusal, so the action module knows nothing moved.
      if (err instanceof QueueMisuse) throw new VenueRefused('queue-misuse', err.message);
      throw err;
    }
  }

  private async sendAndSettle(send: () => Promise<TransactionResponse>): Promise<TxOutcome> {
    let response: TransactionResponse;
    try {
      response = await send();
    } catch (err) {
      // Only a node's own refusal at precheck says the transaction never ran. A timeout, a lost connection or
      // a busy network after the SDK's retries says nothing about whether an earlier attempt landed.
      const refused = sdkPrecheckRefusal(err);
      if (refused) throw new TxFailed(refused, 'refused by the node before it ran', null, true);
      throw new TxFailed(statusOf(err), 'no answer from the network on whether it ran', null);
    }
    const txId = response.transactionId.toString();
    try {
      await response.getReceipt(this.signer.native);
    } catch (err) {
      if (!(err instanceof ReceiptStatusError)) throw new TxFailed(statusOf(err), 'no receipt', txId);
      let reason = '';
      try {
        const failed = await new TransactionRecordQuery()
          .setTransactionId(response.transactionId)
          .setValidateReceiptStatus(false)
          .execute(this.signer.native);
        const result = failed.contractFunctionResult;
        if (result) reason = decodeRevert(hexlify(result.bytes)) ?? result.errorMessage ?? '';
      } catch {
        // The status alone still says what happened.
      }
      throw new TxFailed(err.status.toString(), reason, txId);
    }
    const record = await new TransactionRecordQuery()
      .setTransactionId(response.transactionId)
      .setIncludeChildren(true)
      .execute(this.signer.native);
    const outcome = this.readRecord(record);
    await this.waitForMirror(txId);
    return outcome;
  }

  /** Works out what the transaction did to the signer's own account. */
  private readRecord(record: TransactionRecord): TxOutcome {
    const txId = record.transactionId.toString();
    let hbarDelta = 0n;
    // HBAR: the parent record already nets every movement of the whole transaction.
    for (const transfer of record.transfers) {
      if (transfer.accountId.toString() === this.accountId) hbarDelta += BigInt(transfer.amount.toTinybars().toString());
    }
    // Tokens moved by a contract are recorded on child records, one per token-service call.
    const tokenDeltas: Record<string, bigint> = {};
    const nfts: TxOutcome['nfts'] = [];
    for (const part of [record, ...record.children]) {
      for (const transfer of part.tokenTransfersList) {
        if (transfer.accountId.toString() !== this.accountId) continue;
        const tokenId = transfer.tokenId.toString();
        tokenDeltas[tokenId] = (tokenDeltas[tokenId] ?? 0n) + BigInt(transfer.amount.toString());
      }
      for (const [tokenId, moves] of part.nftTransfers) {
        for (const move of moves) {
          const serial = Number(move.serial.toString());
          if (move.recipient.toString() === this.accountId) nfts.push({ tokenId: tokenId.toString(), serial, direction: 'in' });
          else if (move.sender.toString() === this.accountId) nfts.push({ tokenId: tokenId.toString(), serial, direction: 'out' });
        }
      }
    }
    for (const tokenId of Object.keys(tokenDeltas)) if (tokenDeltas[tokenId] === 0n) delete tokenDeltas[tokenId];
    const result = record.contractFunctionResult;
    return {
      txId,
      consensusAt: record.consensusTimestamp.toDate().toISOString(),
      url: `${NETWORKS[this.network].hashscan}/transaction/${txId}`,
      feeTinybar: BigInt(record.transactionFee.toTinybars().toString()),
      hbarDelta,
      tokenDeltas,
      nfts,
      callResult: result ? hexlify(result.bytes) : null,
      gasUsed: result ? Number(result.gasUsed.toString()) : 0,
    };
  }

  /** Reads lag consensus by a few seconds. Waiting here means the caller's next read sees this transaction. */
  private async waitForMirror(txId: string): Promise<void> {
    const pause = this.opts.pause ?? sleep;
    const deadline = Date.now() + (this.opts.mirrorWaitMs ?? 45_000);
    const path = `/api/v1/transactions/${mirrorTxId(txId)}`;
    for (;;) {
      try {
        await this.chain.get(path);
        return;
      } catch (err) {
        if (!(err instanceof NotFound) || Date.now() >= deadline) return;
      }
      await pause(1_500);
    }
  }
}

/** 0.0.N@seconds.nanos -> 0.0.N-seconds-nanos, the form the mirror node's REST paths use. */
export function mirrorTxId(txId: string): string {
  const match = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(txId);
  if (!match) throw new Error(`not a transaction id: ${txId}`);
  return `${match[1]}-${match[2]}-${match[3]}`;
}

function statusOf(err: unknown): string {
  const status = (err as { status?: { toString(): string } } | null)?.status;
  if (status) return status.toString();
  return err instanceof Error ? err.name : 'UNKNOWN';
}
