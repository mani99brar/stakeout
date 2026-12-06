// Turning mirror-node rows back into the agent's messages, by the same rules its own reader uses:
// - a message longer than 1024 bytes arrives as several rows, one per chunk; the chunks are joined as bytes
//   (a character may straddle two chunks) and only when every chunk is present and all were paid for by the
//   account named in the first chunk's transaction id;
// - the text must be UTF-8 and JSON; an amount written as {"$bigint": "123"} is read back as a BigInt.
// Anything else is set aside with the reason, and counted on the page; it never stops a read.

const MAX_CHUNKS_PER_MESSAGE = 64;
const BIGINT_TEXT = /^-?\d{1,78}$/;
const ACCOUNT = /^\d+\.\d+\.\d+$/;
const TIMESTAMP = /^\d{1,12}\.\d{9}$/;

export function base64Bytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function decodeJson(text) {
  return JSON.parse(text, (_key, value) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const keys = Object.keys(value);
      const tagged = value.$bigint;
      if (keys.length === 1 && keys[0] === '$bigint' && typeof tagged === 'string' && BIGINT_TEXT.test(tagged)) return BigInt(tagged);
    }
    return value;
  });
}

/**
 * A mirror-node row as the page keeps it, or null when the row lacks what places it on the topic.
 * `chunkUnreadable` marks a row whose chunk fields cannot be read: it is set aside on its own.
 */
export function parseRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const { consensus_timestamp: ts, sequence_number: seq, payer_account_id: payer, topic_id: topic, message } = raw;
  if (typeof ts !== 'string' || !TIMESTAMP.test(ts)) return null;
  if (!Number.isSafeInteger(seq) || seq < 1) return null;
  if (typeof payer !== 'string' || !ACCOUNT.test(payer)) return null;
  if (typeof topic !== 'string' || typeof message !== 'string') return null;
  const row = { ts, seq, payer, topic, message };
  const ci = raw.chunk_info;
  if (ci === undefined || ci === null) return row;
  const first = ci && ci.initial_transaction_id;
  const okInt = (n) => Number.isInteger(n) && n >= 1;
  if (!okInt(ci.number) || !okInt(ci.total) || !first || typeof first !== 'object' || typeof first.account_id !== 'string' || typeof first.transaction_valid_start !== 'string') {
    return { ...row, chunkUnreadable: true };
  }
  if (first.nonce !== undefined && first.nonce !== null && typeof first.nonce !== 'number') return { ...row, chunkUnreadable: true };
  if (first.scheduled !== undefined && first.scheduled !== null && typeof first.scheduled !== 'boolean') return { ...row, chunkUnreadable: true };
  return { ...row, chunk: { number: ci.number, total: ci.total, account: first.account_id, start: first.transaction_valid_start, nonce: first.nonce ?? 0, scheduled: first.scheduled === true } };
}

function concat(parts) {
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Whole messages from rows (any order), oldest first, and the rows that do not make a whole message yet. */
export function assemble(rows) {
  const messages = [];
  const partial = [];
  const groups = new Map();
  const seen = new Set();
  const sorted = [...rows].sort((a, b) => a.seq - b.seq);
  for (const row of sorted) {
    if (seen.has(row.seq)) continue;
    seen.add(row.seq);
    if (row.chunkUnreadable) {
      partial.push(row);
      continue;
    }
    const c = row.chunk;
    if (!c || (c.total === 1 && c.number === 1)) {
      messages.push({ bytes: base64Bytes(row.message), seq: row.seq, ts: row.ts, payer: row.payer, chunks: 1, firstSeq: row.seq });
      continue;
    }
    if (c.total > MAX_CHUNKS_PER_MESSAGE || c.number > c.total || c.account !== row.payer) {
      partial.push(row);
      continue;
    }
    const key = `${c.account}@${c.start}/${c.nonce}/${c.scheduled}/${c.total}`;
    if (groups.has(key)) groups.get(key).push(row);
    else groups.set(key, [row]);
  }
  for (const group of groups.values()) {
    const total = group[0].chunk.total;
    const byNumber = new Map();
    for (const row of group) if (!byNumber.has(row.chunk.number)) byNumber.set(row.chunk.number, row);
    if (byNumber.size !== total) {
      for (const row of group) partial.push(row);
      continue;
    }
    const parts = [];
    let last = group[0];
    let first = group[0].seq;
    for (let n = 1; n <= total; n++) {
      const row = byNumber.get(n);
      parts.push(base64Bytes(row.message));
      if (row.seq > last.seq) last = row;
      if (row.seq < first) first = row.seq;
    }
    messages.push({ bytes: concat(parts), seq: last.seq, ts: last.ts, payer: last.payer, chunks: total, firstSeq: first });
  }
  messages.sort((a, b) => a.seq - b.seq);
  partial.sort((a, b) => a.seq - b.seq);
  return { messages, partial };
}

/** Bytes to a decoded value, or the reason it cannot be read. */
export function decodeBytes(bytes) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, why: 'not UTF-8 text' };
  }
  try {
    return { ok: true, value: decodeJson(text) };
  } catch {
    return { ok: false, why: 'not JSON' };
  }
}
