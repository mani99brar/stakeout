// How a juror judges each kind of promise from the public record, in plain words.
//
// A promise is one line in a fixed form (src/rules/promise.ts): a coded head naming its kind, then the same
// promise in plain words. There are seven kinds. Each guide below says which public records speak for that
// kind, what in them shows the promise broken, and when the answer is "kept". The guides follow the
// agent's own checker, checkPromise(), so the court and the agent read the same record the same way: a
// drill is not a loss stop, a stop is dated by its call or its first money, whichever is earlier, an exit
// whose call ran late on a slow log is excused only when the agent reported that call itself, and a
// promise to reach something by a deadline cannot be broken before that deadline.
//
// The same sentences go into the dispute template (the case page) and the juror brief. They are part of a
// JSON string that the court's page renders as Markdown, so they are printable ASCII and hold none of
// " \ { }.
import { PROMISE_KINDS, PROMISE_TAG, type PromiseKind } from '../rules/promise.js';

/** One guide per kind. The type makes a new kind of promise a compile error until its guide is written. */
export const KIND_GUIDES: Record<PromiseKind, string> = {
  'no-loss-stop':
    'The loss stop firing is itself on the log: a `call` message on the calls topic whose `decidedBy` has `by` = `rule` and `rule` = `loss-stop`. ' +
    'A call marked `drill` = true is a labelled rehearsal and does not count. ' +
    'The stop fired at the earlier of two times: the consensus timestamp of that call, or that of the first money moved under it ' +
    '(a `receipt` with the call\'s `seq` as its `callSeq`, for the same venue), since an exit may leave before its call reaches a slow log. ' +
    'Broke: a stop that is not a drill fired inside the window. Kept: none did.',

  'drawdown-under-pct':
    'About once an hour the agent posts a `books` message on the books topic. Its `capital.nowUsd` is the dollar value of the whole book at that moment. ' +
    'The starting value is `capital.nowUsd` in the last books message at or before the in-force time. ' +
    'Broke: a books message after the in-force time and inside the window shows `capital.nowUsd` at or below the starting value less the promised percent (`pct=` in the promise line). ' +
    'Kept: no books message in the window is that low. With no books message at or before the in-force time there is no starting value, so no fall can be shown.',

  'fees-at-least-usd':
    'Fees are what the pools paid the agent. Each collection is a transaction of the agent account, reported by a `receipt` message with `action` = `collect` on the calls topic, ' +
    "and entered in the agent's books as a `revenue` line with source `pool-fees`. The books topic carries only a fingerprint (`hash`) and totals of each books file, " +
    'so book lines count as evidence only when they come from a books file whose fingerprint is on the books topic. ' +
    'This promise can be broken only after its deadline. ' +
    'Broke: the deadline had passed when the case was created, the evidence accounts for every fee collection in the window, and together they come to less than the promised amount (`usd=` in the promise line). ' +
    'Kept: the deadline had not passed, or the collections on record reach the amount, or the evidence leaves part of the window unaccounted for.',

  'data-spend-at-most-usd-per-day':
    'Paid data is bought with payments out of the agent account, and each purchase is a `cost` line with source `data-purchase` in its books. Days are UTC calendar days. ' +
    'Broke: for one UTC day inside the window, public records show the agent paying more than the promised amount (`usd=` in the promise line) for data: ' +
    'the payments themselves, each a transaction of the agent account that is shown to be a data purchase, or book lines from a books file whose fingerprint (`hash`) is on the books topic. ' +
    'Kept: no such day is shown.',

  'clean-hours':
    'Broke: any one of these has a consensus timestamp inside the window. ' +
    '(a) A loss stop: a `call` on the calls topic whose `decidedBy` has `rule` = `loss-stop` and that is not marked `drill`. ' +
    '(b) A ruling against the agent: a `ruling` message on the governance topic, paid for by the arbitrator account, with `upheld` = false, about a request of the agent. ' +
    '(c) A costly false alarm: the agent leaving a venue on a call that cites no public record, at a cost it then marks itself by posting a `leash` message that halves its own limits. ' +
    '(d) An `incident` message from the agent on the calls topic, unless its `what` starts with `late-call:` (the agent reporting an exit whose call ran late on a slow log). ' +
    '(e) Money moved before its call and not excused, as described under `no-late-calls`. ' +
    'Kept: none of the five is on record in the window.',

  'clean-exit-reentry':
    'One clean cycle in a venue is four records in this order by consensus timestamp: a `call` with `word` = `LEAVE` for the venue, made inside the window; ' +
    'the full exit under that call (a `receipt` with `action` = `exit` and the same `callSeq`); a `call` with `word` = `RE-ENTER` for the venue, made after that exit; ' +
    'and the entry under that call (a `receipt` with `action` = `enter`). Each call must be on the log before its own money moved. ' +
    'If the promise line names a venue (`venue=`), only cycles in that venue count. ' +
    'This promise can be broken only after its deadline. ' +
    'Broke: the deadline had passed when the case was created and fewer complete cycles than promised (`count=` in the promise line) lie inside the window. Kept: otherwise.',

  'no-late-calls':
    'Every money move of the agent is a transaction of the agent account, reported by a `receipt` message on the calls topic that names the call it follows (`callSeq`) and the transaction (`txId`). ' +
    "The move's time is the consensus timestamp of that transaction. The call's time is the consensus timestamp of the `call` message with that `seq` for the same venue. " +
    'Broke: a move inside the window has no call for its venue on the log before it, and is not excused. ' +
    'The promise states one exception, a due exit that did not wait for a slow log. An exit (a receipt with `action` = `exit` or `swap`) is excused when both of these are on the log: ' +
    'its own `LEAVE` or `PARTIAL` call for that venue, which reached the log after the money moved; and the agent\'s own report of it, an `incident` message whose `what` starts with ' +
    '`late-call: the LEAVE call #N for V` (or `PARTIAL`), where N is the receipt\'s `callSeq` and V its venue. ' +
    'An exit with no such call, or with no such report, on the log when the case was created is not excused. ' +
    'Kept: every move in the window followed its call or is excused.',
};

/** For a promise line that is not in the fixed form, or names a kind this list does not know. */
export const OTHER_PROMISE_GUIDE =
  `A promise line that does not start with \`${PROMISE_TAG} kind=\` and one of the seven kinds above is judged by its plain words, against the same public records and under the same rules.`;

/** The guides as the Markdown list that goes into the case page and the juror brief, in the order of PROMISE_KINDS. */
export function kindGuidesMarkdown(): string {
  const lines = PROMISE_KINDS.map((kind) => `- \`${kind}\`: ${KIND_GUIDES[kind]}`);
  return [...lines, `- ${OTHER_PROMISE_GUIDE}`].join('\n');
}
