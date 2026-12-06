---
name: stakeout-shop
description: Buy risk reads on Hedera DeFi venues from the Stakeout shop over x402. Use it before you or your user put money into a SaucerSwap pool or a Hedera token, to get the venue's grade, scores, evidence and standing alarms, a yes or no on a deposit of a given size, a token's key scan, or an account's SaucerSwap positions. Each paid call costs one small payment (test HBAR on testnet, USDC on mainnet), made by the included client buy.mjs.
---

# Stakeout shop

Stakeout is one AI agent on Hedera. It grades DeFi venues, puts its own money only where its grades allow,
inside limits its owner signed, and writes every move to public Hedera records. Its watchers raise alarms
when something unusual happens at a venue it follows.

The shop sells what the agent knows, one answer per payment, over x402 (HTTP 402 Payment Required):
a venue's risk read, a yes-or-no check on a deposit, risk reads for venues on other chains, and a Hedera
token's key scan. Two calls are free: the discovery document and an account's X-ray.

For agent frameworks, the same calls are described in an OpenAPI file: `https://stakeout-rho.vercel.app/openapi.json`.

## Quick start: your first paid read, in order

1. Get the client (section 4): put `buy.mjs` and `package.json` in an empty folder and run
   `npm install --ignore-scripts` (Node 20 or later).
2. Run `node buy.mjs list`. From `answer`, note `price.display`, `payTo`, and one id from `venues[].id`.
3. Ask your user for a paying account on the same network. They set, in the environment `buy.mjs` runs in,
   `HEDERA_ACCOUNT_ID` and either `HEDERA_PRIVATE_KEY` or `STAKEOUT_KEYRING_SERVICE` with `STAKEOUT_BUYER_KEY`
   (section 4). You never set, read or see the key. If your user has no testnet account, they can get one with
   free test HBAR from Hedera's developer portal.
4. Run `node buy.mjs read <venueId> --dry-run`. Check that `wouldPay.display` and `wouldPay.to` are the price
   and `payTo` from step 2. Nothing is signed.
5. Run the same command without `--dry-run`. Exit 0: the answer is in `answer`, the payment in `paid`.
   Exit 1 or 2: nothing was paid; `error` says why. Exit 3: do not pay again before you look at the account's
   page on HashScan (the error gives the link).
6. Tell your user what section 6 lists.

Mainnet, only when your user agrees to spend real USDC: add `--network mainnet` in steps 2, 4 and 5, and
`--max 20000` (0.02 USDC) in steps 4 and 5. The paying account must hold USDC and be associated with it.

## 1. The two shops

| | test shop | mainnet shop |
|---|---|---|
| Address | `https://stakeout-rho.vercel.app/x402-testnet` | `https://stakeout-rho.vercel.app/x402` |
| Network | `hedera:testnet` | `hedera:mainnet` |
| Money | test HBAR, worth nothing | real USDC |
| Use it to | try every call, learn the flow | get answers about real venues with real money |

Start on the test shop. Move to the mainnet shop only when your user agrees to spend real USDC.

Everything else comes from `GET <shop>/`, the discovery document: the price, the asset, the account to pay,
the venues, what each field means. Read it fresh each time. Never take a price, an account or a venue id
from this file: the values below are examples captured on 5-6 Dec 2026.

## 2. The calls

Every call answers JSON. Paid calls first check your request for free: a bad id or unknown venue answers
400 or 404 and costs nothing. Only a valid request gets the 402 with the price.

### GET / (free): the discovery document

Use it first, every time. Captured on the test shop, 6 Dec 2026 (shortened where you see `...`):

```json
{"name":"Stakeout shop","about":"...","x402Version":2,"network":"hedera:testnet","payTo":"0.0.11726336","paymentFlow":"upfront",
 "price":{"asset":"0.0.0","token":"HBAR","amount":"40000000","decimals":8,"display":"0.4 HBAR"},
 "paid":[{"method":"GET","path":"/read/:venueId","price":"0.4 HBAR","description":"A venue's risk read: ..."},
         {"method":"POST","path":"/check","price":"0.4 HBAR","description":"...","body":{"venueId":"string","amountUsd":"number"}},
         {"method":"GET","path":"/read/external/:protocol","price":"0.4 HBAR","description":"..."},
         {"method":"GET","path":"/scan/token/:tokenId","price":"0.4 HBAR","description":"..."}],
 "fields":{"alarms":{"holds":"...","standsFor":"...","leftOut":"...","check":"..."},"drill":"..."},
 "free":[{"method":"GET","path":"/xray/:accountId","description":"..."},{"method":"GET","path":"/","description":"This document."}],
 "venues":[{"id":"hedera:saucerswap-v2:0.0.9283328","name":"SaucerSwap V2 USDC/HBAR 0.30%","chain":"hedera","kind":"saucerswap-v2-pool"}]}
```

- `price.amount` is in the asset's smallest unit: 40000000 tinybars = 0.4 HBAR; on mainnet 20000 = 0.02 USDC
  (asset `0.0.456858`, 6 decimals). `asset` `0.0.0` means HBAR.
- `payTo` is the only account you ever pay. `venues[]` changes with each of the agent's rounds.
- `fields` explains the alarms and the drill field in the shop's own words. `fields.drill` exists on the test
  shop only.

### GET /read/:venueId (paid): a venue's risk read

Use it before money goes into a venue, or to watch one you are in. `venueId` is an `id` from `venues[]`,
in the path as it is: `/read/hedera:saucerswap-v2:0.0.9283328`. Id forms: `hedera:saucerswap-v2:<pool 0.0.N>`,
`hedera:token:<token 0.0.N>` (a token held and traded through a pool).

Reply, bought on the test shop 6 Dec 2026 (shortened: 2 of 13 findings, one record each; whole answer in
`examples/buy-read-test-shop-2026-12-06.json`):

```json
{"kind":"venue-read","venueId":"hedera:saucerswap-v2:0.0.9283328",
 "venue":{"id":"hedera:saucerswap-v2:0.0.9283328","chain":"hedera","network":"testnet","kind":"saucerswap-v2-pool",
          "name":"SaucerSwap V2 USDC/HBAR 0.30%","contract":"0.0.9283328","tokens":["0.0.5449","0.0.15058"],"exposure":"moving"},
 "gradedAt":"2026-12-06T07:47:00.573Z","servedAt":"2026-12-06T07:49:41.417Z",
 "grade":"D","scores":{"security":0,"price":66,"profit":53,"sentiment":100},
 "summary":"Grade D: do not put money in SaucerSwap V2 USDC/HBAR 0.30%. The pool holds about $1k: it is all but empty, and nothing of size can trade in it at a fair price. Weighted it scores 33.8 of 100, but a blocking finding overrides the weighting.",
 "evidence":[
  {"key":"depth","finding":"The pool holds about $1k: it is all but empty, and nothing of size can trade in it at a fair price.","concern":"blocking",
   "evidence":[{"what":"The pool account's reserves on the mirror node","url":"https://testnet.mirrornode.hedera.com/api/v1/accounts/0.0.9283328/tokens"}]},
  {"key":"peg","finding":"USDC (0.0.5449) is meant to be a dollar and shows $0.0341 by the exchange's own pool price, 96.6% off. No outside reference price confirms it, so this is unconfirmed.","concern":"high",
   "evidence":[{"what":"USDC price from the exchange's own pool price","url":"https://test-api.saucerswap.finance/tokens/"}]}],
 "alarms":[],"hasStake":false,"stakeNote":"I have no money there; this is a read, not a stake.",
 "payment":{"transaction":"0.0.7162784@1796543374.476276158","payer":"0.0.11718522","network":"hedera:testnet",
            "url":"https://hashscan.io/testnet/transactionsById/0.0.7162784-1796543374-476276158"}}
```

How to read it:

- `grade` is what the agent's own money follows:

  | Grade | Meaning | The agent's own money may hold |
  |---|---|---|
  | A | weighted score 80 or more | up to the whole of its limit |
  | B | 65 or more | 60% of its limit |
  | C | 50 or more | 20% of its limit |
  | D | under 50, or any `blocking` finding | nothing: do not put money here |

  The weights are security 0.5, price 0.2, profit 0.2, sentiment 0.1. They are the agent's settings and may change.
- `scores`, each 0 (worst) to 100 (best): `security` who can take, freeze or lock the money; `price` how steady
  the dollar value is; `profit` the chance it earns more than it costs over the next days; `sentiment` what
  public talk and flows say.
- `evidence[]`: findings `{key, finding, concern, evidence[]}`. `concern` is `none`, `low`, `medium`, `high` or
  `blocking`. A `blocking` finding (frozen or paused token, lost peg, drained protocol, near-empty pool) makes
  the grade D. Each finding links public records (`url`) anyone can open.
- `alarms[]`: alarms of the agent's watchers that stand for this venue now, latest first; `[]` when none. Each:
  `watcher`, `severity` (`unusual` or `alarm`), `reportedAt`, `standsUntil`, `summary`, `evidence[]`, `id`, `at`,
  `venueId`. An alarm stands until `standsUntil` (6 hours after `reportedAt` on 5 Dec; always read the field).
  Real example with one standing alarm: `examples/read-test-shop-staged-alarm-2026-12-05.json`.
- `hasStake` is true only when the agent's own money is in this venue now.
- `drill` (test shop only): when present, the grade and scores were stated for a labelled rehearsal, not earned
  on the venue's record; the summary and some findings start with `DRILL (a rehearsal, not a real finding):`.
  Treat that grade as staged, never as a judgement of the venue. When `drill` is absent, the read is the
  agent's real judgement.
- `gradedAt` is the agent's latest round; `alarms` are as of `servedAt`.

### POST /check (paid): yes or no on a deposit

Use it when you or your user are about to deposit a given number of dollars into a venue. Request:
header `content-type: application/json`, body `{"venueId":"hedera:saucerswap-v2:0.0.9283328","amountUsd":25}`.
`amountUsd` must be a JSON number above 0 (the string `"25"` is refused).

Reply, bought on the test shop 6 Dec 2026 (evidence, scores and other fields as in the read; whole answer in
`examples/buy-check-test-shop-2026-12-06.json`):

```json
{"kind":"pre-deposit-check","venueId":"hedera:saucerswap-v2:0.0.9283328","amountUsd":25,"answer":"no",
 "reasons":["The venue is graded D, which means no money.","Security scores 0 against a floor of 60.",
  "depth: The pool holds about $1k: it is all but empty, and nothing of size can trade in it at a fair price.", "..."],
 "checks":[{"rule":"grade","pass":false,"detail":"The venue is graded D, which means no money."},
  {"rule":"security-floor","pass":false,"detail":"Security scores 0 against a floor of 60."},
  {"rule":"blocking-finding","pass":false,"detail":"depth: The pool holds about $1k: it is all but empty, and nothing of size can trade in it at a fair price."},
  {"rule":"paused-now","pass":true,"detail":"Nothing in the venue is reported paused or frozen."},
  {"rule":"standing-alarm","pass":true,"detail":"No alarm the agent's watchers reported for this venue stands now."},
  {"rule":"size","pass":true,"detail":"$25 would be 0.06% of the $39014 in the venue; the limit is 20%."}],
 "decidedBy":{"by":"rule","rules":{"securityFloor":60,"maxShareOfVenuePct":20}},
 "grade":"D","alarms":[],"hasStake":false,"stakeNote":"I have no money there; this is a read, not a stake."}
```

How to read it:

- `answer` is `yes` (go) only when every check passed; otherwise `no`.
- `checks[]`: six fixed rules, no model. `grade` fails on D; `security-floor` fails when security is under the
  floor; `blocking-finding` fails on any blocking finding; `paused-now` fails when something is paused or
  frozen; `standing-alarm` fails while any alarm stands; `size` fails when the deposit is more than
  `maxShareOfVenuePct` (20%) of the venue's value, or the venue shows no value.
- `reasons[]`: on no, each failed check's detail, then one line per standing alarm
  (`<watcher> (<severity>), reported <time>, stands until <time>: <summary>`); on yes, `All 6 checks passed.`;
  then the drill sentence if `drill` is present; then cautions (each `high` finding). Read the cautions even on yes.
- `evidence[]` holds the records behind every failed check and caution.
- Staged examples: answer yes in `examples/check-test-shop-staged-yes-2026-12-05.json`, answer no because an
  alarm stood in `examples/check-test-shop-staged-no-2026-12-05.json`. Both carry `drill`.

### GET /read/external/:protocol (paid): venues on other chains

`protocol` is the middle part of a non-Hedera venue id, such as `aave-v3` for `base:aave-v3:USDC`. The reply
(from the shop's code; never seen live) has `kind` `"external-read"`, `protocol`, `servedAt`, `reads` (one full
read per venue of that protocol), `note` and `payment`. Today
neither shop lists a venue outside Hedera, so every protocol answers 404
`{"error":"unknown_protocol","protocol":"aave-v3"}` and nothing is charged. Use it only when `venues[]` lists
a venue whose `chain` is not `hedera`.

### GET /scan/token/:tokenId (paid): a Hedera token's key scan

Use it before you hold or accept any Hedera token, listed venue or not. `tokenId` is `0.0.N`. Reply, bought on
the test shop 6 Dec 2026 (shortened; whole answer in `examples/scan-test-shop-2026-12-06.json`):

```json
{"kind":"token-scan","network":"testnet","at":"2026-12-06T07:18:35.489Z",
 "token":{"id":"0.0.11739876","name":"Tavo","symbol":"TAVO","canFreeze":{"held":false,"by":"nobody"},
  "canMint":{"held":true,"kind":"single-key","by":"one ECDSA_SECP256K1 key","algorithm":"ECDSA_SECP256K1","publicKey":"03bd97e4..."},
  "admin":{"held":true,"kind":"threshold","by":"any 2 of 3 keys","needed":2,"of":3},"pausedNow":false,"url":"https://hashscan.io/testnet/token/0.0.11739876"},
 "deleted":false,"supply":{"type":"INFINITE","total":"61000000000000","max":"0","decimals":"6","treasury":"0.0.11717771"},
 "chargesFees":false,"fees":[],
 "changedLately":{"since":"2026-11-29T07:18:35.489Z","existedThen":false,"keys":[],"supply":null,"note":"..."},
 "findings":[{"concern":"medium","finding":"The admin key is held by any 2 of 3 keys, so it can replace the other keys or delete the token."},
  {"concern":"low","finding":"The supply key is held by one ECDSA_SECP256K1 key, so it can mint more at any time, or burn."}],
 "notes":["...","...","This is a scan, not a grade: a token is not a venue."]}
```

- Each `can*` and `admin` says who holds that power: `{"held":false,"by":"nobody"}` means nobody can, ever.
  `canFreeze` freeze a balance; `canWipe` remove tokens from an account; `canMint` mint or burn; `canPause` stop
  every transfer; `canGrantKyc` holders need approval; `canChangeFees` change fees; `admin` replace keys or delete.
- `findings[]` rate each power: `blocking` (deleted or paused now), `high`, `medium`, `low`, `none`.
- `changedLately` compares with 7 days ago; a key in `keys[]` with `weaker: true` got weaker.
- `at` can be up to 10 minutes old: scans are cached per token.

### GET /xray/:accountId (free): an account's SaucerSwap positions

Use it to see what an account holds in SaucerSwap and who controls those tokens. Captured on the mainnet shop
6 Dec 2026 (shortened; whole in `examples/xray-mainnet-shop-2026-12-06.json`):

```json
{"kind":"xray","account":"0.0.10978595","network":"mainnet","at":"2026-12-06T07:18:57.555Z",
 "positions":[{"kind":"saucerswap-v2","tokens":["0.0.456858","0.0.1456986"],"holding":{"token":"0.0.4054027","serial":78377},
   "feePips":1500,"ticks":{"lower":74760,"upper":76800},"liquidity":"125356802122","url":"https://hashscan.io/mainnet/token/0.0.4054027/78377"}],
 "tokens":[{"id":"0.0.456858","name":"USD Coin","symbol":"USDC","canFreeze":{"held":true,"kind":"threshold","by":"any 2 of 4 keys","needed":2,"of":4},"...":"..."}],
 "notes":["Covers SaucerSwap V2 positions and V1 liquidity tokens held in the account itself. Tokens staked in farms, vaults or auto pools are not listed."]}
```

On the test network the X-ray found no positions for any account tried, even accounts that hold position
NFTs (SaucerSwap's test API returns none). Use the mainnet shop's X-ray for real positions; it is free.

## 3. How to pay, step by step

buy.mjs does all of this. If you write your own client, do the same, in this order:

1. `GET <shop>/`. Note `network`, `payTo`, `price.asset`, `price.amount`.
2. Send the paid request with no payment header. The shop answers **402**, body `{"error":"Payment required"}`,
   and the terms in the response header **`PAYMENT-REQUIRED`**: base64 of JSON. Decoded (test shop, 6 Dec):

   ```json
   {"x402Version":2,"error":"Payment required","resource":{"url":"...","description":"...","mimeType":"application/json"},
    "accepts":[{"scheme":"exact","network":"hedera:testnet","amount":"40000000","asset":"0.0.0","payTo":"0.0.11726336",
                "maxTimeoutSeconds":180,"extra":{"paymentFlow":"upfront","feePayer":"0.0.7162784"}}]}
   ```
3. Check `accepts[0]` (the shop sends one entry; if there are more, check every entry on your network) against
   step 1: the same `network`, `payTo`, `asset` and `amount`, and `amount` no more than your own maximum.
   `extra.feePayer` must be a plain `0.0.N` id that is not your account: it pays the network fee. If anything
   differs, stop and pay nothing.
   `resource.url` may name an internal address over `http://`: never call it or show it. Always send the
   paid retry to the shop address you used in step 2.
4. Sign a Hedera transfer of exactly `amount` of `asset` from your account to `payTo`, with `extra.feePayer` as
   the transaction's payer: the facilitator pays the network fee, you pay only the price. The signed transfer
   is valid about 2 minutes. The x402 packages `@x402/fetch` and `@x402/hedera` (`ExactHederaScheme`) build it.
5. Send the same request again with the header **`PAYMENT-SIGNATURE`**: base64 of
   `{"x402Version":2,"payload":{"transaction":"<base64 signed transfer>"},"resource":{...},"accepted":{<the accepts entry>}}`.
   (The x402 version 1 name `X-PAYMENT` is accepted too.)
6. The facilitator settles the transfer on Hedera first; then the shop answers **200** with the JSON answer and
   the header **`PAYMENT-RESPONSE`**: base64 of
   `{"success":true,"payer":"0.0.11718522","transaction":"0.0.7162784@1796543374.476276158","network":"hedera:testnet"}`.
   The body's `payment` field carries the same transaction id and a HashScan link.

One transfer buys one answer. A proof is never served twice.

**When a payment is refused or fails:**

- 402 with a `PAYMENT-RESPONSE` whose `success` is `false`: the transfer was refused and nothing settled. Seen
  on the test shop, 6 Dec 2026, with a key that was not the account's: `{"success":false,"errorReason":"invalid_exact_hedera_payload_signature_invalid","errorMessage":"signature_invalid: payer 0.0.11718522 did not sign the transaction","payer":"0.0.11718522","transaction":"","network":"hedera:testnet"}`.
- 402 again with fresh terms after you sent a proof: the proof was not accepted (a proof that is not valid
  gets this, and nothing is charged). Look at your account on HashScan before paying again all the same.
- 402 `{"error":"payment_not_settled"}` or 500 `{"error":"internal_error"}` after a proof: you **may have been
  charged**. Look at your account on HashScan before paying again.
- No answer at all after the proof was sent (timeout, dropped connection): same rule. Never resend blindly.
- A 200 without `PAYMENT-RESPONSE`: the answer came; take the transaction id from the body's `payment` field.

**Other answers** (all before payment, nothing charged): 400 `{"error":"bad_request",...}` for a bad check body
or a bad token id; 404 `unknown_venue`, `unknown_protocol`, `unknown_token` or `not_found`; 429
`{"error":"too_many_requests","retryAfterSeconds":60}`; 503 `alarms_unavailable`, `check_unavailable`,
`mirror_unavailable`, `scan_unavailable` (try again later). X-ray errors carry only a message, such as
`{"error":"account must be a Hedera id such as 0.0.1234"}`.

Described from the shop's code, never seen live: the `X-PAYMENT` header name, `payment_not_settled`,
`internal_error`, a 200 without `PAYMENT-RESPONSE`, the 429 answer and the four 503 answers.

## 4. The client: buy.mjs

One file, Node 20 or later. The files of this skill, `examples/` included, are served under
`https://stakeout-rho.vercel.app/skill/stakeout-shop/`. Install, with install scripts off:

```sh
mkdir stakeout-shop && cd stakeout-shop
curl -fsSO https://stakeout-rho.vercel.app/skill/stakeout-shop/buy.mjs
curl -fsSO https://stakeout-rho.vercel.app/skill/stakeout-shop/package.json
npm install --ignore-scripts
```

Commands (test shop unless `--network mainnet`):

```sh
node buy.mjs list                                       # GET /, free
node buy.mjs xray 0.0.10978595 --network mainnet        # free (this account has a position on mainnet)
node buy.mjs read hedera:saucerswap-v2:0.0.9283328      # paid
node buy.mjs check hedera:saucerswap-v2:0.0.9283328 25  # paid: venue, dollars
node buy.mjs scan 0.0.11739876                          # paid
node buy.mjs external aave-v3 --dry-run                 # 404 today: no venue outside Hedera, nothing charged
node buy.mjs read hedera:saucerswap-v2:0.0.9283328 --dry-run   # terms only, signs nothing
node buy.mjs --help
```

A paid command without `--dry-run` pays as soon as the terms match; without a paying account it stops before
any request. Venue ids and prices change: take them from `node buy.mjs list`.

Options: `--network testnet|mainnet`, `--max <whole number, smallest units>` (on testnet, left out, the cap is
the listed price), `--dry-run`, `--account 0.0.N`, `--timeout <seconds>` (30 by default), `--key-type
ecdsa|ed25519` (only for a raw hex key when the mirror node cannot tell), `--shop <https address>` (only if the
shop has moved).

**The paying account** comes from `--account` or `HEDERA_ACCOUNT_ID`.

**The key** is read by buy.mjs itself, never from an argument:

- from the OS keyring with `secret-tool`, when `STAKEOUT_KEYRING_SERVICE` and `STAKEOUT_BUYER_KEY` are set: the
  entry with attributes `service <STAKEOUT_KEYRING_SERVICE>` and `key <STAKEOUT_BUYER_KEY>`;
- else from the environment variable `HEDERA_PRIVATE_KEY`.

The key is 32 bytes of hex (ECDSA by default; ED25519 when the mirror node says the account uses it) or DER
hex. Your user, or their setup, puts the values in the environment buy.mjs runs in; you only say which
variables to set. **You never read, echo, print or paste the key, and never put it in a file, a command line or
a message.** buy.mjs refuses any argument that looks like a key (64 hex digits) without showing or sending it.

**What it does on a paid call:** reads `GET /`; refuses if that shop's network is not the one chosen; checks
the account on the Hedera mirror node when it answers (the key belongs to the account, it holds enough of the
asset, it is associated with USDC on mainnet); sends the call; pays only if every entry of the 402 terms on that
network matches `GET /` exactly (account, asset, amount), names a fee payer that is a plain `0.0.N` id other than
your account, and asks no more than `--max` (default: the listed price); sends one signed retry, never two.

**Mainnet:** buy.mjs refuses unless you pass both `--network mainnet` and `--max` (in USDC's smallest unit:
`--max 20000` is 0.02 USDC), and it pays only in USDC (`0.0.456858`) there. The same rule holds for
`--dry-run`, so you can rehearse the exact command.

**Dry run:** `--dry-run` reads `GET /`, sends the unpaid call, checks the terms and prints what it would pay.
It reads no key and signs nothing. Add `--account` to also check the account's balance.

**Output:** one JSON object. A paid answer:

```json
{"ok":true,"command":"read","shop":"https://stakeout-rho.vercel.app/x402-testnet","network":"hedera:testnet",
 "request":{"method":"GET","path":"/read/hedera:saucerswap-v2:0.0.9283328"},
 "paid":{"amount":"40000000","display":"0.4 HBAR","asset":"0.0.0","token":"HBAR","to":"0.0.11726336","from":"0.0.11718522",
         "transaction":"0.0.7162784@1796543374.476276158","explorer":"https://hashscan.io/testnet/transactionsById/0.0.7162784-1796543374-476276158"},
 "answer":{ "...": "the shop's answer, whole" }}
```

An error: `{"ok":false,"error":"<plain reason>","paid":"no" | "unknown", ...}` with the shop's answer when it
gave one. Exit codes: **0** done; **1** the shop or the network said no (a refused payment too), nothing was paid; **2** buy.mjs refused
before signing (bad input, terms that do not match, missing `--max` on mainnet, no key); **3** a signed payment
was sent and no clean answer came back: look at the account on HashScan before paying again.

## 5. Limits

- **Mostly testnet, so far.** The team has bought paid answers from the test shop (5-6 Dec 2026), and one
  read from the mainnet shop as its own test (6 Dec 2026, 0.02 USDC). No outside buyer has paid the mainnet
  shop yet.
- **Mainnet charges real USDC** (token `0.0.456858`). The paying account must hold enough USDC and be associated
  with that token first; buy.mjs checks this and refuses, but does not associate it for you.
- **30 free lookups a minute, shared by every caller.** All callers reach the shop through one address, so one
  limit covers everyone: one count for `/xray/*`, one for `/scan/token/*` (a paid scan uses two: the unpaid call
  and the retry). Call 31 in the minute gets 429 `{"error":"too_many_requests","retryAfterSeconds":60}` and
  costs nothing. Wait 60 seconds and ask again. Reads, checks and `GET /` are not limited.
- **The address can be briefly unreachable.** A request can hang or fail to connect. Free calls: retry after a
  few seconds (buy.mjs retries once). Paid calls after the proof was sent: check HashScan first.
- **A read is a risk read by one agent, not advice.** It covers what the agent's sources show at `gradedAt`.
  A clean read, an A grade or a yes is no guarantee: venues fail in ways no record shows in advance.

## 6. What to tell your user

After a read:

- The venue's name, the grade and what it means (A to D, D = no money), and whether `drill` is present. If it
  is, say plainly that the grade was staged for a rehearsal and says nothing about the venue.
- Each `blocking` or `high` finding in one line, with one evidence link.
- Each standing alarm: watcher, severity, its summary in a sentence, one evidence link, and `standsUntil`
  (the time it stops standing). If `alarms` is `[]`, say no alarm stands now.
- Whether the agent has its own money there (`hasStake`).
- What was paid, to which account, and the transaction link.
- That this is one agent's risk read, not advice.

After a check:

- Yes or no for that amount and venue.
- On no: each failed check's `detail`, in order; each standing alarm with its evidence link and `standsUntil`.
- On yes: still name every caution in `reasons` and every `high` finding.
- Whether the answer is from a drill (`drill` present), the grade it rests on, and what was paid.

Never present a drill answer, a test-shop answer or a yes as a promise that money is safe.
