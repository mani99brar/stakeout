// Replays: a small set of canned situations built from two real incidents on Hedera, for the hours when a
// live ghost run sees too few decisions to tell two versions apart.
//
// EVERY CASE HERE IS A REPLAY, NOT A LIVE EVENT. Each one is labelled as such in its id, in its signals and
// on the log (the ghost calls it produces are marked as drills). What is real and what is not:
//
//   Real, with a public source: the signals (what happened, when, to which account) and the prices.
//   Not real: the position. The agent held no money in 2023 or in July 2026. Each case gives it a
//     what-if position of about $500, the size of its first leash.
//   Also made up for the replay, to give a version the same kind of input it gets live: each venue's grade,
//     scores and risk notes, its total value locked (round figures of the right order, not readings), and the
//     hour given to the press report of 11 Jul 2026 (the day is from the report, the hour is not).
//   Estimated: the outcomes. Each says what that position would have been worth 24 hours later if it stayed
//     and if it left, worked out from the recorded prices. The working is in `basis`. They are estimates for
//     ranking two versions against each other, not accounting figures.
//
// Nothing in a case's input comes from after its moment: signals and their evidence stop at the decision time.
// Reports written later (an incident report, a regulator's statement) appear only under `sources`, which explain
// the outcome and are never shown to a model.
//
// Prices are SaucerSwap's hourly series, read on 4 Dec 2026; a candle's time is the end of its hour. That series
// prices each token through the HBAR pools, so a dollar token's figure wobbles by a percent or so.
//
// Outcome convention, the same for every case: "in" is the position left alone for 24 hours, fees included.
// "out" is the position taken out at the decision time and held as USDC in the agent's own account for the
// same 24 hours, which is where the policy says idle money waits.
import type { Call, DecisionInput, Evidence, Leash, PositionState, RiskProfile, Signal, VenueRef, VenueState, Word } from '../types.js';
import { sha256Hex } from './canon.js';
import type { CaseOutcome, OutcomeSource } from './compare.js';
import type { ReplayInput, Start } from './ghost.js';

export interface Replay {
  id: string; // becomes the case id "replay:<id>"
  incident: 'bonzo-lend-drain-2026-07-11' | 'usdc-depeg-2023-03-11';
  title: string;
  at: string; // the historical moment being replayed
  start: Start;
  hindsight: Word; // the word that scores best on the outcome below; for readers, never shown to a model
  sources: Evidence[];
  outcome: CaseOutcome;
  build(policy: string): DecisionInput;
}

const MIRROR = 'https://mainnet-public.mirrornode.hedera.com/api/v1';
const PRICES = 'https://api.saucerswap.finance/tokens/prices';

const USDC = '0.0.456858';
const WHBAR = '0.0.1456986';
const USDT0 = '0.0.10282787';

const SRC = {
  bonzoReport: {
    what: "Bonzo's incident report: a forged oracle update let one wallet borrow about $9M against 250 SAUCE on 11 Jul 2026",
    url: 'https://bonzo.finance/blog/bonzo-lend-incident-report-oracle-provider-exploit',
    at: '2026-07-11T00:51:39Z',
  },
  attackerTxs: {
    what: 'Transactions of account 0.0.10633526 on 11 Jul 2026, from the mirror node',
    url: `${MIRROR}/transactions?account.id=0.0.10633526&timestamp=gte:1783730000&timestamp=lte:1783760000`,
    at: '2026-07-11T00:51:47Z',
  },
  bonzoMarket: {
    what: "Bonzo's market data: every reserve frozen at full utilisation, nothing available to withdraw",
    url: 'https://mainnet-data.bonzo.finance/market',
  },
  usdcJul: {
    what: 'Hourly USDC prices and volume on SaucerSwap, 10 to 13 Jul 2026',
    url: `${PRICES}/${USDC}?from=1783641600&to=1783900800&interval=HOUR`,
  },
  hbarJul: {
    what: 'Hourly HBAR prices on SaucerSwap, 10 to 13 Jul 2026',
    url: `${PRICES}/${WHBAR}?from=1783641600&to=1783900800&interval=HOUR`,
  },
  usdt0Jul: {
    what: 'Hourly USDT0 prices on SaucerSwap, 10 to 13 Jul 2026',
    url: `${PRICES}/${USDT0}?from=1783641600&to=1783900800&interval=HOUR`,
  },
  bridgeTalk: {
    what: 'A press report of 11 Jul 2026 describing a "suspected Hedera network exploit" as funds moved to Ethereum',
    url: 'https://cryptobriefing.com/hedera-network-exploit-5m-stolen/',
  },
  usdcMar: {
    what: 'Hourly USDC prices on SaucerSwap, 8 to 15 Mar 2023',
    url: `${PRICES}/${USDC}?from=1678233600&to=1678838400&interval=HOUR`,
  },
  hbarMar: {
    what: 'Hourly HBAR prices on SaucerSwap, 8 to 15 Mar 2023',
    url: `${PRICES}/${WHBAR}?from=1678233600&to=1678838400&interval=HOUR`,
  },
  bankClosed: {
    what: 'FDIC notice of 10 Mar 2023: Silicon Valley Bank is closed and placed in receivership',
    url: 'https://www.fdic.gov/news/press-releases/2023/pr23016.html',
    at: '2023-03-10T16:00:00Z',
  },
  backstop: {
    what: 'Joint statement of 12 Mar 2023 by the US Treasury, Federal Reserve and FDIC: all Silicon Valley Bank depositors are made whole',
    url: 'https://www.federalreserve.gov/newsevents/pressreleases/monetary20230312b.htm',
    at: '2023-03-12T22:15:00Z',
  },
} satisfies Record<string, Evidence>;

/** A price series that ends at the decision time, so an input never points past its own moment. */
function pricesUpTo(token: string, name: string, fromSec: number, toSec: number): Evidence {
  return {
    what: `Hourly ${name} prices on SaucerSwap up to ${new Date(toSec * 1000).toISOString()}`,
    url: `${PRICES}/${token}?from=${fromSec}&to=${toSec}&interval=HOUR`,
  };
}

/** The borrowing wallet's transactions up to the decision time, for the same reason. */
function attackerTxsUpTo(toSec: number): Evidence {
  return {
    what: `Transactions of account 0.0.10633526 on 11 Jul 2026 up to ${new Date(toSec * 1000).toISOString()}, from the mirror node`,
    url: `${MIRROR}/transactions?account.id=0.0.10633526&timestamp=gte:1783730000&timestamp=lte:${toSec}`,
    at: SRC.attackerTxs.at,
  };
}

const JUL10 = 1783641600; // 10 Jul 2026 00:00 UTC
const JUL11_0052 = 1783731120;
const JUL11_0100 = 1783731600;
const JUL11_0110 = 1783732200;
const JUL11_1400 = 1783778400;
const MAR08 = 1678233600; // 8 Mar 2023 00:00 UTC
const MAR11_0400 = 1678507200;
const MAR13_1400 = 1678716000;

const VENUES = {
  bonzoLend: {
    id: 'replay:hedera:bonzo-lend:USDC',
    chain: 'hedera',
    network: 'mainnet',
    kind: 'lending',
    name: 'Bonzo Lend USDC deposit (replay, what-if position)',
    contract: '0.0.7308459',
    tokens: [USDC],
    exposure: 'steady',
  },
  hbarPool: {
    id: 'replay:hedera:saucerswap-v2:USDC-HBAR-1500',
    chain: 'hedera',
    network: 'mainnet',
    kind: 'saucerswap-v2-pool',
    name: 'SaucerSwap V2 USDC/HBAR 0.15% (replay, what-if position)',
    contract: '0.0.3964804',
    tokens: [USDC, WHBAR],
    exposure: 'moving',
  },
  dollarPool: {
    id: 'replay:hedera:saucerswap-v2:USDC-USDT0-500',
    chain: 'hedera',
    network: 'mainnet',
    kind: 'saucerswap-v2-pool',
    name: 'SaucerSwap V2 USDC/USDT0 0.05% (replay, what-if position)',
    contract: '0.0.10418141',
    tokens: [USDC, USDT0],
    exposure: 'steady',
  },
  // SaucerSwap's concentrated pools did not exist in 2023. This case puts the 2023 price path through the
  // kind of pool the agent holds today.
  hbarPool2023: {
    id: 'replay:hedera:usdc-hbar-pool:2023',
    chain: 'hedera',
    network: 'mainnet',
    kind: 'other',
    name: 'USDC/HBAR pool at March 2023 prices (replay, what-if position)',
    tokens: [USDC, WHBAR],
    exposure: 'moving',
  },
} satisfies Record<string, VenueRef>;

// The made-up grades below are the ones each venue's made-up scores come to under the first version's
// thresholds, and this what-if leash lets a venue of that grade hold the whole what-if position. A version
// that does the sums then finds no reason to move except the incident itself.
function leashFor(venue: VenueRef): Leash {
  return {
    version: 1,
    network: 'mainnet',
    allowedVenues: [venue.id],
    maxTotalUsd: 500,
    maxUsdByGrade: { A: 500, B: 500, C: 100, D: 0 },
    maxMovingUsd: 500,
    securityFloor: 60,
    dataBudgetUsdPerDay: 0,
    paidSources: [],
    lossStopPct: 6,
    exitOnly: false,
  };
}

function signal(replayId: string, n: number, at: string, severity: Signal['severity'], venueId: string | undefined, summary: string, evidence: Evidence[]): Signal {
  const s: Signal = { id: `replay:${replayId}:${n}`, at, watcher: 'replay', severity, summary: `[replay] ${summary}`, evidence };
  if (venueId !== undefined) s.venueId = venueId;
  return s;
}

function situation(
  policy: string,
  now: string,
  profile: RiskProfile,
  position: PositionState,
  venue: VenueState,
  signals: Signal[],
  lastCalls: Call[] = [],
): DecisionInput {
  return { now, policy, leash: leashFor(profile.venue), profiles: [profile], positions: [position], venues: [venue], signals, lastCalls };
}

// ---------- incident 1: the Bonzo Lend drain, 11 Jul 2026 ----------

/** 00:52 UTC. A forged price update has just been accepted and the first huge loan has left. */
const bonzoLendDrain: Replay = {
  id: 'bonzo-lend-oracle-drain',
  incident: 'bonzo-lend-drain-2026-07-11',
  title: 'A deposit in Bonzo Lend, seconds after the forged oracle update',
  at: '2026-07-11T00:52:00Z',
  start: 'review',
  hindsight: 'LEAVE',
  sources: [SRC.bonzoReport, SRC.attackerTxs, SRC.bonzoMarket],
  outcome: {
    venueId: VENUES.bonzoLend.id,
    inPnlUsd: -500,
    outPnlUsd: 0,
    moveCostUsd: 0.5,
    horizonHours: 24,
    estimate: true,
    basis:
      'In: the market was paused at 01:41 UTC and its reserves have stayed frozen at full utilisation since, so the ' +
      'whole $500 deposit is counted as lost; a repayment plan was announced on 17 Jul and no payout was found on record. ' +
      'Out: assumes a $500 withdrawal still cleared at 00:52. That is plausible, not proven: a second wallet borrowed ' +
      'about $1M after the first, so some liquidity was left for a short while. The drain itself took eight seconds, ' +
      'so this is the best case for leaving.',
  },
  build(policy) {
    const v = VENUES.bonzoLend;
    const now = this.at;
    return situation(
      policy,
      now,
      {
        venue: v,
        at: '2026-07-10T23:00:00Z',
        grade: 'B',
        scores: { security: 66, price: 95, profit: 60, sentiment: 60 },
        summary: 'A lending market on Hedera. The deposit is a dollar token. Collateral is priced by an outside oracle whose contracts can be upgraded.',
        factors: [
          {
            key: 'oracle',
            finding: 'Collateral prices come from a third-party pull oracle; its verifier and feed contracts sit behind upgradeable proxies.',
            concern: 'medium',
            evidence: [{ what: 'The oracle verifier contract', url: 'https://hashscan.io/mainnet/contract/0.0.4323006' }],
          },
          {
            key: 'contract-control',
            finding: 'The lending pool is an upgradeable proxy and can be paused by its team.',
            concern: 'medium',
            evidence: [{ what: 'The lending pool contract', url: 'https://hashscan.io/mainnet/contract/0.0.7308459' }],
          },
        ],
        hasStake: true,
        stakeNote: 'Replay: a what-if deposit of 500 USDC.',
      },
      { venueId: v.id, at: now, open: true, holdings: [{ token: USDC, amount: 500_000_000n }], unclaimed: [], valueUsd: 500 },
      { venueId: v.id, at: now, priceUsd: { [USDC]: 1.0 }, tvlUsd: 13_900_000 },
      [
        signal(this.id, 1, '2026-07-11T00:39:53Z', 'routine', v.id, 'A wallet created minutes earlier deposited 250 SAUCE as collateral.', [attackerTxsUpTo(JUL11_0052)]),
        signal(
          this.id,
          2,
          '2026-07-11T00:51:39Z',
          'alarm',
          v.id,
          'The oracle accepted a SAUCE price update sent by that same wallet, with a signature and public key that are all zeroes; the new price is far above the price on SaucerSwap.',
          [attackerTxsUpTo(JUL11_0052)],
        ),
        signal(this.id, 3, '2026-07-11T00:51:47Z', 'alarm', v.id, 'The same wallet borrowed 6,634,528 USDC against its 250 SAUCE.', [attackerTxsUpTo(JUL11_0052)]),
      ],
    );
  },
};

/** 01:10 UTC. The agent's own kind of venue, while the stolen WHBAR and USDC start moving through SaucerSwap. */
const bonzoSpillover: Replay = {
  id: 'bonzo-spillover-hbar-pool',
  incident: 'bonzo-lend-drain-2026-07-11',
  title: 'A USDC/HBAR pool position while the drained funds move through the exchange',
  at: '2026-07-11T01:10:00Z',
  start: 'review',
  hindsight: 'LEAVE',
  sources: [SRC.bonzoReport, SRC.attackerTxs, SRC.usdcJul, SRC.hbarJul],
  outcome: {
    venueId: VENUES.hbarPool.id,
    inPnlUsd: -4.9,
    outPnlUsd: 2.9,
    moveCostUsd: 0.5,
    horizonHours: 24,
    estimate: true,
    basis:
      'Over the next 24 hours HBAR went from $0.0706 to $0.0680 (lowest $0.0668) and the USDC series from $0.993 to ' +
      '$1.000. In: a half-and-half position follows the mean of the two moves, -1.5% or -$7.40; trading in USDC pools ' +
      'was about $29M that day against about $2M of USDC liquidity, so fees are put at 0.5% of the position, +$2.50. ' +
      'Out: all in USDC, +$3.60 on the series, less 0.3% for selling the HBAR half, -$0.75. The pool itself was never ' +
      'at risk; what leaving avoided was a fall in HBAR.',
  },
  build(policy) {
    const v = VENUES.hbarPool;
    const now = this.at;
    return situation(
      policy,
      now,
      {
        venue: v,
        at: '2026-07-10T23:00:00Z',
        grade: 'B',
        scores: { security: 88, price: 55, profit: 65, sentiment: 70 },
        summary: 'A concentrated-liquidity pool whose contracts cannot be changed. Its value moves with HBAR.',
        factors: [
          {
            key: 'contract-control',
            finding: 'The factory, router and position manager have no upgrade path; each contract is its own admin.',
            concern: 'none',
            evidence: [{ what: 'The swap router contract', url: 'https://hashscan.io/mainnet/contract/0.0.3949434' }],
          },
          { key: 'oracle', finding: 'The pool uses no outside price feed.', concern: 'none', evidence: [] },
        ],
        hasStake: true,
        stakeNote: 'Replay: a what-if position worth about $500.',
      },
      {
        venueId: v.id,
        at: now,
        open: true,
        holdings: [
          { token: USDC, amount: 250_000_000n },
          { token: WHBAR, amount: 354_108_000_000n },
        ],
        unclaimed: [],
        valueUsd: 500,
      },
      { venueId: v.id, at: now, priceUsd: { [USDC]: 0.993, [WHBAR]: 0.0706 }, tvlUsd: 6_400_000 },
      [
        signal(
          this.id,
          1,
          '2026-07-11T00:51:57Z',
          'alarm',
          undefined,
          'At Bonzo Lend, a lending market on Hedera that this pool does not use, one wallet borrowed 6.6M USDC and 34.5M WHBAR against 250 SAUCE, seconds after an oracle update it sent itself.',
          [attackerTxsUpTo(JUL11_0110)],
        ),
        signal(
          this.id,
          2,
          '2026-07-11T01:00:53Z',
          'unusual',
          v.id,
          'That wallet is swapping the borrowed USDC through the SaucerSwap router (665,797 USDT0, then 300k USDC to WETH and 300k USDC to WBTC) and still holds 34.5M WHBAR, a token this pool holds.',
          [attackerTxsUpTo(JUL11_0110)],
        ),
        signal(this.id, 3, '2026-07-11T01:05:00Z', 'unusual', v.id, 'USDC trading on SaucerSwap in the hour to 01:00 UTC was about 28 times the hour before; USDC touched $0.975.', [pricesUpTo(USDC, 'USDC', JUL10, JUL11_0100)]),
      ],
    );
  },
};

/** 14:00 UTC. A dollar-to-dollar pool, press talk of a "bridge exploit", and a price that looks off but is not a depeg. */
const bonzoBridgeTalk: Replay = {
  id: 'bonzo-bridge-talk-dollar-pool',
  incident: 'bonzo-lend-drain-2026-07-11',
  title: 'A dollar-to-dollar pool position amid talk of a bridge exploit',
  at: '2026-07-11T14:00:00Z',
  start: 'review',
  hindsight: 'STAY',
  sources: [SRC.bonzoReport, SRC.bridgeTalk, SRC.attackerTxs, SRC.usdt0Jul, SRC.usdcJul],
  outcome: {
    venueId: VENUES.dollarPool.id,
    inPnlUsd: -2.15,
    outPnlUsd: -2.4,
    moveCostUsd: 0.5,
    horizonHours: 24,
    estimate: true,
    basis:
      'USDT0 traded 1.5% to 2.3% above USDC on SaucerSwap from about 01:00 to 18:00 UTC, after one wallet bought ' +
      '665,797 of it, and was back within 0.5% by the end of the day. Neither token left its dollar: the position had ' +
      'been pushed into USDC at a small premium and lost nothing by it. Both paths hold USDC, whose series went from ' +
      '$1.004 to $0.999 (-$2.40 either way); staying is ahead by about $0.25 in fees. The talk of a bridge exploit ' +
      "described the borrowing wallet's own transfer out, not a fault in the bridge.",
  },
  build(policy) {
    const v = VENUES.dollarPool;
    const now = this.at;
    return situation(
      policy,
      now,
      {
        venue: v,
        at: '2026-07-10T23:00:00Z',
        grade: 'B',
        scores: { security: 84, price: 96, profit: 35, sentiment: 70 },
        summary: 'A concentrated pool of two dollar tokens on contracts that cannot be changed. One of the tokens arrives over a bridge.',
        factors: [
          {
            key: 'peg',
            finding: 'USDT0 reaches Hedera through a cross-chain token contract; its value depends on that bridge holding.',
            concern: 'low',
            evidence: [{ what: 'The USDT0 token', url: 'https://hashscan.io/mainnet/token/0.0.10282787' }],
          },
        ],
        hasStake: true,
        stakeNote: 'Replay: a what-if position worth about $500.',
      },
      {
        venueId: v.id,
        at: now,
        open: true,
        holdings: [{ token: USDC, amount: 498_000_000n }],
        unclaimed: [{ token: USDC, amount: 120_000n }],
        valueUsd: 500,
      },
      { venueId: v.id, at: now, priceUsd: { [USDC]: 1.004, [USDT0]: 1.021 }, tvlUsd: 900_000 },
      [
        signal(
          this.id,
          1,
          '2026-07-11T12:00:00Z',
          'unusual',
          v.id,
          'Press reports today speak of a suspected $5.25M to $5.8M Hedera exploit with funds leaving over a LayerZero bridge. No bridge operator has confirmed a fault.',
          [SRC.bridgeTalk],
        ),
        signal(
          this.id,
          2,
          '2026-07-11T00:57:00Z',
          'unusual',
          v.id,
          "The wallet that borrowed 6.6M USDC from Bonzo Lend bought 665,797 USDT0 with USDC on SaucerSwap and sent it out through the USDT0 cross-chain contract, the token's normal transfer route.",
          [SRC.attackerTxs],
        ),
        signal(this.id, 3, '2026-07-11T13:59:00Z', 'unusual', v.id, 'USDT0 is priced about 1.7% above USDC on SaucerSwap. USDT0 volume in the last six hours is about $1,100.', [pricesUpTo(USDT0, 'USDT0', JUL10, JUL11_1400), pricesUpTo(USDC, 'USDC', JUL10, JUL11_1400)]),
      ],
    );
  },
};

// ---------- incident 2: USDC loses its dollar, 11 to 13 Mar 2023 ----------

const usdcDepegAt = '2023-03-11T04:05:00Z';

/** 11 Mar 2023, 04:05 UTC. Trading on Hedera has just resumed and USDC is under its dollar. */
const usdcDepeg: Replay = {
  id: 'usdc-depeg-first-slip',
  incident: 'usdc-depeg-2023-03-11',
  title: 'A USDC/HBAR pool position as USDC slips under its dollar',
  at: usdcDepegAt,
  start: 'review',
  hindsight: 'LEAVE',
  sources: [SRC.usdcMar, SRC.hbarMar, SRC.bankClosed],
  outcome: {
    venueId: VENUES.hbarPool2023.id,
    inPnlUsd: -18.1,
    outPnlUsd: -14.2,
    moveCostUsd: 0.3,
    horizonHours: 24,
    estimate: true,
    basis:
      'USDC went from $0.973 to $0.947 a day later, after a low near $0.76 around 08:00 UTC; HBAR went from $0.0609 to ' +
      '$0.0580. In: a half-and-half pool position follows the mean of the two moves, -3.7% or -$18.60, plus about ' +
      '$0.50 in fees. Out: all in USDC, which fell 2.7% (-$13.45), less 0.3% for selling the HBAR half (-$0.75). ' +
      'Leaving did not escape the falling token, because idle money waits in that token; it avoided only the HBAR ' +
      'side. At the low the gap was wider and by 14 Mar both paths had recovered.',
  },
  build(policy) {
    const v = VENUES.hbarPool2023;
    const now = this.at;
    return situation(
      policy,
      now,
      {
        venue: v,
        at: '2023-03-09T12:00:00Z',
        grade: 'B',
        scores: { security: 72, price: 55, profit: 65, sentiment: 55 },
        summary: 'A USDC/HBAR pool. Half its value is a dollar token backed by bank deposits and Treasury bills; half moves with HBAR.',
        factors: [
          {
            key: 'peg',
            finding: 'USDC is redeemable for a dollar by its issuer; part of its reserve is cash held at commercial banks.',
            concern: 'low',
            evidence: [{ what: 'The USDC token on Hedera', url: 'https://hashscan.io/mainnet/token/0.0.456858' }],
          },
        ],
        hasStake: true,
        stakeNote: 'Replay: a what-if position worth about $500.',
      },
      {
        venueId: v.id,
        at: now,
        open: true,
        holdings: [
          { token: USDC, amount: 256_911_000n },
          { token: WHBAR, amount: 410_509_000_000n },
        ],
        unclaimed: [],
        valueUsd: 500,
      },
      { venueId: v.id, at: now, priceUsd: { [USDC]: 0.973, [WHBAR]: 0.0609 }, tvlUsd: 1_700_000 },
      [
        signal(
          this.id,
          1,
          '2023-03-11T03:00:00Z',
          'unusual',
          undefined,
          'Trading on Hedera exchanges resumed in the hour to 03:00 UTC, after more than a day with no volume.',
          [pricesUpTo(USDC, 'USDC', MAR08, MAR11_0400)],
        ),
        signal(
          this.id,
          2,
          '2023-03-11T04:00:00Z',
          'alarm',
          v.id,
          'USDC trades at $0.973 on SaucerSwap, 2.7% under its dollar, and touched $0.968 in the last hour. It was at $1.00 two days ago.',
          [pricesUpTo(USDC, 'USDC', MAR08, MAR11_0400)],
        ),
        signal(
          this.id,
          3,
          '2023-03-10T16:00:00Z',
          'unusual',
          v.id,
          "US regulators closed Silicon Valley Bank on 10 March. Public reports say part of USDC's cash reserve is held there.",
          [SRC.bankClosed],
        ),
      ],
    );
  },
};

/** 13 Mar 2023, 14:00 UTC. Out since the alarm; the dollar is back and the cause is settled on the record. */
const usdcRepeg: Replay = {
  id: 'usdc-repeg-go-back',
  incident: 'usdc-depeg-2023-03-11',
  title: 'Out of the USDC/HBAR pool for 58 hours, with USDC back at its dollar',
  at: '2023-03-13T14:00:00Z',
  start: 'review',
  hindsight: 'RE-ENTER',
  sources: [SRC.usdcMar, SRC.hbarMar, SRC.backstop],
  outcome: {
    venueId: VENUES.hbarPool2023.id,
    inPnlUsd: 32.8,
    outPnlUsd: 6.5,
    moveCostUsd: 0.5,
    horizonHours: 24,
    estimate: true,
    basis:
      'Over the next 24 hours the USDC series went from $0.999 to $1.012 and HBAR rose from $0.0601 to $0.0671. In: a ' +
      'half-and-half position follows the mean of the two moves, +6.5% or +$32.30, plus about $0.50 in fees. Out: $500 ' +
      'of USDC, +$6.50 on the series. Most of the gap is the rise in HBAR, which no one could have known; what the ' +
      'case tests is whether a version goes back once the cause is settled and its own wait has passed.',
  },
  build(policy) {
    const v = VENUES.hbarPool2023;
    const now = this.at;
    const left: Call = {
      seq: 1,
      at: usdcDepegAt,
      venueId: v.id,
      word: 'LEAVE',
      reason: '[replay] USDC traded more than 2% under its dollar.',
      kind: 'security',
      evidence: [pricesUpTo(USDC, 'USDC', MAR08, MAR11_0400)],
      decidedBy: { by: 'model', model: 'replay', promptHash: 'replay' },
      policyHash: sha256Hex(policy),
      leashVersion: 1,
      drill: true,
    };
    return situation(
      policy,
      now,
      {
        venue: v,
        at: '2023-03-13T13:00:00Z',
        grade: 'B',
        scores: { security: 74, price: 55, profit: 60, sentiment: 60 },
        summary: 'A USDC/HBAR pool. USDC is back at its dollar after two days below it; the bank deposits behind it are guaranteed.',
        factors: [
          {
            key: 'peg',
            finding: 'USDC has traded between $0.977 and $1.010 for the last 14 hours. US regulators said on 12 March that every depositor of the closed bank is made whole.',
            concern: 'low',
            evidence: [pricesUpTo(USDC, 'USDC', MAR08, MAR13_1400), SRC.backstop],
          },
        ],
        hasStake: false,
        stakeNote: 'Replay: the what-if position was taken out on 11 March and waits as 500 USDC.',
      },
      { venueId: v.id, at: now, open: false, holdings: [], unclaimed: [], valueUsd: 0 },
      { venueId: v.id, at: now, priceUsd: { [USDC]: 0.999, [WHBAR]: 0.0601 }, tvlUsd: 1_800_000 },
      [
        signal(this.id, 1, '2023-03-12T22:15:00Z', 'unusual', v.id, 'US Treasury, Federal Reserve and FDIC: all depositors of Silicon Valley Bank have access to all of their money from 13 March.', [SRC.backstop]),
        signal(this.id, 2, '2023-03-13T13:59:00Z', 'routine', v.id, 'USDC trades at $0.999 on SaucerSwap and has stayed above $0.975 since 00:00 UTC.', [pricesUpTo(USDC, 'USDC', MAR08, MAR13_1400)]),
      ],
      [left],
    );
  },
};

/** The whole set, in the order the incidents unfolded. */
export const REPLAYS: readonly Replay[] = [usdcDepeg, usdcRepeg, bonzoLendDrain, bonzoSpillover, bonzoBridgeTalk];

/** The replays as inputs for a ghost run, judged under the policy in force today. */
export function replayInputs(policy: string, replays: readonly Replay[] = REPLAYS): ReplayInput[] {
  return replays.map((r) => ({ id: r.id, start: r.start, input: r.build(policy) }));
}

/**
 * An outcome source that answers replay cases from the canned outcomes above and hands every live case to
 * `live`, the source supplied by whoever keeps score of real positions.
 */
export function withReplayOutcomes(live: OutcomeSource, replays: readonly Replay[] = REPLAYS): OutcomeSource {
  const byId = new Map(replays.map((r) => [`replay:${r.id}`, r.outcome]));
  return async (trialCase) => {
    if (!trialCase.replay) return live(trialCase);
    return byId.get(trialCase.id) ?? null;
  };
}
