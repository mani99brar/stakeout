// The errors the public log raises. They live in a file with no imports of their own, so any part
// of the agent can catch them without loading the Hedera SDK:
//
//   import { LogSlowError, isLogSlow } from '../log/errors.js';
import type { LogMessage, LogRef } from '../types.js';

/** How a message that missed its deadline ended: on the log after all (with its reference), or not at all. */
export type LateOutcome = { ok: true; ref: LogRef } | { ok: false; error: Error };

/**
 * Thrown by `publish()` when `deadlineMs` passes before the message is confirmed and its reference
 * is known.
 *
 * It does NOT mean the message failed. A message handed to the network cannot be withdrawn: it may
 * still land seconds later, or it has landed already and only the lookup of its reference was slow.
 * So a caller that catches this error must never publish the same message again. A second copy
 * would put the same call, proposal or cut on the public log twice, under two sequence numbers.
 *
 * What a caller does instead:
 * - goes on by the slow-log rule (an exit that is due goes ahead, anything else waits for the next
 *   round), and
 * - awaits `late`, which never rejects. `{ ok: true, ref }` is the reference of the message now on
 *   the log, to cite when the late call is reported. `{ ok: false, error }` means the submit itself
 *   failed. Even then the message may have reached the network when the failure was a lost
 *   connection or a timed-out submit, so read the topic before saying it again.
 */
export class LogSlowError extends Error {
  constructor(
    readonly messageType: LogMessage['type'],
    readonly deadlineMs: number,
    /** Settles when the message's fate is known. Never rejects. See the class comment. */
    readonly late: Promise<LateOutcome>,
  ) {
    super(`the log did not confirm a ${messageType} message within ${deadlineMs} ms`);
    this.name = 'LogSlowError';
  }
}

/** True for a LogSlowError, also for one raised by another loaded copy of this file. */
export function isLogSlow(err: unknown): err is LogSlowError {
  if (err instanceof LogSlowError) return true;
  return (
    err instanceof Error &&
    err.name === 'LogSlowError' &&
    typeof (err as { deadlineMs?: unknown }).deadlineMs === 'number' &&
    (err as { late?: unknown }).late instanceof Promise
  );
}

/** A message that does not fit the shared shapes is refused before it costs anything. */
export class LogMessageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LogMessageError';
  }
}
