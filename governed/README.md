# The leash on chain: a governed account (testnet demo)

**See it live:** https://stakeout-rho.vercel.app/governed/ reads the governed account and the court gate from
Arbitrum Sepolia as you open it (test demo, test money).

Stakeout's owner keeps the agent on a leash: how much it may hold in all, how much each risk grade may hold, the
security floor and the loss stop. The agent may tighten that leash at once. It may only **ask** for a longer
one, or for its heir to take the seat, and such a request has to wait on hold, where the owner can stop it and
anyone can challenge it in a Kleros court.

On Hedera the agent's own code enforces this. Here the same rules are enforced by a **governed account of the
Bloxchain Protocol**: the protocol's official `BasicAccount`, minted by its official `BasicFactory`, built with
`@bloxchain/contracts` 2.0.0 and `@bloxchain/sdk` 2.0.2 at the addresses those packages declare.

This is a **testnet demo on Arbitrum Sepolia, run on 6 December 2026**, with test wallets. The live agent on
Hedera mainnet is unchanged: it still checks its leash in its own code.

## How it fits together

```
                          Arbitrum Sepolia
  agent wallet ── asks for a raise or an heir ──┐
  agent wallet ── signs a cut ─▶ broadcaster ───┤     ┌──────────────────┐   only the    ┌────────────┐
  owner wallet ── cancels, or signs an early ───┼────▶│ governed account │── account ───▶│ leash book │
                  approval                      │     │ (BasicAccount)   │   may write   │ (ours)     │
  anyone ─▶ court gate ── settles a held ───────┤     └──────────────────┘               └────────────┘
            (ours)        request               │
  anyone else ──────────────── rejected ────────┘
               │
               └─ asks ─▶ court contract ◀── a challenger files a case (Kleros test court)
```

- **The leash book** ([contracts/LeashBook.sol](contracts/LeashBook.sol), ours) stores the leash and the hash
  of the judgement version in the seat. Only the governed account may write to it. It has three functions:
  `cut` refuses any call that raises a limit, lowers the security floor or loosens the loss stop; `raise` sets
  a longer leash; `handover` seats a new judgement version.
- **The governed account** decides who may call which of the three, and when the call takes effect. Nothing
  else is on its allowlist: no other function, no other target.
- **The court gate** ([contracts/CourtGate.sol](contracts/CourtGate.sol), ours) holds one narrow role on the
  account: it may approve or cancel a held `raise` or `handover`, and nothing else. It does so only as a court
  contract on Kleros's test court answers. See [the court gate](#the-court-gate-kleros-in-the-reviewing-seat).

| Who | May | Takes effect |
| --- | --- | --- |
| The agent | cut its own leash (it signs; the broadcaster submits) | at once |
| The agent | ask for a raise or for a handover | never by itself: the request waits on hold for a day |
| The owner | cancel a held request | at once |
| The owner | approve a held request | after the hold, or early with a signature the broadcaster submits |
| Anyone | challenge a held request in the court | while the case runs, the gate settles nothing |
| Anyone, through the court gate | have a held request settled | approved once its hold has ended, unless a case is running or the court said stop; cancelled at once when the court said stop |
| The broadcaster | submit what the owner or the agent signed | it can start nothing alone |
| Anyone else, anything else on the leash book | nothing | the account rejects the call |

Nobody can run a `raise` or a `handover` at once: the two functions were registered on the account without
that path, so no role can be given it. Only the owner could change that, by registering the function again.

**What the gate changed.** In the first run, below, only the owner could let a held request through. Since the
gate was given its role (6 December 2026, 07:51 UTC), a held raise or handover that nobody challenges and the
owner does not cancel passes when its hold ends: anyone may then ask the gate to carry it out. That is
Stakeout's own rule on Hedera, where an unchallenged request comes into force. The owner still outranks the
court: it can cancel a held request, approve it early, or take the gate out of its role.

The account also keeps the protocol's own powers, which this demo leaves as they come. The owner changes the
set-up (allowlist, roles, the hold) with signed batches that the broadcaster submits. The recovery wallet can
ask to take the ownership over, and gets it after a day unless it withdraws the request itself.

Two independent checks were run on a local copy of the network. The first, of the set-up before the gate,
tried the ways by which the agent's wallet and the broadcaster's, working together, might run a `raise` or a
`handover` at a time when only the owner could approve. The account refused each one. The second, of the
gate, found that it can only approve or cancel a held `raise` or `handover` on the leash book, never before
the hold has ended, and that taking its wallet out of its role stops it. It also found what the gate does not
protect against; those points are under [Limits](#limits).

## How the protocol's parts are used

- **The official mint.** `scripts/lib/flow.ts` reads `official-deployed-addresses.json` from
  `@bloxchain/contracts`, checks that the network is an official one, and calls `BasicFactory.cloneBlox` through
  the SDK. The account is a clone of the audited `BasicAccount`; no protocol file is copied or changed here.
- **The allowlist** (one owner-signed batch, `guardConfigBatchRequestAndApprove`): registers the three functions
  of the leash book and lists the book as their only target. `cut` is registered with the signed
  request-and-approve actions only. `raise` and `handover` are registered with request, approve, cancel and the
  signed approval, and without request-and-approve.
- **The roles** (one owner-signed batch, `roleConfigBatchRequestAndApprove`): a new role for the agent with
  `SIGN_META_REQUEST_AND_APPROVE` on `cut` and `EXECUTE_TIME_DELAY_REQUEST` on `raise` and `handover`; the owner
  gets approve, cancel and the signed approval on `raise` and `handover`; the broadcaster gets the matching
  submit actions. The account checks every call on two things, the function to run and the entry point it came
  through, so each grant is made on both.
- **Signed approvals** use the protocol's EIP-712 meta-transactions (`MetaTransactionSigner`).
- **Rejected calls** are sent on purpose, with fixed gas and after a dry run that confirms the expected error,
  so that each refusal is a transaction anyone can look up.

## The first run on Arbitrum Sepolia (6 December 2026)

- Governed account: [`0x098A081Cd305419CC5E87B2d213F4182FEe60b44`](https://sepolia.arbiscan.io/address/0x098A081Cd305419CC5E87B2d213F4182FEe60b44)
- Leash book: [`0xe7d22fbfbe0040823173e2c52ce82b06c9d05b88`](https://sepolia.arbiscan.io/address/0xe7d22fbfbe0040823173e2c52ce82b06c9d05b88)
- Official `BasicFactory` that minted the account: [`0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8`](https://sepolia.arbiscan.io/address/0xd0B7fb73518a6F02A06213c909EcB9F410C48Da8)

| Result | What happened | Transaction |
| --- | --- | --- |
| Set-up | The governed account is minted by the official `BasicFactory` (hold: one day) | [0x2d1be658…](https://sepolia.arbiscan.io/tx/0x2d1be658146bbe118fdf1c266fdb1645f8099f017f6ba25ac317d305b1bd97fd) |
| Set-up | The leash book is deployed with the tier 1 leash ($500) and the first judgement version | [0x1c0a2f57…](https://sepolia.arbiscan.io/tx/0x1c0a2f570d54480878713110dd328289ff878041b3cfa6132357facad0f7026f) |
| Set-up | The allowlist: `cut`, `raise`, `handover`, on the leash book only | [0x66c92804…](https://sepolia.arbiscan.io/tx/0x66c92804bc74529630dc2a95edd704f3be9fdc8fef200113bf313422ecfdd0b1) |
| Set-up | The roles: what the agent, the owner and the broadcaster may each do | [0x3716ad61…](https://sepolia.arbiscan.io/tx/0x3716ad618b6bdcecf33fb782f9015f2036feec8ee17103b89b09578eeb051202) |
| Held | The agent asks for tier 2 ($1,000). Request 3 goes on hold | [0x30dc5644…](https://sepolia.arbiscan.io/tx/0x30dc5644c5038308e61ef1c3385b5788545bc42b69f12a81af9731fa043cfe53) |
| Cancelled | The owner cancels request 3 during the hold | [0x3df67469…](https://sepolia.arbiscan.io/tx/0x3df67469857bb802bbefea5b0d4d3f182ded4350dc91da68e6db922441db94ca) |
| Held | The agent proposes its heir (a new judgement version). Request 4 goes on hold | [0x72db3c14…](https://sepolia.arbiscan.io/tx/0x72db3c14ce7be97f3fce854df28a461e000e0fc4f70c7121bd837bad2de980a6) |
| Approved early | The owner signs an approval, the broadcaster submits it, the handover takes effect | [0x6f681eb9…](https://sepolia.arbiscan.io/tx/0x6f681eb9df292a778b431bb531183aee24e495a08d3c47ab8c30ea051a45bc43) |
| **Allowed at once** | The agent cuts its own leash, $500 to $250. No hold (request 5) | [0x12549929…](https://sepolia.arbiscan.io/tx/0x12549929fa6edaa6a7bdf293cf4cf62f5ee36b13f8374937f86ec1e02e7e4451) |
| Refused by the book | A "cut" that asks for $1,000. The transaction is mined; the leash book reverts inside it and the account records request 6 as failed | [0xd52a0aeb…](https://sepolia.arbiscan.io/tx/0xd52a0aeb0f33b7f7e11fe3b1173df2fe8b4e04f65a06c49d0d1b56d44157321d) |
| **Rejected** (reverts) | The agent asks the account to call an address that is not on the allowlist: `TargetNotWhitelisted` | [0x3a017628…](https://sepolia.arbiscan.io/tx/0x3a01762846fdb3130974c1df604c6e8e8f2ea5e60ed9da576fdf92cbb7109173) |
| Held | The agent asks for tier 1 ($500) back. Request 7 is left on hold | [0x3acbb152…](https://sepolia.arbiscan.io/tx/0x3acbb1526d8efef7ab1bdc41d3a465658c7a2283210e8745d2ad18cd2b12f8e5) |
| **Rejected** (reverts) | The agent tries to approve its own request 7: `NoPermission` | [0x56c25304…](https://sepolia.arbiscan.io/tx/0x56c253043d1db0725967072e07ec708c704b3f179be89fdbfd009a8e9261c8a4) |

The full record, with every hash, block and gas figure, is in
[deployments/arbitrum-sepolia.json](deployments/arbitrum-sepolia.json). The whole run used 28.2 million gas,
16.2 million of it the mint.

The leash values are the tiers of [POLICY.md](../POLICY.md) section 5 (tier 1: $500 in all, grade A $500,
grade B $300, grade C $100; tier 2: $1,000 with the same shares), in US cents. The two judgement versions are
the folders under [brains/](../brains).

## The court gate: Kleros in the reviewing seat

Stakeout's rule is that a request comes into force unless somebody challenges it, and that a court decides a
challenge. The governed account alone cannot say that: on it, a held request waits for an approval for ever.
The court gate adds it without any change to the account, because the protocol lets a contract hold a role.

- **The gate** has no owner, no upgrade and no money. Its account and its court are fixed when it is deployed.
  Anyone may call `settle(request number)`. The gate asks the court contract about that request, by an id it
  derives itself (the account's address, a dash, the request's number), and then:
  - a case is running: it refuses (`InCourt`);
  - the court ruled "Stop it": it cancels the request on the account, at once;
  - otherwise: it approves the request. The account itself refuses that until the hold has ended
    (`BeforeReleaseTime`), so an unchallenged request passes when its hold ends and not before.
- **The court contract** is the repository's own [LeashDispute](../contracts/src/court/LeashDispute.sol),
  unchanged, on court 8 of Kleros v2 on Arbitrum Sepolia. It is deployed for this demo with a case page
  written for held requests ([court/held-request-template.json](court/held-request-template.json)).
  The jurors answer one question: *should this request be stopped before it takes effect?* They stop it when
  the request on the account is not what the agent posted on its Hedera topic, when it breaks the rules for
  asking in [POLICY.md](../POLICY.md) section 5, or when its promise is already false. Otherwise they let it
  pass. The agent's side posts a bond per case, which a "Stop it" ruling pays to the challenger; a challenger
  pays the court's fee and a deposit.
- **The role** (one owner-signed batch): a new role that holds the gate alone, with approve and cancel on the
  leash book's `raise` and `handover` and on the account's two matching entry points.
  `npx tsx scripts/gate.ts undo` is the owner's way back: it takes the gate's wallet out of the role, and every
  settle is refused from then on.

### The gate's real run (6 December 2026)

- Court gate: [`0xfBdCC4EAC9D47Fe87d282F931D847c3302A8C423`](https://sepolia.arbiscan.io/address/0xfBdCC4EAC9D47Fe87d282F931D847c3302A8C423)
- Court contract for held requests: [`0xA6b3BDD9aB7E95e426D3DF07A1201Afb863fA5B5`](https://sepolia.arbiscan.io/address/0xA6b3BDD9aB7E95e426D3DF07A1201Afb863fA5B5)

| Result | What happened | Transaction |
| --- | --- | --- |
| Set-up | The court contract for held requests is deployed by the agent's side, which posts a bond for two cases | [0x7eade118…](https://sepolia.arbiscan.io/tx/0x7eade118f7d820b017d3537ce3c4b2b3e7a84ee7bfb13b99381efa1ed85ae83c), [0x68747de8…](https://sepolia.arbiscan.io/tx/0x68747de84df19f7d4d512cdc1898114f02e97961b14e1f265677f3d3d32fd0ad) |
| Set-up | The court gate is deployed for the account and that court | [0x04ba334f…](https://sepolia.arbiscan.io/tx/0x04ba334f9517c937b0f21002f1cd1a5f613df030fde6c998b0d6badaeacf527b) |
| Challenged | A challenger (a wallet with no role on the account) files a case about request 9, the tier 3 request that came from Hedera. Grounds: the agent posted two leash requests 98 seconds apart, and it has no record that earned the tier. [Case 248](https://v2-testnet.kleros.builders/#/cases/248/overview) | [0x4dead9f5…](https://sepolia.arbiscan.io/tx/0x4dead9f55f8bc97647353407405f8aa5faf7285e299433fd6e29c9e42edf1c37) |
| Set-up | The owner gives the gate its role on the account (request 10) | [0x98291b61…](https://sepolia.arbiscan.io/tx/0x98291b6192ef6ef4625546ae8db307ec54e345a6855d9bc66172bcf45804b69c) |
| **Rejected** (reverts) | A settle of request 9 is sent while the case runs. The gate refuses it: `InCourt` | [0x0dc0f6eb…](https://sepolia.arbiscan.io/tx/0x0dc0f6eb940fbfe9fa3b3114c917745a8ada87b76a992f4cc8c921dae3cb9053) |
| Ruled | The court rules "Stop it", 73 minutes after the filing (08:44 UTC) | [case 248](https://v2-testnet.kleros.builders/#/cases/248/overview) |
| **Stopped** | A settle of request 9 is sent again. The gate cancels the request on the account; the leash stays at $1,000 | [0xff99956b…](https://sepolia.arbiscan.io/tx/0xff99956b606cd5a468ab275ac01a049eb8b87361fda83bf53a5600bfb7130f4d) |

The challenge was filed by the demo's own challenger wallet, and says so in its text. The case page, the
evidence and the jurors' votes are public on the court's site. The relay then told the Hedera topic, and the
test agent asked again: that request (number 11) is on hold and open to challenge, see the relay's table
below. By the case page's rules it could be stopped on the same grounds; nobody has challenged it, and the
court contract holds bond for one more case. The gate's other branch, an unchallenged request passing when its hold ends, was run only in the
rehearsal on a local copy, where the clock can be moved: on the real account the hold is one day.

## The relay: a request from Hedera, the decision back

The agent lives on Hedera and asks for a longer leash there, with a `proposal` message on its governance topic.
The governed account is on Arbitrum Sepolia, because that is where the protocol is officially deployed. A small
relay ([scripts/relay.ts](scripts/relay.ts)) joins the two. It changes nothing in the agent: the agent posts
its request as it always does, and its own rules (`reduceGovernance` in `src/log/governance.ts`) still decide
what is in force for it.

```
  Hedera testnet                                      Arbitrum Sepolia
  agent posts a request  ──▶  relay (agent's wallet)  ──▶  request on hold on the account
  on its governance topic                                  │
                                                           ▼  the owner, or the court gate,
                                                           │  approves or cancels
  owner's `bypass` (approved)   ◀──  relay (owner's   ◀──  the account's decision
  or `challenge` (cancelled)         Hedera key)
```

- **Requests.** `relay.ts requests` reads the topic. Each waiting request of the agent's that the leash book
  can hold is opened on the account as a `raise` (or a `handover` for an heir) by the agent's wallet, and goes
  on hold there. A request that also changes something the book does not hold (the data budget, paid sources,
  lookup tools) is not carried, because the approval on the account would not have covered it.
- **Decisions.** `relay.ts decisions` reads the account. When a carried request was approved (by the owner, or
  by the court gate after its hold), the owner's key posts a `bypass` on the topic, the message the agent's
  rules already have for "the owner ends the waiting period", and the request comes into force on Hedera too.
  When it was cancelled (by the owner, or by the court gate after a "Stop it" ruling), or the book refused it,
  the owner's key posts a `challenge`, so the request can never come into force by silence. While the request
  is on hold, nothing is posted. Before posting anything, the relay checks that the request on the account is
  the very call it opened, argument for argument.
- **Silence.** On Hedera an unchallenged request comes into force when its challenge period ends. On the
  account it passes when its one-day hold has ended and somebody asks the court gate to settle it. The two
  clocks are not the same, so the demo's topic is read with a challenge period of 30 days, far longer than the
  account's hold, and the test agent writes the same end into each request. Within the demo, a request comes
  into force on Hedera only through the decision on the account.

The relay is a command, not a service: each run does one pass and stops. Whoever runs it is trusted to run it
honestly, as the owner already is: the half that carries requests signs only with the agent's wallet, and the
half that carries decisions signs only with the owner's Hedera key.

### The relay's real run (6 December 2026)

Hedera testnet, a log made for this demo: governance topic
[`0.0.11758218`](https://hashscan.io/testnet/topic/0.0.11758218), owner
[`0.0.11757522`](https://hashscan.io/testnet/account/0.0.11757522), test agent
[`0.0.11758124`](https://hashscan.io/testnet/account/0.0.11758124) (the same keys as the owner's and the
agent's wallets on Arbitrum Sepolia). The test agent holds no money and says so in each request.

| Where | What happened | Transaction |
| --- | --- | --- |
| Hedera | The owner signs the first leash on the topic: $250, what the leash book held | [message 1](https://hashscan.io/testnet/transaction/1796540127.643066290) |
| Hedera | The test agent asks for tier 2 ($1,000) | [message 2](https://hashscan.io/testnet/transaction/1796540141.022961444) |
| Arbitrum | The relay opens it on the account with the agent's wallet. Request 8 goes on hold | [0x14a630fe…](https://sepolia.arbiscan.io/tx/0x14a630feed62392b01d959b1403e68596e2a4fb60f9affc9255904b7ae095ddf) |
| Arbitrum | The owner approves request 8 early. The leash book goes from $250 to $1,000 | [0x620c62b1…](https://sepolia.arbiscan.io/tx/0x620c62b1346822f4d03fd3a24ebe515c622cec877a4bae8e5eeda2877a9e6ed7) |
| Hedera | The relay posts the owner's `bypass`. By the agent's own rules, $1,000 is now in force on the topic | [message 3](https://hashscan.io/testnet/transaction/1796540175.582953878) |
| Arbitrum | The owner cancels request 7 of the first run ($500), which was out of date by then | [0xd1ee29d3…](https://sepolia.arbiscan.io/tx/0xd1ee29d317c0d0b32f35d8b9d48b886fdbfbf75576456827367b2eb20acbff23) |
| Hedera | The test agent asks for tier 3 ($2,500) | [message 4](https://hashscan.io/testnet/transaction/1796540239.304889168) |
| Arbitrum | The relay opens it on the account. Request 9 goes on hold | [0x61948048…](https://sepolia.arbiscan.io/tx/0x61948048b9f76cf4a274e0565c339c76d94051609789075684dd708312ad3ace) |
| Arbitrum | Request 9 is challenged, the court rules to stop it, and the court gate cancels it ([the gate's run](#the-gates-real-run-6-december-2026)) | [0xff99956b…](https://sepolia.arbiscan.io/tx/0xff99956b606cd5a468ab275ac01a049eb8b87361fda83bf53a5600bfb7130f4d) |
| Hedera | The relay posts the owner's `challenge`, so the request can never come into force on the topic by silence | [message 5](https://hashscan.io/testnet/transaction/1796546758.603617104) |
| Hedera | The test agent asks for tier 3 ($2,500) again | [message 6](https://hashscan.io/testnet/transaction/1796546779.663425104) |
| Arbitrum | The relay opens it on the account. Request 11 goes on hold until 7 December, 08:46 UTC, open to challenge | [0xed06f384…](https://sepolia.arbiscan.io/tx/0xed06f384c80b4d31209e45208462cd99cc45a536693efa72f2e59060dec1c388) |

The record is [deployments/hedera-testnet.json](deployments/hedera-testnet.json). Anyone can read both sides
now, with no key:

```
npx tsx scripts/relay.ts state
```

It prints the leash in force on the topic, the leash in the book, whether they agree, and each carried request
with its links on both networks.

## Running it

Needs Node 24, Foundry with the Solidity compiler 0.8.35 (the version the protocol pins), and the repository's
own packages installed at the root (`npm ci` there), because the scripts read keys through the repository's
loader, `src/keys.ts`.

```
cd governed
npm ci --ignore-scripts
forge build
forge test
```

A full rehearsal on a local copy of the network, with keys made for the run and thrown away:

```
anvil --fork-url https://sepolia-rollup.arbitrum.io/rpc --port 4640 --hardfork cancun --gas-limit 200000000
npx tsx scripts/rehearse.ts
```

It mints through the official factory as it stands on the network, so it proves the same calls as the real run.

The real run. Put three test keys in the operating system keyring the way [docs/runbook.md](../docs/runbook.md)
makes the agent's key, give the owner 0.01 test ETH (it passes 0.004 to each of the two other wallets; the whole
run costs about 0.0006), then:

```
GOVERNED_OWNER_KEY=<keyring entry> GOVERNED_AGENT_KEY=<keyring entry> \
GOVERNED_BROADCASTER_KEY=<keyring entry> GOVERNED_RECOVERY_ADDRESS=<address> \
npx tsx scripts/live.ts
```

It refuses any chain but Arbitrum Sepolia and any local node, writes each step to
`deployments/arbitrum-sepolia.json` as it goes, and skips the steps already there when started again. A
transaction that was sent but whose result was never recorded stops the next run with its hash, so that step
is not sent a second time.

The relay, rehearsed on the same local copy (the Hedera side is the repository's own test double of a topic,
so it needs no key):

```
npx tsx scripts/rehearse-relay.ts
```

The relay for real, on Hedera testnet and Arbitrum Sepolia, with the same variables as above. The owner's and
the agent's keys sign on Hedera too, so the owner's address needs a little test HBAR:

```
npx tsx scripts/hedera-demo.ts accounts        # the agent's Hedera account, paid for by the owner
npx tsx scripts/hedera-demo.ts topics          # a log for the demo, created by the agent
npx tsx scripts/hedera-demo.ts first-leash     # the owner signs what the leash book holds
npx tsx scripts/hedera-demo.ts propose --tier 2
npx tsx scripts/relay.ts requests              # Hedera to the account
npx tsx scripts/relay.ts approve <request id>  # the owner's step (or: cancel <request id>)
npx tsx scripts/relay.ts decisions             # the account back to Hedera
npx tsx scripts/relay.ts state
```

The court gate, rehearsed on a local copy (it deploys the court contract there as the real run does, files
cases, and delivers each ruling as the court would). Build the court contract first: `forge build` in
`contracts/` at the repository root.

```
npx tsx scripts/rehearse-held-case.ts
```

The court gate for real. The challenger is one more test wallet, with no role on the account:

```
npx tsx scripts/gate.ts court --cases 2 --send   # the court contract for held requests, and the bond
npx tsx scripts/gate.ts deploy                   # the gate
npx tsx scripts/gate.ts role                     # the owner seats the gate
GATE_CHALLENGER_KEY=<keyring entry> npx tsx scripts/gate.ts challenge --request <n> --reason "<why>" --send
npx tsx scripts/gate.ts status --request <n>     # reads only
npx tsx scripts/gate.ts settle --request <n>     # anyone may; refused while a case runs or the hold lasts
npx tsx scripts/gate.ts undo                     # the owner takes the gate out of its role
```

## What is in this folder

| Path | What it is |
| --- | --- |
| `contracts/LeashBook.sol`, `test/LeashBook.t.sol` | The leash book and its tests |
| `scripts/lib/values.ts` | The leash tiers, the judgement versions and the names used on the account |
| `scripts/lib/book.ts` | The leash book's interface for the scripts |
| `scripts/lib/flow.ts` | Every step: mint, deploy, allowlist, roles, and the actions |
| `scripts/rehearse.ts`, `scripts/live.ts` | The rehearsal and the real run |
| `scripts/owner.ts` | The owner cancels a held request |
| `contracts/CourtGate.sol`, `test/CourtGate.t.sol` | The court gate and its tests |
| `court/held-request-template.json` | The case page the jurors read for a held request |
| `scripts/lib/gate.ts`, `scripts/lib/held-court.ts`, `scripts/gate.ts` | The gate's steps: the court contract, the gate, its role, a challenge, a settle, the undo |
| `scripts/rehearse-gate.ts`, `scripts/rehearse-held-case.ts` | The gate's rehearsals on a local copy |
| `scripts/lib/hedera-side.ts`, `scripts/hedera-demo.ts` | The Hedera side of the demo: accounts, a log of its own, the first leash, the test agent's requests |
| `scripts/lib/relay.ts`, `scripts/relay.ts` | The relay: requests to the account, decisions back, and the state of both sides |
| `scripts/rehearse-relay.ts` | The relay's rehearsal on a local copy |
| `scripts/page-record.ts` | Writes the data file the website's page reads, from the records |
| `deployments/` | The records of the real runs |

Third-party code: the Bloxchain Protocol's contracts and SDK come from npm (`@bloxchain/contracts`,
`@bloxchain/sdk`), with `viem`; the court gate also imports OpenZeppelin's `Strings`, which the protocol's
package brings with it. None of their files is kept in this repository. Everything in this folder was written
for this project.

## Limits

- A demo on a test network with test wallets. Nothing here moves money, and the live agent does not read it.
- The hold is one day, the shortest the official `BasicAccount` allows. Stakeout's own challenge period on
  Hedera is four hours.
- On the account, a request that nobody approves stays on hold. On Hedera, a request that nobody challenges
  comes into force. The relay's demo bridges that with a long challenge period on its own topic (see above).
- The relay is run by hand and trusted like the owner. It carries what happened; it proves nothing to either
  chain. A message bridge between the two networks, or the protocol on Hedera, would remove it.
- Only the agent's wallet can open a request. It can open as many as it likes. If that wallet is lost, the
  owner first has to give the role to a new one.
- The court gate is a demo of the idea, with gaps a real one must close:
  - **The court does not yet bind the agent.** In this demo the agent's own wallet holds the court contract's
    agent-side seat and posts its bond. Nobody can file a case while less than one case of bond is free, and a
    request nobody can challenge passes after its hold. So the agent's side could let the bond run out,
    withdraw it with a day's notice, or file a weak case about its own request to occupy the court (it gets
    its own bond and deposit back and pays only the court's fee). What still stops such a request is the
    owner's cancel; anyone can also post bond for the agent's side. A real gate needs that seat held by a
    wallet the agent does not control, must refuse to approve while the court cannot take a case, and must
    open a fresh window for challenges after each ruling.
  - The hold is the whole window for challenges. Once a request has passed, a later ruling changes nothing.
    After a ruling that does not stop a request, or a court that refuses to rule, the request passes as soon as
    its hold has ended.
  - A court that never rules leaves a challenged request where it is; only the owner can then decide it.
  - A challenger can file again after each case that does not stop the request, and so keep it in court, for
    the court's fee each time. The owner can cut that short.
  - Request numbers are predictable, so a case can be filed about a request before it exists.
  - A `raise` sets the whole leash. A raise on hold is not cancelled by a cut made meanwhile: when it passes,
    it sets the leash it asked for.
  - The undo takes the gate's wallet out of its role; the role and its grants stay on the account, two of them
    for good (the protocol does not let a grant on its own entry points be taken back).
  - The scripts recognise the court contract by what its getters answer (its arbitrator, its registry, its
    case page), not by its code. The independent check compared the deployed court and gate with the compiled
    contracts once, by hand; a real set-up should do that in the script.
  - The gate's contract tests (`forge test`) run against stand-ins for the account and the court. The real
    account and the real court contract are exercised by the rehearsals on a local copy and by the real run.
  - `gate.ts settle --send-refusal` checks at one block and sends at the next. It is for showing a refusal
    while a case is plainly running; near a ruling or the end of a hold the call could go through instead.
- The broadcaster submits the owner's signed approvals and set-up batches, so a broadcaster that stops working
  delays them. The owner can still cancel a request, or approve it after the hold, with its own transactions.
- The fixed gas limits in the scripts fit today's fees on Arbitrum Sepolia. The rehearsal on a local copy does
  not count the network's charge for posting data, which is zero today.
- The account answers some of its read functions only to a wallet that holds a role. The website reads a held
  request by naming the owner's address as the caller of a read-only call, and the court's state through the
  gate's open `preview`; it signs and sends nothing.
