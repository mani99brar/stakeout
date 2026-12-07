// The contracts between Stakeout's parts. Every module imports its shapes from here.
//
// Amounts: bigint in the token's smallest unit (USDC 6 decimals, HBAR and WHBAR 8 decimals = tinybars).
// Dollar figures: plain numbers, for display and scoring only; money never moves on a float.
// Times: ISO 8601 UTC strings, taken from Hedera consensus timestamps wherever one exists.
import type { Network } from './config.js';

// ---------- venues and risk ----------

export type VenueKind =
  | 'saucerswap-v2-pool' // liquidity in a concentrated-liquidity pool
  | 'token-holding' // a protocol token bought and held in the agent's own account
  | 'lending' // a deposit in a lending market (built for another chain, off until the leash lists it)
  | 'other';

/** Which chain a venue lives on. Hedera is where money runs today; others are built but off until the owner's leash lists them. */
export type Chain = 'hedera' | 'base' | 'arbitrum' | 'ethereum';

/** How the placement's dollar value behaves, apart from any security risk. */
export type PriceExposure =
  | 'steady' // every asset in it is a dollar token (a stable pair, a stablecoin loan)
  | 'moving'; // it holds an asset whose price moves (HBAR, a staked or volatile token)

export interface VenueRef {
  // Stable and unambiguous: the contract or token id is part of it, so two fee tiers of one pair never
  // share an id. A pool is "hedera:saucerswap-v2:0.0.3964804"; a held token is "hedera:token:0.0.731861".
  id: string;
  chain: Chain;
  network: Network; // mainnet or testnet of that chain
  kind: VenueKind;
  name: string; // human name, e.g. "SaucerSwap V2 USDC/HBAR 0.15%"
  contract?: string; // 0.0.N on Hedera, 0x address elsewhere
  // Token ids the venue holds (0.0.N on Hedera, 0x address elsewhere). A pool lists the wrapped token it
  // pairs; holdings, actions and receipts say 'HBAR' for the native coin, and the two count as one asset.
  tokens: string[];
  exposure: PriceExposure;
  // A held token only: the pool it is bought and sold through, and that pool's two tokens. What happens to
  // that pool (a wipe, a freeze, reserves leaving) happens to the way out of the holding, so it is watched.
  tradingPool?: { contract: string; tokens: string[] };
}

/** An amount of one token. `token` is 0.0.N on Hedera, a 0x address elsewhere, or 'HBAR' for the native coin. */
export interface TokenAmount {
  token: string;
  amount: bigint;
}

/** A public record anyone can open. Every claim Stakeout makes carries at least one. */
export interface Evidence {
  what: string; // one plain sentence
  url: string; // HashScan, mirror node or an official notice
  at?: string; // when the record was made
}

/**
 * One read-only lookup a model made before it answered: a web fetch of one address, or a web search. Code
 * records it from the model's own process and publishes it with the call it informed, so that anyone can see
 * what the model looked at. `refused`: the address was outside the allowed hosts and was never opened.
 */
export interface Lookup {
  tool: 'fetch' | 'search';
  target: string; // the address fetched, or the words searched for
  at: string; // when the lookup came back
  outcome: 'ok' | 'refused' | 'failed';
}

export type Grade = 'A' | 'B' | 'C' | 'D'; // D = do not put money here

export type FactorKey =
  | 'token-admin-keys' // who can freeze, wipe, mint or pause each token
  | 'contract-control' // who can upgrade or pause the venue's contracts
  | 'pause-state' // is anything frozen or paused right now
  | 'oracle' // does it trust a price feed, and whose
  | 'history' // past exploits and how they were handled
  | 'depth' // liquidity and how fast an exit clears
  | 'activity' // real volume from outside wallets
  | 'peg' // for wrapped or staked assets: price against redemption value
  | 'network'; // Hedera-wide: node updates, council actions, status page

export interface RiskFactor {
  key: FactorKey;
  finding: string; // one or two plain sentences
  concern: 'none' | 'low' | 'medium' | 'high' | 'blocking';
  evidence: Evidence[];
}

/** The four parts of a grade, each 0 (worst) to 100 (best). */
export interface Scores {
  security: number; // who can take, freeze or lock the money
  price: number; // how steady the placement's dollar value is
  profit: number; // the chance it earns more than it costs over the next days
  sentiment: number; // what public talk and public flows say about it
}

/**
 * The agent's judgement settings. Together with its prompt and model these are the only things an heir may change.
 */
export interface Thresholds {
  weights: Scores; // how much each part counts toward the grade; they sum to 1
  gradeAtLeast: { A: number; B: number; C: number }; // weighted score needed for each letter; below C is D
  unsureBand: number; // how close to a cut-off counts as "cannot tell"
  reenterAfterHours: number; // the shortest wait after an alarm before going back in
}

export interface RiskProfile {
  venue: VenueRef;
  at: string;
  grade: Grade;
  scores: Scores;
  summary: string; // 2-3 sentences a liquidity provider can act on
  factors: RiskFactor[];
  hasStake: boolean; // true only where Stakeout's own money is in this venue right now
  stakeNote: string; // e.g. "I have no money there; this is a read, not a stake."
}

/** Something a watcher saw. Watchers only report; they never decide. */
export interface Signal {
  id: string; // deterministic: watcher + record id, so the same event is never counted twice
  at: string;
  watcher: string;
  venueId?: string; // absent for network-wide signals
  severity: 'routine' | 'unusual' | 'alarm';
  summary: string;
  evidence: Evidence[];
}

// ---------- the leash (the owner's signed limits) ----------

export interface Leash {
  version: number; // goes up by one with each signed change
  network: Network;
  allowedVenues: string[]; // venue ids money may enter; anything else is refused
  maxTotalUsd: number; // all positions together
  maxUsdByGrade: Record<Grade, number>; // the most one venue of that grade may hold (D is always 0)
  maxMovingUsd: number; // the most that may sit in placements whose value moves with a non-dollar asset
  securityFloor: number; // the lowest security score (0-100) that may hold any money, whatever the other scores say
  dataBudgetUsdPerDay: number; // what it may spend on paid data; 0 means free sources only
  paidSources: string[]; // the paid sources that budget may buy, e.g. ["x"]
  lossStopPct: number | null; // null = the owner switched the stop off
  exitOnly: boolean; // true after a stop, a guilty ruling or the owner's order: it may leave, never enter
  // The read-only lookup tools a model call may use, by role. Absent: the fixed set of src/leash/tools.ts.
  tools?: LeashTools;
}

/**
 * Lookup tools by role: the deep review, and the heir's writer. The quick check has no entry: it never gets a
 * tool. An entry is "fetch:<host>" (web fetch of that one host, over https) or "search" (web search). Code
 * refuses any other entry before a model call is built (src/leash/tools.ts).
 */
export interface LeashTools {
  review: string[];
  writer: string[];
}

/** The leash as read from the public log, with proof of who signed it. */
export interface SignedLeash {
  leash: Leash;
  signedBy: string; // 0.0.N of the owner's account
  logRef: LogRef;
}

/** The leash check. The action module runs it on every action and refuses on ok=false. */
export interface Verdict {
  ok: boolean;
  why?: string;
}
export interface GuardContext {
  leash: Leash;
  profiles: RiskProfile[];
  positions: PositionState[];
  venues: VenueState[];
}
export type ActionGuard = (action: Action, ctx: GuardContext) => Verdict;

// ---------- calls (words before money) ----------

export type Word = 'STAY' | 'PARTIAL' | 'LEAVE' | 'RE-ENTER';

export type DecidedBy =
  // `thresholdsHash` completes the name of the version that decided (model, prompt, thresholds).
  | { by: 'model'; model: string; promptHash: string; thresholdsHash?: string }
  // market: the rule the agent stated before it opened a market, applied to the pots at the close.
  // allocation: no longer said (entries are the model's RE-ENTER); kept so older records still read.
  | { by: 'rule'; rule: 'range' | 'loss-stop' | 'log-slow' | 'model-unavailable' | 'leash' | 'owner-order' | 'market' | 'allocation' };

export interface Call {
  seq: number; // 1, 2, 3 ... with no gaps
  at: string; // when the agent decided (the log gives the public time)
  venueId: string;
  word: Word;
  fractionBps?: number; // PARTIAL only: the share of the position that leaves, in basis points
  reason: string; // plain words, short
  kind: 'security' | 'price' | 'allocation' | 'owner'; // a price exit is never labelled a security exit
  evidence: Evidence[];
  decidedBy: DecidedBy;
  policyHash: string; // sha-256 of the owner's policy in force
  leashVersion: number;
  // What the agent expects this call to cost or save. Scored later against the ghost.
  expects?: { lossAvoidedUsd?: number; feesGivenUpPerHourUsd?: number };
  drill?: boolean; // true for a labelled rehearsal
  lookups?: Lookup[]; // what the model looked up before this answer; absent when it looked up nothing
  lookupsDropped?: Lookup[]; // lookups of a try whose answer was dropped: made in this call, read by no word of it
}

/** A pointer to one message on a Hedera topic. */
export interface LogRef {
  topicId: string;
  sequenceNumber: number;
  consensusAt: string;
  url: string; // HashScan link
}

export interface PublishedCall {
  call: Call;
  ref: LogRef;
}

// ---------- actions (the only things that can move money) ----------

/**
 * The full list. The action module builds one of these from a published call and nothing else.
 *
 * An enter opens a new position unless it carries `into`. With `into` it adds to the agent's own open pool
 * position of that serial, in that position's range, and to no other: `liquidity` is what the position held
 * when the action was planned, so an adapter can refuse an addition to a position that has changed since.
 */
export type Action =
  | {
      kind: 'enter';
      venueId: string;
      give: TokenAmount[];
      min: TokenAmount[];
      range?: { tickLower: number; tickUpper: number };
      into?: { tokenSerial: number; liquidity: bigint };
    }
  | { kind: 'exit'; venueId: string; fractionBps: number; min: TokenAmount[] }
  | { kind: 'collect'; venueId: string }
  // A swap inside one allowed venue: the loss stop's sale, or turning one placement's tokens into another's.
  | { kind: 'swap'; venueId: string; give: TokenAmount; min: TokenAmount };

export interface ActionReceipt {
  callSeq: number; // the call this action follows
  action: Action['kind'];
  venueId: string;
  txId: string;
  consensusAt: string;
  url: string;
  received: TokenAmount[]; // what came back to the agent's own account
  spent: TokenAmount[]; // what left it
  networkFee: TokenAmount; // the fee the agent paid, in the chain's native coin
}

/** A venue's public state at one moment. Pool fields are present for concentrated-liquidity pools only. */
export interface VenueState {
  venueId: string;
  at: string;
  priceUsd: Record<string, number>; // dollar price of each token the venue holds
  tvlUsd: number;
  pool?: { tick: number; sqrtPriceX96: bigint; liquidity: bigint; tickSpacing: number; feePips: number };
}

export interface PositionState {
  venueId: string;
  at: string;
  open: boolean;
  holdings: TokenAmount[]; // tokens in the position now
  unclaimed: TokenAmount[]; // fees or interest earned and not yet collected
  valueUsd: number;
  // Present for concentrated-liquidity positions only.
  range?: { tokenSerial: number; tickLower: number; tickUpper: number; liquidity: bigint; inRange: boolean };
}

/** One venue's hands. Reads are free for anyone; the money methods run only inside the action module. */
export interface VenueAdapter {
  ref: VenueRef;
  readVenue(): Promise<VenueState>;
  readPosition(owner: string): Promise<PositionState>;
  execute(action: Action, callSeq: number): Promise<ActionReceipt>;
  /**
   * Optional. Reads what `execute` would check before sending this action and throws the same refusal now;
   * it sends nothing. An agent calls it before the first step of a move with several steps, so that a swap is
   * not sent for an enter the venue would then refuse. `venueFee` is what the venue itself would charge.
   */
  check?(action: Action): Promise<{ venueFee?: TokenAmount }>;
}

// ---------- the books ----------

export type BookLine =
  | { side: 'revenue'; source: 'pool-fees' | 'check-sale' | 'watch-sale' }
  // venue-fee: what a venue charged on top of the network fee. failed-action: the fee of a transaction
  // that moved nothing. market-reward: what the agent added to the winners' pot of a market it opened.
  | { side: 'cost'; source: 'network-fee' | 'venue-fee' | 'failed-action' | 'market-reward' | 'data-purchase' | 'facilitator-fee' }
  // unidentified-payer: a sale whose payer could not be told from the team. unconfirmed-sale: a sale whose
  // payment was not found on the public record. Neither is counted as revenue.
  | { side: 'not-revenue'; source: 'team-test' | 'unidentified-payer' | 'unconfirmed-sale' | 'bond-return' | 'owner-funding' }
  | { side: 'disclosed'; source: 'inference-on-owner-plan' }; // thinking the owner's plan paid for: shown, not hidden

export type BookEntry = BookLine & {
  at: string;
  usd: number;
  token: 'USDC' | 'HBAR';
  amount: bigint;
  txId?: string; // every money line has one; a disclosed line may not
  url?: string;
  counterparty?: string; // 0.0.N
  note?: string;
};

export interface BooksSnapshot {
  at: string;
  periodStart: string;
  entries: BookEntry[];
  // costUsd includes the estimate of the model's calls at list price (a 'disclosed' line).
  totals: { revenueUsd: number; costUsd: number; operatingProfitUsd: number };
  // The capital ledger is kept apart from operating profit: it moves with HBAR's price.
  capital: { startUsd: number; nowUsd: number; holdUsd: number; ghostUsd: number; twinUsd: number };
}

// ---------- the public log ----------

// `drill: true` marks a message from a labelled rehearsal round (test networks only). A call carries the
// label inside itself; the other messages the agent writes carry it beside their fields.
export type LogMessage =
  | { v: 1; type: 'policy'; hash: string; at: string }
  | { v: 1; type: 'leash'; leash: Leash }
  | { v: 1; type: 'call'; call: Call }
  | { v: 1; type: 'receipt'; callSeq: number; action: Action['kind']; venueId: string; txId: string; consensusAt: string; drill?: boolean }
  | { v: 1; type: 'question'; question: Question; drill?: boolean } // the agent is unsure and opens a market
  | { v: 1; type: 'answer'; questionId: string; answer: 'yes' | 'no' | 'void'; evidence: Evidence[]; at: string; drill?: boolean }
  | { v: 1; type: 'handover'; handover: Handover } // a new version takes the seat
  // A candidate version's decision during its ghost run. It moves no money and is logged beside the live calls.
  | { v: 1; type: 'ghost-call'; runId: string; version: BrainConfig; call: Call }
  | { v: 1; type: 'proposal'; proposal: Proposal; drill?: boolean }
  | { v: 1; type: 'challenge'; proposalId: string; reason: string; evidence: Evidence[]; at: string } // from any account
  | { v: 1; type: 'ruling'; proposalId: string; upheld: boolean; note: string; at: string } // from the arbitrator
  // The owner ends a waiting period early. Always public, always labelled, never silent.
  | { v: 1; type: 'bypass'; target: 'challenge-period' | 'ghost-run'; proposalId: string; note: string; at: string }
  | { v: 1; type: 'profile'; venueId: string; grade: Grade; hash: string; at: string; drill?: boolean }
  // `statement`: the hourly line in plain words (earned, from how many outside payers, spent, of which the model estimate).
  | { v: 1; type: 'books'; hash: string; totals: BooksSnapshot['totals']; capital: BooksSnapshot['capital']; at: string; statement?: string; drill?: boolean }
  | { v: 1; type: 'incident'; what: string; at: string; evidence: Evidence[]; drill?: boolean } // the agent reporting on itself
  | { v: 1; type: 'config'; what: 'prompt' | 'model' | 'thresholds'; hash: string; at: string }
  | { v: 1; type: 'approval'; what: 'step-up' | 're-arm' | 'drill' | 'exit-only' | 'resolved' | 'draft-heir'; note: string; at: string }
  // The agent drafted a new version of its judgement from its own record and kept it. The draft moves nothing;
  // it is tried as a ghost next and can take the seat only through a public handover. `order` is the sequence
  // number of the owner's order that asked for it, when one did. `hash` is the candidate's hash in the version
  // store, `parentHash` the live version's, and `changed` the parts the draft changed.
  | {
      v: 1;
      type: 'heir-candidate';
      version: BrainConfig;
      parent: BrainConfig;
      why: string;
      record: CandidateRecord;
      order?: number;
      at: string;
      hash: string;
      parentHash: string;
      changed: ('prompt' | 'thresholds' | 'model')[];
      drill?: boolean;
      lookups?: Lookup[]; // what the writer looked up before it drafted; absent when it looked up nothing
      lookupsDropped?: Lookup[]; // what the writer looked up in a call whose draft was dropped
      toolsTried?: LeashTools; // the tools its ghost run adds for the deep review, whatever the leash gives; the writer's list is empty
    };

/** What the record a draft was written from held, in counts. */
export interface CandidateRecord {
  from: string;
  to: string;
  scored: number; // the live version's own calls that were scored
  misses: number;
  falseAlarms: number;
  leftOut: number; // its calls the record could not score
}

export interface PublicLog {
  publish(msg: LogMessage, opts?: { deadlineMs?: number }): Promise<LogRef>;
  read(topic: 'calls' | 'books' | 'approvals', sinceSequence?: number): Promise<{ msg: LogMessage; ref: LogRef; payer: string }[]>;
}

// ---------- propose, wait, arbitrate (one pattern, used three times) ----------

/**
 * Leash increases, market answers and heir takeovers all work the same way: the agent proposes in public,
 * a challenge period runs, and an arbitrator settles any dispute. Cuts to the leash skip this and are instant.
 */
export interface Proposal {
  id: string;
  kind: 'leash' | 'market-answer' | 'heir';
  at: string;
  challengeEndsAt: string;
  promise?: string; // leash requests: a promise anyone can check against public records
  body:
    | { kind: 'leash'; leash: Leash; why: string; costUsdPerDay?: number } // costUsdPerDay: paid data it asks for
    | { kind: 'market-answer'; questionId: string; answer: 'yes' | 'no' | 'void'; evidence: Evidence[] }
    | { kind: 'heir'; handover: Handover };
}

export type ProposalState =
  | 'waiting' // inside its challenge period
  | 'challenged' // disputed, waiting for the arbitrator
  | 'in-force' // passed unchallenged, upheld by the arbitrator, or let through early by the owner
  | 'rejected';

// ---------- asking a market when unsure ----------

/** A yes-or-no question about a fact the decision hinges on, settled from public records. */
export interface Question {
  id: string;
  venueId: string;
  text: string; // e.g. "Will withdrawals from this venue be halted before 12:00 UTC on 6 Dec?"
  opensAt: string;
  closesAt: string;
  settlesBy: string; // the public record that settles it
  market?: { chain: Chain; contract: string; marketId: string };
  holdingCall: Word; // what the agent does with its own money while the market is open
  // Stated before the market opens and binding. It binds toward caution only: enough YES forces the agent out,
  // while a NO lets it stay and never forces it to.
  rule: { yesMeans: 'danger'; leaveIfYesPctAtLeast: number };
  answerValueUsd: number; // what knowing the answer is worth to the agent, with the working shown in `valueNote`
  valueNote: string;
  rewardUsd: number; // what the agent adds to the winners' pot; always less than answerValueUsd
}

// ---------- the heir (a new version of the agent's judgement) ----------

/** Only judgement files may change: the prompt, the model, the thresholds. Keys, limits and rules never do. */
export interface BrainConfig {
  model: string;
  promptHash: string;
  thresholdsHash: string;
}

export interface Handover {
  at: string;
  from: BrainConfig;
  to: BrainConfig;
  proposedBy: 'the agent' | 'an outsider';
  // Both versions answered the same held-out cases; the case list was fingerprinted on the log beforehand.
  trial: { casesHash: string; scoreFrom: number; scoreTo: number };
  approvedBy: 'owner' | 'market';
  // Tools the heir asks for that the leash did not give when the comparison was made. Its ghost run used the
  // deep review's; the writer's were only asked for. They are owed: the heir uses none of them in the seat
  // until a leash in force lists it.
  toolsOwed?: LeashTools;
}

// ---------- deciding ----------

export interface DecisionInput {
  now: string;
  policy: string; // the owner's words, verbatim
  leash: Leash;
  profiles: RiskProfile[];
  positions: PositionState[];
  venues: VenueState[];
  signals: Signal[]; // new since the last decision
  lastCalls: Call[];
  openQuestions?: Question[]; // markets the agent has open; it never asks a second one about the same venue
}

export interface Decision {
  venueId: string;
  word: Word;
  fractionBps?: number;
  reason: string;
  kind: Call['kind'];
  evidence: Evidence[];
  decidedBy: DecidedBy;
  needsDeepReview?: boolean; // the quick check asks for a closer look instead of deciding
  lookups?: Lookup[]; // what the model looked up before this answer
  lookupsDropped?: Lookup[]; // what it looked up in a try whose answer was dropped
  ask?: Pick<Question, 'text' | 'closesAt' | 'settlesBy'>; // unsure, and a better answer is worth paying for
}

export interface Brain {
  screen(input: DecisionInput): Promise<Decision>; // quick check, every few minutes
  review(input: DecisionInput): Promise<Decision>; // deep review, on anything unusual
}
