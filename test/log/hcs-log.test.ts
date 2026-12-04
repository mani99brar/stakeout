import { describe, expect, it } from 'vitest';
import type { LogMessage } from '../../src/types.js';
import { encodeJson } from '../../src/log/codec.js';
import { HcsLog, LogMessageError, LogSlowError, MAX_MESSAGE_BYTES, sdkSubmitter, type TopicIds } from '../../src/log/hcs-log.js';
import { Mirror, MirrorError, assemble } from '../../src/log/mirror.js';
import { firstLeash, sampleCall, sampleMessages, sampleProposal } from '../../src/log/samples.js';
import { TOPIC_OF } from '../../src/log/schema.js';
import { consensusToIso } from '../../src/log/time.js';
import { FakeHedera } from './fake-hedera.js';
import { AGENT, OWNER, STRANGER } from './helpers.js';

const TOPICS: TopicIds = { calls: '0.0.501', books: '0.0.502', approvals: '0.0.503' };
const AT = '2026-12-04T00:00:00.000Z';
const LATER = '2026-12-04T04:00:00.000Z';
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

function setup(opts: { delayMs?: number | (() => number); recordFails?: boolean; payer?: string } = {}) {
  const hedera = new FakeHedera();
  hedera.createTopic(TOPICS.calls, AGENT);
  hedera.createTopic(TOPICS.books, AGENT);
  hedera.createTopic(TOPICS.approvals); // open to anyone
  const mirror = new Mirror('https://mirror.test', { fetch: hedera.fetch, retryDelayMs: 1 });
  const payer = opts.payer ?? AGENT;
  const log = new HcsLog({ network: 'testnet', topics: TOPICS, mirror, submitter: hedera.submitter(payer, opts) });
  return { hedera, mirror, log };
}

/** One message of each of the 17 types. */
function everyType(): LogMessage[] {
  return [
    ...sampleMessages(AT, LATER),
    { v: 1, type: 'books', hash: 'abc', totals: { revenueUsd: 1, costUsd: 0.5, operatingProfitUsd: 0.5 }, capital: { startUsd: 500, nowUsd: 501, holdUsd: 499, ghostUsd: 500, twinUsd: 500 }, at: AT },
    { v: 1, type: 'policy', hash: 'sha256:policy', at: AT },
    { v: 1, type: 'leash', leash: firstLeash('testnet') },
    { v: 1, type: 'proposal', proposal: sampleProposal('leash', 'p1', AT, LATER, { ...firstLeash('testnet'), version: 2, maxTotalUsd: 2000 }) },
    { v: 1, type: 'challenge', proposalId: 'p1', reason: 'too much, too soon', evidence: [], at: AT },
    { v: 1, type: 'ruling', proposalId: 'p1', upheld: true, note: 'stands', at: AT },
    { v: 1, type: 'bypass', target: 'challenge-period', proposalId: 'p1', note: 'early', at: AT },
    { v: 1, type: 'approval', what: 'drill', note: 'rehearsal', at: AT },
  ];
}

describe('publish and read', () => {
  it('covers every message type, each on the topic it belongs to, and reads each back unchanged', async () => {
    const { hedera, log } = setup();
    const messages = everyType();
    expect(new Set(messages.map((m) => m.type)).size).toBe(Object.keys(TOPIC_OF).length);
    for (const msg of messages) {
      const ref = await log.publish(msg);
      expect(ref.topicId).toBe(TOPICS[TOPIC_OF[msg.type]]);
    }
    expect(hedera.topics.get(TOPICS.calls)!.rows).toHaveLength(10);
    expect(hedera.topics.get(TOPICS.books)!.rows).toHaveLength(1);
    expect(hedera.topics.get(TOPICS.approvals)!.rows).toHaveLength(7);
    const back = [...(await log.read('calls')), ...(await log.read('books')), ...(await log.read('approvals'))];
    expect(back.map((e) => e.msg)).toEqual([
      ...messages.filter((m) => TOPIC_OF[m.type] === 'calls'),
      ...messages.filter((m) => TOPIC_OF[m.type] === 'books'),
      ...messages.filter((m) => TOPIC_OF[m.type] === 'approvals'),
    ]);
    expect(back.every((e) => e.payer === AGENT)).toBe(true);
  });

  it('returns the same reference from publish() and from read()', async () => {
    const { log } = setup();
    const ref = await log.publish({ v: 1, type: 'call', call: sampleCall(AT) });
    const [entry] = await log.read('calls');
    expect(entry!.ref).toEqual(ref);
    expect(ref.sequenceNumber).toBe(1);
    expect(ref.url).toMatch(/^https:\/\/hashscan\.io\/testnet\/transaction\/\d+\.\d{9}$/);
    expect(ref.consensusAt).toMatch(/^2026-12-04T00:00:00\.\d{9}Z$/);
  });

  it('takes the sender from the paying account, whatever the body says', async () => {
    const { hedera, log } = setup();
    const forged = { v: 1, type: 'leash', leash: firstLeash('testnet') };
    hedera.submit(STRANGER, TOPICS.approvals, utf8(encodeJson(forged)));
    hedera.submit(OWNER, TOPICS.approvals, utf8(encodeJson(forged)));
    const entries = await log.read('approvals');
    expect(entries.map((e) => e.payer)).toEqual([STRANGER, OWNER]);
  });

  it('refuses a message that does not fit the shared shapes, before anything is sent', async () => {
    const { hedera, log } = setup();
    const bad = { v: 1, type: 'call', call: { ...sampleCall(AT), word: 'PANIC' } } as unknown as LogMessage;
    await expect(log.publish(bad)).rejects.toBeInstanceOf(LogMessageError);
    const nan = { v: 1, type: 'leash', leash: { ...firstLeash('testnet'), maxTotalUsd: NaN } } as LogMessage;
    await expect(log.publish(nan)).rejects.toBeInstanceOf(LogMessageError);
    const { promise: _promise, ...noPromise } = sampleProposal('leash', 'p1', AT, AT, firstLeash('testnet'));
    await expect(log.publish({ v: 1, type: 'proposal', proposal: noPromise })).rejects.toThrow(/needs a promise/);
    expect(hedera.topics.get(TOPICS.calls)!.rows).toHaveLength(0);
    expect(hedera.topics.get(TOPICS.approvals)!.rows).toHaveLength(0);
  });

  it('refuses a message too long for twenty chunks', async () => {
    const { log } = setup();
    const evidence = Array.from({ length: 50 }, () => ({ what: 'x'.repeat(600), url: 'https://example.org' }));
    const huge: LogMessage = { v: 1, type: 'incident', what: 'too long', at: AT, evidence };
    expect(utf8(encodeJson(huge)).length).toBeGreaterThan(MAX_MESSAGE_BYTES);
    await expect(log.publish(huge)).rejects.toThrow(/over the 20480-byte limit/);
  });

  it('a log opened without a signer can read and cannot publish', async () => {
    const { hedera, mirror } = setup();
    hedera.submit(AGENT, TOPICS.calls, utf8(encodeJson({ v: 1, type: 'call', call: sampleCall(AT) })));
    const reader = new HcsLog({ network: 'testnet', topics: TOPICS, mirror });
    expect(await reader.read('calls')).toHaveLength(1);
    await expect(reader.publish({ v: 1, type: 'call', call: sampleCall(AT) })).rejects.toThrow(/read-only/);
  });

  it('cannot write to calls or books as anyone but the agent; governance is open', async () => {
    const { log } = setup({ payer: STRANGER });
    await expect(log.publish({ v: 1, type: 'call', call: sampleCall(AT) })).rejects.toThrow(/INVALID_SIGNATURE/);
    await expect(log.publish(everyType().find((m) => m.type === 'books')!)).rejects.toThrow(/INVALID_SIGNATURE/);
    const ref = await log.publish({ v: 1, type: 'challenge', proposalId: 'p1', reason: 'anyone may object', evidence: [], at: AT });
    expect(ref.topicId).toBe(TOPICS.approvals);
  });

  it('keeps publishing after one message fails', async () => {
    const { hedera, log } = setup();
    hedera.topics.get(TOPICS.calls)!.submitKeyHolder = OWNER; // the agent is locked out for a moment
    await expect(log.publish({ v: 1, type: 'call', call: sampleCall(AT) })).rejects.toThrow(/INVALID_SIGNATURE/);
    hedera.topics.get(TOPICS.calls)!.submitKeyHolder = AGENT;
    await expect(log.publish({ v: 1, type: 'call', call: sampleCall(AT) })).resolves.toMatchObject({ sequenceNumber: 1 });
  });

  it('puts messages on the topic in the order publish() was called, even when the first is slower', async () => {
    const delays = [40, 0, 0];
    const { log } = setup({ delayMs: () => delays.shift() ?? 0 });
    const refs = await Promise.all([1, 2, 3].map((seq) => log.publish({ v: 1, type: 'call', call: sampleCall(AT, { seq }) })));
    expect(refs.map((r) => r.sequenceNumber)).toEqual([1, 2, 3]);
    expect((await log.read('calls')).map((e) => (e.msg.type === 'call' ? e.msg.call.seq : 0))).toEqual([1, 2, 3]);
  });

  it('falls back to the mirror node for the consensus time when the record query fails', async () => {
    const { log } = setup({ recordFails: true });
    const ref = await log.publish({ v: 1, type: 'call', call: sampleCall(AT) });
    const [entry] = await log.read('calls');
    expect(ref).toEqual(entry!.ref);
  });
});

describe('the deadline', () => {
  it('throws LogSlowError when the network is slower than deadlineMs, and reports when the message lands', async () => {
    const { log } = setup({ delayMs: 60 });
    const msg: LogMessage = { v: 1, type: 'call', call: sampleCall(AT, { word: 'LEAVE', reason: 'Rehearsal: leave now.' }) };
    const error = await log.publish(msg, { deadlineMs: 10 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LogSlowError);
    const slow = error as LogSlowError;
    expect(slow.deadlineMs).toBe(10);
    expect(slow.messageType).toBe('call');
    expect(await log.read('calls')).toEqual([]); // not there yet: the caller acts first and reports it
    const late = await slow.late;
    expect(late.ok).toBe(true);
    const [entry] = await log.read('calls');
    expect(late.ok && late.ref).toEqual(entry!.ref);
  });

  it('does not fire when the network is quick', async () => {
    const { log } = setup({ delayMs: 1 });
    await expect(log.publish({ v: 1, type: 'call', call: sampleCall(AT) }, { deadlineMs: 500 })).resolves.toMatchObject({ sequenceNumber: 1 });
  });

  it('reports a late failure through `late` without an unhandled rejection', async () => {
    const { hedera, log } = setup({ delayMs: 30 });
    hedera.topics.get(TOPICS.calls)!.submitKeyHolder = OWNER;
    const error = (await log.publish({ v: 1, type: 'call', call: sampleCall(AT) }, { deadlineMs: 5 }).catch((e: unknown) => e)) as LogSlowError;
    expect(error).toBeInstanceOf(LogSlowError);
    const late = await error.late;
    expect(late.ok).toBe(false);
    expect(!late.ok && late.error.message).toMatch(/INVALID_SIGNATURE/);
  });

  it('passes a real failure through as itself, not as slowness', async () => {
    const { log } = setup({ payer: STRANGER });
    await expect(log.publish({ v: 1, type: 'call', call: sampleCall(AT) }, { deadlineMs: 500 })).rejects.toThrow(/INVALID_SIGNATURE/);
  });

  it('counts time spent queued behind an earlier message', async () => {
    const delays = [80, 0];
    const { log } = setup({ delayMs: () => delays.shift() ?? 0 });
    const first = log.publish({ v: 1, type: 'call', call: sampleCall(AT, { seq: 1 }) });
    const second = log.publish({ v: 1, type: 'call', call: sampleCall(AT, { seq: 2 }) }, { deadlineMs: 15 });
    const error = (await second.catch((e: unknown) => e)) as LogSlowError;
    expect(error).toBeInstanceOf(LogSlowError);
    await first;
    expect((await error.late).ok).toBe(true);
    expect(await log.read('calls')).toHaveLength(2);
  });

  it('covers the lookup of the reference too: a record query that hangs cannot hold the caller', async () => {
    const { hedera, mirror } = setup();
    const inner = hedera.submitter(AGENT);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const log = new HcsLog({
      network: 'testnet',
      topics: TOPICS,
      mirror,
      submitter: {
        accountId: AGENT,
        submit: async (topicId, payload) => {
          const result = await inner.submit(topicId, payload);
          return { ...result, consensusAt: () => held.then(() => result.consensusAt()) };
        },
      },
    });
    const outcome = await Promise.race([
      log.publish({ v: 1, type: 'call', call: sampleCall(AT, { word: 'LEAVE' }) }, { deadlineMs: 20 }).catch((e: unknown) => e),
      new Promise((resolve) => setTimeout(() => resolve('still waiting after 300 ms'), 300)),
    ]);
    expect(outcome).toBeInstanceOf(LogSlowError);
    const [entry] = await log.read('calls'); // the message itself was confirmed in time
    release();
    const late = await (outcome as LogSlowError).late;
    expect(late.ok && late.ref).toEqual(entry!.ref);
  });

  it('rejects a deadline that is not a positive number', async () => {
    const { log } = setup();
    await expect(log.publish({ v: 1, type: 'call', call: sampleCall(AT) }, { deadlineMs: 0 })).rejects.toBeInstanceOf(RangeError);
    await expect(log.publish({ v: 1, type: 'call', call: sampleCall(AT) }, { deadlineMs: NaN })).rejects.toBeInstanceOf(RangeError);
  });
});

describe('long messages', () => {
  const longCall = (seq: number, fill: string): LogMessage => ({ v: 1, type: 'call', call: sampleCall(AT, { seq, reason: fill.repeat(900) }) });

  it('are split into chunks and read back as one message, referenced by the last chunk', async () => {
    const { hedera, log } = setup();
    const msg = longCall(1, 'abc ');
    const ref = await log.publish(msg);
    const rows = hedera.topics.get(TOPICS.calls)!.rows;
    expect(rows.length).toBeGreaterThan(3);
    expect(ref.sequenceNumber).toBe(rows.length);
    expect(ref.consensusAt).toBe(consensusToIso(rows[rows.length - 1]!.consensus_timestamp));
    const entries = await log.read('calls');
    expect(entries).toHaveLength(1);
    expect(entries[0]!.msg).toEqual(msg);
    expect(entries[0]!.ref).toEqual(ref);
  });

  it('survive a multi-byte character cut in two by a chunk boundary', async () => {
    const { hedera, log } = setup();
    const msg: LogMessage = { v: 1, type: 'call', call: sampleCall(AT, { reason: '€'.repeat(1300) }) };
    await log.publish(msg);
    const cutMidCharacter = hedera.topics.get(TOPICS.calls)!.rows.some((row) => {
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(row.message, 'base64'));
        return false;
      } catch {
        return true;
      }
    });
    expect(cutMidCharacter).toBe(true);
    expect((await log.read('calls'))[0]!.msg).toEqual(msg);
  });

  it('are put back together when two senders’ chunks interleave', async () => {
    const { hedera, log } = setup();
    const a = utf8(encodeJson({ v: 1, type: 'challenge', proposalId: 'p1', reason: 'A'.repeat(1500), evidence: [], at: AT }));
    const b = utf8(encodeJson({ v: 1, type: 'challenge', proposalId: 'p1', reason: 'B'.repeat(1500), evidence: [], at: AT }));
    const firstA = { account_id: OWNER, transaction_valid_start: hedera.nextValidStart() };
    const firstB = { account_id: STRANGER, transaction_valid_start: hedera.nextValidStart() };
    hedera.submitRow(OWNER, TOPICS.approvals, a.slice(0, 1024), { number: 1, total: 2, first: firstA }); // seq 1
    hedera.submitRow(STRANGER, TOPICS.approvals, b.slice(0, 1024), { number: 1, total: 2, first: firstB }); // seq 2
    hedera.submitRow(STRANGER, TOPICS.approvals, b.slice(1024), { number: 2, total: 2, first: firstB }); // seq 3
    hedera.submitRow(OWNER, TOPICS.approvals, a.slice(1024), { number: 2, total: 2, first: firstA }); // seq 4
    const entries = await log.read('approvals');
    expect(entries.map((e) => [e.payer, e.ref.sequenceNumber])).toEqual([
      [STRANGER, 3],
      [OWNER, 4],
    ]);
    // Reading on from the stranger's message must still find the head of the owner's, which came earlier.
    const onwards = await log.read('approvals', 3);
    expect(onwards.map((e) => [e.payer, e.ref.sequenceNumber])).toEqual([[OWNER, 4]]);
  });

  it('arrive whole even when the chunks reach consensus out of order', async () => {
    const { hedera, log } = setup();
    const payload = utf8(encodeJson(longCall(1, 'xy ')));
    const total = Math.ceil(payload.length / 1024);
    const first = { account_id: AGENT, transaction_valid_start: hedera.nextValidStart() };
    for (const n of [...Array(total).keys()].map((i) => i + 1).reverse()) {
      hedera.submitRow(AGENT, TOPICS.calls, payload.slice((n - 1) * 1024, n * 1024), { number: n, total, first });
    }
    const entries = await log.read('calls');
    expect(entries).toHaveLength(1);
    expect(entries[0]!.ref.sequenceNumber).toBe(total); // the row that completed it
    expect(entries[0]!.msg).toEqual(longCall(1, 'xy '));
  });

  it('are found by a reader with a cursor even when more rows than the look-back lie between the chunks', async () => {
    const { hedera, log } = setup();
    const challenge = { v: 1, type: 'challenge', proposalId: 'p1', reason: 'C'.repeat(1500), evidence: [], at: AT };
    const bytes = utf8(encodeJson(challenge));
    const first = { account_id: OWNER, transaction_valid_start: hedera.nextValidStart() };
    hedera.submitRow(OWNER, TOPICS.approvals, bytes.slice(0, 1024), { number: 1, total: 2, first }); // seq 1
    for (let i = 0; i < 120; i++) hedera.submit(STRANGER, TOPICS.approvals, utf8('noise')); // seq 2..121
    hedera.submitRow(OWNER, TOPICS.approvals, bytes.slice(1024), { number: 2, total: 2, first }); // seq 122
    const { entries, skipped } = await log.readAll('approvals', 121);
    expect(entries.map((e) => [e.payer, e.ref.sequenceNumber, e.msg])).toEqual([[OWNER, 122, challenge]]);
    expect(skipped).toEqual([]);
  });

  it('are left out, and listed, while a chunk is missing', async () => {
    const { hedera, log } = setup();
    const payload = utf8(encodeJson(longCall(1, 'abc ')));
    const first = { account_id: AGENT, transaction_valid_start: hedera.nextValidStart() };
    hedera.submitRow(AGENT, TOPICS.calls, payload.slice(0, 1024), { number: 1, total: 4, first });
    hedera.submitRow(AGENT, TOPICS.calls, payload.slice(2048, 3072), { number: 3, total: 4, first });
    await log.publish({ v: 1, type: 'call', call: sampleCall(AT, { seq: 2 }) });
    const { entries, skipped } = await log.readAll('calls');
    expect(entries).toHaveLength(1);
    expect(skipped.map((s) => s.ref.sequenceNumber)).toEqual([1, 2]);
    expect(skipped[0]!.why).toMatch(/incomplete/);
  });
});

describe('forged chunks on the open topic', () => {
  it('a stranger cannot finish, replace or extend someone else’s message', async () => {
    const { hedera, log } = setup();
    const real = { v: 1, type: 'leash', leash: firstLeash('testnet') };
    const evil = { v: 1, type: 'leash', leash: { ...firstLeash('testnet'), maxTotalUsd: 1_000_000 } };
    const realBytes = utf8(encodeJson(real).padEnd(1500, ' '));
    const evilBytes = utf8(encodeJson(evil).padEnd(1500, ' '));
    const first = { account_id: OWNER, transaction_valid_start: hedera.nextValidStart() };

    hedera.submitRow(OWNER, TOPICS.approvals, realBytes.slice(0, 1024), { number: 1, total: 2, first }); // seq 1
    // The stranger claims to be chunk 1 and chunk 2 of the owner's transaction.
    hedera.submitRow(STRANGER, TOPICS.approvals, evilBytes.slice(0, 1024), { number: 1, total: 2, first }); // seq 2
    hedera.submitRow(STRANGER, TOPICS.approvals, evilBytes.slice(1024), { number: 2, total: 2, first }); // seq 3
    hedera.submitRow(OWNER, TOPICS.approvals, realBytes.slice(1024), { number: 2, total: 2, first }); // seq 4

    const { entries, skipped } = await log.readAll('approvals');
    expect(entries).toHaveLength(1);
    expect(entries[0]!.payer).toBe(OWNER);
    expect(entries[0]!.msg).toEqual(real);
    expect(skipped.map((s) => [s.payer, s.ref.sequenceNumber])).toEqual([
      [STRANGER, 2],
      [STRANGER, 3],
    ]);
  });

  it('a chunk count beyond any real message is set aside', async () => {
    const { hedera, log } = setup();
    const first = { account_id: STRANGER, transaction_valid_start: hedera.nextValidStart() };
    hedera.submitRow(STRANGER, TOPICS.approvals, utf8('x'), { number: 1, total: 1_000_000, first });
    hedera.submitRow(STRANGER, TOPICS.approvals, utf8('x'), { number: 7, total: 3, first });
    const { entries, skipped } = await log.readAll('approvals');
    expect(entries).toEqual([]);
    expect(skipped).toHaveLength(2);
  });

  it('assemble() sets aside a group of any size without failing', () => {
    const first = { account_id: STRANGER, transaction_valid_start: '1.000000001', nonce: 0, scheduled: false };
    const rows = Array.from({ length: 200_000 }, (_v, i) => ({
      consensus_timestamp: '1796342400.000000001',
      sequence_number: i + 1,
      payer_account_id: STRANGER,
      topic_id: TOPICS.approvals,
      message: 'eA==',
      chunk_info: { number: 1, total: 2, initial_transaction_id: first },
    }));
    const { messages, partial } = assemble(rows);
    expect(messages).toEqual([]);
    expect(partial).toHaveLength(200_000);
  });

  it('assemble() never joins rows paid for by different accounts', () => {
    const first = { account_id: OWNER, transaction_valid_start: '1.000000001', nonce: 0, scheduled: false };
    const row = (seq: number, payer: string, number: number) => ({
      consensus_timestamp: `1796342400.00000000${seq}`,
      sequence_number: seq,
      payer_account_id: payer,
      topic_id: TOPICS.approvals,
      message: Buffer.from(`part${number}`).toString('base64'),
      chunk_info: { number, total: 2, initial_transaction_id: first },
    });
    const { messages, partial } = assemble([row(1, OWNER, 1), row(2, STRANGER, 2)]);
    expect(messages).toEqual([]);
    expect(partial).toHaveLength(2);
  });
});

describe('junk on the topic', () => {
  it('is skipped with a reason and never stops a read', async () => {
    const { hedera, log } = setup();
    hedera.submit(STRANGER, TOPICS.approvals, utf8('hello'));
    hedera.submit(STRANGER, TOPICS.approvals, new Uint8Array([0xff, 0xfe, 0x00]));
    hedera.submit(STRANGER, TOPICS.approvals, utf8('{"v":1,"type":"leash"}'));
    hedera.submit(STRANGER, TOPICS.approvals, utf8('{"v":1,"type":"leash","leash":{"$bigint":"5"}}'));
    hedera.submit(STRANGER, TOPICS.approvals, utf8('[]'));
    hedera.submit(OWNER, TOPICS.approvals, utf8(encodeJson({ v: 1, type: 'leash', leash: firstLeash('testnet') })));
    const { entries, skipped } = await log.readAll('approvals');
    expect(entries).toHaveLength(1);
    expect(entries[0]!.payer).toBe(OWNER);
    expect(skipped.map((s) => s.why.split(':')[0])).toEqual(['not JSON', 'not UTF-8 text', 'not a log message', 'not a log message', 'not a log message']);
  });
});

describe('reading from the mirror node', () => {
  async function filled(count: number) {
    const ctx = setup();
    for (let seq = 1; seq <= count; seq++) {
      ctx.hedera.submit(AGENT, TOPICS.calls, utf8(encodeJson({ v: 1, type: 'call', call: sampleCall(AT, { seq }) })));
    }
    return ctx;
  }

  it('follows the next links past the 100-row page cap', async () => {
    const { hedera, log } = await filled(250);
    const entries = await log.read('calls');
    expect(entries).toHaveLength(250);
    expect(entries.map((e) => e.ref.sequenceNumber)).toEqual(Array.from({ length: 250 }, (_v, i) => i + 1));
    expect(hedera.requests.filter((r) => r.includes('/messages?')).length).toBe(3);
  });

  it('never asks for a sequence number below 1', async () => {
    const { hedera, log } = await filled(3);
    await log.read('calls'); // from the start
    await log.read('calls', 0);
    await log.read('calls', 2);
    const filters = hedera.requests.flatMap((r) => [...r.matchAll(/sequencenumber=([a-z]+):(\d+)/g)].map((m) => Number(m[2])));
    expect(filters).toEqual([3]);
    expect(hedera.requests.every((r) => !/sequencenumber=(gt|gte):0\b/.test(r))).toBe(true);
  });

  it('the fake refuses what the real node refuses', async () => {
    const { hedera } = setup();
    const bad = await hedera.fetch(`https://mirror.test/api/v1/topics/${TOPICS.calls}/messages?sequencenumber=gt:0`);
    expect(bad.status).toBe(400);
    const ok = await hedera.fetch(`https://mirror.test/api/v1/topics/${TOPICS.calls}/messages?sequencenumber=gte:1&limit=1000`);
    expect(ok.status).toBe(200);
  });

  it('returns only what came after sinceSequence', async () => {
    const { log } = await filled(120);
    const entries = await log.read('calls', 117);
    expect(entries.map((e) => e.ref.sequenceNumber)).toEqual([118, 119, 120]);
    expect(await log.read('calls', 120)).toEqual([]);
    await expect(log.read('calls', -1)).rejects.toBeInstanceOf(RangeError);
  });

  it('an empty or unknown topic reads as empty', async () => {
    const { mirror } = setup();
    const log = new HcsLog({ network: 'testnet', topics: { ...TOPICS, calls: '0.0.999' }, mirror });
    expect(await log.read('calls')).toEqual([]);
  });

  it('retries a busy mirror node and gives up on a request that is simply wrong', async () => {
    const { hedera, log, mirror } = await filled(2);
    hedera.failNext = [503, 429];
    expect(await log.read('calls')).toHaveLength(2);
    hedera.failNext = [400];
    await expect(log.read('calls')).rejects.toBeInstanceOf(MirrorError);
    hedera.failNext = [500, 500, 500, 500];
    await expect(log.read('calls')).rejects.toThrow(/500/);
    await expect(mirror.topicRows(TOPICS.calls, 0)).rejects.toThrow(/start at 1/);
    await expect(mirror.get('https://elsewhere.example/api/v1/x')).rejects.toThrow(/outside the mirror API/);
  });

  it('fails the read, instead of going on without it, when a row cannot be read', async () => {
    const { hedera, log } = await filled(2);
    hedera.topics.get(TOPICS.calls)!.rows.push({ nonsense: true } as never); // the newest row: it could be a challenge
    await expect(log.read('calls')).rejects.toThrow(/cannot be read/);
  });

  it('fails the read when the answer has no list of messages, a row is missing, or a row is from another topic', async () => {
    const { hedera, log, mirror } = await filled(3);
    const rows = hedera.topics.get(TOPICS.calls)!.rows;
    const broken = new Mirror('https://mirror.test', { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) });
    await expect(broken.topicRows(TOPICS.calls)).rejects.toThrow(/without a list of messages/);
    const [second] = rows.splice(1, 1);
    await expect(log.read('calls')).rejects.toThrow(/expected message 2, got 3/);
    await expect(mirror.topicRows(TOPICS.calls, 2)).rejects.toThrow(/expected message 2, got 3/);
    rows.splice(1, 0, { ...second!, topic_id: TOPICS.books });
    await expect(log.read('calls')).rejects.toThrow(/row of topic 0\.0\.502/);
  });

  it('sets aside a row whose chunk fields cannot be read, and reads on', async () => {
    const { hedera, log } = await filled(2);
    const rows = hedera.topics.get(TOPICS.calls)!.rows;
    rows.push({ ...rows[0]!, sequence_number: 3, chunk_info: { number: 'one', total: -4 } } as never);
    rows.push({ ...rows[0]!, sequence_number: 4, chunk_info: { ...rows[0]!.chunk_info!, number: 2, total: 1 } });
    const { entries, skipped } = await log.readAll('calls');
    expect(entries).toHaveLength(2);
    expect(skipped.map((s) => s.ref.sequenceNumber)).toEqual([3, 4]);
  });

  it('tells how far the mirror node has caught up', async () => {
    const { hedera, log } = setup();
    expect(await log.horizon()).toBe(consensusToIso(hedera.now));
  });

  it('waits for a message to become readable when the mirror node lags', async () => {
    const { hedera, log } = setup();
    hedera.hiddenRows = 1;
    const ref = await log.publish({ v: 1, type: 'call', call: sampleCall(AT) });
    expect(await log.read('calls')).toEqual([]);
    setTimeout(() => (hedera.hiddenRows = 0), 50);
    await log.waitUntilReadable(ref, 5000);
    expect(await log.read('calls')).toHaveLength(1);
  });
});

describe('signing', () => {
  it('refuses a mainnet signer unless that is switched on explicitly', () => {
    const fakeSigner = { network: 'mainnet' as const, accountId: '0.0.1', native: {} as never };
    expect(() => sdkSubmitter(fakeSigner)).toThrow(/mainnet/);
    expect(() => sdkSubmitter(fakeSigner, { allowMainnet: true })).not.toThrow();
  });

  it('refuses topic ids that are not 0.0.N', () => {
    const { mirror } = setup();
    expect(() => new HcsLog({ network: 'testnet', topics: { ...TOPICS, books: '' }, mirror })).toThrow(/books/);
  });
});
