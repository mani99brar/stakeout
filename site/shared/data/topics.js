// The agent's three public topics, read from the mirror node and turned back into its messages, by the same rules its
// own reader uses (codec.js, schema.js). Rows never change once written, so a store keeps them and each refresh asks
// only for what is new: the newest page first, then older pages a few at a time until the topic is read whole.
import { assemble, decodeBytes, parseRow } from './codec.js';
import { MirrorError, nextLink } from './mirror.js';
import { checkMessage, TOPIC_OF } from './schema.js';
import { consensusToIso, msOf } from './time.js';

const PAGE = 100;
const MAX_NEW_PAGES = 10; // a refresh reads at most this many pages of new messages; the rest wait for the next one
const FRESH_CHUNK_MS = 3 * 60 * 1000; // the newest pieces of a long message may still be on their way

function rowsOf(body, topicId, path) {
  const list = body && body.messages;
  if (!Array.isArray(list)) throw new MirrorError(`the mirror node answered without a list of messages for topic ${topicId}`);
  return list.map((raw) => {
    const row = parseRow(raw);
    if (!row) throw new MirrorError(`the mirror node returned a message of topic ${topicId} that cannot be read`);
    if (row.topic !== topicId) throw new MirrorError(`the mirror node returned a message of another topic when asked for topic ${topicId}`);
    return row;
  });
}

export class TopicStore {
  constructor(mirror, topicId) {
    this.mirror = mirror;
    this.topicId = topicId;
    this.rows = new Map();
    this.maxSeq = 0;
    this.minSeq = 0;
    this.olderLink = null;
    this.loaded = false;
    this.newerNext = null; // a read of new messages that stopped at the page guard goes on from here
    this.error = null;
  }

  /** True when every message from the first to the newest read is held. */
  get complete() {
    return this.loaded && this.newerNext === null && (this.rows.size === 0 || this.minSeq === 1);
  }

  merge(rows) {
    for (const row of rows) {
      this.rows.set(row.seq, row);
      if (row.seq > this.maxSeq) this.maxSeq = row.seq;
      if (this.minSeq === 0 || row.seq < this.minSeq) this.minSeq = row.seq;
    }
  }

  /** First call: the newest page. Later calls: every message after the newest held, in order. */
  async refresh() {
    const base = `/api/v1/topics/${this.topicId}/messages?limit=${PAGE}`;
    if (!this.loaded) {
      const path = `${base}&order=desc`;
      const body = await this.mirror.get(path);
      const rows = rowsOf(body, this.topicId, path);
      rows.forEach((row, i) => {
        if (i > 0 && row.seq !== rows[i - 1].seq - 1) throw new MirrorError(`topic ${this.topicId}: the newest page has a gap`);
      });
      this.merge(rows);
      this.olderLink = rows.length > 0 && rows[rows.length - 1].seq > 1 ? nextLink(body) : null;
      this.loaded = true;
      return rows.length;
    }
    let path = this.newerNext ?? `${base}&order=asc&sequencenumber=gt:${this.maxSeq}`;
    let pages = 0;
    let added = 0;
    while (path && pages < MAX_NEW_PAGES) {
      const body = await this.mirror.get(path);
      const rows = rowsOf(body, this.topicId, path);
      rows.forEach((row, i) => {
        if (row.seq !== this.maxSeq + 1 + i) throw new MirrorError(`topic ${this.topicId}: expected message ${this.maxSeq + 1 + i}, got ${row.seq}; the read was incomplete`);
      });
      this.merge(rows);
      added += rows.length;
      path = nextLink(body);
      pages += 1;
    }
    this.newerNext = path;
    return added;
  }

  /** One older page, joined to what is held. False when there is none left. */
  async older() {
    if (!this.olderLink) return false;
    const path = this.olderLink;
    const body = await this.mirror.get(path);
    const rows = rowsOf(body, this.topicId, path);
    rows.forEach((row, i) => {
      const expected = (i === 0 ? this.minSeq : rows[i - 1].seq) - 1;
      if (row.seq !== expected) throw new MirrorError(`topic ${this.topicId}: an older page does not join the newer one`);
    });
    this.merge(rows);
    this.olderLink = rows.length > 0 && this.minSeq > 1 ? nextLink(body) : null;
    return true;
  }
}

/** A link to one message on a topic: HashScan opens a message by its consensus time. */
export function messageRef(topicId, seq, ts, hashscan) {
  return { topicId, sequenceNumber: seq, consensusAt: consensusToIso(ts), ts, url: `${hashscan}/transaction/${ts}` };
}

/**
 * The messages of one topic that can be used, and those that cannot, with the reason. Calls and books must be paid
 * by the agent's own account; governance messages are passed on with their payer, and the governance rules decide.
 */
export function entriesOf(store, topicName, { agent, hashscan, nowMs }) {
  const { messages, partial } = assemble([...store.rows.values()]);
  const entries = [];
  const skipped = [];
  let pending = 0;
  for (const m of messages) {
    const ref = messageRef(store.topicId, m.seq, m.ts, hashscan);
    if (m.firstSeq !== m.seq) {
      const first = store.rows.get(m.firstSeq);
      if (first) ref.firstUrl = `${hashscan}/transaction/${first.ts}`;
      ref.firstSequenceNumber = m.firstSeq;
    }
    const decoded = decodeBytes(m.bytes);
    if (!decoded.ok) {
      skipped.push({ ref, payer: m.payer, why: decoded.why });
      continue;
    }
    const check = checkMessage(decoded.value);
    if (!check.ok) skipped.push({ ref, payer: m.payer, why: check.why });
    else if (topicName !== 'governance' && TOPIC_OF[check.msg.type] !== topicName) skipped.push({ ref, payer: m.payer, why: `a ${check.msg.type} message does not belong on the ${topicName} topic` });
    else if (topicName !== 'governance' && m.payer !== agent) skipped.push({ ref, payer: m.payer, why: `paid for by ${m.payer}, not by the agent's account` });
    else entries.push({ msg: check.msg, ref, payer: m.payer, chunks: m.chunks });
  }
  for (const row of partial) {
    const fresh = nowMs - msOf(row.ts) < FRESH_CHUNK_MS;
    if (!store.complete || fresh) pending += 1;
    else skipped.push({ ref: messageRef(store.topicId, row.seq, row.ts, hashscan), payer: row.payer, why: 'a piece of a long message whose other pieces are missing or were paid for by another account' });
  }
  return { entries, skipped, pending };
}
