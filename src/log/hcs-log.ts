// The public log on Hedera Consensus Service: three topics.
//
//   calls       the agent's calls, receipts, questions, profiles and incidents   agent only
//   books       the hash and totals of each books snapshot                        agent only
//   governance  leash, proposals, challenges, rulings, bypasses, owner orders     anyone
//
// "Agent only" is enforced by the network: those topics carry the agent's key as submit key, and
// no topic has an admin key, so nobody (the agent included) can delete a topic or change who may
// write to it. The governance topic has no submit key, so anyone can challenge. That also means
// anyone can post anything there: who sent a message is taken from the account that paid for it,
// as the mirror node reports it, and never from the message body.
import { Status, TopicMessageSubmitTransaction } from '@hiero-ledger/sdk';
import { NETWORKS, type Network } from '../config.js';
import type { Signer } from '../hedera.js';
import type { LogMessage, LogRef, PublicLog } from '../types.js';
import { decodeJson, encodeJson } from './codec.js';
import { assemble, type AssembledMessage, type Mirror } from './mirror.js';
import { LogMessageSchema, TOPIC_OF, type TopicName } from './schema.js';
import { consensusToIso } from './time.js';

export interface TopicIds {
  calls: string;
  books: string;
  approvals: string; // the governance topic, under the name the shared PublicLog type uses
}

/** HCS takes 1024 bytes per transaction; the SDK splits longer messages into chunks. */
export const CHUNK_BYTES = 1024;
export const MAX_CHUNKS = 20;
export const MAX_MESSAGE_BYTES = CHUNK_BYTES * MAX_CHUNKS;

export interface SubmitResult {
  sequenceNumber: number; // of the last chunk to reach consensus
  txIds: string[]; // one transaction per chunk
  /** The consensus time ("seconds.nanos") of that last chunk. Fetched separately: a receipt does not carry it. */
  consensusAt(): Promise<string>;
}

/** The one thing that needs a key: putting bytes on a topic and waiting until the network confirms them. */
export interface Submitter {
  readonly accountId: string;
  submit(topicId: string, payload: Uint8Array): Promise<SubmitResult>;
}

/** Thrown by publish() when `deadlineMs` passes before the message is confirmed and its reference is known. */
export class LogSlowError extends Error {
  constructor(
    readonly messageType: LogMessage['type'],
    readonly deadlineMs: number,
    /**
     * The message was not withdrawn: it may still land, or it has landed and only its reference
     * was still being looked up. This settles when the reference is known (or the message failed)
     * and never rejects, so the caller can report the late message on the log afterwards.
     */
    readonly late: Promise<{ ok: true; ref: LogRef } | { ok: false; error: Error }>,
  ) {
    super(`the log did not confirm a ${messageType} message within ${deadlineMs} ms`);
    this.name = 'LogSlowError';
  }
}

/** A message that does not fit the shared shapes is refused before it costs anything. */
export class LogMessageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LogMessageError';
  }
}

export interface ReadEntry {
  msg: LogMessage;
  ref: LogRef;
  payer: string;
}

/** A message on the topic that is not one of ours: kept for anyone auditing what was left out. */
export interface SkippedEntry {
  ref: LogRef;
  payer: string;
  why: string;
}

export interface HcsLogOptions {
  network: Network;
  topics: TopicIds;
  mirror: Mirror;
  submitter?: Submitter; // leave out for a read-only log (a watcher, a juror)
  submitTimeoutMs?: number; // a submit that hangs longer than this fails, so later messages are not stuck behind it
  lookbackRows?: number; // how far back read() looks for the first chunks of a message cut by `sinceSequence`
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class HcsLog implements PublicLog {
  readonly network: Network;
  readonly topics: TopicIds;
  private readonly mirror: Mirror;
  private readonly submitter: Submitter | undefined;
  private readonly submitTimeoutMs: number;
  private readonly lookbackRows: number;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(opts: HcsLogOptions) {
    for (const name of ['calls', 'books', 'approvals'] as const) {
      if (!/^\d+\.\d+\.\d+$/.test(opts.topics[name] ?? '')) throw new Error(`topic id for ${name} is missing or not 0.0.N`);
    }
    this.network = opts.network;
    this.topics = { ...opts.topics };
    this.mirror = opts.mirror;
    this.submitter = opts.submitter;
    this.submitTimeoutMs = opts.submitTimeoutMs ?? 120_000;
    this.lookbackRows = opts.lookbackRows ?? 100;
  }

  /** The account that pays for (and so is recorded as the sender of) what this log publishes. */
  get sender(): string | undefined {
    return this.submitter?.accountId;
  }

  private refFor(topicId: string, sequenceNumber: number, consensusTimestamp: string): LogRef {
    return {
      topicId,
      sequenceNumber,
      consensusAt: consensusToIso(consensusTimestamp),
      url: `${NETWORKS[this.network].hashscan}/transaction/${consensusTimestamp}`,
    };
  }

  /** Runs submits one after another, so two messages published in order reach the topic in order. */
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = (): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`submit did not finish within ${this.submitTimeoutMs} ms`)),
          this.submitTimeoutMs,
        );
        job().then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (err: unknown) => {
            clearTimeout(timer);
            reject(err instanceof Error ? err : new Error(String(err)));
          },
        );
      });
    const result = this.tail.then(run, run);
    this.tail = result.catch(() => undefined);
    return result;
  }

  /**
   * Publishes one message and resolves with its reference once the network has confirmed every
   * chunk of it. With `deadlineMs`, throws LogSlowError if that takes longer; the message is not
   * withdrawn (it cannot be) and `error.late` tells when it lands.
   */
  async publish(msg: LogMessage, opts: { deadlineMs?: number } = {}): Promise<LogRef> {
    const submitter = this.submitter;
    if (!submitter) throw new Error('this log is read-only: it was opened without a signer');
    const checked = LogMessageSchema.safeParse(msg);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      throw new LogMessageError(`refusing to publish: ${issue ? `${issue.path.join('.') || 'message'}: ${issue.message}` : 'not a log message'}`);
    }
    const payload = new TextEncoder().encode(encodeJson(checked.data));
    if (payload.length > MAX_MESSAGE_BYTES) {
      throw new LogMessageError(`refusing to publish: ${payload.length} bytes is over the ${MAX_MESSAGE_BYTES}-byte limit`);
    }
    const { deadlineMs } = opts;
    if (deadlineMs !== undefined && !(Number.isFinite(deadlineMs) && deadlineMs > 0)) {
      throw new RangeError('deadlineMs must be a positive number of milliseconds');
    }
    const topicId = this.topics[TOPIC_OF[checked.data.type]];

    const whole = this.enqueue(() => submitter.submit(topicId, payload)).then(async (result) =>
      this.refFor(topicId, result.sequenceNumber, await this.consensusTimeOf(topicId, result)),
    );
    if (deadlineMs === undefined) return whole;

    // The deadline covers everything the caller waits for: the queue, the submit, the network's
    // confirmation and the lookup of the consensus time. A caller with money to move must get an
    // answer by the deadline, so a lookup that hangs after the message was confirmed is reported
    // as slow too; `late` then resolves with the reference of a message that is already public.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = Symbol('slow');
    const timeout = new Promise<typeof slow>((resolve) => {
      timer = setTimeout(() => resolve(slow), deadlineMs);
    });
    const settled = whole.then(
      (ref) => ({ ok: true as const, ref }),
      (error: unknown) => ({ ok: false as const, error: error instanceof Error ? error : new Error(String(error)) }),
    );
    const first = await Promise.race([settled, timeout]);
    clearTimeout(timer);
    if (first === slow) throw new LogSlowError(checked.data.type, deadlineMs, settled);
    if (!first.ok) throw first.error;
    return first.ref;
  }

  /** The consensus time from the network's record; if that query fails, from the mirror node a few seconds later. */
  private async consensusTimeOf(topicId: string, result: SubmitResult): Promise<string> {
    try {
      return await result.consensusAt();
    } catch {
      for (let attempt = 0; attempt < 20; attempt++) {
        const row = await this.mirror.row(topicId, result.sequenceNumber).catch(() => null);
        if (row) return row.consensus_timestamp;
        await sleep(1000);
      }
      throw new Error(`message ${result.sequenceNumber} on ${topicId} was confirmed, but its consensus time could not be read`);
    }
  }

  /** Every well-formed message on a topic after `sinceSequence` (so pass the last sequence number already seen). */
  async read(topic: TopicName, sinceSequence = 0): Promise<ReadEntry[]> {
    return (await this.readAll(topic, sinceSequence)).entries;
  }

  /** Like read(), and also lists what was left out and why. */
  async readAll(topic: TopicName, sinceSequence = 0): Promise<{ entries: ReadEntry[]; skipped: SkippedEntry[] }> {
    if (!Number.isSafeInteger(sinceSequence) || sinceSequence < 0) throw new RangeError('sinceSequence must be 0 or more');
    const topicId = this.topics[topic];
    const rows = await this.mirror.topicRows(topicId, sinceSequence + 1);
    let { messages, partial } = assemble(rows);
    if (partial.length > 0 && sinceSequence > 0) {
      // A chunked message may have started at or before `sinceSequence`. Look back for its head.
      const earlier = await this.mirror.rowsBefore(topicId, sinceSequence + 1, this.lookbackRows);
      ({ messages, partial } = assemble([...earlier, ...rows]));
      const reachedStart = earlier.length === 0 || earlier[0]!.sequence_number === 1;
      if (!reachedStart && partial.some((row) => row.sequence_number > sinceSequence)) {
        // Still incomplete, and the head may lie further back than the look-back reaches. Read the
        // whole topic once: a reader that keeps a cursor must not lose a challenge or a cut because
        // other messages landed between its chunks.
        ({ messages, partial } = assemble(await this.mirror.topicRows(topicId, 1)));
      }
      messages = messages.filter((m) => m.sequenceNumber > sinceSequence);
      partial = partial.filter((row) => row.sequence_number > sinceSequence);
    }

    const entries: ReadEntry[] = [];
    const skipped: SkippedEntry[] = [];
    for (const message of messages) {
      const ref = this.refFor(topicId, message.sequenceNumber, message.consensusTimestamp);
      const parsed = parseMessage(message);
      if (parsed.ok) entries.push({ msg: parsed.msg, ref, payer: message.payer });
      else skipped.push({ ref, payer: message.payer, why: parsed.why });
    }
    for (const row of partial) {
      skipped.push({
        ref: this.refFor(topicId, row.sequence_number, row.consensus_timestamp),
        payer: row.payer_account_id,
        why: 'a chunk of a message that is incomplete, whose chunks were not all paid for by one account, or whose chunk fields cannot be read',
      });
    }
    skipped.sort((a, b) => a.ref.sequenceNumber - b.ref.sequenceNumber);
    return { entries, skipped };
  }

  /** The time up to which read() is complete, as an ISO string. See Mirror.horizon(). */
  async horizon(): Promise<string> {
    return consensusToIso(await this.mirror.horizon());
  }

  /** Waits until the mirror node shows a message that publish() returned, so a read after a write sees it. */
  async waitUntilReadable(ref: LogRef, timeoutMs = 30_000): Promise<void> {
    const started = Date.now();
    for (;;) {
      const row = await this.mirror.row(ref.topicId, ref.sequenceNumber).catch(() => null);
      if (row) return;
      if (Date.now() - started > timeoutMs) throw new Error(`message ${ref.sequenceNumber} on ${ref.topicId} is not readable after ${timeoutMs} ms`);
      await sleep(500);
    }
  }
}

function parseMessage(message: AssembledMessage): { ok: true; msg: LogMessage } | { ok: false; why: string } {
  let textValue: string;
  try {
    textValue = new TextDecoder('utf-8', { fatal: true }).decode(message.bytes);
  } catch {
    return { ok: false, why: 'not UTF-8 text' };
  }
  let value: unknown;
  try {
    value = decodeJson(textValue);
  } catch {
    return { ok: false, why: 'not JSON' };
  }
  const parsed = LogMessageSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, why: `not a log message: ${issue ? `${issue.path.join('.') || 'message'}: ${issue.message}` : 'unknown shape'}` };
  }
  return { ok: true, msg: parsed.data };
}

/**
 * A Submitter on the Hedera SDK. Signing is allowed on testnet only unless `allowMainnet` is set:
 * that switch belongs to whoever starts the agent for real, not to a script.
 */
export function sdkSubmitter(signer: Pick<Signer, 'network' | 'accountId' | 'native'>, opts: { allowMainnet?: boolean } = {}): Submitter {
  if (signer.network !== 'testnet' && opts.allowMainnet !== true) {
    throw new Error('this signer is for mainnet; publishing there has to be switched on explicitly');
  }
  const client = signer.native;
  return {
    accountId: signer.accountId,
    async submit(topicId, payload) {
      const tx = new TopicMessageSubmitTransaction().setTopicId(topicId).setMessage(payload).setMaxChunks(MAX_CHUNKS);
      // executeAll, not execute: execute() returns only the first chunk's response, and a long
      // message is confirmed only when every chunk is.
      const responses = await tx.executeAll(client);
      let last = responses[0];
      let lastSequence = -1;
      for (const response of responses) {
        const receipt = await response.getReceipt(client);
        if (receipt.status !== Status.Success) throw new Error(`topic message failed: ${receipt.status.toString()}`);
        const sequence = receipt.topicSequenceNumber?.toNumber();
        if (sequence === undefined || !Number.isSafeInteger(sequence)) throw new Error('the receipt carries no sequence number');
        if (sequence > lastSequence) {
          lastSequence = sequence;
          last = response;
        }
      }
      if (!last) throw new Error('nothing was submitted');
      const lastResponse = last;
      return {
        sequenceNumber: lastSequence,
        txIds: responses.map((r) => r.transactionId.toString()),
        async consensusAt() {
          const record = await lastResponse.getRecord(client);
          const at = record.consensusTimestamp;
          return `${at.seconds.toString()}.${at.nanos.toString().padStart(9, '0')}`;
        },
      };
    },
  };
}
