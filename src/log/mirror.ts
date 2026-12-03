// Reading a topic back from a Hedera mirror node (its public REST API; reads are free).
//
// Three facts about the mirror node shape this file:
// - A `sequencenumber` filter below 1 is answered with HTTP 400, so paging starts at `gte:1` or
//   with no filter at all, never at `gt:0`.
// - `limit` is capped at 100 and the rest comes through `links.next`.
// - A message longer than 1024 bytes arrives as several rows, one per chunk, each carrying
//   `chunk_info` with the id of the first chunk's transaction. Rows of different messages can
//   interleave on a topic anyone may write to.
import { z } from 'zod';

const PAGE_LIMIT = 100;
const MAX_CHUNKS_PER_MESSAGE = 64; // the SDK's default cap is 20; anything far beyond is not ours

// What the mirror node itself writes on every row. A row without these cannot be placed on the
// topic at all, so a read that meets one fails as a whole instead of going on without it.
const EnvelopeSchema = z.object({
  consensus_timestamp: z.string().regex(/^\d{1,12}\.\d{9}$/),
  sequence_number: z.number().int().min(1),
  payer_account_id: z.string().regex(/^\d+\.\d+\.\d+$/),
  topic_id: z.string(),
  message: z.string(), // base64
});

// What the sender wrote about chunks. A row whose chunk fields cannot be read is kept and marked,
// so it is set aside as one row and never stops a read.
const ChunkInfoSchema = z.object({
  number: z.number().int().min(1),
  total: z.number().int().min(1),
  initial_transaction_id: z.object({
    account_id: z.string(),
    transaction_valid_start: z.string(),
    nonce: z.number().optional().nullable(),
    scheduled: z.boolean().optional().nullable(),
  }),
});

export type MirrorRow = z.infer<typeof EnvelopeSchema> & {
  chunk_info?: z.infer<typeof ChunkInfoSchema> | null;
  chunk_unreadable?: true;
};

function parseRow(raw: unknown): MirrorRow | null {
  const envelope = EnvelopeSchema.safeParse(raw);
  if (!envelope.success) return null;
  const rawChunk = (raw as { chunk_info?: unknown }).chunk_info;
  if (rawChunk === undefined || rawChunk === null) return envelope.data;
  const chunk = ChunkInfoSchema.safeParse(rawChunk);
  return chunk.success ? { ...envelope.data, chunk_info: chunk.data } : { ...envelope.data, chunk_unreadable: true };
}

/** One whole message, put back together from its chunk rows. */
export interface AssembledMessage {
  bytes: Uint8Array;
  sequenceNumber: number; // of the row that completed the message
  consensusTimestamp: string; // of that same row: the moment the whole message was public
  payer: string; // the account that paid for every chunk
  chunks: number;
}

export interface FetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}
export type FetchLike = (url: string) => Promise<FetchResponse>;

export class MirrorError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'MirrorError';
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class Mirror {
  private readonly base: string;
  private readonly fetchImpl: FetchLike;
  private readonly retries: number;
  private readonly retryDelayMs: number;
  private readonly maxPages: number;

  constructor(base: string, opts: { fetch?: FetchLike; retries?: number; retryDelayMs?: number; maxPages?: number } = {}) {
    this.base = base.replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? ((url) => fetch(url));
    this.retries = opts.retries ?? 3;
    this.retryDelayMs = opts.retryDelayMs ?? 500;
    this.maxPages = opts.maxPages ?? 10_000;
  }

  /** GET one path. Retries a busy or failing server; a 4xx is our own mistake and is thrown at once. */
  async get(path: string): Promise<unknown> {
    if (!path.startsWith('/api/v1/')) throw new MirrorError(`refusing to fetch outside the mirror API: ${path}`);
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (attempt > 0) await sleep(this.retryDelayMs * attempt);
      let res: FetchResponse;
      try {
        res = await this.fetchImpl(this.base + path);
      } catch (err) {
        lastError = err;
        continue;
      }
      if (res.ok) {
        try {
          return await res.json();
        } catch (err) {
          lastError = err; // a gateway page instead of JSON
          continue;
        }
      }
      if (res.status === 429 || res.status >= 500) {
        lastError = new MirrorError(`mirror node answered ${res.status} for ${path}`, res.status);
        continue;
      }
      throw new MirrorError(`mirror node answered ${res.status} for ${path}`, res.status);
    }
    throw lastError instanceof Error ? lastError : new MirrorError(`mirror node unreachable for ${path}`);
  }

  /**
   * The rows of one answer. An answer with no list of messages, a row that cannot be read or a row
   * of another topic fails the read: a caller deciding that nobody objected must never be handed a
   * list with a hole in it.
   */
  private rowsOf(body: unknown, topicId: string, path: string): MirrorRow[] {
    const list = (body as { messages?: unknown } | null)?.messages;
    if (!Array.isArray(list)) throw new MirrorError(`mirror node answered without a list of messages for ${path}`);
    return list.map((raw) => {
      const row = parseRow(raw);
      if (!row) throw new MirrorError(`mirror node returned a row that cannot be read for ${path}`);
      if (row.topic_id !== topicId) throw new MirrorError(`mirror node returned a row of topic ${row.topic_id} for ${path}`);
      return row;
    });
  }

  private async pages(topicId: string, firstPath: string): Promise<MirrorRow[]> {
    const rows: MirrorRow[] = [];
    let path: string | null = firstPath;
    for (let page = 0; path !== null; page++) {
      if (page >= this.maxPages) throw new MirrorError(`more than ${this.maxPages} pages for ${firstPath}`);
      const body = (await this.get(path)) as { links?: { next?: unknown } } | null;
      for (const row of this.rowsOf(body, topicId, path)) rows.push(row);
      const next: unknown = body?.links?.next;
      path = typeof next === 'string' && next.length > 0 ? next : null;
    }
    return rows;
  }

  /** Every row of a topic from `fromSequence` (1 or more) onwards, oldest first, with no row missing in between. */
  async topicRows(topicId: string, fromSequence = 1): Promise<MirrorRow[]> {
    if (!Number.isSafeInteger(fromSequence) || fromSequence < 1) {
      throw new MirrorError(`sequence numbers start at 1, got ${fromSequence}`);
    }
    // No filter on a read from the start: the mirror node refuses any value below 1.
    const filter = fromSequence > 1 ? `&sequencenumber=gte:${fromSequence}` : '';
    const rows = await this.pages(topicId, `/api/v1/topics/${topicId}/messages?limit=${PAGE_LIMIT}&order=asc${filter}`);
    // A topic numbers its messages 1, 2, 3 with no gaps, so a gap here is a row the mirror node left out.
    rows.forEach((row, index) => {
      if (row.sequence_number !== fromSequence + index) {
        throw new MirrorError(`topic ${topicId}: expected message ${fromSequence + index}, got ${row.sequence_number}; the read is incomplete`);
      }
    });
    return rows;
  }

  /** Up to `limit` rows just before `beforeSequence`, oldest first. Used to find the start of a chunked message. */
  async rowsBefore(topicId: string, beforeSequence: number, limit = PAGE_LIMIT): Promise<MirrorRow[]> {
    if (!Number.isSafeInteger(beforeSequence) || beforeSequence <= 1) return [];
    const path = `/api/v1/topics/${topicId}/messages?limit=${Math.min(limit, PAGE_LIMIT)}&order=desc&sequencenumber=lt:${beforeSequence}`;
    return this.rowsOf(await this.get(path), topicId, path).reverse();
  }

  /** One row by sequence number, or null while the mirror node has not ingested it yet. */
  async row(topicId: string, sequenceNumber: number): Promise<MirrorRow | null> {
    try {
      return parseRow(await this.get(`/api/v1/topics/${topicId}/messages/${sequenceNumber}`));
    } catch (err) {
      if (err instanceof MirrorError && err.status === 404) return null;
      throw err;
    }
  }

  /**
   * The consensus time up to which the mirror node has ingested the network ("seconds.nanos").
   * A message with an earlier consensus time is already readable; this is the honest "now" for
   * deciding that a challenge period ended with no challenge.
   */
  async horizon(): Promise<string> {
    const body = (await this.get('/api/v1/blocks?limit=1&order=desc')) as { blocks?: { timestamp?: { to?: unknown } }[] } | null;
    const to = body?.blocks?.[0]?.timestamp?.to;
    if (typeof to !== 'string' || !/^\d{1,12}\.\d{9}$/.test(to)) throw new MirrorError('mirror node returned no latest block');
    return to;
  }
}

/**
 * Puts chunk rows back together. A message is returned only when every chunk from 1 to `total`
 * is present and every chunk was paid for by the same account, the one named in the id of the
 * first chunk's transaction. Rows that do not add up to a whole message are returned as `partial`
 * so the caller can look further back; a stranger's stray chunk never completes anyone's message.
 */
export function assemble(rows: readonly MirrorRow[]): { messages: AssembledMessage[]; partial: MirrorRow[] } {
  const messages: AssembledMessage[] = [];
  const partial: MirrorRow[] = [];
  const groups = new Map<string, MirrorRow[]>();
  const seen = new Set<number>();

  for (const row of rows) {
    if (seen.has(row.sequence_number)) continue;
    seen.add(row.sequence_number);
    if (row.chunk_unreadable) {
      partial.push(row);
      continue;
    }
    const info = row.chunk_info;
    if (!info || (info.total === 1 && info.number === 1)) {
      messages.push({
        bytes: Buffer.from(row.message, 'base64'),
        sequenceNumber: row.sequence_number,
        consensusTimestamp: row.consensus_timestamp,
        payer: row.payer_account_id,
        chunks: 1,
      });
      continue;
    }
    const first = info.initial_transaction_id;
    if (info.total > MAX_CHUNKS_PER_MESSAGE || info.number > info.total || first.account_id !== row.payer_account_id) {
      partial.push(row);
      continue;
    }
    const key = `${first.account_id}@${first.transaction_valid_start}/${first.nonce ?? 0}/${first.scheduled === true}/${info.total}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }

  for (const group of groups.values()) {
    const total = group[0]!.chunk_info!.total;
    const byNumber = new Map<number, MirrorRow>();
    for (const row of group) if (!byNumber.has(row.chunk_info!.number)) byNumber.set(row.chunk_info!.number, row);
    if (byNumber.size !== total) {
      for (const row of group) partial.push(row); // one by one: a group has no size limit
      continue;
    }
    const parts: Buffer[] = [];
    let last = group[0]!;
    for (let n = 1; n <= total; n++) {
      const row = byNumber.get(n)!;
      parts.push(Buffer.from(row.message, 'base64')); // bytes first: a character may straddle two chunks
      if (row.sequence_number > last.sequence_number) last = row;
    }
    messages.push({
      bytes: Buffer.concat(parts),
      sequenceNumber: last.sequence_number,
      consensusTimestamp: last.consensus_timestamp,
      payer: last.payer_account_id,
      chunks: total,
    });
  }

  messages.sort((a, b) => a.sequenceNumber - b.sequenceNumber);
  return { messages, partial };
}
