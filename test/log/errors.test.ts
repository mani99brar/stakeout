import { describe, expect, it } from 'vitest';
import type { LogMessage } from '../../src/types.js';
import { LogMessageError, LogSlowError, isLogSlow } from '../../src/log/errors.js';
import * as fromLog from '../../src/log/hcs-log.js';
import { HcsLog, type TopicIds } from '../../src/log/hcs-log.js';
import { Mirror } from '../../src/log/mirror.js';
import { sampleCall } from '../../src/log/samples.js';
import { FakeHedera } from './fake-hedera.js';
import { AGENT } from './helpers.js';

const TOPICS: TopicIds = { calls: '0.0.501', books: '0.0.502', approvals: '0.0.503' };
const AT = '2026-12-04T00:00:00.000Z';

function slowLog(delayMs: number) {
  const hedera = new FakeHedera();
  hedera.createTopic(TOPICS.calls, AGENT);
  hedera.createTopic(TOPICS.books, AGENT);
  hedera.createTopic(TOPICS.approvals);
  const mirror = new Mirror('https://mirror.test', { fetch: hedera.fetch, retryDelayMs: 1 });
  return { hedera, log: new HcsLog({ network: 'testnet', topics: TOPICS, mirror, submitter: hedera.submitter(AGENT, { delayMs }) }) };
}

describe('the log errors', () => {
  it('are one class, whichever file they are imported from', () => {
    expect(fromLog.LogSlowError).toBe(LogSlowError);
    expect(fromLog.LogMessageError).toBe(LogMessageError);
    expect(fromLog.isLogSlow).toBe(isLogSlow);
  });

  it('are recognised by name and shape too, and nothing else is', () => {
    const late = Promise.resolve({ ok: false as const, error: new Error('x') });
    expect(isLogSlow(new LogSlowError('call', 10, late))).toBe(true);
    // The same error as another loaded copy of the file would raise it: not an instance of this class.
    const foreign = Object.assign(new Error('slow'), { name: 'LogSlowError', messageType: 'call', deadlineMs: 10, late });
    expect(foreign).not.toBeInstanceOf(LogSlowError);
    expect(isLogSlow(foreign)).toBe(true);
    expect(isLogSlow(Object.assign(new Error('slow'), { name: 'LogSlowError' }))).toBe(false);
    expect(isLogSlow(new LogMessageError('bad'))).toBe(false);
    expect(isLogSlow(new Error('the log did not confirm'))).toBe(false);
    expect(isLogSlow(undefined)).toBe(false);
  });

  it('a slow message still lands, once: the caller waits on `late` and does not publish it again', async () => {
    const { hedera, log } = slowLog(40);
    const msg: LogMessage = { v: 1, type: 'call', call: sampleCall(AT, { word: 'LEAVE', reason: 'Rehearsal: leave now.' }) };
    const error: unknown = await log.publish(msg, { deadlineMs: 5 }).catch((e: unknown) => e);
    if (!isLogSlow(error)) throw new Error('expected the publish to miss its deadline');
    const late = await error.late;
    expect(late.ok).toBe(true);
    // The message the caller was told had not been confirmed is on the topic, exactly once.
    const onTopic = await log.read('calls');
    expect(onTopic.map((e) => e.msg)).toEqual([msg]);
    expect(late.ok && late.ref).toEqual(onTopic[0]!.ref);
    expect(hedera.topics.get(TOPICS.calls)!.rows).toHaveLength(1);
  });

  it('publishing it again after the error puts it on the public log twice', async () => {
    const { log } = slowLog(40);
    const msg: LogMessage = { v: 1, type: 'call', call: sampleCall(AT) };
    const error: unknown = await log.publish(msg, { deadlineMs: 5 }).catch((e: unknown) => e);
    expect(isLogSlow(error)).toBe(true);
    await log.publish(msg); // what a caller must not do
    expect(await log.read('calls')).toHaveLength(2);
  });
});
