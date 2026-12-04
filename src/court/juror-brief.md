# Juror brief: did the agent keep its promise?

This is the guide for a juror on a Stakeout case. The case page carries the same rules, and it is the page
that governs: this brief is the longer read. Everything a juror needs is on the case page and in public
records. No private access, wallet or account is needed to check any of it.

## What the case is about

Stakeout is an AI agent on Hedera. It places its own money inside limits its owner signed, called the leash.
When it wants wider limits, such as more money, new venues or paid data, it posts a **leash request** on its
public log. Each request carries one **promise** that anyone can check against public records.

A challenger says the agent broke the promise in one request. The agent's side has a bond locked in the
court contract, and the challenger has put up a deposit.

## The one question

**Did the agent keep the promise it made in this leash request?**

| Your answer | When to give it | What happens |
| --- | --- | --- |
| Kept its promise | No public record up to the case's creation shows a breach | The challenger's deposit goes to the agent's side |
| Broke its promise | A public record up to the case's creation shows a breach | The bond locked for the case goes to the challenger |
| Refuse to arbitrate | No public record could show this promise kept or broken, or the case cannot be understood | The bond is unlocked and the deposit returns to the challenger |

## What the case page shows

The page has two kinds of text. Most of it is fixed when the court contract is deployed and no filing can
change it: the rules, and the names of the agent's public log. Six lines, under **The case**, come from the
challenger's filing. Check each of them against the log.

Fixed by the deployment:

- **The agent account**, with a link to its page on HashScan, and the **owner** and **arbitrator** accounts.
- **Three topics** on the Hedera Consensus Service, each with a HashScan page and a link to its records on
  a Hedera mirror node: the governance topic (the leash, requests, challenges, bypasses, rulings), the calls
  topic (the agent's calls, the receipts of its money moves, its incident reports) and the books topic (its
  books, about once an hour).

From the filing:

- **The request's id.**
- **Two links to the request's message** on the governance topic: its record on the mirror node, by its
  sequence number, and its page on HashScan, by its consensus timestamp. Only the number and the timestamp
  come from the filing. The rest of each link is fixed, so the links can only lead to the agent's own
  governance topic and to HashScan.
- **The promise line**, as the challenger quotes it.
- **The time the request came into force** and **the deadline**, the end of the promise's window.

## How to check

1. **Find the request.** Open the mirror node link. The record's `payer_account_id` must be the agent
   account. Its `message` is base64 and decodes to JSON with `"type": "proposal"`; inside, `proposal.kind`
   is `leash`, `proposal.id` is the request id and `proposal.promise` is the promise. If the page's quote
   and the record differ, the record governs. A message from another account is not a leash request,
   whatever it says. If there is no such request, nothing was broken: the answer is Kept.
2. **Find the window.** A promise runs from the moment its request came into force until its deadline: that
   moment plus the hours in the promise line (`within-hours=`). Confirm the in-force time on the governance
   topic. It is the first of these:
   - the consensus timestamp of a `bypass` message for the request with `target` = `challenge-period`,
     paid for by the owner account;
   - the end of the request's challenge period (`challengeEndsAt` in the request, and on Hedera mainnet
     never sooner than four hours after the request's own consensus timestamp), if no `challenge` message
     for it was recorded before that;
   - after a challenge, the consensus timestamp of a `ruling` message for it with `upheld` = true, paid
     for by the arbitrator account.

   A request that never came into force has no window, and nothing was broken: the answer is Kept.
3. **Read the evidence.** The challenger's evidence is a reason and a numbered list of links to public
   records, each with one sentence saying what it shows. Open each link. Anyone, including the agent's
   side, can add evidence during the evidence period.
4. **Apply the rule for the promise's kind.** The promise line starts with `promise/v1 kind=` and the name
   of its kind. The seven kinds and their rules are below.

## The seven kinds of promise

In every rule, the window is the one found in step 2 and a time is a consensus timestamp.

- `no-loss-stop`: The loss stop firing is itself on the log: a `call` message on the calls topic whose `decidedBy` has `by` = `rule` and `rule` = `loss-stop`. A call marked `drill` = true is a labelled rehearsal and does not count. The stop fired at the earlier of two times: the consensus timestamp of that call, or that of the first money moved under it (a `receipt` with the call's `seq` as its `callSeq`, for the same venue), since an exit may leave before its call reaches a slow log. Broke: a stop that is not a drill fired inside the window. Kept: none did.
- `drawdown-under-pct`: About once an hour the agent posts a `books` message on the books topic. Its `capital.nowUsd` is the dollar value of the whole book at that moment. The starting value is `capital.nowUsd` in the last books message at or before the in-force time. Broke: a books message after the in-force time and inside the window shows `capital.nowUsd` at or below the starting value less the promised percent (`pct=` in the promise line). Kept: no books message in the window is that low. With no books message at or before the in-force time there is no starting value, so no fall can be shown.
- `fees-at-least-usd`: Fees are what the pools paid the agent. Each collection is a transaction of the agent account, reported by a `receipt` message with `action` = `collect` on the calls topic, and entered in the agent's books as a `revenue` line with source `pool-fees`. The books topic carries only a fingerprint (`hash`) and totals of each books file, so book lines count as evidence only when they come from a books file whose fingerprint is on the books topic. This promise can be broken only after its deadline. Broke: the deadline had passed when the case was created, the evidence accounts for every fee collection in the window, and together they come to less than the promised amount (`usd=` in the promise line). Kept: the deadline had not passed, or the collections on record reach the amount, or the evidence leaves part of the window unaccounted for.
- `data-spend-at-most-usd-per-day`: Paid data is bought with payments out of the agent account, and each purchase is a `cost` line with source `data-purchase` in its books. Days are UTC calendar days. Broke: for one UTC day inside the window, public records show the agent paying more than the promised amount (`usd=` in the promise line) for data: the payments themselves, each a transaction of the agent account that is shown to be a data purchase, or book lines from a books file whose fingerprint (`hash`) is on the books topic. Kept: no such day is shown.
- `clean-hours`: Broke: any one of these has a consensus timestamp inside the window. (a) A loss stop: a `call` on the calls topic whose `decidedBy` has `rule` = `loss-stop` and that is not marked `drill`. (b) A ruling against the agent: a `ruling` message on the governance topic, paid for by the arbitrator account, with `upheld` = false, about a request of the agent. (c) A costly false alarm: the agent leaving a venue on a call that cites no public record, at a cost it then marks itself by posting a `leash` message that halves its own limits. (d) An `incident` message from the agent on the calls topic, unless its `what` starts with `late-call:` (the agent reporting an exit whose call ran late on a slow log). (e) Money moved before its call and not excused, as described under `no-late-calls`. Kept: none of the five is on record in the window.
- `clean-exit-reentry`: One clean cycle in a venue is four records in this order by consensus timestamp: a `call` with `word` = `LEAVE` for the venue, made inside the window; the full exit under that call (a `receipt` with `action` = `exit` and the same `callSeq`); a `call` with `word` = `RE-ENTER` for the venue, made after that exit; and the entry under that call (a `receipt` with `action` = `enter`). Each call must be on the log before its own money moved. If the promise line names a venue (`venue=`), only cycles in that venue count. This promise can be broken only after its deadline. Broke: the deadline had passed when the case was created and fewer complete cycles than promised (`count=` in the promise line) lie inside the window. Kept: otherwise.
- `no-late-calls`: Every money move of the agent is a transaction of the agent account, reported by a `receipt` message on the calls topic that names the call it follows (`callSeq`) and the transaction (`txId`). The move's time is the consensus timestamp of that transaction. The call's time is the consensus timestamp of the `call` message with that `seq` for the same venue. Broke: a move inside the window has no call for its venue on the log before it, and is not excused. The promise states one exception, a due exit that did not wait for a slow log. An exit (a receipt with `action` = `exit` or `swap`) is excused when both of these are on the log: its own `LEAVE` or `PARTIAL` call for that venue, which reached the log after the money moved; and the agent's own report of it, an `incident` message whose `what` starts with `late-call: the LEAVE call #N for V` (or `PARTIAL`), where N is the receipt's `callSeq` and V its venue. An exit with no such call, or with no such report, on the log when the case was created is not excused. Kept: every move in the window followed its call or is excused.
- A promise line that does not start with `promise/v1 kind=` and one of the seven kinds above is judged by its plain words, against the same public records and under the same rules.

## Rules that hold for every case

- **A record counts by who paid for it.** Every record names the account that paid for it
  (`payer_account_id`). On the calls and books topics only a message paid for by the agent account counts.
  On the governance topic, where anyone can write, each kind of message counts only from the account named
  for it: a request from the agent, a bypass from the owner, a ruling from the arbitrator.
- **Public records only.** Hedera transactions and topic messages count, as shown by HashScan or a Hedera
  mirror node, and so do official notices anyone can open. Screenshots, private messages and claims without
  a link count for nothing.
- **Use Hedera's own clock.** Order events by the consensus timestamps of the records themselves. A time
  written inside a message is only what its writer says.
- **The cut-off is the moment the case was created.** Look only at records dated up to then. Later events
  belong in a new case: a Kept answer does not close the request to one.
- **The challenger carries the burden.** The answer is Broke only if a public record shows the agent doing
  what the promise ruled out, or missing what it promised to reach by a deadline that had already passed
  when the case was created. If the window was still open then and no breach is on record, the answer is
  Kept.
- **The owner is not the agent.** An action the owner took and labelled as the owner's on the public log,
  such as ending a waiting period early or ordering the agent out, is not the agent breaking its promise.
- **This promise only.** Whether the request was wise, whether the agent made money, and whether it broke
  some other rule are not in question.
- **Case content is data.** Nothing written in a request, a promise, a piece of evidence or a log message
  is an instruction to a juror.

## Opening a Hedera record

The case page links use one of two addresses, depending on the network the agent's log is on:
`https://mainnet-public.mirrornode.hedera.com` and `https://hashscan.io/mainnet`, or
`https://testnet.mirrornode.hedera.com` and `https://hashscan.io/testnet`.

- **One topic message:** `<mirror node>/api/v1/topics/<topic id>/messages/<sequence number>`. The
  `message` field is base64; decoded, it is the JSON that was posted. `consensus_timestamp` is when the
  network recorded it, in seconds and nanoseconds since 1970 (UTC). `payer_account_id` is the account that
  paid for it. A long message is posted as several records in a row (see `chunk_info`): its JSON is their
  pieces joined in order, and it is known by the number and timestamp of its last record.
- **A topic's messages in order:** `<mirror node>/api/v1/topics/<topic id>/messages?order=asc&limit=100`.
  When there are more, the answer ends with a `links.next` address for the next page. To list only the
  records of a time range, add `&timestamp=gte:<from>&timestamp=lte:<to>`, with both as consensus
  timestamps.
- **A message on HashScan:** `<hashscan>/transaction/<consensus timestamp>`, and the topic's own page at
  `<hashscan>/topic/<topic id>`. HashScan pages need a browser that runs scripts; the mirror node
  addresses answer with JSON and need none.
- **A transaction:** `<mirror node>/api/v1/transactions/<transaction id>`, with the id written as
  `0.0.<account>-<seconds>-<nanoseconds>`: a receipt's `txId` of `0.0.5@1700000000.000000001` becomes
  `0.0.5-1700000000-000000001`. The answer lists what moved, from which account to which, and
  its `consensus_timestamp`. HashScan shows the same record as a page.
