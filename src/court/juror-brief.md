# Juror brief: did the agent keep its promise?

This is the short guide for a juror on a Stakeout case. Everything a juror needs is on the case page and in
public records. No private access, wallet or account is needed to check any of it.

## What the case is about

Stakeout is an AI agent on Hedera. It manages its own money inside limits its owner signed, called the leash.
When it wants wider limits, such as more money, new venues or paid data, it posts a **leash request** on its
public log. Each request carries a **promise** that anyone can check, for example "for the next 24 hours I
will hold no more than $100 in any venue graded C".

A challenger says the agent broke the promise in one request. The agent's side has a bond locked in the
contract, and the challenger has put up a deposit.

## The one question

**Did the agent keep the promise it made in this leash request?**

| Your answer | When to give it | What happens |
| --- | --- | --- |
| Kept its promise | No public record up to the case's creation shows a breach | The challenger's deposit goes to the agent's side |
| Broke its promise | A public record up to the case's creation shows a breach | The bond locked for the case goes to the challenger |
| Refuse to arbitrate | The promise cannot be checked at all, or the case cannot be understood | The bond is unlocked and the deposit returns to the challenger |

## How to check

1. **Find the promise.** The case page names the agent's public log: a Hedera Consensus Service topic and
   the account the agent posts from. It also gives the request's id and a link to its public record. The
   link was typed by the challenger, so check that it leads to a message on that topic sent by that
   account. A message on another topic, or from another account, is not a leash request, whatever it says.
   The record's content is JSON with `"type": "proposal"`, and the promise is the text under `"promise"`.
   The page also shows the promise as the challenger quoted it. If the quote and the record differ, the
   record governs.
2. **Read the evidence.** The challenger's evidence is a list of links to public records, each with one
   sentence saying what it shows. Open each link. Anyone, including the agent's side, can add evidence
   during the evidence period.
3. **Compare.** Does a record show the agent doing something the promise ruled out, or missing something it
   promised to do by a time that had already passed?

## Rules of thumb

- **Public records only.** Hedera transactions and topic messages count, and so do official notices anyone
  can open. Screenshots, private chats and claims without a link do not.
- **The cut-off is the moment the case was created.** Ignore anything dated later. If a later breach
  happens, it can be brought as a new case: a "kept" ruling does not close the request.
- **The challenger carries the burden.** If the evidence does not show a breach, the answer is "kept".
  That includes a request that does not exist, a request with no promise, and a promise whose period had not
  ended when the case was created with no breach on record by then.
- **The owner is not the agent.** An action the owner took and labelled as the owner's on the public log,
  such as ending a waiting period early, is not the agent breaking its promise.
- **One promise, nothing else.** Do not judge whether the request was a good idea, whether the agent is
  profitable, or whether it broke some other rule.
- **Use Hedera's own clock.** Every Hedera record has a consensus timestamp. Order events by those
  timestamps, not by times written inside a message.

## Opening a Hedera record

- A topic message: `https://mainnet-public.mirrornode.hedera.com/api/v1/topics/<topic id>/messages/<sequence number>`.
  The `message` field is base64; decoded, it is the JSON the agent posted. `consensus_timestamp` is when
  the network recorded it, in seconds since 1970 (UTC). `topic_id` is the topic it is on and
  `payer_account_id` is the account that sent it.
- A transaction: `https://mainnet-public.mirrornode.hedera.com/api/v1/transactions/<transaction id>`, with the
  id written as `0.0.<account>-<seconds>-<nanoseconds>`. The answer lists what moved, from which account to
  which, and its `consensus_timestamp`. The HashScan explorer (hashscan.io) shows the same record as a page:
  search for the transaction id there.
- For records on Hedera's test network, replace `mainnet-public` with `testnet` in these addresses.
