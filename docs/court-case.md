# The court case, step by step

This page is for the owner. It takes one leash request of the agent to Kleros's test court and brings the
court's ruling back to Hedera. Plan for about two hours, most of it waiting for the court.

The court is court 8 ("Agentic Commerce Court") of Kleros v2 on **Arbitrum Sepolia**, a test network: its
ETH is free and worth nothing. The jurors answer one question: *did the agent keep the promise it made in
this leash request?* They can answer **Kept**, **Broke**, or **Refuse to arbitrate**.

Nothing here has been sent to a live network yet. The whole walk was run against a local copy of Arbitrum
Sepolia with the real court contracts (see [What was tried](#what-was-tried-and-what-was-not)).

Words used below: `<service>` is your keyring service name, and `<court-entry>`, `<challenger-entry>` and
`<arbitrator-entry>` are the names of keyring entries. Commands take the name, never the key.

## Which leash request to use

A case needs a leash request that is **in force** on the agent's governance topic: a promise's window
starts when its request comes into force, so before that there is nothing to judge. The court contract is
deployed for one public log and names it on every case page, so choose first.

**A real request of the live agent on mainnet (preferred).** The case page then names the mainnet
governance topic and the agent's mainnet account, and the jurors read real records. You need seven public
ids: the three topic ids in `data/log-topics.mainnet.json`, and the agent's, your own and the arbitrator's
account ids (`STAKEOUT_AGENT_ACCOUNT`, `STAKEOUT_OWNER_ACCOUNT`, `STAKEOUT_ARBITRATOR_ACCOUNT`). To see the
agent's requests and which are in force (a read, no key):

```
STAKEOUT_NETWORK=mainnet STAKEOUT_OWNER_ACCOUNT=<your account id> \
STAKEOUT_ARBITRATOR_ACCOUNT=<arbitrator account id> STAKEOUT_AGENT_ACCOUNT=<agent account id> \
npx tsx scripts/log-state.ts
```

Take the id of a line that reads `proposal leash-v... (leash): in-force`. Filing about a mainnet request
sends nothing on mainnet: the case itself runs on Arbitrum Sepolia. Only the last step, publishing the
ruling, is a mainnet topic message from the arbitrator's account.

**The rehearsal's request on testnet (fallback).** If the live agent has no request in force yet, use the
one from the rehearsal. Everything about it is already on Hedera testnet:

| | |
| --- | --- |
| Request id | `leash-v2-22a80c385454` |
| Hedera network | `testnet` |
| Governance topic | `0.0.11720552` (the request is message 3; your bypass, message 4, brought it into force) |
| Calls topic | `0.0.11720549` |
| Books topic | `0.0.11720550` |
| Agent account | `0.0.11717768` |
| Owner account | `0.0.11718525` |
| Arbitrator account | `0.0.11718525` (in the rehearsal the owner was also the arbitrator) |
| Promise | `promise/v1 kind=no-loss-stop within-hours=24 \| For 24 hours after this request comes into force, my loss stop will not fire.` |
| In force | `2026-12-03T23:58:11.036870747Z` |
| Deadline | `2026-12-04T23:58:11.036870747Z` |

The commands below are written for the fallback. For a mainnet request, change the seven ids and the
request id, and nothing else.

## What you need

**Test ETH on two addresses on Arbitrum Sepolia.**

| Address | What it pays | Put there |
| --- | --- | --- |
| The agent's side (`<court-entry>`): deploys the contract and posts the bond | deployment gas about 0.00024 ETH, the bond 0.002 ETH, and a little gas | **0.005 ETH** |
| The challenger (`<challenger-entry>`): files the case | the court's fee 0.00081 ETH, the deposit 0.0005 ETH, and gas about 0.0001 ETH, per filing | **0.005 ETH** (enough for three filings) |

Where the figures come from:

- *Deployment gas, 0.00024 ETH*: measured. The deploy script's dry run asked the live network on 4 Dec
  2026: about 11.9 million gas at 0.02 gwei. The script wants twice the estimated gas plus the bond in the
  account before it sends, about 0.0025 ETH.
- *Court fee, 0.00081 ETH*: measured. Read from the court on 4 Dec 2026: 0.00027 ETH for each of three
  jurors. Every script reads it again before it sends.
- *Bond 0.002 ETH and deposit 0.0005 ETH*: this repository's defaults. You can change them when deploying.
- *Filing gas, about 0.0001 ETH*: an estimate. A filing used 1.9 million gas against the local copy of the
  chain, which does not count what Arbitrum adds for posting the data to Ethereum. The filing script's dry
  run prints the live figure once the contract exists.

Gas on a test network moves. Each dry run prints the price of the moment, and the amounts above leave room.

The two addresses must hold separate keys, as the agent's side and a challenger would. Make each key and
read its address the same way as the agent's key in [the runbook](runbook.md), step 1:

```
openssl rand -hex 32 | secret-tool store --label="stakeout court" service <service> key <court-entry>
STAKEOUT_KEYRING_SERVICE=<service> npx tsx scripts/owner-address.ts <court-entry>
```

and again for `<challenger-entry>`. The address command prints a line about HBAR that does not apply here:
send Arbitrum Sepolia test ETH to each address, from a faucet or from a wallet of yours that has some.

**Three keys in the keyring.**

| Entry | Used for | Network |
| --- | --- | --- |
| `<court-entry>` | deploying the contract, posting the bond | Arbitrum Sepolia |
| `<challenger-entry>` | filing the case, collecting afterwards | Arbitrum Sepolia |
| `<arbitrator-entry>` | publishing the ruling on the governance topic | Hedera (the network of the request) |

The arbitrator's entry is the key of the arbitrator account the deployment names. For the fallback that
is your own owner key on testnet.

**The compiled contract.** Once, and again after any change to the contract or the template:

```
(cd contracts && forge build)
```

## The steps

Every command that can send is a dry run until you add `--send`. Run each one without it first and read
what it prints: the exact transactions, their values and their gas.

### Step 1. Deploy the contract and post the bond

```
STAKEOUT_KEYRING_SERVICE=<service> STAKEOUT_COURT_KEY=<court-entry> npx tsx scripts/court-deploy.ts \
  --hedera-network testnet --governance-topic 0.0.11720552 --calls-topic 0.0.11720549 \
  --books-topic 0.0.11720550 --agent-account 0.0.11717768 --owner-account 0.0.11718525 \
  --arbitrator-account 0.0.11718525
```

Then the same with `--send` at the end.

- **Sends:** two transactions on Arbitrum Sepolia from the agent's side: the deployment, then `postBond()`
  with 0.002 ETH.
- **Costs:** about 0.00024 ETH of gas, and 0.002 ETH that stays in the contract as the bond.
- **Check before sending:** the seven ids in the printed plan. They are written into every case page and
  cannot be changed afterwards. A mistake means deploying again.
- **Afterwards:** the address and the seven ids are saved to `data/court/arbitrum-sepolia.json`. The later
  commands read that file, so run them from the same folder.

The bond is what a challenger wins if the court finds the promise broken. It can be taken out again only
by the agent's side, after announcing it and waiting 24 hours.

### Step 2. File the case

The script reads the request from Hedera itself (a read, no key): its message number, its promise, when it
came into force and its deadline. You give the reason and at least one link to a public record. Say only
what the records show; the jurors open the links.

```
STAKEOUT_KEYRING_SERVICE=<service> STAKEOUT_CHALLENGER_KEY=<challenger-entry> npx tsx scripts/court-file.ts \
  --request-id leash-v2-22a80c385454 \
  --reason "<why you say the promise was broken>" \
  --evidence "<what this record shows>|<https link to it>"
```

Then the same with `--send`. `--evidence` can be given several times, and a third part after another
`|` gives the record's time.

For the fallback request, this is a filing that says only what the records show. The promise was that the
loss stop would not fire for 24 hours. Since the request came into force the agent left its venue once, on
your own exit order during the rehearsal, labelled a drill:

```
STAKEOUT_KEYRING_SERVICE=<service> STAKEOUT_CHALLENGER_KEY=<challenger-entry> npx tsx scripts/court-file.ts \
  --request-id leash-v2-22a80c385454 \
  --reason "Test case on a rehearsal log. The promise is that the loss stop will not fire for 24 hours. Since the request came into force the agent left its venue once: call 9 on the calls topic, a LEAVE at 2026-12-04T00:01:57Z. The challenger asks the court to decide whether that exit was the loss stop firing. The record of the call says it was decided by the rule owner-order and marks it as a drill." \
  --evidence "Call 9, the LEAVE call: message 24 on the calls topic|https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11720549/messages/24|2026-12-04T00:01:57.499653972Z" \
  --evidence "The exit made under call 9: message 25 on the calls topic|https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11720549/messages/25|2026-12-04T00:02:07.819601104Z" \
  --evidence "Every call since the request came into force|https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11720549/messages?order=asc&limit=100&timestamp=gte:1796342291.036870747"
```

The answer the records support is **Kept**: no loss stop fired, and the one exit was an owner's order and a
drill, which the page's rules say does not count. On Kept the 0.0005 ETH deposit moves from your challenger
address to your agent's-side address. The third link lists every call since the request came into force:
open it before filing, in case the test agent has made more calls since 4 Dec 2026, and change the reason
if it has left the venue again.

- **Sends:** one transaction on Arbitrum Sepolia from the challenger: `challenge(...)`.
- **Costs:** 0.00131 ETH with the transaction (0.00081 ETH court fee, which does not come back, and the
  0.0005 ETH deposit), and about 0.0001 ETH of gas.
- **Check before sending:** the dry run prints the whole case page as the jurors will read it. Read it.
- **Afterwards:** it prints the dispute id and the link to the case on the court's site.

What happens to the money, by outcome:

| The court says | Bond (0.002) | Deposit (0.0005) | Court fee (0.00081) |
| --- | --- | --- | --- |
| Kept | unlocked, stays in the contract | goes to the agent's side | spent |
| Broke | goes to the challenger | returns to the challenger | spent |
| Refuse to arbitrate | unlocked, stays in the contract | returns to the challenger | spent |

After Kept or a refusal the same request can be filed again, for a new fee. After Broke it is closed.

If the window of the promise is still open when you file, the script says so. Jurors look only at records
up to the moment the case is created.

### Step 3. Wait for the court

Nothing to run. See [How long the court takes](#how-long-the-court-takes) and
[What you will see on the court's site](#what-you-will-see-on-the-courts-site). To look from the terminal
at any time (a read, no key):

```
npx tsx scripts/court-relay.ts --dispute <dispute id>
```

While the case is open it says which period the court is in and exits with code 2.

### Step 4. Read the ruling

The same command, once the court has delivered its ruling:

```
npx tsx scripts/court-relay.ts --dispute <dispute id> > ruling.json
```

- **Sends:** nothing. It reads Arbitrum Sepolia.
- **Prints:** one line of JSON, the ruling message for Hedera, saved here to `ruling.json`. Its note starts
  with a coded head such as `kleros-ruling/v1 outcome=kept dispute=240 ruling=1 chain=421614
  contract=0x...`, and then says the same in plain words with links to the case.

### Step 5. Publish the ruling on Hedera

```
STAKEOUT_NETWORK=testnet STAKEOUT_KEYRING_SERVICE=<service> STAKEOUT_ARBITRATOR_KEY=<arbitrator-entry> \
npx tsx scripts/court-post.ts --message-file ruling.json
```

Then the same with `--send`.

- **Sends:** one message on the governance topic, signed and paid for by the arbitrator account.
- **Costs:** a fraction of a cent in HBAR.
- **Before it signs, it checks:** that the line is a court ruling message the public log accepts; that the
  court contract still holds that ruling (it reads Arbitrum Sepolia again); that the same ruling is not on
  the topic already; and that the key is the arbitrator's.
- **For a mainnet request:** set `STAKEOUT_NETWORK=mainnet` and add `STAKEOUT_CONFIRM_MAINNET=yes`, as for
  your other mainnet commands. This is the only step of the case that signs anything on mainnet.

### Step 6. Collect

Whoever is owed money by the contract collects it:

```
STAKEOUT_KEYRING_SERVICE=<service> STAKEOUT_CHALLENGER_KEY=<challenger-entry> npx tsx scripts/court-withdraw.ts
STAKEOUT_KEYRING_SERVICE=<service> STAKEOUT_COURT_KEY=<court-entry> npx tsx scripts/court-withdraw.ts --agent-side
```

Each prints what is owed; add `--send` to collect. One small transaction each, a few thousandths of a cent
of test gas. You can skip this step: the money is test ETH.

## How long the court takes

The court has four periods, then delivers its ruling. Its own bot moves a case from one to the next, about
every ten minutes, so each change can lag by that much.

| Period | Length | What happens |
| --- | --- | --- |
| Evidence | 15 minutes | Three jurors are drawn. Anyone can add evidence. |
| Commit | up to 45 minutes | Jurors send their votes sealed. Ends early once all three are in. |
| Vote | up to 30 minutes | Jurors open their votes. Ends early once all three are open. |
| Appeal | 22.5 to 45 minutes | Anyone could pay to appeal. With nobody paying, it ends at 22.5 minutes. |
| Execution | within minutes | The court calls our contract with the ruling. Anyone may trigger it; the bot does. |

In the two weeks before 2 Dec 2026, cases in this court took 55 to 86 minutes from filing to ruling, 75 in
the middle. If no juror votes, every period runs its full length: about two hours, and the result is a
refusal.

On 2 Dec 2026 court 8 had a single staked juror, which is drawn for all three seats. It votes at all hours
and writes long reasons, so it may be automated, but who runs it is not known. In those two weeks it ruled 0
(refuse to arbitrate) in 3 of 12 cases; over its last 20 cases, back to 1 Nov, in 7. **A refusal is a likely
outcome.** It costs the court fee and nothing else. You can file the same request again (step 2), which
costs another 0.00081 ETH.

## What you will see on the court's site

The case is at `https://v2-testnet.kleros.builders/#/cases/<dispute id>/overview`. The filing script prints
the link.

- **Overview:** the title "Did the Stakeout agent keep the promise in its leash request?", the question,
  and the case text: the agent's account and three topics with their links, the six lines of the case
  (request id, two links to the request's message, the promise line, the in-force time, the deadline), the
  eight rules, and the rule for each of the seven kinds of promise. Below it the answers: "Kept its
  promise", "Broke its promise", and the court's own "Refuse to arbitrate".
- **A policy link:** the court's own policy for court 8, not our juror brief. Our rules are in the case
  text itself. (To link the brief instead it must first be pinned to IPFS; then deploy with
  `--policy-uri /ipfs/<cid>`.)
- **Evidence:** your reason and your numbered links, under the name "Challenge to leash request <id>".
- **Voting:** the period the case is in and its timer, then the jurors' votes and what each wrote.
- After the ruling, the case shows the winning answer and is marked as executed.

The case text was checked against the rules the court's site applies to a template (its published schema,
no template tags left, links inside angle brackets so they are clickable). How the site lays it out has not
been seen yet: this filing is the first one.

## How the ruling gets back to Hedera

The court knows nothing of Hedera. It calls our contract on Arbitrum Sepolia with a number: 1 for Kept, 2
for Broke, anything else for a refusal. The contract records it and settles the bond and the deposit.

Step 4 reads that record and writes a **ruling message** in the form the agent's public log already has.
Step 5 publishes it on the governance topic from the arbitrator account. A ruling message there counts
only when the arbitrator account paid for it, so nobody else can bring a ruling in.

A ruling message can say only "upheld" or "not upheld", so the three outcomes are carried in the coded
head of its note, with the court's dispute id. What the message does on Hedera depends on where the
request stands there:

| The request on Hedera | Kept (upheld) | Broke (not upheld) | Refused (upheld) |
| --- | --- | --- | --- |
| **Challenged** (someone posted a challenge and it awaits a ruling) | comes into force | is rejected, and the agent's leash drops one tier (on the lowest tier: exit-only until you re-arm it) | **not published**: see below |
| **In force** (the usual case, and the fallback's) | no change | the agent's leash drops one tier (on the lowest tier: exit-only until you re-arm it) | no change |

- A request that is in force has no challenge open on Hedera, so the log's own rules take no step on any
  ruling about it. The running agent reads such ruling messages itself, by their coded head, from the
  governance topic, counting only those the arbitrator account paid for. On Broke about one of its own
  requests it publishes its own leash message one tier lower and earns the tier back by its record, with no
  re-arm needed; only on the lowest tier, or a leash under tier 1, does it publish an exit-only leash and
  leave every placement. It does neither if you re-armed it after the ruling message, and it counts the
  ruling against any promise of a clean record. This has not been run live, and no test yet drives it
  through the running agent.
- A refusal decided nothing, but the only word a ruling message has for it is "upheld". Published against
  a challenged request, that would bring the request into force. The script refuses to publish it there,
  and also while the request is still inside its challenge period. That choice is yours: let the request
  through with a bypass, or leave it disputed and file a new case.

## What was tried and what was not

- **Tried, against a local copy of Arbitrum Sepolia with the real court contracts:** deploying, posting
  the bond, filing with the fee, and the ruling for each of the three outcomes, on one request filed three
  times (refused, then kept, then broke). To repeat it, at no cost:

  ```
  (cd contracts && forge test --match-path test/court/LeashDisputeFork.t.sol -vv)
  ```

  In one test the ruling call is made as the court's address, which a local copy allows. In another the
  real court draws its real juror, its periods pass by moving the local clock, and the court itself
  delivers the ruling; there the random number and the juror's votes are simulated.
- **Tried, live but read-only:** the deploy script's dry run, the filing script reading the fallback
  request from testnet, and the case page built for it.
- **Not tried:** any live transaction on Arbitrum Sepolia or Hedera. The first real deployment, filing and
  ruling message are the steps above.
