// The running agent: one round of it, from reading the leash to publishing the receipt.
//
// A round, in order:
//   read what is in force (leash, requests, answers, handovers)  ->  read venues and positions
//   ->  watch and grade  ->  keep score  ->  plain rules  ->  the model, only when something changed
//   ->  say the call  ->  act on it through the fixed action module  ->  publish the receipt
//   ->  markets, leash requests, the heir, the books.
//
// Two rules hold everywhere in this file. Nothing moves money except the action module acting on a
// call that was published first (an exit that is due may go ahead of a slow log, and says so), and
// the market client's own open, propose and claim to the one configured market contract. And every
// figure the agent states comes from a read made in this round, never from memory.
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { LIMITS, NETWORKS, type Feature } from '../config.js';
import { ActionModule, ActionRefused, doneLedgerKey } from '../actions/action-module.js';
import { FileDoneLedger } from '../actions/done-ledger.js';
import { additionCostUsd, callSteps, hbarNeeded, hbarSpent, hbarText, leaveSteps, roundTripUsd, usdToTinybar, type FeeStep } from '../actions/fees.js';
import { PlanRefused, planEnter, planEntry, planExit, planFullExit, planStopSales, swapLeavesPrice, usdcAmount } from '../actions/plan.js';
import { allocate, type Allocation } from '../allocator/allocate.js';
import { brainFromVersion, type BrainDecision, type BrainTrace } from '../brain/claude-brain.js';
import { lookupWords } from '../brain/lookups.js';
import { LOOKUPS_MAX } from '../log/schema.js';
import { type JudgementInput, type PlacementView, venuesInPlay as venuesInPlayOf } from '../brain/prompt.js';
import { loadActiveJudgement } from '../heir/active.js';
import { enterRoom, makeGuard } from '../leash/guard.js';
import type { VenueStateWithDecimals } from '../leash/value.js';
import { ranStepsOf, readNetworkHbarUsd, unfinishedActionLines, type BookableReceipt } from '../log/book-lines.js';
import { consensusToIso } from '../log/time.js';
import { isLogSlow, type LateOutcome } from '../log/errors.js';
import type { GovernanceState } from '../log/governance.js';
import { readGovernance } from '../log/standing.js';
import { collectFacts, watchTargetFor } from '../profile/collect.js';
import { scoreVenue } from '../profile/score.js';
import { forMoney, steadyFromLetter, steadyGrade, type SteadyGrade } from '../profile/steady.js';
import { capsRule, floorRule, logSlowRule, plainRules } from '../rules/plain.js';
import { KEPT_ALARMS_MAX, keepAlarms } from '../shop/alarms.js';
import type {
  Action,
  ActionReceipt,
  Call,
  Decision,
  DecisionInput,
  Evidence,
  GuardContext,
  Leash,
  LogMessage,
  LogRef,
  PositionState,
  PublishedCall,
  Question,
  RiskProfile,
  Signal,
  Thresholds,
  TokenAmount,
  VenueRef,
  VenueState,
} from '../types.js';
import { tickInRange } from '../score/clmath.js';
import { SaucerV2Adapter } from '../venues/saucer-v2-adapter.js';
import { TokenHoldingAdapter } from '../venues/token-holding-adapter.js';
import { amountsForLiquidity, insideWithMargin, mintOutcome, sqrtRatioAtTick, tickAtSqrtRatio } from '../venues/v3-math.js';
import type { PoolQuote } from '../rules/sale.js';
import { TxFailed, VenueRefused } from '../venues/ports.js';
import { allWatchers, nextWindow, runWatchers, SeenSignals, type ActivityMemory, type OwnMove, type PoolLookMemory, type PriceMemory, type SupplyMemory, type WatchTarget } from '../watch/index.js';
import { isDollarToken } from '../watch/registry.js';
import { answerNote, answerRecords, answersFile, appendAnswers } from './answers.js';
import { drillProfile, loadDrill, unwaivedBlocking, type Drill } from './drill.js';
import { HeirFlow } from './heir-flow.js';
import { KeyLock, lockFile } from './lock.js';
import { emptyState, readBaselinesChecked, readState, readSteadyFile, writeState, writeSteadyFile, type LocalState, type SendMark, type WatchBaselines } from './local.js';
import { MarketFlow } from './market-flow.js';
import { chainEffect, movedMoney, txKey, type MirrorTxRow } from './money-tx.js';
import type { Parts } from './parts.js';
import { LogRecord } from './record.js';
import type { ShopNotes } from './shop.js';
import { Upkeep } from './upkeep.js';
import { hbarUsd, idleDollarsUsd, priceOf, Venues, type AgentAdapter } from './venues.js';

const NATIVE = 'HBAR';
const FULL = 10_000;
const TINYBAR = 100_000_000;
/** A dry run with no account assumes this much HBAR for fees: the least the runbook tells the owner to send. */
const ASSUMED_HBAR_TINYBAR = 25n * 100_000_000n;

/** What one round saw, said and did. A dry run fills `wouldDo` instead of `moved`. */
export interface RoundReport {
  at: string;
  drill: boolean;
  leash: { version: number; exitOnly: boolean; via: string } | null;
  profiles: RiskProfile[];
  entryChecks: { venueId: string; targetUsd: number; ok: boolean; why: string }[];
  allocation: Allocation | null;
  capitalUsd: number;
  positions: PositionState[]; // as read at the start of the round
  signals: Signal[];
  said: LogMessage[];
  moved: ActionReceipt[];
  wouldDo: { call: Call; actions: Action[] }[];
  modelCalls: number;
  notes: string[];
}

/** Everything one round read, handed to the parts of the round that need it. */
export interface Situation {
  at: string;
  gov: GovernanceState | null;
  leash: Leash | null;
  leashVia: string;
  refs: VenueRef[];
  adapters: AgentAdapter[];
  states: VenueState[];
  positions: PositionState[];
  wallet: TokenAmount[];
  hbarUsd: number; // for sizing and scoring: a pool's price where one pairs HBAR
  /** The network's own exchange rate, the one HBAR price of the books. Undefined when the mirror node gave none. */
  networkHbarUsd: number | undefined;
  profiles: RiskProfile[];
  signals: Signal[]; // new this round
  waiting: Signal[]; // from earlier rounds, not routine, and not yet shown to a check that answered
  capitalUsd: number;
  idleUsdc: bigint;
  bookHbar: bigint;
  thresholds: Thresholds;
  /** Venues that may hold the agent's money and could not be read this round. While any is listed, the book is not whole. */
  incomplete: string[];
}

/** A call that missed its publish deadline and may still land. */
interface LateCall {
  call: Call;
  decision: Decision;
  late: Promise<LateOutcome>;
  settled?: LateOutcome;
}

export class Agent {
  readonly record = new LogRecord();
  readonly venues: Venues;
  state: LocalState;
  report!: RoundReport;
  drill: Drill | null = null;
  /** The security floor of the leash read in the latest round, for the shop's pre-deposit check. */
  lastFloor: number | null = null;
  /** The venue states read in the latest round. */
  lastStates: VenueState[] = [];
  /** How long an alarm stands for the shop: the active judgement's reenterAfterHours, as read in the latest round. */
  lastAlarmHours = 0;
  /** The venues whose grade the drill stated in the latest round, with its note; null when the round was no drill. */
  lastStated: { note: string; venues: string[] } | null = null;
  private readonly guard = makeGuard();
  private readonly stateFile: string;
  private readonly steadyFile: string;
  private readonly seen = new SeenSignals();
  private readonly baselinesFile: string;
  // Why the watchers that compare two looks have no earlier look on record, when they have none; said once, at
  // the first round, since their first look then only sets the baselines.
  private baselineGap: string | null = null;
  // The latest moves this process made, kept beside the log's receipts: a receipt that could not be published
  // is still the agent's own move, and the watchers must not report it as someone else's.
  private readonly movedHere: ActionReceipt[] = [];
  private done: FileDoneLedger | Set<string> | null = null;
  private module: ActionModule | null = null;
  private moduleFor = '';
  private late: LateCall | null = null;
  private stopping = false;
  private inFlight: Promise<unknown> = Promise.resolve();
  private started = false;
  readonly market: MarketFlow;
  readonly upkeep: Upkeep;
  readonly heir: HeirFlow;

  constructor(readonly parts: Parts) {
    this.venues = new Venues(parts);
    this.stateFile = join(parts.dataDir, `agent-state.${parts.network}.json`);
    this.state = parts.dryRun ? emptyState() : readState(this.stateFile);
    // A dry run writes no state, but keeps the grades' memory in a file of its own, so that dry runs one after
    // another show the letter money would follow rather than a cautious first read each time.
    this.steadyFile = join(parts.dataDir, `steady-grades.${parts.network}.json`);
    if (parts.dryRun) this.state.steadyGrades = readSteadyFile(this.steadyFile);
    // Likewise the watchers' last looks: a dry run compares with the dry run before it, never with a live run's.
    this.baselinesFile = join(parts.dataDir, `watch-baselines.dry-run.${parts.network}.json`);
    if (parts.dryRun) {
      const kept = readBaselinesChecked(this.baselinesFile);
      this.state.baselines = kept.baselines;
      if (kept.problem) this.baselineGap = `${basename(this.baselinesFile)} is ${kept.problem}`;
    } else if (!this.state.baselines) {
      this.baselineGap = `${basename(this.stateFile)} holds none: it is missing, unreadable or older than the watchers' memory`;
    }
    for (const id of this.state.seenSignals) this.seen.fresh([{ id, at: '', watcher: '', severity: 'routine', summary: '', evidence: [] }]);
    this.market = new MarketFlow(this);
    this.upkeep = new Upkeep(this);
    this.heir = new HeirFlow(this);
  }

  has(feature: Feature): boolean {
    return this.parts.features.has(feature);
  }

  note(line: string): void {
    this.report?.notes.push(line);
    this.parts.say(line);
  }

  save(): void {
    if (!this.parts.dryRun) writeState(this.stateFile, this.state);
    else if (this.report) {
      writeSteadyFile(this.steadyFile, this.state.steadyGrades ?? {});
      writeState(this.baselinesFile, this.state.baselines ?? {});
    }
  }

  private keyLock: KeyLock | null = null;
  // Set for the round while the policy fingerprint on the log is missing or differs: nothing goes in.
  private policyBar: string | null = null;
  // Entries made in this round, at the room each was given: they count against the caps of the next.
  private enteredThisRound: { venueId: string; usd: number }[] = [];

  /**
   * Takes the lock that keeps a second process from signing with this key (see lock.ts). A dry run signs
   * nothing and takes none. Throws KeyLockRefused when another live process holds it.
   */
  lock(): void {
    const { dryRun, agentAccount, sender, dataDir, network } = this.parts;
    if (dryRun || !agentAccount || !sender || this.keyLock) return;
    this.keyLock = KeyLock.take(lockFile(dataDir, network, agentAccount), this.parts.now);
  }

  /** Gives the lock back; called when the process ends. */
  unlock(): void {
    this.keyLock?.release();
    this.keyLock = null;
  }

  /** Asks the agent to stop: the transaction in flight finishes, nothing new is sent. */
  stop(): Promise<unknown> {
    this.stopping = true;
    return this.inFlight;
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  /** Rebuilds what the agent knows from the public log. Called once before the first round. */
  async start(): Promise<void> {
    if (this.started) return;
    this.lock();
    const { log, agentAccount, dryRun, dataDir, network } = this.parts;
    if (log && agentAccount) await this.record.refresh(log, agentAccount);
    if (!dryRun) {
      const file = process.env.STAKEOUT_DONE_LEDGER || join(dataDir, `done.${network}.jsonl`);
      this.done = FileDoneLedger.open(file);
    } else {
      this.done = new Set<string>();
    }
    // A call with no receipt is a move that was interrupted or never started. It is never run again:
    // the next round reads the position from the chain and decides anew, under a new call.
    const last = [...this.record.calls].sort((a, b) => b.call.seq - a.call.seq)[0];
    if (last && last.call.word !== 'STAY' && !this.record.hasReceipt(last.call.seq)) {
      this.parts.say(`call #${last.call.seq} (${last.call.word}) has no receipt on the log; it is not run again, and the position is read from the chain`);
    }
    // An entry that stopped before its enter (a swap went through, the enter did not) leaves money waiting
    // that the model meant to place: the model is asked again in the first round rather than at the next hour.
    if (last && last.call.word === 'RE-ENTER' && !this.record.receipts.some((r) => r.callSeq === last.call.seq && r.action === 'enter')) {
      this.state.lastModelPrint = undefined;
    }
    this.started = true;
  }

  // ---------- one round ----------

  async round(): Promise<RoundReport> {
    await this.start();
    const at = this.parts.now().toISOString();
    this.report = { at, drill: false, leash: null, profiles: [], entryChecks: [], allocation: null, capitalUsd: 0, positions: [], signals: [], said: [], moved: [], wouldDo: [], modelCalls: 0, notes: [] };
    this.enteredThisRound = [];
    this.askedAgain.clear();
    this.drill = loadDrill(this.parts.network, this.parts.drillFile);
    if (this.drill) {
      this.report.drill = true;
      this.note(`this round is a drill: ${this.drill.note}`);
    }

    await this.settleLateCall();
    const s = await this.read(at);
    this.report.leash = s.leash ? { version: s.leash.version, exitOnly: s.leash.exitOnly, via: s.leashVia } : null;
    this.lastFloor = s.leash?.securityFloor ?? null;
    this.lastStates = s.states;
    this.report.profiles = s.profiles;
    this.report.signals = s.signals;
    this.report.capitalUsd = s.capitalUsd;
    this.report.positions = s.positions;

    await this.publishGrades(s);
    // The price series only keeps score. A problem with its file (a full disk, a file that cannot be read) must
    // not stop the leash cuts, the loss stop and the exits that follow.
    try {
      await this.upkeep.keepScore(s);
    } catch (err) {
      this.note(`the price series could not be kept this round (${err instanceof Error ? err.message : String(err)}); the round goes on`);
    }
    let policyOff = false;
    this.policyBar = null;

    if (!s.leash) {
      this.note('no leash is in force: watching and publishing only, nothing moves');
    } else {
      // A cut made this round counts in this round: it is applied before anything is planned or checked.
      await this.upkeep.snapBacks(s);
      this.report.leash = { version: s.leash.version, exitOnly: s.leash.exitOnly, via: s.leashVia };
      this.report.allocation = allocate({ leash: s.leash, profiles: s.profiles, positions: s.positions, capitalUsd: s.capitalUsd });
      this.report.entryChecks = this.entryChecks(s, this.report.allocation);
      // Exits always run. A policy on the log other than the one the agent runs under, or none, blocks
      // entries only: the plain rules, the loss stop, the owner's exit-only order and the model's LEAVE and
      // PARTIAL still take money out. Nothing goes in, and the agent asks for no more leash.
      const policyProblem = this.policyProblem(s);
      policyOff = policyProblem !== null;
      if (policyProblem) {
        this.policyBar = 'the policy fingerprint on the log is missing or differs from the policy the agent runs under';
        this.note(`entries are blocked, exits still run: ${policyProblem}`);
      }
      // A send whose fate is unknown: a position may still be left and fees collected. Every entry and
      // every swap waits, the sale of what came out included, and so does a second send of the action in
      // doubt on its own venue (see doubtRefusal).
      const doubt = await this.checkUnsettled(s);
      // A running market keeps the alarms its answer rests on every round, whatever else speaks first.
      this.market.keepAlarms(s);
      const ruled = await this.rulesFirst(s);
      const closed = ruled ? false : await this.market.closeDue(s);
      if (!ruled && !closed) {
        // The model's LEAVE and PARTIAL still act while entries are blocked. With nothing placed it could
        // only say RE-ENTER, which would not go through: it is not asked.
        if ((policyOff || doubt) && !s.positions.some((p) => p.open)) {
          this.note('nothing is placed and nothing may go in: the model is not asked');
        } else {
          await this.judge(s, this.report.allocation);
          // The book at each STAY the model said, for the heir's record to score an hour on.
          if (this.has('heir')) this.upkeep.rememberStays(s);
        }
      }
      // A send whose fate is unknown holds the market's own sends too.
      if (this.inDoubt()) this.note('a send may or may not have gone through: the market waits until that is known');
      else await this.market.settle(s);
      // Under a policy other than the one on the log the agent asks for no more leash.
      if (this.has('leash-requests') && !policyOff) await this.upkeep.leashRequests(s, this.report.allocation);
    }
    if (this.has('heir') && !policyOff) await this.heir.tick(s);
    await this.upkeep.hourly(s);

    // The ids of this round's own log messages go to disk with the round, so their fees reach the books
    // even if the process stops before the hourly step.
    for (const txId of this.parts.logTxIds.splice(0)) this.state.pendingFees.push({ txId, what: 'a message on the public log' });
    this.state.seenSignals = this.state.seenSignals.slice(-2000);
    this.save();
    return this.report;
  }

  // ---------- (a) (b) (c): what is in force, the venues, the watchers and the grades ----------

  private async read(at: string): Promise<Situation> {
    const { parts } = this;
    const { usdc, whbar } = NETWORKS[parts.network].tokens;
    let gov: GovernanceState | null = null;
    let leash: Leash | null = null;
    let leashVia = 'none';
    if (parts.draftLeash) {
      leash = parts.draftLeash;
      leashVia = 'a draft, not on the log';
      this.note(`trying a draft leash (version ${leash.version}); it is not in force`);
    } else if (parts.log && parts.roles) {
      gov = await readGovernance(parts.log, parts.roles, parts.challengePeriodMs);
      leash = gov.leash?.leash ?? null;
      leashVia = gov.leash?.via ?? 'none';
      if (leash && leash.network !== parts.network) leash = null;
    }
    if (parts.log && parts.agentAccount) await this.record.refresh(parts.log, parts.agentAccount);

    // Venues: the ones the leash allows, and the ones a position was last opened in.
    const ids = new Set<string>(leash?.allowedVenues ?? []);
    for (const c of this.record.calls) if (c.call.word === 'RE-ENTER') ids.add(c.call.venueId);
    // And the ones a position was last seen open in, whoever opened it and whatever the leash lists now.
    for (const id of this.state.heldVenues) ids.add(id);
    // The network's USDC/HBAR pool is where the loss stop sells HBAR: it is read whenever HBAR may need selling
    // (the book holds some, a sale is under way, or a held token is bought and sold through HBAR).
    const salePool = `hedera:saucerswap-v2:${NETWORKS[parts.network].saucer.pool}`;
    if (ids.size === 0 || this.state.stopSale || BigInt(this.state.bookHbarTinybar) > 0n || [...ids].some((id) => id.startsWith('hedera:token:'))) ids.add(salePool);
    const read = await this.venues.read([...ids], parts.agentAccount, at);
    for (const u of read.unreadable) this.note(`venue ${u.venueId} could not be read: ${u.why}`);
    const incomplete = parts.agentAccount ? read.unreadable.filter((u) => !u.unsupported).map((u) => u.venueId) : [];
    if (incomplete.length > 0) this.note(`the book is not whole this round (${incomplete.join(', ')} unread): the loss stop is not measured and nothing is entered`);
    for (const p of read.positions) {
      const known = this.state.heldVenues.includes(p.venueId);
      if (p.open && !known) this.state.heldVenues.push(p.venueId);
      if (!p.open && known) this.state.heldVenues = this.state.heldVenues.filter((id) => id !== p.venueId);
      // A position read closed starts the count of the model's exits asked for again there afresh.
      if (!p.open && this.state.exitReasks?.[p.venueId] !== undefined) delete this.state.exitReasks[p.venueId];
    }

    const price = await hbarUsd(parts, read.states);
    const networkHbarUsd = (await readNetworkHbarUsd(parts.chain)) ?? (parts.feeMirror ? await readNetworkHbarUsd(parts.feeMirror) : undefined);
    let wallet: TokenAmount[];
    let bookHbar = 0n;
    if (parts.agentAccount) {
      wallet = await this.venues.wallet(parts.agentAccount, read.refs);
      const held = wallet.find((w) => w.token === NATIVE)?.amount ?? 0n;
      const spare = held > parts.tune.feeReserveTinybar ? held - parts.tune.feeReserveTinybar : 0n;
      const mine = BigInt(this.state.bookHbarTinybar);
      bookHbar = mine < spare ? mine : spare;
    } else {
      // No account to look at: the capital is assumed, and said to be.
      wallet = [
        // The least HBAR the runbook tells the owner to send for fees.
        { token: NATIVE, amount: ASSUMED_HBAR_TINYBAR },
        { token: usdc, amount: usdcAmount(parts.network, parts.tune.assumeCapitalUsd).amount },
      ];
      this.note(`no agent account is set: assuming it holds $${parts.tune.assumeCapitalUsd} of USDC, ${hbarText(ASSUMED_HBAR_TINYBAR)} HBAR for fees and no position`);
    }
    const idleUsdc = wallet.find((w) => w.token === usdc)?.amount ?? 0n;
    const usdcPrice = priceOf(usdc, read.states, true) ?? 1;
    const decimalsOf = (token: string): number | undefined => read.adapters.flatMap((a) => a.pool.tokens).find((t) => t.id === token)?.decimals;
    const capitalUsd =
      read.positions.reduce((sum, p) => sum + (p.open ? p.valueUsd : 0), 0) +
      (Number(idleUsdc) / 1e6) * usdcPrice +
      idleDollarsUsd(parts.network, wallet, decimalsOf, read.states) +
      (Number(bookHbar) / TINYBAR) * price;

    // Grades, from the thresholds of the version that is live.
    const judgement = loadActiveJudgement(parts.brainsDir);
    const readers = { ...parts.readers, positions: read.positions };
    const profiles: RiskProfile[] = [];
    const targets: WatchTarget[] = [];
    const stated: string[] = []; // venues whose grade the drill states this round, for the shop to say so
    for (const ref of read.refs) {
      try {
        const facts = await collectFacts(ref, readers);
        targets.push(watchTargetFor(facts));
        // The read's own grade is kept for the record; money follows the steady letter, which moves only
        // past a margin and after a confirming wait (src/profile/steady.ts).
        const graded = scoreVenue(facts, judgement.thresholds);
        const published = this.record.grades.get(ref.id);
        const prev: SteadyGrade | undefined = this.state.steadyGrades?.[ref.id] ?? (published ? steadyFromLetter(ref.id, published.grade, published.at) : undefined);
        const steady = steadyGrade(prev, graded, judgement.thresholds);
        (this.state.steadyGrades ??= {})[ref.id] = steady;
        let acted: RiskProfile = forMoney(graded, steady);
        // A drill states its letter outright: it is applied after the steady grade and never fed to it.
        const drilled = this.drill?.profiles.find((d) => d.venueId === ref.id);
        const standing = drilled ? unwaivedBlocking(acted, drilled) : [];
        if (standing.length > 0) this.note(`the drill's grade for ${ref.id} is not used this round: a real blocking finding stands (${standing.map((f) => f.key).join(', ')})`);
        if (drilled) acted = drillProfile(acted, drilled);
        if (drilled && standing.length === 0) stated.push(ref.id);
        profiles.push(acted);
      } catch (err) {
        this.note(`venue ${ref.id} could not be graded: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Watchers: they only report.
    const signals: Signal[] = [];
    if (targets.length > 0) {
      const watchers = allWatchers({
        http: parts.http,
        network: parts.network,
        targets,
        ...(parts.agentAccount ? { ownAccounts: [parts.agentAccount] } : {}),
        paidSources: leash?.paidSources ?? [],
        supplyMemory: this.supplyMemory(),
        poolMemory: this.poolMemory(),
        ownMoves: this.ownMoves(read.refs),
        // Prices are watched for every venue the leash lists and every one still held; with no leash, for all read.
        prices: read.refs.flatMap((venue) => {
          const state = read.states.find((st) => st.venueId === venue.id);
          const watched = !leash || leash.allowedVenues.includes(venue.id) || this.state.heldVenues.includes(venue.id);
          return state && watched ? [{ venue, state }] : [];
        }),
        priceMemory: this.priceMemory(),
        activityMemory: this.activityMemory(),
      });
      if (this.baselineGap) {
        this.note(`the watchers that compare two looks (supply, pool liquidity, price) have no earlier look on record (${this.baselineGap}): this look only sets their baselines, so a change while the agent was stopped cannot show`);
        this.baselineGap = null;
      }
      const window = nextWindow(this.state.watchedUntil, Date.parse(at));
      const run = await runWatchers(watchers, window, this.seen);
      this.state.watchedUntil = window.until;
      for (const f of run.failed) this.note(`watcher ${f.watcher} could not read: ${f.error}`);
      signals.push(...run.signals);
    }
    if (this.drill) signals.push(...this.seen.fresh(this.drill.signals));
    for (const sig of signals) this.state.seenSignals.push(sig.id);
    const waiting = this.keepWaiting(signals);
    this.keepShopAlarms(signals, at, judgement.thresholds.reenterAfterHours);
    this.lastStated = this.drill ? { note: this.drill.note, venues: stated } : null;

    void whbar;
    return {
      at,
      gov,
      leash,
      leashVia,
      refs: read.refs,
      adapters: read.adapters,
      states: read.states,
      positions: read.positions,
      wallet,
      hbarUsd: price,
      networkHbarUsd,
      profiles,
      signals,
      waiting,
      capitalUsd,
      idleUsdc,
      bookHbar,
      thresholds: judgement.thresholds,
      incomplete,
    };
  }

  /**
   * Keeps every signal of this round that is not routine until a check that answered has been shown it, so an
   * alarm that lands in a round where a rule speaks, or where the model cannot answer, is not lost. The list
   * lives in the state on disk and is bounded: past the bound the oldest unusual signals go first, then the
   * oldest alarms, and the round says so. Returns the ones carried from earlier rounds.
   */
  private keepWaiting(fresh: Signal[]): Signal[] {
    const waiting = [...(this.state.waitingSignals ?? [])];
    const ids = new Set(waiting.map((s) => s.id));
    for (const sig of fresh) {
      if (sig.severity === 'routine' || ids.has(sig.id)) continue;
      waiting.push(sig);
      ids.add(sig.id);
    }
    const over = waiting.length - LIMITS.maxWaitingSignals;
    if (over > 0) {
      const order = [...waiting.filter((s) => s.severity !== 'alarm'), ...waiting.filter((s) => s.severity === 'alarm')];
      const dropped = new Set(order.slice(0, over).map((s) => s.id));
      this.note(`${over} waiting signal(s) were dropped, the oldest first, to keep at most ${LIMITS.maxWaitingSignals} for the model: ${[...dropped].join(', ')}`);
      waiting.splice(0, waiting.length, ...waiting.filter((s) => !dropped.has(s.id)));
    }
    this.state.waitingSignals = waiting;
    const now = new Set(fresh.map((s) => s.id));
    const carried = waiting.filter((s) => !now.has(s.id));
    if (carried.length > 0) this.note(`${carried.length} earlier signal(s) wait to be shown to the model`);
    return carried;
  }

  /**
   * Keeps, for the shop, every signal of this round that is not routine and names a venue, with this round's
   * time, while it stands: the active judgement's reenterAfterHours from this round (src/shop/alarms.ts). The
   * list lives in the state on disk, so a restart inside that time forgets none, and it is bounded like the
   * waiting signals. It moves nothing: only the shop's answers read it.
   */
  private keepShopAlarms(fresh: Signal[], at: string, hours: number): void {
    const { kept, dropped } = keepAlarms(this.state.shopAlarms, fresh, at, hours);
    if (dropped.length > 0) this.note(`${dropped.length} alarm(s) kept for the shop were dropped, the oldest first, to keep at most ${KEPT_ALARMS_MAX}: ${dropped.join(', ')}`);
    this.state.shopAlarms = kept;
    this.lastAlarmHours = hours;
  }

  /** What the shop sells beside the latest round's profiles: the alarms that stand, and the venues a drill stated. */
  forShop(): ShopNotes {
    return { alarms: this.state.shopAlarms ?? [], alarmHours: this.lastAlarmHours, drill: this.lastStated };
  }

  /**
   * One stored look, read back. A stored look that cannot be read (a hand-edited or damaged file) is dropped, so
   * the watcher sets a fresh baseline for it instead of failing at every poll, and the round says so.
   */
  private stored<T>(store: Record<string, unknown>, key: string, what: string, read: () => T): T | undefined {
    if (store[key] === undefined) return undefined;
    try {
      return read();
    } catch {
      delete store[key];
      this.note(`the ${what} watcher's last look at ${key} on record could not be read: this look sets a fresh baseline for it`);
      return undefined;
    }
  }

  /** The supply watcher's memory, kept in the state on disk so that a mint while the agent was stopped is seen. */
  private supplyMemory(): SupplyMemory {
    const supply = (): NonNullable<WatchBaselines['supply']> => ((this.state.baselines ??= {}).supply ??= {});
    return {
      get: (id) => this.stored(supply(), id, 'supply', () => BigInt(supply()[id]!.amount)),
      set: (id, v, at) => void (supply()[id] = { amount: v.toString(), at }),
      since: (id) => supply()[id]?.at,
    };
  }

  /** The liquidity watcher's last look at each pool, kept in the state on disk like the supply watcher's. */
  private poolMemory(): PoolLookMemory {
    const pools = (): NonNullable<WatchBaselines['pools']> => ((this.state.baselines ??= {}).pools ??= {});
    return {
      get: (pool) =>
        this.stored(pools(), pool, 'pool liquidity', () => {
          const l = pools()[pool]!;
          if (typeof l.at !== 'string') throw new Error('no time');
          return { at: l.at, reserve0: BigInt(l.reserve0), reserve1: BigInt(l.reserve1), liquidity: BigInt(l.liquidity), sqrtPriceX96: BigInt(l.sqrtPriceX96) };
        }),
      set: (pool, l) => void (pools()[pool] = { at: l.at, reserve0: String(l.reserve0), reserve1: String(l.reserve1), liquidity: String(l.liquidity), sqrtPriceX96: String(l.sqrtPriceX96) }),
    };
  }

  /** The swap-activity watcher's tally of each pool's last hour, kept in the state on disk like the other baselines. */
  private activityMemory(): ActivityMemory {
    const activity = (): NonNullable<WatchBaselines['activity']> => ((this.state.baselines ??= {}).activity ??= {});
    return {
      get: (pool) =>
        this.stored(activity(), pool, 'swap activity', () => {
          const t = activity()[pool]!;
          if (typeof t.lastTs !== 'string' || typeof t.lastIndex !== 'number' || typeof t.minutes !== 'object' || t.minutes === null) throw new Error('not a tally');
          for (const m of Object.values(t.minutes)) for (const v of [m.g0, m.g1, m.s0, m.s1]) BigInt(v); // a line that is not numbers throws here
          return structuredClone(t);
        }),
      set: (pool, t) => void (activity()[pool] = structuredClone(t)),
    };
  }

  /** The price watcher's last look at each venue, kept in the state on disk like the other baselines. */
  private priceMemory(): PriceMemory {
    const prices = (): NonNullable<WatchBaselines['prices']> => ((this.state.baselines ??= {}).prices ??= {});
    return {
      get: (venueId) =>
        this.stored(prices(), venueId, 'price', () => {
          const p = prices()[venueId]!;
          if (typeof p.at !== 'string' || typeof p.priceUsd !== 'object' || p.priceUsd === null) throw new Error('no time or prices');
          return { at: p.at, ...(p.sqrtPriceX96 === undefined ? {} : { sqrtPriceX96: BigInt(p.sqrtPriceX96) }), priceUsd: p.priceUsd };
        }),
      set: (venueId, p) => void (prices()[venueId] = { at: p.at, ...(p.sqrtPriceX96 === undefined ? {} : { sqrtPriceX96: String(p.sqrtPriceX96) }), priceUsd: p.priceUsd }),
    };
  }

  /**
   * The agent's own moves, which the watchers leave out: every receipt on the log, every move this process made
   * (its receipt published or not), the receipts of an exit whose call is still on its way to the log, and a
   * send whose receipt is not on the log yet (its fate unknown, or held), from the time it went out. Each names the pool account it went through where the
   * venue is known, so that a buy of a held token counts for the pool it trades through. A fee collection
   * moves no price and only fees, so it is not one.
   */
  private ownMoves(refs: readonly VenueRef[]): OwnMove[] {
    const move = (venueId: string, at: string): OwnMove => {
      const ref = refs.find((r) => r.id === venueId);
      const pool = ref?.kind === 'saucerswap-v2-pool' ? ref.contract : ref?.tradingPool?.contract;
      return { venueId, at, ...(pool ? { pool } : {}) };
    };
    const moves: OwnMove[] = [...this.record.receipts, ...(this.pendingReport?.receipts ?? []), ...this.movedHere].filter((r) => r.action !== 'collect').map((r) => move(r.venueId, r.consensusAt));
    for (const m of this.marks()) moves.push(move(m.venueId, m.since));
    if (this.state.held) moves.push(move(this.state.held.venueId, this.state.held.since));
    return moves;
  }

  /** The signals a check that answered was shown wait no more. */
  private shown(signals: Signal[]): void {
    const ids = new Set(signals.map((s) => s.id));
    this.state.waitingSignals = (this.state.waitingSignals ?? []).filter((s) => !ids.has(s.id));
  }

  private async publishGrades(s: Situation): Promise<void> {
    for (const p of s.profiles) {
      const before = this.record.grades.get(p.venue.id);
      if (before && before.grade === p.grade) continue;
      const hash = `sha256:${createHash('sha256').update(JSON.stringify(p, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))).digest('hex')}`;
      // A grade that cannot reach the log in time must not hold up the rules that follow: an exit that is
      // due comes first. The grade is not recorded as published, so the next round publishes it again.
      try {
        await this.publish({ v: 1, type: 'profile', venueId: p.venue.id, grade: p.grade, hash, at: s.at }, { deadlineMs: this.parts.tune.publishDeadlineMs });
      } catch (err) {
        if (!isLogSlow(err)) this.report.said.pop();
        this.note(`the grade of ${p.venue.id} could not be published this round (${err instanceof Error ? err.message : String(err)}); the round goes on`);
      }
    }
  }

  /** Whether an entry of the allocator's target would pass the leash check, venue by venue. */
  private entryChecks(s: Situation, allocation: Allocation): RoundReport['entryChecks'] {
    const out: RoundReport['entryChecks'] = [];
    if (!s.leash) return out;
    for (const t of allocation.targets) {
      const ref = s.refs.find((r) => r.id === t.venueId);
      if (!ref) continue;
      const probeUsd = Math.max(t.changeUsd, 0.01);
      const probe: Action = { kind: 'enter', venueId: t.venueId, give: [usdcAmount(this.parts.network, probeUsd)], min: [] };
      const verdict = this.guard(probe, this.guardCtx(s));
      out.push({ venueId: t.venueId, targetUsd: t.targetUsd, ok: verdict.ok, why: verdict.ok ? t.why : (verdict.why ?? 'refused') });
    }
    return out;
  }

  guardCtx(s: Situation): GuardContext {
    return { leash: s.leash!, profiles: s.profiles, positions: s.positions, venues: s.states };
  }

  // ---------- (e) plain rules first ----------

  /** Runs the fixed rules. Returns true when one of them spoke, in which case the model is not asked this round. */
  private async rulesFirst(s: Situation): Promise<boolean> {
    const leash = s.leash!;
    const { parts } = this;
    const { usdc } = NETWORKS[parts.network].tokens;
    const open = s.positions.filter((p) => p.open);
    const decisions: Decision[] = [];
    let stopFired = false;

    // The loss stop covers the whole book: the placements, and the moving tokens held as capital (the HBAR
    // that came out of positions). It runs once per arming: after it fired, the leash is one tier lower (exit-only on the lowest tier) and its
    // sale goes on round by round until no moving token is left as capital.
    const stopCause = `loss-stop:${this.upkeep.armed(s).since}`;
    const stopDone = this.state.snapBacks.includes(stopCause) || this.state.stopSale !== undefined;
    // While a send's fate is unknown the book may be mismeasured, and a sale would wait anyway: the stop is
    // then measured only when there is a placement it would leave.
    if (!stopDone && (open.length > 0 || (s.bookHbar > 0n && !this.inDoubt()))) {
      const armed = this.upkeep.armed(s);
      const dollarTokens = [...new Set(s.refs.flatMap((r) => r.tokens))].filter((t) => t !== usdc && isDollarToken(parts.network, t));
      // A start that is not above $0 sets no stop. The stop waits for a start, and the other rules still run.
      const noStart = !(armed.startUsd > 0);
      if (noStart && s.incomplete.length === 0 && leash.lossStopPct !== null) this.note(`the loss stop has no start above $0 (the book read $${s.capitalUsd.toFixed(2)}): it is not measured this round, and the other rules still run`);
      const fired = plainRules({
        // A book with a venue missing from it looks like a loss. The stop is measured on a whole book only.
        leash: s.incomplete.length > 0 || noStart ? { ...leash, lossStopPct: null } : leash,
        startUsd: armed.startUsd,
        bookUsd: s.capitalUsd,
        positions: s.positions,
        venues: s.states,
        network: parts.network,
        dollarTokens,
        pools: poolQuotes(s),
        idle: s.bookHbar > 0n ? [{ token: NATIVE, amount: s.bookHbar }] : [],
        evidence: open.map((p) => this.venueLink(s, p.venueId)),
        ...(this.upkeep.stopThen(leash) ? { then: this.upkeep.stopThen(leash)! } : {}),
        rangeEvidence: Object.fromEntries(open.map((p) => [p.venueId, [this.venueLink(s, p.venueId)]])),
      });
      stopFired = fired.stopFired;
      // The stop's LEAVEs name every venue with money in it and every pool its sale goes through; a range
      // exit only ever names an open position.
      decisions.push(...(stopFired ? fired.decisions : fired.decisions.filter((d) => open.some((p) => p.venueId === d.venueId))));
    }

    // A stop kept on disk (its sale under way) under a leash that is not exit-only. Either the stop dropped the
    // leash one tier, and nothing goes in until its sale is done; or its shorter leash never reached the log,
    // because the publish failed or the process stopped first, and it is tried again. Either way the stop
    // still binds: every placement comes out as if the leash were exit-only.
    const stopOwed = !stopFired && !leash.exitOnly && this.state.stopSale !== undefined && this.state.stopSale.since === this.upkeep.armed(s).since;
    if (stopOwed && !this.state.snapBacks.includes(stopCause)) {
      this.note('the loss stop fired and its shorter leash is not on the log yet: publishing it again, and leaving every placement meanwhile');
      await this.upkeep.afterStop(s);
    }
    const exitOnly = leash.exitOnly || stopOwed;

    // Exit-only means out, whatever set it: the owner's order, the loss stop or a ruling against the agent.
    if (exitOnly) {
      const decided = new Set(decisions.map((d) => d.venueId));
      for (const p of open) {
        if (decided.has(p.venueId)) continue;
        decisions.push(this.exitOnlyLeave(s, p.venueId, stopCause));
      }
    }

    if (decisions.length === 0 && !exitOnly) {
      for (const p of open) {
        const profile = s.profiles.find((x) => x.venue.id === p.venueId);
        const listed = leash.allowedVenues.includes(p.venueId);
        if (!profile) {
          // A venue the leash no longer lists holds nothing, graded or not.
          if (!listed) {
            decisions.push({
              venueId: p.venueId,
              word: 'LEAVE',
              reason: 'Plain rule (leash): the leash in force does not list this venue, so nothing stays in it.',
              kind: 'allocation',
              evidence: [this.venueLink(s, p.venueId)],
              decidedBy: { by: 'rule', rule: 'leash' },
            });
          }
          continue;
        }
        // Under the security floor: out, whatever the other scores say.
        const floor = floorRule({ position: p, profile, securityFloor: leash.securityFloor });
        if (floor) {
          decisions.push(floor);
          continue;
        }
        // A grade that holds no money, or a venue the leash no longer lists: out.
        const cap = leash.maxUsdByGrade[profile.grade];
        if (!listed || profile.grade === 'D' || !(cap > 0)) {
          decisions.push({
            venueId: p.venueId,
            word: 'LEAVE',
            reason: listed
              ? `Plain rule (leash): this venue is graded ${profile.grade}, and the leash lets grade ${profile.grade} hold nothing. ${profile.summary}`.slice(0, 1500)
              : 'Plain rule (leash): the leash in force does not list this venue, so nothing stays in it.',
            kind: 'allocation',
            evidence: [this.venueLink(s, p.venueId)],
            decidedBy: { by: 'rule', rule: 'leash' },
          });
          continue;
        }
        // A grade that slipped: down to the cap the leash gives the lower grade. While a market runs, half is
        // already out and the position is left alone until the close.
        const excess = p.valueUsd - cap;
        if (excess >= this.parts.tune.minMoveUsd && !this.market.holds(p.venueId)) {
          const fractionBps = Math.min(FULL - 1, Math.max(1, Math.ceil((excess / p.valueUsd) * FULL)));
          decisions.push({
            venueId: p.venueId,
            word: 'PARTIAL',
            fractionBps,
            reason: `Plain rule (leash): this venue holds $${p.valueUsd.toFixed(2)} and is graded ${profile.grade}, for which the leash allows $${cap.toFixed(2)}. Taking out the part above the cap.`,
            kind: 'allocation',
            evidence: [this.venueLink(s, p.venueId)],
            decidedBy: { by: 'rule', rule: 'leash' },
          });
        }
      }
    }

    // Money above the leash's cap on moving money or on the total comes out. A leash that was cut (a drop of
    // one tier) lowers these caps under money already placed, and the guard only refuses entries. A placement
    // another rule spoke for this round is counted at what that rule leaves in it and is not trimmed again.
    if (!exitOnly && !stopFired && open.length > 0) {
      const spoken = new Map(decisions.map((d) => [d.venueId, d]));
      const kept = (p: PositionState): number => {
        const d = spoken.get(p.venueId);
        if (!d) return p.valueUsd;
        return d.word === 'LEAVE' ? 0 : d.word === 'PARTIAL' ? (p.valueUsd * (FULL - (d.fractionBps ?? FULL))) / FULL : p.valueUsd;
      };
      const gradeOf = (venueId: string): RiskProfile['grade'] | undefined => s.profiles.find((x) => x.venue.id === venueId)?.grade;
      const trims = capsRule({
        placements: open.map((p) => ({
          venueId: p.venueId,
          usd: kept(p),
          ...(gradeOf(p.venueId) ? { grade: gradeOf(p.venueId)! } : {}),
          moving: s.refs.find((r) => r.id === p.venueId)?.exposure !== 'steady',
          fixed: spoken.has(p.venueId) || this.market.holds(p.venueId),
        })),
        leash,
        minMoveUsd: this.parts.tune.minMoveUsd,
      });
      for (const t of trims) {
        const p = open.find((x) => x.venueId === t.venueId)!;
        const whole = t.outUsd >= p.valueUsd - 1e-9;
        const capText = t.over === 'moving' ? `$${leash.maxMovingUsd.toFixed(2)} in placements whose value moves` : `$${leash.maxTotalUsd.toFixed(2)} in all`;
        decisions.push({
          venueId: p.venueId,
          word: whole ? 'LEAVE' : 'PARTIAL',
          ...(whole ? {} : { fractionBps: Math.min(FULL - 1, Math.max(1, Math.ceil((t.outUsd / p.valueUsd) * FULL))) }),
          reason: `Plain rule (leash): the leash in force allows ${capText}, and more than that is placed. Taking $${t.outUsd.toFixed(2)} out of this venue${whole ? ', which is all of it' : ''}. This is the leash's cap, not a security alarm.`,
          kind: 'allocation',
          evidence: [this.venueLink(s, p.venueId)],
          decidedBy: { by: 'rule', rule: 'leash' },
        });
      }
    }

    if (stopFired) {
      // Kept on disk before anything moves: a stop interrupted half way finishes its sale after a restart, and
      // an exit that went ahead of a slow log still gets its sale in the next round.
      this.state.stopSale = { since: this.upkeep.armed(s).since, slicesLeft: LIMITS.stopSaleSlices };
      this.save();
    }
    // Exits of placements first; a LEAVE for a pool the sale goes through, with nothing in it, last.
    const ordered = [...decisions].sort((a, b) => Number(!open.some((p) => p.venueId === a.venueId)) - Number(!open.some((p) => p.venueId === b.venueId)));
    for (const decision of ordered) await this.sayAndAct(s, decision);
    if (stopFired) await this.upkeep.afterStop(s);
    const sold = this.state.stopSale ? await this.stopSale(s) : false;
    return decisions.length > 0 || sold || exitOnly;
  }

  /** The LEAVE that exit-only orders for a placement, labelled by what set exit-only. */
  private exitOnlyLeave(s: Situation, venueId: string, stopCause: string): Decision {
    const evidence: Evidence[] = s.gov?.leash ? [{ what: 'The leash in force on the public log', url: s.gov.leash.logRef.url }] : [];
    if (s.leashVia === 'exit-only') {
      return {
        venueId,
        word: 'LEAVE',
        reason: "Plain rule (owner's order): the owner ordered exit-only on the public log. Leaving this venue and staying out until the owner re-arms.",
        kind: 'owner',
        evidence,
        decidedBy: { by: 'rule', rule: 'owner-order' },
      };
    }
    if (!s.leash?.exitOnly && this.state.stopSale) {
      return {
        venueId,
        word: 'LEAVE',
        reason: "Plain rule (loss stop): the loss stop fired and its sale is under way. Every placement comes out, and nothing goes in until the sale is done. This is a price rule, not a security alarm.",
        kind: 'price',
        evidence,
        decidedBy: { by: 'rule', rule: 'loss-stop' },
      };
    }
    if (this.state.snapBacks.includes(stopCause) || this.state.stopSale) {
      return {
        venueId,
        word: 'LEAVE',
        reason: 'Plain rule (loss stop): the loss stop fired and the leash is exit-only. Every placement comes out, and nothing goes in until the owner re-arms. This is a price rule, not a security alarm.',
        kind: 'price',
        evidence,
        decidedBy: { by: 'rule', rule: 'loss-stop' },
      };
    }
    return {
      venueId,
      word: 'LEAVE',
      reason: 'Plain rule (leash): the leash in force is exit-only, after a ruling against the agent or a cut to it. Every placement comes out, and nothing goes in until the owner re-arms.',
      kind: 'allocation',
      evidence,
      decidedBy: { by: 'rule', rule: 'leash' },
    };
  }

  /**
   * The moving tokens the book holds as capital, outside any placement: the HBAR that came out of positions
   * (never the fee reserve), and any other non-dollar token of a pool read this round that is not an open holding.
   */
  private movingCapital(s: Situation): TokenAmount[] {
    const { usdc, whbar } = NETWORKS[this.parts.network].tokens;
    const out: TokenAmount[] = s.bookHbar > 0n ? [{ token: NATIVE, amount: s.bookHbar }] : [];
    const held = new Set(s.positions.filter((p) => p.open).flatMap((p) => (s.refs.find((r) => r.id === p.venueId)?.kind === 'token-holding' ? p.holdings.map((h) => h.token) : [])));
    const poolTokens = new Set(s.refs.filter((r) => r.kind === 'saucerswap-v2-pool').flatMap((r) => r.tokens));
    for (const w of s.wallet) {
      if (w.amount <= 0n || w.token === NATIVE || w.token === whbar || w.token === usdc || held.has(w.token)) continue;
      if (!poolTokens.has(w.token) || isDollarToken(this.parts.network, w.token)) continue;
      out.push(w);
    }
    return out;
  }

  /**
   * The loss stop's sale: every moving token held as capital, sold for USDC in slices, each slice planned
   * from fresh reads of the wallet and the pool, each with its minimum. It goes on in later rounds until
   * nothing moving is left. The fee reserve is never sold. True when it moved anything.
   */
  private async stopSale(s: Situation): Promise<boolean> {
    const pending = this.state.stopSale;
    if (!pending || this.stopping) return false;
    if (this.inDoubt()) {
      // Selling what came out is a swap: it waits for the send in doubt, and stays on disk meanwhile.
      this.note("the loss stop's sale waits: a send may or may not have gone through, and what came out is sold once that is known");
      return false;
    }
    if (s.incomplete.length > 0) {
      this.note("the loss stop's sale waits: the book is not whole this round");
      return false;
    }
    let sold = false;
    for (let round = 0; round < LIMITS.stopSaleSlices + 2; round++) {
      if (this.parts.agentAccount) await this.refreshWallet(s);
      const sell = this.movingCapital(s);
      // A placement still open (its exit failed, or waits for the next round) will free moving money: the
      // sale stays on disk until every placement is out.
      const stillOpen = s.positions.filter((p) => p.open && !this.report.moved.some((r) => r.venueId === p.venueId && r.action === 'exit')).map((p) => p.venueId);
      if (sell.length === 0 && stillOpen.length > 0) {
        this.note(`the loss stop's sale stays open: ${stillOpen.join(', ')} still holds money`);
        return sold;
      }
      if (sell.length === 0) {
        this.state.stopSale = undefined;
        this.upkeep.stopSaleDone(s, pending.since);
        this.note("the loss stop's sale is done: the book holds no moving token as capital");
        this.save();
        return sold;
      }
      const pools = await Promise.all(s.adapters.filter((a) => a instanceof SaucerV2Adapter).map((a) => a.poolQuote()));
      const planned = planStopSales({ network: this.parts.network, wallet: s.wallet, sell, pools, feeReserveTinybar: this.parts.tune.feeReserveTinybar, slices: Math.max(1, pending.slicesLeft) });
      for (const n of planned.notes) this.note(n);
      const next = planned.actions[0];
      // Every slice still to sell is paid for before the first of this round is sent.
      if (next && round === 0) {
        const short = this.feeShortfall(s, "the loss stop's sale", this.callSteps(s, planned.actions));
        if (short) {
          this.note(short);
          return sold;
        }
      }
      if (!next) {
        if (planned.unsold.length > 0) this.note(`the loss stop could not sell ${planned.unsold.map((u) => `${u.amount} of ${u.token}`).join(', ')}: no pool read this round sells it for USDC, or it is too little`);
        if (stillOpen.length > 0) return sold;
        // What is left cannot be sold by a swap at all: the sale is as done as it can be.
        this.state.stopSale = undefined;
        this.upkeep.stopSaleDone(s, pending.since);
        this.save();
        return sold;
      }
      const published = await this.stopCall(s, next.venueId);
      if (!published) return sold;
      const receipt = await this.runAction(s, published, next);
      if (!receipt) return sold;
      sold = true;
      pending.slicesLeft = Math.max(1, pending.slicesLeft - 1);
      this.save();
      if (this.stopping || this.parts.dryRun) return sold;
    }
    return sold;
  }

  /** The published loss-stop LEAVE a sale through this pool goes out under: one said this round, or a new one. */
  private async stopCall(s: Situation, venueId: string): Promise<PublishedCall | null> {
    const said = this.report.said.flatMap((m) => (m.type === 'call' && m.call.venueId === venueId && m.call.word === 'LEAVE' && m.call.decidedBy.by === 'rule' && m.call.decidedBy.rule === 'loss-stop' ? [m.call] : []));
    for (const call of said.reverse()) {
      const published = this.record.calls.find((c) => c.call.seq === call.seq);
      if (published) return published;
    }
    if (this.late) {
      this.note("an earlier call is still on its way to the log; the loss stop's sale waits for the next round");
      return null;
    }
    const decision: Decision = {
      venueId,
      word: 'LEAVE',
      reason: "Plain rule (loss stop): the loss stop fired. Selling the moving tokens the book holds as capital for USDC through this pool, in slices, each with a minimum. The HBAR kept for fees is not sold. This is a price rule, not a security alarm.",
      kind: 'price',
      evidence: [this.venueLink(s, venueId)],
      decidedBy: { by: 'rule', rule: 'loss-stop' },
    };
    const call = this.buildCall(s, decision);
    if (this.parts.dryRun || !this.parts.log || !this.parts.sender) {
      this.report.said.push({ v: 1, type: 'call', call });
      this.parts.say(`SAY ${describe({ v: 1, type: 'call', call })}`);
      return null;
    }
    try {
      const ref = await this.publish({ v: 1, type: 'call', call }, { deadlineMs: this.parts.tune.publishDeadlineMs });
      return { call, ref };
    } catch (err) {
      // A sale is not an exit: it never goes ahead of its call. It waits for the next round.
      if (!isLogSlow(err)) this.report.said.pop();
      this.note(`the loss stop's call for ${venueId} did not reach the log in time; the sale waits for the next round`);
      return null;
    }
  }

  /** Every send in doubt, oldest first. */
  private marks(): SendMark[] {
    return [...(this.state.unsettled ? [this.state.unsettled] : []), ...(this.state.unsettledMore ?? [])];
  }

  private setMarks(marks: SendMark[]): void {
    this.state.unsettled = marks[0];
    this.state.unsettledMore = marks.length > 1 ? marks.slice(1) : undefined;
  }

  /** True while a send's fate is unknown, or money moves are held for the owner. */
  private inDoubt(): boolean {
    return this.state.unsettled !== undefined || this.state.held !== undefined;
  }

  /** Why nothing may go in this round, or null: the policy on the log, or a send whose fate is unknown. */
  entryBar(): string | null {
    if (this.policyBar) return this.policyBar;
    return this.inDoubt() ? 'a send may or may not have gone through, and nothing goes in until that is known' : null;
  }

  /**
   * Hands one action to the action module, with a mark on disk from just before it goes out until its receipt
   * is on the log (see settled). A process that dies in between finds the mark at its next start and learns
   * the send's fate from the mirror node before it sends that action again (see checkUnsettled).
   */
  private async send(s: Situation, published: PublishedCall, action: Action, module: ActionModule, ctx: ReturnType<Agent['guardCtx']>): Promise<{ mark: SendMark | null; receipt: ActionReceipt }> {
    const mark = this.markSend(published.call, action);
    try {
      const sending = module.execute(published, action, this.guard, ctx);
      this.inFlight = sending.catch(() => undefined);
      return { mark, receipt: await sending };
    } catch (err) {
      if (outcomeKnown(err)) this.settled(mark);
      else this.keepTxId(mark, err);
      this.neverRan(s, published.call, published.ref.topicId, action, err);
      throw err;
    }
  }

  /**
   * A partial exit the network refused at its precheck never ran. The action module wrote its key in the done
   * ledger before the send and takes a key back only on the adapter's own refusal; it is taken back here, as the
   * ledger allows for a send that provably did not happen, so that the wait after money left does not read it as
   * an exit that may have gone through (see exitedUnder). `topicId`: the topic the module was given for the call.
   */
  private neverRan(s: Situation, call: Call, topicId: string, action: Action, err: unknown): void {
    if (action.kind !== 'exit' || action.fractionBps === FULL || !(err instanceof TxFailed) || !err.refusedAtPrecheck) return;
    this.done?.delete(doneLedgerKey(this.networkOf(s, call.venueId), topicId, call.seq, 'exit'));
  }

  /** The network the action module keys a venue's calls under: that of the venue's adapter. */
  private networkOf(s: Situation, venueId: string): VenueRef['network'] {
    return (s.adapters.find((a) => a.ref.id === venueId)?.ref ?? s.refs.find((r) => r.id === venueId))?.network ?? this.parts.network;
  }

  /**
   * An exit or a collect the network took and whose receipt never came: the error names its transaction, and the
   * id goes on the send's mark on disk. Only a transaction named here, by the agent's own sender, is ever booked
   * from the chain (see bookFromChain).
   */
  private keepTxId(mark: SendMark | null, err: unknown): void {
    if (!mark || (mark.action !== 'exit' && mark.action !== 'collect')) return;
    if (!(err instanceof TxFailed) || !err.txId) return;
    mark.txId = err.txId;
    this.save();
  }

  private markSend(call: Call, action: Action): SendMark | null {
    if (this.parts.dryRun) return null;
    const before = this.record.receipts.filter((r) => r.callSeq === call.seq && r.action === action.kind && r.venueId === action.venueId).length;
    const mark: SendMark = { callSeq: call.seq, venueId: action.venueId, action: action.kind, since: this.parts.now().toISOString(), before };
    this.setMarks([...this.marks(), mark]);
    this.save();
    return mark;
  }

  /**
   * True, with a note, when this action must wait for a send whose fate is not known yet.
   *
   * The hold exists because a second send may act twice: the first may still land, or may have landed unseen.
   * That can only happen where the second send repeats the first, or spends what the first may have changed.
   * So while a send is in doubt:
   *   - an enter and every swap wait (the sale of what came out too): they spend from the account, whose
   *     balances the send in doubt may have changed;
   *   - an exit or a collect goes ahead: it only brings money back to the agent's own account, and is
   *     planned from this round's read of the position;
   *   - but the same action on the same venue as the send in doubt waits. One exception: once the first
   *     can no longer land, a full exit planned from a read made after that takes out only what is still
   *     there, and a collect only what is owed, so neither can act twice. A partial exit could take its
   *     share a second time, and waits.
   */
  private doubtRefusal(s: Situation, action: Action, seq: number): boolean {
    const why = this.doubtWhy(s, action.kind, action.venueId, action.kind === 'exit' ? action.fractionBps : undefined);
    if (why) this.note(`the ${action.kind} under call #${seq} is not sent: ${why}`);
    return why !== null;
  }

  /** Why this action must wait for a send in doubt, or null when it may go (see doubtRefusal). Says nothing. */
  private doubtWhy(s: Situation, kind: Action['kind'], venueId: string, fractionBps?: number): string | null {
    const marks = this.marks();
    const first = marks[0];
    const leaves = kind === 'exit' || kind === 'collect';
    if (!first) return !this.state.held || leaves ? null : 'money moves are held, and only leaving a position or collecting fees goes ahead';
    if (!leaves) return `the ${first.action} under call #${first.callSeq} may or may not have gone through, and only leaving a position or collecting fees goes ahead until that is known`;
    const same = marks.filter((m) => m.action === kind && m.venueId === venueId);
    if (same.length === 0) return null;
    const fixed = same.every((m) => Date.parse(s.at) - Date.parse(m.since) >= TX_SETTLE_MS);
    // A collect takes only what is owed: a second one after the first can no longer land cannot act twice.
    if (fixed && (kind === 'collect' || fractionBps === FULL)) return null;
    const m = same[0]!;
    return `the ${m.action} in ${m.venueId} under call #${m.callSeq} may or may not have gone through, and ${
      fixed ? 'only a full exit may follow it until that is known' : 'a second one could act twice while the first may still land'
    }`;
  }

  /** The send under this mark is accounted for: its receipt is on the log, or it provably moved nothing. */
  private settled(mark: SendMark | null): void {
    if (!mark) return;
    const left = this.marks().filter((m) => m !== mark);
    if (left.length === this.marks().length) return;
    this.setMarks(left);
    this.save();
  }

  /**
   * Sends whose fate this process never learned: their marks from send() are still on disk. For each, the
   * agent's own transactions since the mark are read from the mirror node. None that moved money, once the
   * time a transaction can still land has passed: nothing happened, and the mark goes. One that moved money
   * with no receipt on the log, or a mirror node that cannot say: a hold stands, the agent reports it on the
   * log, and it waits for the owner to mark the matter resolved. True while a send is in doubt: positions
   * may still be left, and everything else waits (see doubtRefusal).
   */
  private async checkUnsettled(s: Situation): Promise<boolean> {
    const held = this.state.held;
    if (held) {
      const resolved = (s.gov?.ownerNotes ?? []).find((n) => n.what === 'resolved' && n.ref.consensusAt > held.since);
      if (!resolved) {
        this.note(`money is held: ${held.why}. Positions may still be left; entries and sales wait for the owner to mark it resolved (owner-order.ts resolved <note>)`);
        if (!held.reported) await this.reportHeld(held);
        return true;
      }
      this.state.held = undefined;
      // The owner looked at what the hold reported. A send that went out after the hold began (an exit sent
      // under it) is not covered: its mark stays, and its fate is learned below like any other. The
      // transactions the hold listed are the owner's now, and never hold a later send.
      this.state.resolvedTxIds = [...(this.state.resolvedTxIds ?? []), ...held.txIds.map(txKey)].slice(-200);
      this.setMarks(this.marks().filter((m) => m.since > held.since));
      this.note(`the owner marked the unknown send resolved on the log (message #${resolved.ref.sequenceNumber}): money moves again`);
      this.save();
    }
    if (this.parts.dryRun) return false;
    let waiting = false;
    for (const u of this.marks()) {
      const fate = await this.fateOf(u, s);
      if (fate === 'known') this.settled(u);
      else if (fate === 'held') return true;
      else waiting = true;
    }
    return waiting;
  }

  /** What became of one send in doubt: accounted for, still able to land, or a hold for the owner. */
  private async fateOf(u: SendMark, s: Situation): Promise<'known' | 'waiting' | 'held'> {
    // Several sends may go out under one call (the slices of a sale): only a receipt beyond those on the log
    // when this one went out accounts for it.
    const booked = this.record.receipts.filter((r) => r.callSeq === u.callSeq && r.action === u.action && r.venueId === u.venueId);
    if (booked.length > (u.before ?? 0)) return 'known';
    const account = this.parts.agentAccount;
    // A minute early: the local clock and consensus time need not agree to the second.
    const sinceSec = Math.floor(Date.parse(u.since) / 1000) - 60;
    let rows: MirrorTxRow[];
    try {
      if (!account) throw new Error('no agent account is set');
      rows = [];
      let path: string | null = `/api/v1/transactions?account.id=${account}&timestamp=gte:${sinceSec}&order=asc&limit=100`;
      // Every page: a send on a later page is as real as one on the first.
      for (let pages = 0; path; pages++) {
        if (pages >= 20) throw new Error('more than 20 pages of transactions since the mark');
        const page: { transactions?: typeof rows; links?: { next?: string | null } } = await this.parts.chain.get(path);
        if (!Array.isArray(page.transactions)) throw new Error('the mirror node gave no list of transactions');
        rows.push(...page.transactions);
        path = page.links?.next ?? null;
      }
    } catch (err) {
      await this.hold(u, `${this.inDoubtText(this.marks())}, and the mirror node could not say what became of ${this.marks().length > 1 ? 'them' : 'it'} (${err instanceof Error ? err.message : String(err)})`);
      return 'held';
    }
    // The receipts on the log, and the moves this process made whose receipt could not be published.
    // And the transactions of an earlier hold that the owner marked resolved.
    const bookedIds = new Set([...[...this.record.receipts, ...this.movedHere].map((r) => txKey(r.txId)), ...(this.state.resolvedTxIds ?? [])]);
    const moved = rows.filter(
      (r) => typeof r.transaction_id === 'string' && r.transaction_id.startsWith(`${account}-`) && movedMoney(r, account!) && !bookedIds.has(txKey(r.transaction_id)),
    );
    if (moved.length > 0) {
      // An exit or a collect whose own transaction is among these went through with no receipt: what it moved is
      // counted from the chain's record of that transaction. The hold below stands all the same.
      const ids = new Set(moved.map((r) => txKey(r.transaction_id!)));
      for (const m of this.marks()) {
        if (!m.txId || !ids.has(txKey(m.txId))) continue;
        try {
          await this.bookFromChain(s, m);
        } catch (err) {
          // Whatever the booking met, the hold below is raised.
          this.note(`the ${m.action} under call #${m.callSeq} could not be booked from the chain (${err instanceof Error ? err.message : String(err)})`);
        }
      }
      // Any send in doubt that went out before the last of these transactions may be the one that made it:
      // the report names them all, not only the oldest.
      const lastSec = Math.max(...moved.map((r) => Number(r.consensus_timestamp ?? r.transaction_id!.split('-')[1])));
      const could = this.marks().filter((m) => m === u || !(Date.parse(m.since) / 1000 - 60 > lastSec));
      const after = could.length > 1 ? 'them; which send each belongs to is not known' : 'it';
      const booked = moved.filter((r) => this.bookedFromChain(r.transaction_id!)).map((r) => r.transaction_id!);
      // Said last and never cut: what was booked, and from where, so anyone can check it.
      const label = booked.length > 0 ? `; booked from the chain's record with no receipt: ${booked.join(', ')}` : '';
      const why = `${this.inDoubtText(could)}, and ${moved.length} transaction(s) of the agent went through after ${after}, with no receipt on the log: ${moved.map((r) => r.transaction_id).join(', ')}`;
      await this.hold(u, why.slice(0, Math.max(0, 1200 - label.length)) + label, moved.map((r) => r.transaction_id!));
      return 'held';
    }
    if (this.parts.now().getTime() - Date.parse(u.since) < TX_SETTLE_MS) {
      this.note(`the ${u.action} under call #${u.callSeq} may still land: only leaving another position or collecting goes ahead until the mirror node can tell`);
      return 'waiting';
    }
    this.note(`the ${u.action} under call #${u.callSeq} was being sent when the process stopped; the mirror node shows nothing of the agent's that moved money since, so it did not go through`);
    return 'known';
  }

  /** The sends in doubt, as a hold's report names them. */
  private inDoubtText(marks: SendMark[]): string {
    const name = (m: SendMark): string => `the ${m.action} in ${m.venueId} under call #${m.callSeq}`;
    if (marks.length === 1) return `${name(marks[0]!)} was being sent when the process stopped`;
    return `${marks.length} sends were in doubt (${marks.map(name).join('; ')})`;
  }

  private async hold(u: SendMark, why: string, txIds: string[] = []): Promise<true> {
    this.state.held = { since: this.parts.now().toISOString(), why, txIds, reported: false, venueId: u.venueId };
    this.save();
    this.note(`money is held: ${why}`);
    await this.reportHeld(this.state.held);
    return true;
  }

  /** The agent says on the log, once, that it holds money moves until the owner looks. */
  private async reportHeld(held: NonNullable<LocalState['held']>): Promise<void> {
    if (!this.parts.log || this.parts.dryRun) return;
    const hashscan = NETWORKS[this.parts.network].hashscan;
    try {
      await this.publish({
        v: 1,
        type: 'incident',
        what: `Money moves are held: ${held.why}. Positions may still be left; nothing goes in and nothing is sold until the owner marks this resolved on the log.`.slice(0, 1500),
        at: this.parts.now().toISOString(),
        evidence: held.txIds.slice(0, 20).map((id) => ({
          what: this.bookedFromChain(id) ? 'A transaction of the agent with no receipt, booked from its record on the chain' : 'A transaction of the agent with no receipt',
          url: `${hashscan}/transaction/${id}`,
        })),
      });
      held.reported = true;
      this.save();
    } catch (err) {
      this.note(`the report that money is held did not reach the log; it is tried again next round (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  /** True when this transaction of the agent's was booked from the chain's record of it. */
  private bookedFromChain(txId: string): boolean {
    return (this.state.chainBooked ?? []).includes(txKey(txId));
  }

  /** True when a cost line of the books holds this transaction: its fee is counted already. */
  private feeInBooks(key: string): boolean {
    try {
      return (this.parts.books?.all() ?? []).some((l) => l.side === 'cost' && l.txId !== undefined && txKey(l.txId) === key);
    } catch {
      return false; // books that cannot be read take no line either, so the fee stays pending
    }
  }

  /**
   * Books an exit or a collect of the agent's own that went through with no receipt, from the mirror node's record
   * of the very transaction its mark names: what reached or left the agent's account in it, and its network fee,
   * as its receipt would have been booked, and once. Nothing is booked when that record cannot be read, shows the
   * transaction failed, or does not settle what moved: the book then reads as before. Either way the hold that
   * follows stands, and the booking lets nothing in that the hold keeps out.
   */
  private async bookFromChain(s: Situation, m: SendMark): Promise<void> {
    const account = this.parts.agentAccount;
    const txId = m.txId;
    if (!account || !txId || (m.action !== 'exit' && m.action !== 'collect') || this.bookedFromChain(txId)) return;
    const key = txKey(txId);
    const what = `the ${m.action} in ${m.venueId} under call #${m.callSeq}`;
    let read: ReturnType<typeof chainEffect>;
    try {
      // The id came from the agent's own sender; one another account paid for is never the agent's send.
      if (!key.startsWith(`${account}-`)) throw new Error(`${txId} was not paid for by ${account}`);
      const body = await this.parts.chain.get<{ transactions?: unknown }>(`/api/v1/transactions/${key}`);
      read = chainEffect(body?.transactions, account);
    } catch (err) {
      read = { ok: false, why: `the mirror node did not give its record (${err instanceof Error ? err.message : String(err)})` };
    }
    // An exit and a collect are each one contract call: a record of any other kind is not the send the mark names.
    if (read.ok && read.effect.name !== 'CONTRACTCALL') read = { ok: false, why: `its record is a ${read.effect.name}, not the contract call of ${what}` };
    if (!read.ok) {
      this.note(`${what} went through with no receipt and could not be booked from the chain: ${read.why}. What it moved stays outside the book`);
      return;
    }
    const { effect } = read;
    const received: TokenAmount[] = [];
    const spent: TokenAmount[] = [];
    const side = (token: string, delta: bigint): void => {
      if (delta > 0n) received.push({ token, amount: delta });
      else if (delta < 0n) spent.push({ token, amount: -delta });
    };
    for (const [token, delta] of Object.entries(effect.tokens)) side(token, delta);
    side(NATIVE, effect.hbarTinybar);
    const receipt: BookableReceipt = {
      callSeq: m.callSeq,
      action: m.action,
      venueId: m.venueId,
      txId,
      consensusAt: consensusToIso(effect.consensusTimestamp),
      url: `${NETWORKS[this.parts.network].hashscan}/transaction/${key}`,
      received,
      spent,
      networkFee: { token: NATIVE, amount: effect.feeTinybar },
      // A pool's exit pays out its fees and its money in one transfer: its fee line says they are not told apart.
      ...(m.action === 'exit' && s.refs.find((r) => r.id === m.venueId)?.kind === 'saucerswap-v2-pool' ? { position: {} } : {}),
    };
    // The lines go first. A line already in the books is refused harmlessly, so a process that stops before the
    // save below books nothing twice when the next one books this again. The fee is booked here unless a line
    // already holds it (booked as a failed action before the chain was read); either way it waits no more.
    await this.upkeep.bookFromChain(s, receipt, `taken from the chain's record of ${txId}, with no receipt`, !this.feeInBooks(key));
    if (this.feeInBooks(key)) this.state.pendingFees = this.state.pendingFees.filter((f) => txKey(f.txId) !== key);
    // Marked booked before the book's HBAR changes, so no save in between can leave it counted and unmarked.
    this.state.chainBooked = [...(this.state.chainBooked ?? []), key].slice(-200);
    this.countBookHbar(receipt);
    // The book before it was never kept, so the exit cannot be scored: the tier gate reads it so.
    if (m.action === 'exit') this.upkeep.unscoredExit(m.callSeq, receipt.consensusAt, (Number(effect.feeTinybar) / TINYBAR) * (s.networkHbarUsd ?? s.hbarUsd));
    this.save();
    // This round read the book before the send's fate was known; the rules that follow measure it as it is now.
    const before = s.bookHbar;
    s.bookHbar = this.ownHbar(s.wallet);
    s.capitalUsd += (Number(s.bookHbar - before) / TINYBAR) * s.hbarUsd;
    this.report.capitalUsd = s.capitalUsd;
    if (s.leash) {
      this.report.allocation = allocate({ leash: s.leash, profiles: s.profiles, positions: s.positions, capitalUsd: s.capitalUsd });
      this.report.entryChecks = this.entryChecks(s, this.report.allocation);
    }
    const amounts = (list: TokenAmount[]): string => list.map((t) => `${t.amount} ${t.token}`).join(' and ') || 'nothing';
    this.note(`${what} went through with no receipt: booked from the chain's record of ${txId}: received ${amounts(received)}, spent ${amounts(spent)}, a network fee of ${effect.feeTinybar} tinybars (amounts in each token's smallest unit)`);
  }

  /**
   * Why the agent may not act under the policy it runs: the owner's fingerprint of POLICY.md on the
   * governance topic must be the hash of the text the agent was started with. Read with the governance
   * state every round, so at start and every hour too. Null when they agree, or with no log (a draft leash).
   */
  policyProblem(s: Situation): string | null {
    if (!s.gov || this.parts.draftLeash) return null;
    const mine = this.parts.policy.hash;
    const posted = s.gov.policy;
    if (!posted) return `the owner has not put the policy's fingerprint on the governance topic; the agent runs under ${mine} (owner-order.ts policy)`;
    if (posted.hash !== mine) return `the policy on the governance topic (${posted.hash}, message #${posted.ref.sequenceNumber}) is not the one the agent runs under (${mine}); restart it with that policy, or have the owner publish this one`;
    return null;
  }

  /** Sends one action under a published call and books it. Null when it did not go through. */
  private async runAction(s: Situation, published: PublishedCall, action: Action): Promise<ActionReceipt | null> {
    if (this.doubtRefusal(s, action, published.call.seq)) return null;
    try {
      const { mark, receipt } = await this.send(s, published, action, this.moduleNow(s), this.guardCtx(s));
      await this.afterMove(s, receipt, true, published.call);
      this.settled(mark);
      return receipt;
    } catch (err) {
      await this.failed(s, published.call, action, err);
      return null;
    }
  }

  venueLink(s: Situation, venueId: string): Evidence {
    const ref = s.refs.find((r) => r.id === venueId);
    const page = ref?.kind === 'token-holding' ? 'token' : 'contract';
    return { what: `${ref?.name ?? venueId} on HashScan`, url: `${NETWORKS[this.parts.network].hashscan}/${page}/${ref?.contract ?? ref?.tokens[0] ?? ''}` };
  }

  // ---------- (f) the model, only when something changed ----------

  /**
   * What the model's attention follows, in two grains. The coarse print changes when something it must
   * weigh changes: the leash, a steady grade, a position opened or closed, room appearing or going, entryBlock
   * starting or ceasing to let an entry through, the idle money by steps of the smallest move, or a question
   * opened. The fine print also follows the scores and
   * the money placed, by steps.
   */
  private situationPrint(s: Situation, allocation: Allocation): { coarse: string; fine: string } {
    const step = Math.max(this.parts.tune.minMoveUsd, 0.01);
    const coarse = allocation.targets.map((t) => {
      const room = this.roomUsd(s, t.venueId) >= this.parts.tune.minMoveUsd ? 'room' : t.changeUsd <= -this.parts.tune.minMoveUsd ? 'over' : 'in line';
      // Whether entryBlock would let an entry through: a wait that ends or a read that is whole again is news. It
      // follows entryBlock only: a refusal of an addition's plan by the planner (additionBlock) appearing or
      // clearing is seen the next time the model is asked.
      const door = this.entryBlock(s, t.venueId) === null ? 'may-enter' : 'shut';
      return `${t.venueId}:${t.grade}:${room}:${s.positions.find((p) => p.venueId === t.venueId)?.open ? 'open' : 'closed'}:${door}`;
    });
    const head = `leash ${s.leash!.version} ${s.leash!.exitOnly ? 'exit-only' : 'armed'}|idle ${Math.floor(idleUsdOf(s) / step)}`;
    const base = [head, ...coarse.sort(), ...this.market.openForBrain().map((q) => `question ${q.id}`)].join('|');
    const fine = s.profiles
      .map((p) => `${p.venue.id}:${Math.round(p.scores.security / 5)}/${Math.round(p.scores.price / 5)}/${Math.round(p.scores.profit / 5)}/${Math.round(p.scores.sentiment / 5)}:${Math.round((s.positions.find((x) => x.venueId === p.venue.id)?.valueUsd ?? 0) / step)}`)
      .sort()
      .join('|');
    return { coarse: base, fine: `${base}|${fine}` };
  }

  /**
   * When the model is asked. At once on an unusual signal, or when the coarse print changed for a reason other
   * than the agent's own move. Otherwise a quiet book is asked at most once an hour, and only if the fine print
   * changed; when nothing at all changed, once every QUIET_RECHECK_HOURS hours. Null: not now.
   */
  private whyAsk(s: Situation, print: { coarse: string; fine: string }): string | null {
    const { tune } = this.parts;
    const unusual = [...s.waiting, ...s.signals].filter((sig) => sig.severity !== 'routine');
    const lastAsked = this.state.lastModelAt ? Date.parse(this.state.lastModelAt) : 0;
    const since = Date.parse(s.at) - lastAsked;
    if (this.state.ownMove && unusual.length === 0 && this.state.lastModelPrint !== undefined) {
      // The only thing that changed since the model was asked is the agent's own move: that is no news.
      this.state.lastModelPrint = print.coarse;
    }
    this.state.ownMove = false;
    if (unusual.length > 0) return s.waiting.length > 0 ? `${unusual.length} signal(s), ${s.waiting.length} of them from earlier rounds` : `${unusual.length} new signal(s)`;
    if (print.coarse !== this.state.lastModelPrint) return 'the situation changed';
    if (since >= tune.hourlyMs && print.fine !== this.state.lastModelFine) return 'the hourly check is due and the scores or the money moved';
    if (since >= QUIET_RECHECK_HOURS * tune.hourlyMs) return `nothing changed for ${QUIET_RECHECK_HOURS} hours`;
    return null;
  }

  /** The placements the model weighs: every venue the leash allows, with what code would and would not let in. */
  private placements(s: Situation, allocation: Allocation): PlacementView[] {
    const out: PlacementView[] = [];
    for (const venueId of s.leash!.allowedVenues) {
      const profile = s.profiles.find((p) => p.venue.id === venueId) as (RiskProfile & { rawGrade?: string; estimates?: { feeAprPct?: number } }) | undefined;
      if (!profile) continue;
      const target = allocation.targets.find((t) => t.venueId === venueId);
      const placedUsd = s.positions.find((p) => p.venueId === venueId && p.open)?.valueUsd ?? 0;
      const roomUsd = target ? this.roomUsd(s, venueId) : 0;
      const apr = profile.estimates?.feeAprPct;
      const base = placedUsd > 0 ? placedUsd : roomUsd;
      const feesPerDayUsd = typeof apr === 'number' && Number.isFinite(apr) && apr > 0 ? (base * apr) / 100 / 365 : 0;
      const blocked = this.entryBlock(s, venueId) ?? this.additionBlock(s, venueId);
      // An open pool position in its range, with room and nothing in the way: an entry adds to it, and the model
      // weighs that addition on its own figures, beside those for the whole position.
      const held = blocked === null && profile.venue.kind === 'saucerswap-v2-pool' ? openPool(s, venueId) : undefined;
      const adding = held ? this.additionFigures(s, venueId, held, feesPerDayUsd, placedUsd) : undefined;
      out.push({
        venueId,
        name: profile.venue.name,
        kind: profile.venue.kind === 'token-holding' ? 'token' : 'pool',
        exposure: profile.venue.exposure,
        grade: profile.grade,
        rawGrade: profile.rawGrade ?? profile.grade,
        scores: profile.scores,
        placedUsd: round2(placedUsd),
        roomUsd: round2(roomUsd),
        feesPerDayUsd: round4(feesPerDayUsd),
        moveCostUsd: round4(moveCostUsd(s, venueId, profile.venue.kind, placedUsd > 0 ? placedUsd : roomUsd, s.states.find((v) => v.venueId === venueId)?.pool?.feePips)),
        ...(adding ? { addFeesPerDayUsd: round4(adding.feesPerDayUsd), addCostUsd: round4(adding.costUsd) } : {}),
        ...(blocked ? { entryBlockedBy: blocked } : {}),
      });
    }
    return out;
  }

  /**
   * What an addition to an open pool position would earn and cost, from this round's read. It is sized on what
   * code would really place (the amount entryBlock holds against the smallest move), not on the bare room. Fees:
   * the position's own fee income per day, scaled by that amount over what is placed, since the addition goes
   * into the same range. Cost: the addition alone, from its own plan: what each step it sends is charged (the
   * swap's own steps differ as it pays HBAR or a token), the venue's charge on the call that adds, and the pool's
   * fee on what the balancing swap sells. Its steps are counted as moveCostUsd counts a whole move's (see
   * chargedUsd), so the two figures the model weighs side by side are counted alike. Where no plan can be made
   * on this read, the fixed shape of src/actions/fees.ts additionCostUsd, with half of the amount swapped, as a
   * new entry is costed. An addition the planner refuses is not shown with figures at all: additionBlock shows
   * the refusal as the block.
   */
  private additionFigures(s: Situation, venueId: string, held: PoolPositionState, feesPerDayUsd: number, placedUsd: number): { feesPerDayUsd: number; costUsd: number } {
    const give = this.entryGive(s, venueId);
    const addUsd = this.giveUsd(s, give);
    const addFeesPerDayUsd = placedUsd > 0 ? (feesPerDayUsd * addUsd) / placedUsd : 0;
    const state = s.states.find((v) => v.venueId === venueId);
    const adapter = s.adapters.find((a) => a.ref.id === venueId);
    if (state && adapter && give.length > 0) {
      try {
        const plan = planEntry({ venue: adapter.ref, state, wallet: s.wallet, give, feeReserveTinybar: this.parts.tune.feeReserveTinybar, ...additionTo(held) });
        const swappedUsd = plan.swap ? this.giveUsd(s, [plan.swap.give]) : 0;
        const feePips = state.pool?.feePips;
        const fee = typeof feePips === 'number' && feePips > 0 ? feePips / 1_000_000 : 0.003;
        return { feesPerDayUsd: addFeesPerDayUsd, costUsd: chargedUsd(this.callSteps(s, plan.actions)) + swappedUsd * fee };
      } catch {
        // No plan on this read: the estimate below stands.
      }
    }
    return { feesPerDayUsd: addFeesPerDayUsd, costUsd: additionCostUsd(addUsd / 2, state?.pool?.feePips) };
  }

  /**
   * Why code would refuse to put money into a venue now, or null when an entry may go ahead. The model decides
   * whether money goes in; this decides only what the leash and the policy's waits let through.
   */
  entryBlock(s: Situation, venueId: string): string | null {
    const leash = s.leash;
    if (!leash) return 'no leash is in force';
    if (leash.exitOnly) return 'the leash is exit-only';
    const bar = this.entryBar();
    if (bar) return bar;
    if (this.stopping) return 'the agent is stopping';
    if (!leash.allowedVenues.includes(venueId)) return 'the leash does not list it';
    if (s.incomplete.length > 0) return `${s.incomplete.join(', ')} could not be read, so the book is not whole`;
    if (this.market.holds(venueId)) return 'a market about it is open';
    const profile = s.profiles.find((p) => p.venue.id === venueId);
    if (!profile) return 'it has no grade this round';
    if (profile.grade === 'D' || !(leash.maxUsdByGrade[profile.grade] > 0)) return `grade ${profile.grade} may hold nothing under the leash`;
    if (!(profile.scores.security >= leash.securityFloor)) return "its security score is under the leash's floor";
    // A pool position of the agent's own is open there: an entry adds to it, in its range, and never opens a
    // second one. It does so only while the price is inside that range and not at its edge.
    const held = openPool(s, venueId);
    if (held) {
      const why = addBlock(s, held);
      if (why) return why;
    }
    const now = Date.parse(s.at);
    // The policy's wait: no going back in sooner than the thresholds say after money left on a reason that
    // was not price (an alarm, the leash, the owner, the model's view of where money is better), whether all of
    // it left or a part, and whether or not a position is still open there. A LEAVE and a security PARTIAL start
    // it as said; any other PARTIAL only where part of the money left under it or may have (see exitedUnder),
    // since one said for a venue with nothing placed, or whose exit was refused before it was sent, took nothing out.
    // The latest such exit is found past any price exit said after it: a price LEAVE never ends an alarm's wait.
    const startsWait = (c: PublishedCall): 'left' | 'maybe' | null => {
      if (c.call.venueId !== venueId || c.call.kind === 'price') return null;
      if (c.call.word === 'LEAVE' || (c.call.word === 'PARTIAL' && c.call.kind === 'security')) return 'left';
      return c.call.word === 'PARTIAL' ? this.exitedUnder(s, c) : null;
    };
    const left = [...this.record.calls].reverse().find((c) => startsWait(c) !== null);
    const waitMs = s.thresholds.reenterAfterHours * 3_600_000;
    if (left && now - Date.parse(left.ref.consensusAt) < waitMs) {
      const reason = left.call.kind === 'security' ? 'on a security reason' : 'on a ' + left.call.kind + ' reason';
      const since = `less than ${s.thresholds.reenterAfterHours} hours ago`;
      if (startsWait(left) === 'maybe') return `call #${left.call.seq} sent or tried an exit ${reason} ${since}, and the agent's record does not show that nothing left`;
      return `call #${left.call.seq} took money out ${reason} ${since}`;
    }
    // Moving costs money: at most LIMITS.maxRecentresPerDay entries a day after the first ever.
    // An entry counts once its enter went through; a swap whose enter failed placed nothing. An addition to an
    // open position is an entry too: its receipt is an enter's.
    const entries = this.record.calls.filter((c) => c.call.venueId === venueId && c.call.word === 'RE-ENTER' && this.record.receipts.some((r) => r.callSeq === c.call.seq && r.action === 'enter'));
    const recent = entries.slice(1).filter((c) => now - Date.parse(c.ref.consensusAt) < 24 * 3_600_000);
    if (recent.length >= LIMITS.maxRecentresPerDay) return `it was re-entered ${recent.length} times in the last 24 hours, the most a day allows`;
    if (this.roomUsd(s, venueId) < this.parts.tune.minMoveUsd) return `the leash leaves less room there than the smallest move ($${this.parts.tune.minMoveUsd})`;
    const give = this.entryGive(s, venueId);
    if (give.length === 0) return 'the agent holds nothing that can pay for it inside that venue';
    // The smallest move is measured on what would really go in, not on the room the leash leaves.
    const giveUsd = this.giveUsd(s, give);
    if (giveUsd < this.parts.tune.minMoveUsd) return `what the agent holds to pay for it ($${giveUsd.toFixed(2)}) is less than the smallest move ($${this.parts.tune.minMoveUsd})`;
    // The entry's fees, and leaving every placement afterwards, must both be paid for from the HBAR held.
    const steps = this.entrySteps(s, venueId, give);
    const unpaid = this.unpaid(s, steps);
    if (unpaid) return `the HBAR held does not pay for it: ${unpaid}`;
    const after = this.afterEntryShort(s, venueId, steps);
    if (after > 0n) return `after the entry the account would be ${hbarText(after)} HBAR short of what leaving every placement and selling every holding costs`;
    return null;
  }

  /**
   * Why the planner refuses an addition to the agent's own open pool position on this read, or null. It plans the
   * addition as add() plans it, on the round's read: a refusal of that plan by the planner is shown to the model as
   * the entry's block, and no RE-ENTER is said for it. Nothing else of add() is foreseen here: the weighing of what
   * the addition would place against the smallest move is made when the addition is carried out, before the swap
   * and after the call is said, and nothing is sent then either. Where there is no such position, or nothing to
   * give, it says nothing: entryBlock speaks to those.
   */
  private additionBlock(s: Situation, venueId: string): string | null {
    const held = openPool(s, venueId);
    const state = s.states.find((v) => v.venueId === venueId);
    const adapter = s.adapters.find((a) => a.ref.id === venueId);
    if (!held || !state || !(adapter instanceof SaucerV2Adapter)) return null;
    const give = this.entryGive(s, venueId);
    if (give.length === 0) return null;
    try {
      planEntry({ venue: adapter.ref, state, wallet: s.wallet, give, feeReserveTinybar: this.parts.tune.feeReserveTinybar, ...additionTo(held) });
      return null;
    } catch (err) {
      return `an addition could not be planned on this read (${err instanceof Error ? err.message : String(err)})`;
    }
  }

  /**
   * Whether money left under a call's exit, for the wait after money left (see entryBlock).
   * 'left': the exit's receipt is on the log, or the agent keeps the exit among its exits under the call's number:
   * from when its receipt came back, before it is published (rememberExit), or once it was booked from the chain's
   * record of its own transaction (bookFromChain).
   * 'maybe': neither, but the done ledger still holds the call's exit. The action module writes that key before a
   * partial exit is sent and takes it back only when the adapter's error proves nothing moved, and the ledger is
   * a file, so this holds after a restart too: for an exit that landed with its reply lost, with or without a
   * transaction id on its mark, booked from the chain or not, and before or after the owner marks a hold resolved.
   * It also holds for an exit that timed out and never landed, for one whose transaction failed on the chain, and
   * for one that failed on a read before anything was sent (an error that is not the venue's refusal): the wait
   * then runs although nothing left, which errs on the side of not going back in.
   * null: no partial exit was tried under the call, or the venue refused it, or the network at its precheck.
   */
  private exitedUnder(s: Situation, c: PublishedCall): 'left' | 'maybe' | null {
    const seq = c.call.seq;
    if (this.record.receipts.some((r) => r.callSeq === seq && r.action === 'exit')) return 'left';
    if (this.state.exits.some((e) => e.seq === seq) || (this.state.tierExits ?? []).some((e) => e.seq === seq)) return 'left';
    // The key as the action module builds it for this call: the network of the venue's adapter and the topic the
    // call went to (a late exit is keyed under the calls topic, where its call lands).
    return this.done?.has(doneLedgerKey(this.networkOf(s, c.call.venueId), c.ref.topicId, seq, 'exit')) ? 'maybe' : null;
  }

  private async judge(s: Situation, allocation: Allocation): Promise<void> {
    const { parts } = this;
    const leash = s.leash!;
    const print = this.situationPrint(s, allocation);
    const why = this.whyAsk(s, print);
    if (why === null) {
      this.note('a quiet round: nothing changed, the model is not asked');
      return;
    }
    const venuesInPlay = new Set([...leash.allowedVenues, ...s.positions.filter((p) => p.open).map((p) => p.venueId)]);
    if (venuesInPlay.size === 0) return;

    const placements = this.placements(s, allocation);
    const input: JudgementInput = {
      now: s.at,
      policy: parts.policy.text,
      leash,
      profiles: s.profiles,
      positions: s.positions,
      venues: s.states.map(shownToModel),
      signals: [...s.waiting, ...s.signals],
      lastCalls: this.record.lastCalls(12),
      openQuestions: this.market.openForBrain(),
      placements,
      idleUsd: round2(idleUsdOf(s)),
    };
    const judgement = loadActiveJudgement(parts.brainsDir);
    const traces: BrainTrace[] = [];
    const brain = brainFromVersion(judgement.version, {
      ...parts.brain,
      feesPerHourUsd: (venueId) => this.upkeep.feesPerHourUsd(s, venueId),
      onTrace: (t) => traces.push(t),
      marketWindowMs: parts.tune.marketWindowMs,
    });
    this.note(`asking the model (${why})`);
    let mode: 'screen' | 'review' = 'screen';
    let decision: BrainDecision = await brain.screen(input);
    if (decision.needsDeepReview) {
      this.note('the quick check asked for the deep review');
      mode = 'review';
      const deep = await brain.review(input);
      // A deep review that gave no word of the model's enters nothing, and the quick check's LEAVE and
      // PARTIAL still act, as when code asked for the review.
      decision = wordsOf(deep).some((d) => d.decidedBy.by === 'model') ? deep : this.withDeepReview(decision, deep, placements.map((p) => p.venueId));
    } else if (wordsOf(decision).some((d) => d.word === 'RE-ENTER' && d.decidedBy.by === 'model')) {
      // Money goes in only on the deep review's word: a quick check's RE-ENTER always asks for it.
      const enters = wordsOf(decision).filter((d) => d.word === 'RE-ENTER' && d.decidedBy.by === 'model').map((d) => d.venueId);
      this.note(`the quick check said RE-ENTER for ${enters.join(', ')}: the deep review decides every entry`);
      mode = 'review';
      decision = this.withDeepReview(decision, await brain.review(input), placements.map((p) => p.venueId));
    }
    // Every start of the model's CLI counts, a second try inside one check included; a check that never
    // reached the model counts nothing.
    this.report.modelCalls += traces.reduce((n, t) => n + t.attempts, 0);
    // What came back, venue by venue, for each check: in the notes and on disk, whatever the words were.
    const records = traces.flatMap((trace) => answerRecords({ at: s.at, asked: why, drill: this.report.drill, trace, venues: venuesInPlayOf(input), placements }));
    for (const r of records) this.note(answerNote(r));
    if (!parts.dryRun) {
      try {
        appendAnswers(answersFile(parts.dataDir, parts.network), records);
      } catch (err) {
        this.note(`the model's answers could not be written to disk: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // An entry of the leash's tool list that is no tool gave the review nothing: said once a round.
    for (const why of new Set(traces.flatMap((t) => t.toolsRefused))) this.note(`a tool on the leash is refused and gives the deep review nothing: ${why}`);
    for (const t of traces) {
      await this.upkeep.bookModelCall(s, t);
      if (t.detail && !t.cause) this.note(`the model's answer: ${t.detail}`);
    }
    this.state.lastModelAt = s.at;
    this.state.lastModelPrint = print.coarse;
    this.state.lastModelFine = print.fine;
    // A check that gave the model's own word was shown these signals; one that fell back to the rules was not.
    if (wordsOf(decision).some((d) => d.decidedBy.by === 'model')) this.shown(input.signals);
    // A candidate on trial is shown the same case, and that is a model call of its own (with lookups, up to
    // a whole review's time). It is asked only after the live answer has been said and acted on, so that a
    // trial never holds back an exit. It gets the records and the answer as they are now, before code below
    // changes a word of them.
    if (!this.has('heir')) return this.actOn(s, decision, placements, venuesInPlay);
    let shown = { input, decision };
    try {
      shown = structuredClone(shown);
    } catch {
      // Records that cannot be copied are shown as they are.
    }
    try {
      await this.actOn(s, decision, placements, venuesInPlay);
    } finally {
      await this.heir.saw(shown.input, shown.decision, mode);
    }
  }

  /** Says and does what the round's answer asks for: money out first, then the standing calls, then money in. */
  private async actOn(s: Situation, decision: BrainDecision, placements: PlacementView[], venuesInPlay: Set<string>): Promise<void> {
    const answers = (decision.perVenue ?? [decision]).filter((d) => {
      const usable = d.venueId !== 'none' && venuesInPlay.has(d.venueId);
      if (!usable) this.note(`the model gave no usable answer: ${d.reason}`);
      return usable;
    });
    if (answers.length === 0) return;
    if (answers.every((d) => d.decidedBy.by === 'rule')) this.note('the model did not answer: the plain rules alone run this round, and nothing is entered');
    // The model gives a word; code gives the amount. A PARTIAL of the model's own takes out the part above the
    // cap of the venue's grade, or half where it is inside that cap. While a market about the venue runs, half
    // is already out and nothing more leaves on a PARTIAL. The market's own half is set where it is asked.
    for (const d of answers) {
      if (d.word !== 'PARTIAL' || d.decidedBy.by !== 'model' || d.ask) continue;
      if (this.market.holds(d.venueId)) {
        this.note(`the model said PARTIAL for ${d.venueId}, where a market runs and half is already out: it stands as STAY`);
        d.word = 'STAY';
        delete d.fractionBps;
        continue;
      }
      d.fractionBps = this.partialShare(s, d.venueId);
    }
    // Money goes in only on a whole answer: a word for every venue the model was shown. One left out or
    // dropped by the answer check means the model's view of the book is incomplete, and nothing is entered.
    const answered = new Set(answers.filter((d) => d.decidedBy.by === 'model').map((d) => d.venueId));
    const unanswered = placements.map((p) => p.venueId).filter((id) => !answered.has(id));

    // Money out first, then the standing calls, then money in: an entry is sized on what the exits freed.
    const movedBefore = this.report.moved.length;
    const asking = answers.find((d) => d.ask);
    if (asking) await this.market.ask(s, asking);
    const rest = answers.filter((d) => d !== asking);
    for (const d of rest.filter((x) => x.word === 'LEAVE' || x.word === 'PARTIAL')) await this.sayAndAct(s, d);
    // A half taken out while a market runs is tried again each round by the market's own rule; any other
    // exit the model asked for and that did not go through is asked for again next round.
    const exits = [...(asking && !this.market.holds(asking.venueId) ? [asking] : []), ...rest];
    this.askAgainWhereNoExit(s, exits, movedBefore);
    for (const d of rest.filter((x) => x.word === 'STAY')) {
      // A standing STAY is said for money that is placed; an empty venue the model keeps empty needs no call.
      if (s.positions.some((p) => p.venueId === d.venueId && p.open)) await this.sayAndAct(s, d);
    }
    const entries = rest.filter((x) => x.word === 'RE-ENTER').sort((a, b) => roomOf(placements, b.venueId) - roomOf(placements, a.venueId));
    if (entries.length > 0 && unanswered.length > 0) {
      this.note(`the model gave no usable word for ${unanswered.join(', ')}: nothing is entered this round`);
      return;
    }
    for (const d of entries) {
      if (d.decidedBy.by !== 'model') continue; // only the model's own judgement puts money in
      const blocked = this.entryBlock(s, d.venueId) ?? this.additionBlock(s, d.venueId);
      if (blocked) {
        this.note(`the model said RE-ENTER for ${d.venueId}, but ${blocked}; nothing moves`);
        continue;
      }
      const room = this.roomUsd(s, d.venueId);
      const moved = await this.sayAndAct(s, d);
      if (moved.length > 0) {
        // The next entry of the round is sized on what this one left: in the wallet and under the caps.
        this.enteredThisRound.push({ venueId: d.venueId, usd: room });
        await this.refreshWallet(s);
      }
    }
  }

  /**
   * The share a model's PARTIAL takes out, set by code: down to the cap the leash gives the venue's grade, or
   * half when the position is inside that cap.
   */
  private partialShare(s: Situation, venueId: string): number {
    const position = s.positions.find((p) => p.venueId === venueId && p.open);
    const profile = s.profiles.find((p) => p.venue.id === venueId);
    const cap = profile && s.leash ? (s.leash.maxUsdByGrade[profile.grade] ?? 0) : 0;
    if (position && position.valueUsd > 0 && position.valueUsd - cap >= this.parts.tune.minMoveUsd) {
      return Math.min(FULL - 1, Math.max(1, Math.ceil(((position.valueUsd - cap) / position.valueUsd) * FULL)));
    }
    return FULL / 2;
  }

  /**
   * The model's LEAVE and PARTIAL for venues with money in them, after they were acted on. Where no exit went
   * through (refused at the venue or by the network, a call that could not be published, a call held behind a
   * late one, fees the account could not pay), the model is asked again next round rather than at the next hour.
   * A dry run moves nothing on any call, so it asks nothing again.
   */
  private askAgainWhereNoExit(s: Situation, words: Decision[], movedBefore: number): void {
    if (this.parts.dryRun || !this.parts.log || !this.parts.sender) return;
    const out = new Set(this.report.moved.slice(movedBefore).flatMap((r) => (r.action === 'exit' ? [r.venueId] : [])));
    for (const d of words) {
      if (d.decidedBy.by !== 'model' || (d.word !== 'LEAVE' && d.word !== 'PARTIAL')) continue;
      if (out.has(d.venueId) || !s.positions.some((p) => p.venueId === d.venueId && p.open)) continue;
      this.askAgain(d);
    }
  }

  /** Venues the model is already set to be asked about again this round: each counts once a round. */
  private askedAgain = new Set<string>();

  /**
   * Has the model asked again next round about a venue whose LEAVE or PARTIAL did not go through. With `capped`,
   * at most EXIT_REASKS_MAX times for one venue, counted on disk until an exit there goes through or its
   * position is read closed; past that the usual rules for asking stand (see whyAsk).
   */
  private askAgain(d: Decision, capped = true): void {
    if (this.askedAgain.has(d.venueId)) return;
    this.askedAgain.add(d.venueId);
    if (!capped) {
      this.state.lastModelPrint = undefined;
      return;
    }
    const counts = (this.state.exitReasks ??= {});
    const n = counts[d.venueId] ?? 0;
    if (n >= EXIT_REASKS_MAX) {
      this.note(`the ${d.word} for ${d.venueId} did not go through, and the model was already asked again ${n} times for it: it is asked when the usual rules say, until an exit there goes through or the position is closed`);
      return;
    }
    counts[d.venueId] = n + 1;
    this.state.lastModelPrint = undefined;
    this.note(`the ${d.word} for ${d.venueId} did not go through: the model is asked again next round (${n + 1} of ${EXIT_REASKS_MAX})`);
  }

  /** After an entry, what the account holds now, so the next entry of the round is sized on what is left. */
  private async refreshWallet(s: Situation): Promise<void> {
    if (!this.parts.agentAccount) return;
    const { usdc } = NETWORKS[this.parts.network].tokens;
    s.wallet = await this.venues.wallet(this.parts.agentAccount, s.refs);
    s.idleUsdc = s.wallet.find((w) => w.token === usdc)?.amount ?? 0n;
    s.bookHbar = this.ownHbar(s.wallet);
  }

  /**
   * The book's HBAR: what came out of positions, never more than the account holds above its fee money. `mine`:
   * the book's HBAR to count, where it is not the one kept (see afterSwapWorthUsd).
   */
  private ownHbar(wallet: TokenAmount[], mine = BigInt(this.state.bookHbarTinybar)): bigint {
    const held = wallet.find((w) => w.token === NATIVE)?.amount ?? 0n;
    const spare = held > this.parts.tune.feeReserveTinybar ? held - this.parts.tune.feeReserveTinybar : 0n;
    return mine < spare ? mine : spare;
  }

  // ---------- (h) say it, then do it, then publish the receipt ----------

  /** Publishes one message. In a dry run it is only recorded. A drill round labels what it writes. */
  async publish(msg: LogMessage, opts: { deadlineMs?: number } = {}): Promise<LogRef> {
    const labelled = this.report?.drill ? withDrill(msg) : msg;
    this.report?.said.push(labelled);
    this.parts.say(`SAY ${describe(labelled)}`);
    if (this.parts.dryRun || !this.parts.log) {
      return { topicId: '0.0.0', sequenceNumber: 0, consensusAt: this.parts.now().toISOString(), url: 'not published: a dry run' };
    }
    const sending = this.parts.log.publish(labelled, opts);
    this.inFlight = sending.catch(() => undefined);
    const ref = await sending;
    this.record.take(labelled, ref);
    return ref;
  }

  private buildCall(s: Situation, decision: Decision): Call {
    return {
      // A dry run records nothing, so it counts the calls of this round itself.
      seq: this.record.nextCallSeq + (this.parts.dryRun ? this.report.said.filter((m) => m.type === 'call').length : 0),
      at: s.at,
      venueId: decision.venueId,
      word: decision.word,
      ...(decision.fractionBps === undefined ? {} : { fractionBps: decision.fractionBps }),
      reason: decision.reason.slice(0, 3900),
      kind: decision.kind,
      evidence: decision.evidence.slice(0, 50),
      decidedBy: decision.decidedBy,
      policyHash: this.parts.policy.hash,
      leashVersion: s.leash!.version,
      ...(this.report.drill ? { drill: true } : {}),
      // What the model looked up before this answer goes on the log with it.
      ...(decision.lookups && decision.lookups.length > 0 ? { lookups: decision.lookups.slice(0, LOOKUPS_MAX) } : {}),
      ...(decision.lookupsDropped && decision.lookupsDropped.length > 0 ? { lookupsDropped: decision.lookupsDropped.slice(0, LOOKUPS_MAX) } : {}),
    };
  }

  /**
   * Publishes the call for a decision with a deadline, acts on it, and publishes the receipts. When the log
   * is slow, an exit goes ahead and the late call is reported; anything else waits for the next round.
   */
  async sayAndAct(s: Situation, decision: Decision): Promise<ActionReceipt[]> {
    if (this.stopping) {
      this.note('stopping: no new call is published');
      return [];
    }
    if (this.late) {
      this.note('an earlier call is still on its way to the log; nothing new is said until its fate is known');
      return [];
    }
    // An exit that a send in doubt would hold back is not said: a call with no receipt, round after round,
    // costs a log fee each time and restarts the wait before a re-entry.
    if ((decision.word === 'LEAVE' || decision.word === 'PARTIAL') && s.positions.some((p) => p.venueId === decision.venueId && p.open)) {
      const wait = this.doubtWhy(s, 'exit', decision.venueId, decision.word === 'LEAVE' ? FULL : (decision.fractionBps ?? 0));
      if (wait) {
        this.note(`the ${decision.word} for ${decision.venueId} is not said: ${wait}`);
        // The model's word is asked for again next round. A LEAVE may go once the first can no longer land, a
        // few minutes at most, so it is always asked for again. A PARTIAL never follows a send in doubt on its
        // venue and may wait for the owner for hours: it is asked for again within the cap.
        if (decision.decidedBy.by === 'model') this.askAgain(decision, decision.word === 'PARTIAL');
        return [];
      }
    }
    const bar = decision.word === 'RE-ENTER' ? this.entryBar() : null;
    if (bar) {
      this.note(`the RE-ENTER for ${decision.venueId} is not said: ${bar}`);
      return [];
    }
    if (decision.word === 'RE-ENTER' && s.incomplete.length > 0) {
      this.note(`${s.incomplete.join(', ')} could not be read, so what the agent already holds is not known: the RE-ENTER for ${decision.venueId} is not said`);
      return [];
    }
    const live = !this.parts.dryRun && this.parts.log !== null && this.parts.sender !== null;
    // The round read the leash before it graded and asked the model, which takes time. An entry is said
    // only under the leash that is in force now.
    if (live && decision.word === 'RE-ENTER' && !(await this.leashStillStands(s, `the RE-ENTER for ${decision.venueId} is not said`))) return [];
    const call = this.buildCall(s, decision);
    if (!live || !this.parts.log || !this.parts.sender) {
      this.report.said.push({ v: 1, type: 'call', call });
      this.parts.say(`SAY ${describe({ v: 1, type: 'call', call })}`);
      const actions = await this.plan(s, call).catch((err: unknown) => {
        this.note(`no plan for call #${call.seq}: ${err instanceof Error ? err.message : String(err)}`);
        return [] as Action[];
      });
      const short = this.feeShortfall(s, `the ${actions.map((a) => a.kind).join(' and ')} under call #${call.seq}`, this.callSteps(s, actions));
      if (short) {
        this.note(short);
        this.report.wouldDo.push({ call, actions: [] });
        return [];
      }
      this.report.wouldDo.push({ call, actions });
      return [];
    }
    let ref: LogRef;
    try {
      ref = await this.publish({ v: 1, type: 'call', call }, { deadlineMs: this.parts.tune.publishDeadlineMs });
    } catch (err) {
      if (!isLogSlow(err)) {
        // The message was refused or the submit failed in time: nothing was said, so nothing moves.
        this.report.said.pop();
        this.note(`call #${call.seq} could not be published (${err instanceof Error ? err.message : String(err)}); nothing moves`);
        return [];
      }
      return this.slowLog(s, call, decision, err.late);
    }
    return this.act(s, { call, ref });
  }

  /**
   * Reads the leash again. True only when the leash the round planned under is still the one in force and
   * it is not exit-only. A cut or the owner's order that landed since the round's read stops an entry here.
   */
  private async leashStillStands(s: Situation, otherwise: string): Promise<boolean> {
    const { parts } = this;
    if (parts.draftLeash || !parts.log || !parts.roles) return true;
    let why: string;
    try {
      const now = (await readGovernance(parts.log, parts.roles, parts.challengePeriodMs)).leash?.leash;
      if (now && now.network === parts.network && now.version === s.leash!.version && !now.exitOnly && !s.leash!.exitOnly) return true;
      why = !now ? 'no leash is in force any more' : now.exitOnly || s.leash!.exitOnly ? 'the leash is exit-only' : `the leash in force is version ${now.version}, and the round planned under version ${s.leash!.version}`;
    } catch (err) {
      why = `the leash could not be read again (${err instanceof Error ? err.message : String(err)})`;
    }
    this.note(`${why}: ${otherwise}`);
    return false;
  }

  /** SPEC rule 5: a slow log. */
  private async slowLog(s: Situation, call: Call, decision: Decision, late: Promise<LateOutcome>): Promise<ActionReceipt[]> {
    const { tune } = this.parts;
    const missed = { decision, seq: call.seq, deadlineMs: tune.publishDeadlineMs, at: this.parts.now().toISOString() };
    const outcome = logSlowRule(missed);
    this.late = { call, decision, late };
    void late.then((settled) => {
      if (this.late?.call === call) this.late.settled = settled;
    });
    if (outcome.outcome === 'retry') {
      this.note(outcome.why);
      return [];
    }
    this.note(`the log is slow: the ${call.word} for ${call.venueId} is due and goes ahead; the late call will be reported`);
    const receipts = await this.actLate(s, call);
    // Learn where the call landed, then report it. The report is the agent's own, and never a second copy of the call.
    const settled = await Promise.race([late, new Promise<null>((resolve) => setTimeout(() => resolve(null), tune.lateWaitMs))]);
    if (settled && settled.ok) {
      this.record.take({ v: 1, type: 'call', call }, settled.ref);
      this.late = null;
      const incident = logSlowRule({ ...missed, landed: settled.ref });
      if (incident.outcome === 'exit') await this.publish(incident.incident).catch((e: unknown) => this.note(`the late-call report could not be published: ${String(e)}`));
      for (const r of receipts) await this.publishReceipt(s, r);
      this.settleLateMarks();
    } else {
      // Not known yet: the report and the receipts follow at the start of the next round, once the topic was read.
      this.pendingReport = { missed, receipts };
    }
    return receipts;
  }

  private pendingReport: { missed: { decision: Decision; seq: number; deadlineMs: number; at: string }; receipts: ActionReceipt[] } | null = null;

  /** The marks of exits that went ahead of a slow log and came back with a receipt, until that receipt is published. */
  private lateMarks: SendMark[] = [];

  private settleLateMarks(): void {
    for (const mark of this.lateMarks.splice(0)) this.settled(mark);
  }

  /** At the start of a round: find out what became of a call that was late, before anything new is said. */
  private async settleLateCall(): Promise<void> {
    const pending = this.late;
    if (!pending) return;
    const { log, agentAccount } = this.parts;
    const settled = pending.settled ?? (await Promise.race([pending.late, new Promise<null>((resolve) => setTimeout(() => resolve(null), this.parts.tune.lateWaitMs))]));
    if (settled === null) {
      this.note(`call #${pending.call.seq} is still on its way to the log`);
      return;
    }
    // Whatever the submit reported, the topic is read before anything is said again.
    if (log && agentAccount) await this.record.refresh(log, agentAccount);
    const landed = this.record.calls.find((c) => c.call.seq === pending.call.seq) ?? (settled.ok ? { call: pending.call, ref: settled.ref } : undefined);
    if (landed) this.record.take({ v: 1, type: 'call', call: landed.call }, landed.ref);
    this.late = null;
    const report = this.pendingReport;
    this.pendingReport = null;
    if (report) {
      // An exit that went ahead of its call: report the late call and publish the receipts of what moved.
      const incident = logSlowRule({ ...report.missed, ...(landed ? { landed: landed.ref } : {}) });
      this.report.drill = this.report.drill || pending.call.drill === true;
      if (incident.outcome === 'exit') await this.publish(incident.incident).catch((e: unknown) => this.note(`the late-call report could not be published: ${String(e)}`));
      for (const r of report.receipts) await this.publishReceipt(null, r);
      this.settleLateMarks();
      return;
    }
    if (!landed) {
      this.note(`call #${pending.call.seq} never reached the log; the round decides again`);
      this.state.lastModelPrint = undefined;
      return;
    }
    // A STAY or RE-ENTER that landed late: nothing moved while it was missing. The round is tried again,
    // and the model is asked afresh rather than acting on a call made for an earlier moment.
    this.note(`call #${landed.call.seq} reached the log late; nothing moved under it, and this round decides again`);
    this.state.lastModelPrint = undefined;
  }

  /**
   * The answer to act on when a quick check said RE-ENTER and the deep review was asked, or when the quick
   * check asked for the deep review and it gave no word of the model's. A RE-ENTER stands
   * only where the deep review said it, and only on a deep review that gave a word for every venue shown. A
   * LEAVE or PARTIAL of the quick check stands as it would have without the review; for every other venue
   * the deep review's word decides. When the deep review gave no word, nothing is entered.
   */
  private withDeepReview(quick: BrainDecision, deep: BrainDecision, shown: string[]): BrainDecision {
    const deepWords = new Map(wordsOf(deep).filter((d) => d.decidedBy.by === 'model').map((d) => [d.venueId, d]));
    const whole = shown.every((id) => deepWords.has(id));
    if (deepWords.size === 0) this.note('the deep review gave no word: nothing is entered, and the quick check\'s other words stand');
    else if (!whole) this.note(`the deep review gave no word for ${shown.filter((id) => !deepWords.has(id)).join(', ')}: nothing is entered this round`);
    const merged = wordsOf(quick).map((q): BrainDecision => {
      if (q.decidedBy.by === 'model' && (q.word === 'LEAVE' || q.word === 'PARTIAL')) return q;
      const d = deepWords.get(q.venueId);
      const word = d ?? q;
      if (word.word !== 'RE-ENTER') return word;
      if (d && whole) return d;
      const { fractionBps: _drop, ...rest } = word;
      return { ...rest, word: 'STAY', reason: `${word.reason} (no entry: the deep review did not say RE-ENTER here)` };
    });
    // Venues the deep review answered that the quick check did not.
    for (const [id, d] of deepWords) if (!merged.some((m) => m.venueId === id)) merged.push(d.word === 'RE-ENTER' && !whole ? { ...d, word: 'STAY' } : d);
    return { ...(deepWords.size > 0 ? deep : quick), perVenue: merged };
  }

  // ---------- paying for a move before it starts ----------

  private callSteps(s: Situation, actions: Action[]): FeeStep[] {
    return callSteps(actions.map((action) => ({ action, kind: this.kindOf(s, action.venueId) })));
  }

  private kindOf(s: Situation, venueId: string): 'pool' | 'token' {
    return s.refs.find((r) => r.id === venueId)?.kind === 'token-holding' ? 'token' : 'pool';
  }

  private walletHbar(s: Situation): bigint {
    return s.wallet.find((w) => w.token === NATIVE)?.amount ?? 0n;
  }

  /**
   * Why a move of more than one transaction is not started, or null when the account holds enough HBAR for
   * every step at the most it may need, and for the HBAR the move sends. A move of one transaction is not
   * checked: a refusal of it moves nothing and leaves nothing half done.
   */
  private feeShortfall(s: Situation, what: string, steps: FeeStep[]): string | null {
    const why = this.unpaid(s, steps);
    return why ? `${what} is not started: ${why}; nothing is sent` : null;
  }

  /** The reason behind feeShortfall, in words that follow "because". */
  private unpaid(s: Situation, steps: FeeStep[]): string | null {
    const sends = steps.filter((st) => !st.onLog && !st.onlyIfFails).length;
    if (sends < 2) return null;
    const need = hbarNeeded(steps, s);
    const held = this.walletHbar(s);
    if (held >= need) return null;
    return `its ${sends} transactions need about ${hbarText(need)} HBAR held before the first (their fees at the most the network may ask, and the HBAR they send), and the account holds ${hbarText(held)} HBAR`;
  }

  /** The steps of leaving every placement the agent would hold after entering `venueId`. */
  private leaveAllSteps(s: Situation, venueId: string): FeeStep[] {
    const ids = new Set([...s.positions.filter((p) => p.open).map((p) => p.venueId), ...this.enteredThisRound.map((e) => e.venueId), venueId]);
    return [...ids].flatMap((id) => {
      const adapter = s.adapters.find((a) => a.ref.id === id);
      return leaveSteps(this.kindOf(s, id), adapter instanceof TokenHoldingAdapter ? adapter.money.isHbar : false);
    });
  }

  /**
   * The steps an entry of `give` into a venue may take, before it is planned: a balancing swap at most, then the
   * entry. Where the agent's own pool position is open there, the entry is an addition to it, and its steps are
   * an addition's.
   */
  private entrySteps(s: Situation, venueId: string, give: TokenAmount[]): FeeStep[] {
    const kind = this.kindOf(s, venueId);
    if (kind === 'token') return callSteps([{ action: { kind: 'enter', venueId, give, min: [] }, kind }]);
    const { whbar } = NETWORKS[this.parts.network].tokens;
    const tokens = (s.refs.find((r) => r.id === venueId)?.tokens ?? []).map((t) => (t === whbar ? NATIVE : t));
    const hbar = give.filter((g) => g.token === NATIVE).reduce((sum, g) => sum + g.amount, 0n);
    const swapGive = give.find((g) => g.token !== NATIVE) ?? { token: NATIVE, amount: 0n };
    const takes = tokens.find((t) => t !== swapGive.token) ?? NATIVE;
    const held = openPool(s, venueId);
    return callSteps([
      { action: { kind: 'swap', venueId, give: swapGive, min: { token: takes, amount: 1n } }, kind },
      {
        action: {
          kind: 'enter',
          venueId,
          give: [...tokens.filter((t) => t !== NATIVE).map((token) => ({ token, amount: 1n })), ...(hbar > 0n ? [{ token: NATIVE, amount: hbar }] : [])],
          min: [],
          ...(held ? additionTo(held) : {}),
        },
        kind,
      },
    ]);
  }

  /**
   * HBAR an entry leaves short of what leaving every placement afterwards needs, or 0n. After an entry the
   * agent must still be able to pay to leave every placement and sell every holding it would then have.
   */
  private afterEntryShort(s: Situation, venueId: string, entry: FeeStep[]): bigint {
    const left = this.walletHbar(s) - hbarSpent(entry, s);
    const need = hbarNeeded(this.leaveAllSteps(s, venueId), s);
    return left >= need ? 0n : need - left;
  }

  private moduleNow(s: Situation): ActionModule {
    const key = s.adapters.map((a) => a.ref.id).sort().join(',');
    if (!this.module || this.moduleFor !== key) {
      this.module = new ActionModule(s.adapters, { done: this.done ?? new Set<string>() });
      this.moduleFor = key;
    }
    return this.module;
  }

  /** The actions a call allows right now, planned from fresh reads. Nothing is sent from here. */
  private async plan(s: Situation, call: Call): Promise<Action[]> {
    const adapter = s.adapters.find((a) => a.ref.id === call.venueId);
    if (!adapter) throw new Error(`no adapter for ${call.venueId}`);
    const state = s.states.find((v) => v.venueId === call.venueId)!;
    const position = s.positions.find((p) => p.venueId === call.venueId)!;
    switch (call.word) {
      case 'STAY': {
        const worth = this.upkeep.unclaimedUsd(s, position);
        // Fees already collected this round are gone from the position, whatever the round's earlier read says.
        const collected = this.report.moved.some((r) => r.action === 'collect' && r.venueId === call.venueId);
        return position.open && !collected && worth >= this.parts.tune.collectMinUsd ? [{ kind: 'collect', venueId: call.venueId }] : [];
      }
      case 'PARTIAL':
        return position.open ? [planExit({ venue: adapter.ref, position, fractionBps: call.fractionBps ?? 0, state: await this.exitState(adapter, state), ...(await tradedThrough(adapter)) })] : [];
      case 'LEAVE':
        return position.open ? [planFullExit({ venue: adapter.ref, position, state: await this.exitState(adapter, state), ...(await tradedThrough(adapter)) })] : [];
      case 'RE-ENTER': {
        const give = this.entryGive(s, call.venueId);
        if (give.length === 0) return [];
        // Where the agent's own pool position is open, the entry adds to it in its range, as enter() plans it.
        const held = adapter instanceof SaucerV2Adapter ? openPool(s, call.venueId) : undefined;
        return planEntry({
          venue: adapter.ref,
          state,
          wallet: s.wallet,
          give,
          feeReserveTinybar: this.parts.tune.feeReserveTinybar,
          ...(held ? additionTo(held) : {}),
          ...(await tradedThrough(adapter)),
        }).actions;
      }
    }
  }

  /**
   * The state a pool exit is planned from: the round's read, with the pool's price read again now. The round
   * read the pool before the model was asked, minutes ago after a deep review, and the venue refuses an exit
   * whose minimums no longer fit the price it reads at send time. Only the price is used by an exit's plan. A
   * price that cannot be read now leaves the round's read as it is, so the exit is planned as it was before.
   */
  private async exitState(adapter: AgentAdapter, state: VenueState | undefined): Promise<VenueState | undefined> {
    if (!(adapter instanceof SaucerV2Adapter) || !state?.pool) return state;
    try {
      const { sqrtPriceX96 } = await adapter.poolQuote();
      if (typeof sqrtPriceX96 !== 'bigint' || sqrtPriceX96 <= 0n) throw new Error('the pool gave no price');
      return { ...state, pool: { ...state.pool, sqrtPriceX96 } };
    } catch (err) {
      this.note(`the price of ${state.venueId} could not be read again before its exit (${err instanceof Error ? err.message : String(err)}); the exit is planned from the round's read`);
      return state;
    }
  }

  /**
   * What an entry into this venue may place now, with every other placement left as it is: the least of the
   * grade's cap less what is there, the total cap less all that is placed, the cap on moving money less all
   * moving money placed (for a moving venue), and the idle money. The allocator's targets fill the best venue
   * first; this is the room for the venue the model chose, whichever it is. Zero where the allocator bars it.
   */
  roomUsd(s: Situation, venueId: string): number {
    const leash = s.leash;
    const target = this.report.allocation?.targets.find((t) => t.venueId === venueId);
    const profile = s.profiles.find((p) => p.venue.id === venueId);
    if (!leash || !target || !profile || leash.exitOnly) return 0;
    // Positions as read at the start of the round, and the entries made since, each at the room it was given.
    const open = [...s.positions.filter((p) => p.open).map((p) => ({ venueId: p.venueId, usd: p.valueUsd })), ...this.enteredThisRound];
    const valueOf = (id: string): number => open.filter((p) => p.venueId === id).reduce((sum, p) => sum + p.usd, 0);
    const placed = open.reduce((sum, p) => sum + p.usd, 0);
    const moving = open.filter((p) => s.refs.find((r) => r.id === p.venueId)?.exposure !== 'steady').reduce((sum, p) => sum + p.usd, 0);
    const cap = leash.maxUsdByGrade[profile.grade] ?? 0;
    const room = Math.min(
      cap - valueOf(venueId),
      leash.maxTotalUsd - placed,
      s.capitalUsd - placed,
      profile.venue.exposure !== 'steady' ? leash.maxMovingUsd - moving : Infinity,
    );
    return Number.isFinite(room) && room > 0 ? Math.floor(room * 100 + 1e-6) / 100 : 0;
  }

  /** The dollar value of what an entry would give: USDC at its face, HBAR at the round's price. */
  private giveUsd(s: Situation, give: TokenAmount[]): number {
    const { usdc } = NETWORKS[this.parts.network].tokens;
    return give.reduce((sum, g) => sum + (g.token === usdc ? Number(g.amount) / 1e6 : g.token === NATIVE ? (Number(g.amount) / TINYBAR) * s.hbarUsd : 0), 0);
  }

  /**
   * What an entry into a venue places: the allocator's gap, paid from idle USDC first and then from the book's
   * own HBAR. HBAR it would place is cut so that, after the entry and its fees, the account can still pay to
   * leave every placement. `venueFeeTinybar`: the venue's fee as it asks now, where it is known (see withVenueFee).
   * `capUsd`: a room it places no more than, beside the room on this situation (see add).
   */
  private entryGive(s: Situation, venueId: string, venueFeeTinybar = 0n, capUsd = Infinity): TokenAmount[] {
    const give = this.gapGive(s, venueId, capUsd);
    const hbar = give.find((g) => g.token === NATIVE);
    if (!hbar) return give;
    const short = this.afterEntryShort(s, venueId, this.withVenueFee(s, this.entrySteps(s, venueId, give), venueFeeTinybar));
    if (short === 0n) return give;
    const others = give.filter((g) => g !== hbar);
    return hbar.amount > short ? [...others, { token: NATIVE, amount: hbar.amount - short }] : others;
  }

  /** The allocator's gap for a venue, no more than `capUsd`, paid from idle USDC first and then from the book's own HBAR. */
  private gapGive(s: Situation, venueId: string, capUsd = Infinity): TokenAmount[] {
    const ref = s.refs.find((r) => r.id === venueId);
    const gap = Math.min(this.roomUsd(s, venueId), capUsd);
    if (!ref || !(gap > 0)) return [];
    const { usdc, whbar } = NETWORKS[this.parts.network].tokens;
    const give: TokenAmount[] = [];
    const adapter = s.adapters.find((a) => a.ref.id === venueId);
    if (adapter instanceof TokenHoldingAdapter) {
      // A held token is bought with the one money its trading pool pairs it with: USDC, or the book's own HBAR.
      // Turning one into the other first would be a swap outside this venue, which no call allows.
      if (adapter.money.isHbar) {
        const usd = Math.min(gap, (Number(s.bookHbar) / TINYBAR) * s.hbarUsd);
        if (usd < 0.01 || !(s.hbarUsd > 0)) return [];
        const wanted = BigInt(Math.floor((usd / s.hbarUsd) * TINYBAR));
        return [{ token: NATIVE, amount: wanted > s.bookHbar ? s.bookHbar : wanted }].filter((g) => g.amount > 0n);
      }
      const usd = Math.min(gap, Number(s.idleUsdc) / 1e6);
      if (usd < 0.01) return [];
      const amount = usdcAmount(this.parts.network, usd).amount;
      return [{ token: usdc, amount: amount > s.idleUsdc ? s.idleUsdc : amount }];
    }
    const idleUsd = Number(s.idleUsdc) / 1e6;
    const hbarUsd = ref.tokens.includes(whbar) ? (Number(s.bookHbar) / TINYBAR) * s.hbarUsd : 0;
    const hasUsdc = ref.tokens.includes(usdc);
    // A pool of USDC and HBAR takes both. When the book holds both, each pays about half, so that no swap
    // (and no swap fee) is needed; what one side cannot cover, the other does.
    const half = gap / 2;
    const hbarShare = hasUsdc ? Math.min(half, hbarUsd) : Math.min(gap, hbarUsd);
    let fromUsdc = hasUsdc ? Math.min(gap - hbarShare, idleUsd) : 0;
    // When the book's HBAR nearly covers its half, the same value goes in on both sides and the last few
    // cents wait, rather than paying for a swap to place them.
    if (hasUsdc && hbarShare < half && hbarShare >= 0.8 * half) fromUsdc = Math.min(fromUsdc, hbarShare);
    const fromHbar = Math.min(gap - fromUsdc, hbarUsd);
    if (fromUsdc >= 0.01) {
      // Never a fraction of a cent above what is held.
      const amount = usdcAmount(this.parts.network, fromUsdc).amount;
      give.push({ token: usdc, amount: amount > s.idleUsdc ? s.idleUsdc : amount });
    }
    if (fromHbar > 0.005 && s.bookHbar > 0n) {
      const wanted = BigInt(Math.floor((fromHbar / s.hbarUsd) * TINYBAR));
      give.push({ token: NATIVE, amount: wanted > s.bookHbar ? s.bookHbar : wanted });
    }
    return give.filter((g) => g.amount > 0n);
  }

  /** Runs what a published call allows, one action at a time, and publishes a receipt for each. */
  private async act(s: Situation, published: PublishedCall): Promise<ActionReceipt[]> {
    const { call } = published;
    const module = this.moduleNow(s);
    const ctx = this.guardCtx(s);
    const receipts: ActionReceipt[] = [];
    // `over`: the leash is checked on a fresh read of the venue rather than the round's (an addition, see add).
    const run = async (action: Action, over?: GuardContext): Promise<ActionReceipt | null> => {
      if (this.stopping) {
        this.note(`stopping: the ${action.kind} under call #${call.seq} is not sent`);
        return null;
      }
      if (this.doubtRefusal(s, action, call.seq)) return null;
      try {
        const { mark, receipt } = await this.send(s, published, action, module, over ?? ctx);
        receipts.push(receipt);
        await this.afterMove(s, receipt, true, call);
        this.settled(mark);
        return receipt;
      } catch (err) {
        await this.failed(s, call, action, err);
        return null;
      }
    };

    try {
      if (call.word === 'RE-ENTER') {
        // Said before the bar came up (a send of this round ended unknown): nothing goes in under it.
        const bar = this.entryBar();
        if (bar) this.note(`nothing is entered under call #${call.seq}: ${bar}`);
        else await this.enter(s, published, run);
      } else {
        // A loss stop's sale is not part of its exit: it runs after every exit of the round (see stopSale).
        const actions = await this.plan(s, call);
        if (actions.length > 0 && this.report.moved.length > 0) await this.refreshWallet(s);
        const short = this.feeShortfall(s, `the ${actions.map((a) => a.kind).join(' and ')} under call #${call.seq}`, this.callSteps(s, actions));
        if (short) {
          this.note(short);
          return receipts;
        }
        for (const action of actions) await run(action);
      }
    } catch (err) {
      const refused = err instanceof PlanRefused || err instanceof ActionRefused;
      this.note(`${refused ? 'refused' : 'failed'} under call #${call.seq}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return receipts;
  }

  /** An exit under a call that missed its deadline. */
  private async actLate(s: Situation, call: Call): Promise<ActionReceipt[]> {
    const module = this.moduleNow(s);
    const receipts: ActionReceipt[] = [];
    try {
      const exits = (await this.plan(s, call)).filter((a) => a.kind === 'exit');
      const short = this.feeShortfall(s, `the exit under call #${call.seq}`, this.callSteps(s, exits));
      if (short) {
        this.note(short);
        return receipts;
      }
      for (const action of exits) {
        if (this.doubtRefusal(s, action, call.seq)) continue;
        // The same mark as any other send (see send): an exit ahead of its call whose fate is unknown must
        // not be sent a second time, and nothing goes in after it until that is known. The mark stays until
        // the exit's receipt is on the log, which is after the late call landed.
        const mark = this.markSend(call, action);
        let receipt: ActionReceipt;
        try {
          const sending = module.executeLateExit(call, { topicId: this.parts.log!.topics.calls }, action, this.guard, this.guardCtx(s));
          this.inFlight = sending.catch(() => undefined);
          receipt = await sending;
        } catch (err) {
          if (outcomeKnown(err)) this.settled(mark);
          else this.keepTxId(mark, err);
          this.neverRan(s, call, this.parts.log!.topics.calls, action, err);
          throw err;
        }
        receipts.push(receipt);
        if (mark) this.lateMarks.push(mark);
        await this.afterMove(s, receipt, false, call);
      }
    } catch (err) {
      await this.failed(s, call, { kind: 'exit', venueId: call.venueId, fractionBps: call.fractionBps ?? FULL, min: [] }, err);
    }
    return receipts;
  }

  /** RE-ENTER: the swap that balances the two tokens, if one is needed, then the enter planned again from what came back. */
  private async enter(s: Situation, published: PublishedCall, run: (a: Action, over?: GuardContext) => Promise<ActionReceipt | null>): Promise<void> {
    const { call } = published;
    const adapter = s.adapters.find((a) => a.ref.id === call.venueId)!;
    // The agent's own pool position is open there: the money goes into it (see add). An enter that names no
    // position opens a new one, which the venue refuses while one is open.
    if (adapter instanceof SaucerV2Adapter && openPool(s, call.venueId)) return this.add(s, published, run, adapter);
    const state = s.states.find((v) => v.venueId === call.venueId)!;
    const give = this.entryGive(s, call.venueId);
    if (give.length === 0) {
      this.note(`call #${call.seq}: there is nothing to place in ${call.venueId}`);
      return;
    }
    const feeReserveTinybar = this.parts.tune.feeReserveTinybar;
    const plan = planEntry({ venue: adapter.ref, state, wallet: s.wallet, give, feeReserveTinybar, ...(await tradedThrough(adapter)) });
    for (const n of plan.notes) this.note(n);
    // Both steps are put to the leash before the first is sent, so a swap is never left without its enter.
    const ctx = this.guardCtx(s);
    for (const action of plan.actions) {
      const verdict = this.guard(action, ctx);
      if (!verdict.ok) {
        this.note(`the leash check refuses the ${action.kind} under call #${call.seq}: ${verdict.why ?? 'no reason given'}; nothing is sent`);
        return;
      }
    }
    // Every step is paid for before the first is sent, and leaving afterwards stays paid for.
    const steps = this.callSteps(s, plan.actions);
    const short = this.feeShortfall(s, `the entry under call #${call.seq}`, steps);
    if (short) {
      this.note(short);
      return;
    }
    const after = this.afterEntryShort(s, call.venueId, steps);
    if (after > 0n) {
      this.note(`the entry under call #${call.seq} is not started: after it the account would be ${hbarText(after)} HBAR short of what leaving every placement and selling every holding costs; nothing is sent`);
      return;
    }
    if (!plan.swap || !(adapter instanceof SaucerV2Adapter)) {
      await run(plan.enter);
      return;
    }
    const swapped = await run(plan.swap);
    if (!swapped) return;
    // Plan the enter again from what the swap really paid and a fresh read of the pool and the wallet.
    const freshState = await adapter.readVenue();
    const wallet = await this.venues.wallet(this.parts.agentAccount!, s.refs);
    const sold = plan.swap.give;
    const left = give.map((g) => (g.token === sold.token ? { token: g.token, amount: g.amount - sold.amount } : g)).filter((g) => g.amount > 0n);
    // What the swap paid out joins what was already offered of that token: one amount per token.
    const offered = new Map<string, bigint>();
    for (const t of [...left, ...swapped.received]) offered.set(t.token, (offered.get(t.token) ?? 0n) + t.amount);
    const both = [...offered].map(([token, amount]) => ({ token, amount }));
    const again = (offer: TokenAmount[]): ReturnType<typeof planEnter> =>
      planEnter({ venue: adapter.ref, state: freshState, wallet, give: offer, feeReserveTinybar, ...(plan.range ? { range: plan.range } : {}) });
    let second = again(both);
    // The leash check values an enter at the prices this round read. A swap that paid more than its minimum, or
    // a price that moved while it landed, can make what came back worth more at those prices than the room the
    // first plan filled. The enter is then cut to that room, a millionth under so that rounding cannot put it
    // back over, and what is cut waits in the agent's own account, where the next round counts it.
    const fit = enterRoom(second.enter.give, ctx, call.venueId);
    if (fit && fit.roomUsd > 0 && fit.worthUsd > fit.roomUsd) {
      const share = BigInt(Math.floor((fit.roomUsd / fit.worthUsd) * 1_000_000)) - 1n;
      const cut = share > 0n ? both.map((t) => ({ token: t.token, amount: (t.amount * share) / 1_000_000n })).filter((t) => t.amount > 0n) : [];
      if (cut.length > 0) {
        second = again(cut);
        this.note(
          `the enter under call #${call.seq} is cut from $${fit.worthUsd.toFixed(2)} to $${fit.roomUsd.toFixed(2)}, the most the leash lets ${call.venueId} take: ` +
            "what the swap paid out is worth more than the plan counted on, and the rest waits in the agent's own account",
        );
      }
    }
    // The swap took a transaction's time. What it bought waits in the agent's own account if the leash changed meanwhile.
    if (!(await this.leashStillStands(s, `the enter under call #${call.seq} is not sent`))) return;
    await run(second.enter);
  }

  /**
   * RE-ENTER where the agent's own pool position is open: the room the leash leaves goes into that same position,
   * in its range, and no second position is opened. It never places more than the room the model was shown for
   * the venue, nor more than the room on any read made since. In order:
   *   - the pool, the position and the wallet are read again, and the entry is checked and planned on that read,
   *     not on the round's: the model's review takes minutes. The plan names the position (`into`: its serial
   *     and the liquidity read now) and its range; both are fixed here and carried unchanged to the send;
   *   - the venue checks the planned addition on its own fresh read, and the live fee it gives counts in the HBAR
   *     checks before the swap: when it refuses, nothing at all is sent;
   *   - where a swap is needed, what the planned addition would place with the swap paying out its minimum is
   *     worth the smallest move at least, or nothing at all is sent;
   *   - the balancing swap, when one is needed;
   *   - the position and the pool are read again: nothing more is sent unless the position named is still the
   *     one open, holding what the plan saw, with the price inside its range and not at its edge;
   *   - the addition is planned again from what came back and cut to the least of the room the leash leaves and
   *     the agent's own room, with the position valued at the prices read now, and the room the model was shown;
   *   - after a swap the venue checks the addition again on its own fresh read, and the fee it gives then is the
   *     one the HBAR checks count: when it refuses, nothing more is sent;
   *   - its HBAR is checked again on the wallet now: the HBAR side is cut, or nothing more is sent, rather than
   *     touching the HBAR kept for fees and for leaving;
   *   - what the addition would place at the price read now is worth the smallest move at least, to the cent, or
   *     nothing more is sent;
   *   - the leash is read again, and the addition is sent, checked against the leash on the read made now.
   * The same reads and checks run before the one send when no swap is needed. What a swap bought and is not
   * added waits in the agent's own account, where the next round counts it.
   */
  private async add(s: Situation, published: PublishedCall, run: (a: Action, over?: GuardContext) => Promise<ActionReceipt | null>, adapter: SaucerV2Adapter): Promise<void> {
    const { call } = published;
    const venueId = call.venueId;
    const feeReserveTinybar = this.parts.tune.feeReserveTinybar;
    const stop = (why: string): void => this.note(`nothing is added to ${venueId} under call #${call.seq}: ${why}; nothing is sent`);
    // The room the model was shown for this venue. Its placements[].roomUsd is roomUsd on this same situation, the
    // round's, and since then only an entry made before this one in the round has lowered it. The addition places
    // no more than that, whatever room the reads made now leave.
    const shownRoom = this.roomUsd(s, venueId);

    const first = await this.readAgain(s, adapter);
    if (typeof first === 'string') return stop(first);
    const blocked = this.entryBlock(first.s, venueId);
    if (blocked) return stop(`on a read made now, ${blocked}`);
    const ctx = this.guardCtx(first.s);
    // The plan on the read made now, put to the leash on that read step by step, then to the venue, which checks
    // the addition before any swap is paid for (a swap is never sent for an addition it refuses) and says what
    // it charges now. A string says why not.
    const planned = async (give: TokenAmount[]): Promise<{ plan: ReturnType<typeof planEntry>; venueFee: bigint } | string> => {
      let plan: ReturnType<typeof planEntry>;
      try {
        // The planner refuses, among others, where the price or the price its swap would leave is not inside the range.
        plan = planEntry({ venue: adapter.ref, state: first.state, wallet: first.s.wallet, give, feeReserveTinybar, ...additionTo(first.position) });
      } catch (err) {
        return `it could not be planned on the read made now (${err instanceof Error ? err.message : String(err)})`;
      }
      for (const action of plan.actions) {
        const verdict = this.guard(action, ctx);
        if (!verdict.ok) return `the leash check refuses its ${action.kind} (${verdict.why ?? 'no reason given'})`;
      }
      try {
        return { plan, venueFee: (await adapter.check(plan.enter)).venueFee?.amount ?? 0n };
      } catch (err) {
        return `the venue refuses it (${err instanceof Error ? err.message : String(err)})`;
      }
    };
    let give = this.entryGive(first.s, venueId, 0n, shownRoom);
    // entryBlock measured what goes in against the smallest move on this read; within the room shown it can be less.
    const giveWorth = this.giveUsd(first.s, give);
    if (giveWorth < this.parts.tune.minMoveUsd) {
      return stop(`within the room it was shown ($${shownRoom.toFixed(2)}), what the agent holds to pay for it ($${giveWorth.toFixed(2)}) is less than the smallest move ($${this.parts.tune.minMoveUsd})`);
    }
    let ready = await planned(give);
    if (typeof ready === 'string') return stop(ready);
    // The HBAR it places was cut to leave leaving paid for at the venue's usual charge. Where the venue asks more
    // now, the HBAR is cut by that much more and the addition planned and checked again.
    const fitted = this.entryGive(first.s, venueId, ready.venueFee, shownRoom);
    if (fitted.length !== give.length || fitted.some((g, i) => g.token !== give[i]!.token || g.amount !== give[i]!.amount)) {
      give = fitted;
      const worth = this.giveUsd(first.s, give);
      if (worth < this.parts.tune.minMoveUsd) {
        return stop(`with the HBAR the venue's fee as it asks now leaves, what the agent holds to pay for it ($${worth.toFixed(2)}) is less than the smallest move ($${this.parts.tune.minMoveUsd})`);
      }
      ready = await planned(give);
      if (typeof ready === 'string') return stop(ready);
    }
    const { plan, venueFee } = ready;
    // The swap is paid for out of what goes in: its pool fee, and up to the allowed move on what it pays out. The
    // plan's enter is sized on the swap paying out its minimum at the price read now, so what the position would
    // take of it is the least the addition places after the swap while the price holds. Under the smallest move,
    // no swap is sent for it.
    if (plan.swap) {
      const planning = this.additionWorthUsd(first.state, plan.enter, ctx);
      if (planning < this.parts.tune.minMoveUsd) {
        return stop(
          `with the swap that balances it paying out its minimum, what it would place at the price read now is worth $${centsDown(planning)}, less than the smallest move ($${this.parts.tune.minMoveUsd})`,
        );
      }
    }
    for (const n of plan.notes) this.note(n);
    // Every step is paid for before the first is sent, the venue's fee as it asks now, and leaving afterwards stays paid for.
    const steps = this.withVenueFee(first.s, this.callSteps(first.s, plan.actions), venueFee);
    const short = this.feeShortfall(first.s, `the addition under call #${call.seq}`, steps);
    if (short) return this.note(short);
    const after = this.afterEntryShort(first.s, venueId, steps);
    if (after > 0n) {
      return this.note(`the addition under call #${call.seq} is not started: after it the account would be ${hbarText(after)} HBAR short of what leaving every placement and selling every holding costs; nothing is sent`);
    }
    // The plan's enter offers all the swap pays out, at the price read now. After the swap the addition is planned
    // again from the account and the pool as they are then: only the HBAR held above the fee reserve goes in, the
    // swap has moved the price, and the rooms are measured with the position valued at that price. All of it is
    // worked out here first; under the smallest move, or where nothing could be planned, no swap is sent.
    if (plan.swap) {
      const whySwap = 'with the swap that balances it paying out its minimum at the price it is estimated to leave, and only the HBAR held above the fee reserve after it going in';
      const afterSwap = this.afterSwapWorthUsd(first, plan, adapter, shownRoom);
      const at = 'with the position valued at that price';
      if (typeof afterSwap === 'string') return stop(`${whySwap}, it could not be planned (${afterSwap})`);
      if (typeof afterSwap !== 'number') {
        return stop(`${whySwap}, the room left there ${at} is $${afterSwap.roomUsd.toFixed(2)}, less than the smallest move ($${this.parts.tune.minMoveUsd})`);
      }
      if (round2(afterSwap) < this.parts.tune.minMoveUsd) {
        return stop(`${whySwap}, what it would place within the room left there ${at} is worth $${round2(afterSwap).toFixed(2)}, less than the smallest move ($${this.parts.tune.minMoveUsd})`);
      }
    }

    // What the addition is planned from: what was offered, with what the swap sold out of it and what it paid out
    // in, one amount per token.
    let offer: TokenAmount[] = give;
    if (plan.swap) {
      const swapped = await run(plan.swap, ctx);
      if (!swapped) return;
      const sold = plan.swap.give;
      const left = give.map((g) => (g.token === sold.token ? { token: g.token, amount: g.amount - sold.amount } : g)).filter((g) => g.amount > 0n);
      const offered = new Map<string, bigint>();
      for (const t of [...left, ...swapped.received]) offered.set(t.token, (offered.get(t.token) ?? 0n) + t.amount);
      offer = [...offered].map(([token, amount]) => ({ token, amount }));
    }
    const waits = plan.swap ? "; what the swap bought waits in the agent's own account" : '';
    const held = (why: string): void => this.note(`the addition under call #${call.seq} is not sent: ${why}${waits}`);

    // The position and the pool again, just before the addition: it goes only into the position the plan named,
    // as the plan saw it, while the price is inside its range and not at its edge.
    const now = await this.readAgain(s, adapter);
    if (typeof now === 'string') return held(now);
    // The position and range the first plan named, carried unchanged into every plan below.
    const { into, range } = plan.enter;
    if (!into || !range) return held('the plan names no position to add to');
    const seen = now.position.range;
    if (seen.tokenSerial !== into.tokenSerial || seen.liquidity !== into.liquidity || seen.tickLower !== range.tickLower || seen.tickUpper !== range.tickUpper) {
      return held(
        `the position open in ${venueId} is ${seen.tokenSerial} holding ${seen.liquidity} between ticks ${seen.tickLower} and ${seen.tickUpper}; ` +
          `the plan was for ${into.tokenSerial} holding ${into.liquidity} between ticks ${range.tickLower} and ${range.tickUpper}`,
      );
    }
    const edge = addBlock(now.s, now.position);
    if (edge) return held(`on a read made now, ${edge}`);
    const again = (offerNow: TokenAmount[]): ReturnType<typeof planEnter> =>
      planEnter({ venue: adapter.ref, state: now.state, wallet: now.s.wallet, give: offerNow, feeReserveTinybar, range, into });
    const replan = (offerNow: TokenAmount[]): ReturnType<typeof planEnter> | null => {
      try {
        return again(offerNow);
      } catch (err) {
        held(`it could not be planned again on the read made now (${err instanceof Error ? err.message : String(err)})`);
        return null;
      }
    };
    let addition = replan(offer);
    if (!addition) return;
    // What is offered from here on is what that plan offers: it trims the HBAR side to what is held above the fee
    // reserve. A cut below is of the amounts that were valued, so what is planned again is worth no more than the room.
    offer = addition.enter.give;

    // The caps hold at the prices when the money moves: the position is valued as read now, and the addition is
    // cut to the room that leaves, a millionth under so that rounding cannot put it back over.
    // The room is the least of the leash's lines (as its check will count them), the agent's own room, which
    // also holds the other entries of this round and the money the book holds, and the room the model was shown.
    const ctxNow = this.guardCtx(now.s);
    const fit = enterRoom(addition.enter.give, ctxNow, venueId);
    const ownRoom = this.roomUsd(now.s, venueId);
    const room = fit ? Math.min(fit.roomUsd, ownRoom, shownRoom) : 0;
    if (!fit || room < this.parts.tune.minMoveUsd) {
      // The note names the line that binds, as the cut below does.
      const leaves =
        !fit || fit.roomUsd < Math.min(ownRoom, shownRoom) + 0.01
          ? `with the position valued at the prices read now, the leash leaves $${Math.max(0, room).toFixed(2)} of room there`
          : shownRoom < ownRoom
            ? `the room the model was shown there is $${Math.max(0, room).toFixed(2)}`
            : `with the position valued at the prices read now, the book leaves $${Math.max(0, room).toFixed(2)} of room there`;
      return held(`${leaves}, less than the smallest move ($${this.parts.tune.minMoveUsd})`);
    }
    if (fit.worthUsd > room) {
      const share = BigInt(Math.floor((room / fit.worthUsd) * 1_000_000)) - 1n;
      const cut = share > 0n ? offer.map((t) => ({ token: t.token, amount: (t.amount * share) / 1_000_000n })).filter((t) => t.amount > 0n) : [];
      if (cut.length === 0) return held('nothing is left of it once cut to the room the leash leaves');
      const smaller = replan(cut);
      if (!smaller) return;
      addition = smaller;
      offer = cut;
      // A cut of less than a cent is the room's rounding, not news.
      if (fit.worthUsd - room >= 0.01) {
        // The agent's own rooms are floored to the cent; within a cent of them, the leash is what binds.
        const bound =
          fit.roomUsd < Math.min(ownRoom, shownRoom) + 0.01
            ? `the most the leash lets ${venueId} take with its position valued at the prices read now`
            : shownRoom < ownRoom
              ? `the room the model was shown for ${venueId}`
              : `the room the book leaves for ${venueId} with its position valued at the prices read now`;
        this.note(`the addition under call #${call.seq} is cut from $${fit.worthUsd.toFixed(2)} to $${room.toFixed(2)}, ${bound}; the rest waits in the agent's own account`);
      }
    }

    // After a swap the venue is asked again, for the addition as planned on the read made now: the fee it gives
    // then is the one the HBAR checks below count, not the one it gave before the swap. Where it refuses, nothing
    // more is sent.
    let venueFeeNow = venueFee;
    if (plan.swap) {
      try {
        venueFeeNow = (await adapter.check(addition.enter)).venueFee?.amount ?? 0n;
      } catch (err) {
        return held(`the venue refuses it on a read made now (${err instanceof Error ? err.message : String(err)})`);
      }
    }

    // HBAR again, on the wallet now and with the venue's fee as it asks now: what the swap really cost has left it.
    // The HBAR side is cut so that leaving every placement afterwards stays paid for; the HBAR kept for fees and
    // for leaving is never what goes in.
    const paid = (p: ReturnType<typeof planEnter>): FeeStep[] => this.withVenueFee(now.s, this.callSteps(now.s, [p.enter]), venueFeeNow);
    const shortText = (by: bigint): string => `after it the account would be ${hbarText(by)} HBAR short of what leaving every placement and selling every holding costs`;
    const unpaid = this.unpaid(now.s, paid(addition));
    if (unpaid) return held(`the HBAR held does not pay for it: ${unpaid}`);
    const over = this.afterEntryShort(now.s, venueId, paid(addition));
    if (over > 0n) {
      const hbar = addition.enter.give.find((g) => g.token === NATIVE)?.amount ?? 0n;
      if (hbar <= over) return held(shortText(over));
      const less = offer.map((t) => (t.token === NATIVE ? { token: t.token, amount: hbar - over } : t));
      const cut = replan(less);
      if (!cut) return;
      const still = this.afterEntryShort(now.s, venueId, paid(cut));
      const stillUnpaid = this.unpaid(now.s, paid(cut));
      if (stillUnpaid) return held(`the HBAR held does not pay for it: ${stillUnpaid}`);
      if (still > 0n) return held(shortText(still));
      const worth = enterRoom(cut.enter.give, ctxNow, venueId)?.worthUsd ?? 0;
      if (worth < this.parts.tune.minMoveUsd) {
        return held(`with its HBAR cut so that leaving stays paid for, it is worth $${worth.toFixed(2)}, less than the smallest move ($${this.parts.tune.minMoveUsd})`);
      }
      this.note(`the HBAR in the addition under call #${call.seq} is cut by ${hbarText(over)} HBAR, so that leaving every placement afterwards stays paid for; the rest waits in the agent's own account`);
      addition = cut;
    }

    // The addition as it would be sent, after every cut, is worth the smallest move at least, measured on what the
    // position would take at the price read now: a price that moved can leave most of one side unused, and an
    // addition of dust still pays the venue's charge and the network's fees. It is measured to the cent, as the
    // rooms are: a cut goes a millionth under a room floored to the cent, so one cut to a room of exactly the
    // smallest move is a hair under it, and is no less a move of that size.
    const placing = round2(this.additionWorthUsd(now.state, addition.enter, ctxNow));
    if (placing < this.parts.tune.minMoveUsd) {
      return held(`what it would place at the price read now is worth $${placing.toFixed(2)}, less than the smallest move ($${this.parts.tune.minMoveUsd})`);
    }

    // The swap took a transaction's time. What it bought waits in the agent's own account if the leash changed meanwhile.
    if (!(await this.leashStillStands(s, `the addition under call #${call.seq} is not sent${waits}`))) return;
    await run(addition.enter, ctxNow);
  }

  /**
   * What an addition would put into its position at the pool's price in `state`, in dollars at the prices of the
   * leash check: the amounts the position takes of what is offered, not what is offered. Zero where that cannot
   * be worked out.
   */
  private additionWorthUsd(state: VenueState, enter: Extract<Action, { kind: 'enter' }>, ctx: GuardContext): number {
    const price = state.pool?.sqrtPriceX96;
    const range = enter.range;
    // The minimums name both tokens, in the pool's own order.
    const [token0, token1] = enter.min.map((m) => m.token);
    if (!price || !range || token0 === undefined || token1 === undefined) return 0;
    const offered = (token: string): bigint => enter.give.find((g) => g.token === token)?.amount ?? 0n;
    let taken: { amount0: bigint; amount1: bigint };
    try {
      taken = mintOutcome(price, sqrtRatioAtTick(range.tickLower), sqrtRatioAtTick(range.tickUpper), offered(token0), offered(token1));
    } catch {
      return 0;
    }
    const amounts = [
      { token: token0, amount: taken.amount0 },
      { token: token1, amount: taken.amount1 },
    ].filter((t) => t.amount > 0n);
    return enterRoom(amounts, ctx, enter.venueId)?.worthUsd ?? 0;
  }

  /**
   * What an addition planned with a balancing swap would place once that swap went through, worked out before the
   * swap is sent as add() works it out on the read after the swap. The account is taken as the swap would leave
   * it: what it sells gone, its minimum paid out, its steps charged as the HBAR checks count them, and the book's
   * HBAR counted with what it buys. The pool and the position are taken at the price the planner estimates the
   * swap leaves (swapLeavesPrice; see atPrice). There the enter is planned again from what the plan offers, so its
   * HBAR side is trimmed to what is held above the fee reserve, it is cut to the least of the leash's room, the
   * agent's own room and `shownRoom`, and what it would place is measured at those prices. `{ roomUsd }`: that
   * room is under the smallest move. A string says why it could not be planned there.
   */
  private afterSwapWorthUsd(
    first: { s: Situation; state: VenueState; position: PoolPositionState },
    plan: ReturnType<typeof planEntry>,
    adapter: SaucerV2Adapter,
    shownRoom: number,
  ): number | { roomUsd: number } | string {
    const swap = plan.swap;
    const { into, range } = plan.enter;
    if (!swap || !into || !range) return 'the plan names no swap and no position to add to';
    const venueId = adapter.ref.id;
    // hbarSpent nets what the swap's steps are charged and send against the HBAR it pays out at least. The messages
    // on the log are not transactions of the swap.
    const charged = hbarSpent(this.callSteps(first.s, [swap]).filter((st) => !st.onLog), first.s);
    const held = new Map<string, bigint>();
    for (const w of first.s.wallet) held.set(w.token, (held.get(w.token) ?? 0n) + w.amount);
    held.set(NATIVE, (held.get(NATIVE) ?? 0n) - charged);
    if (swap.give.token !== NATIVE) held.set(swap.give.token, (held.get(swap.give.token) ?? 0n) - swap.give.amount);
    if (swap.min.token !== NATIVE) held.set(swap.min.token, (held.get(swap.min.token) ?? 0n) + swap.min.amount);
    const wallet = [...held].map(([token, amount]) => ({ token, amount: amount > 0n ? amount : 0n }));
    // The book's HBAR as the swap's receipt would count it (countBookHbar).
    const book = BigInt(this.state.bookHbarTinybar) + (swap.min.token === NATIVE ? swap.min.amount : 0n) - (swap.give.token === NATIVE ? swap.give.amount : 0n);
    try {
      let state = first.state;
      let position = first.position;
      const moved = swapLeavesPrice(adapter.ref, first.state, swap);
      if (moved !== null) ({ state, position } = atPrice(first.state, first.position, adapter, moved));
      // The read after the swap: this venue's state and position at that price, HBAR's price as hbarUsd finds it.
      const states = first.s.states.map((v) => (v.venueId === venueId ? state : v));
      const hbarUsdThen = states.map((v) => v.priceUsd[NATIVE]).find((p): p is number => typeof p === 'number' && Number.isFinite(p) && p > 0) ?? first.s.hbarUsd;
      const then = this.withRead(first.s, states, position, wallet, hbarUsdThen, book > 0n ? book : 0n);
      const ctx = this.guardCtx(then);
      const enterFrom = (give: TokenAmount[]): ReturnType<typeof planEnter> =>
        planEnter({ venue: adapter.ref, state, wallet, give, feeReserveTinybar: this.parts.tune.feeReserveTinybar, range, into });
      let again = enterFrom(plan.enter.give);
      // The rooms and the cut as add() makes them after the swap.
      const fit = enterRoom(again.enter.give, ctx, venueId);
      const room = fit ? Math.min(fit.roomUsd, this.roomUsd(then, venueId), shownRoom) : 0;
      if (!fit || room < this.parts.tune.minMoveUsd) return { roomUsd: Math.max(0, room) };
      if (fit.worthUsd > room) {
        const share = BigInt(Math.floor((room / fit.worthUsd) * 1_000_000)) - 1n;
        const cut = share > 0n ? again.enter.give.map((t) => ({ token: t.token, amount: (t.amount * share) / 1_000_000n })).filter((t) => t.amount > 0n) : [];
        if (cut.length === 0) return 0;
        again = enterFrom(cut);
      }
      return this.additionWorthUsd(state, again.enter, ctx);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  /**
   * One pool read again now: its state, the agent's own open position there, and the wallet, with the round's
   * situation around them (see withRead). A string says why not: a read failed, or there is not exactly one
   * position of the agent's own open there to add to.
   */
  private async readAgain(s: Situation, adapter: SaucerV2Adapter): Promise<{ s: Situation; state: VenueState; position: PoolPositionState } | string> {
    const owner = this.parts.agentAccount;
    if (!owner) return 'no agent account is set';
    let state: VenueState;
    let open: PoolPositionState[];
    let wallet: TokenAmount[];
    try {
      state = await adapter.readVenue();
      open = (await adapter.readPositions(owner)).filter((p) => p.open);
      wallet = await this.venues.wallet(owner, s.refs);
    } catch (err) {
      return `${adapter.ref.id} and the wallet could not be read again (${err instanceof Error ? err.message : String(err)})`;
    }
    const [position] = open;
    if (!position) return `no position of the agent's own is open in ${adapter.ref.id} now`;
    if (open.length > 1) return `${open.length} positions of the agent's own are open in ${adapter.ref.id} (${open.map((p) => p.range.tokenSerial).join(', ')}), and an addition goes only where exactly one is`;
    const states = s.states.map((v) => (v.venueId === state.venueId ? state : v));
    // HBAR's price as the round finds it, from the states as read now.
    let hbarUsdNow = s.hbarUsd;
    try {
      hbarUsdNow = await hbarUsd(this.parts, states);
    } catch {
      // The round's price stands.
    }
    return { s: this.withRead(s, states, position, wallet, hbarUsdNow), state, position };
  }

  /**
   * The round's situation with one venue's state, the agent's position there and the wallet as read again: the
   * book's value moves by what changed in them, at the prices read now. Everything else is the round's.
   * `mine`: the book's HBAR to count, where it is not the one kept (see ownHbar).
   */
  private withRead(s: Situation, states: VenueState[], position: PositionState, wallet: TokenAmount[], hbarUsdNow: number, mine?: bigint): Situation {
    const { usdc } = NETWORKS[this.parts.network].tokens;
    const was = s.positions.find((p) => p.venueId === position.venueId);
    const positions = s.positions.map((p) => (p.venueId === position.venueId ? position : p));
    const idleUsdc = wallet.find((w) => w.token === usdc)?.amount ?? 0n;
    const bookHbar = this.ownHbar(wallet, mine);
    const capitalUsd =
      s.capitalUsd -
      (was?.open ? was.valueUsd : 0) +
      (position.open ? position.valueUsd : 0) +
      (Number(idleUsdc - s.idleUsdc) / 1e6) * (priceOf(usdc, states, true) ?? 1) +
      (Number(bookHbar) / TINYBAR) * hbarUsdNow -
      (Number(s.bookHbar) / TINYBAR) * s.hbarUsd;
    return { ...s, states, positions, wallet, idleUsdc, bookHbar, hbarUsd: hbarUsdNow, capitalUsd };
  }

  /**
   * The steps with the venue's own fee counted as it asks now where that is above the fixed figure they carry:
   * the excess goes with the step that pays the venue, as HBAR it sends.
   */
  private withVenueFee(s: Situation, steps: FeeStep[], liveTinybar: bigint): FeeStep[] {
    return steps.map((st) => {
      if (st.venueUsd === undefined) return st;
      const fixed = usdToTinybar(st.venueUsd, s);
      return liveTinybar > fixed ? { ...st, sendsTinybar: st.sendsTinybar + (liveTinybar - fixed) } : st;
    });
  }

  /** HBAR that came out of a position belongs to the book; HBAR that went into one leaves it. A collect's does not. */
  private countBookHbar(receipt: Pick<ActionReceipt, 'action' | 'received' | 'spent'>): void {
    const venueFee = (receipt as { venueFee?: TokenAmount }).venueFee;
    const inHbar = receipt.received.filter((t) => t.token === NATIVE).reduce((sum, t) => sum + t.amount, 0n);
    const outHbar = receipt.spent.filter((t) => t.token === NATIVE).reduce((sum, t) => sum + t.amount, 0n) - (venueFee?.token === NATIVE ? venueFee.amount : 0n);
    if (receipt.action !== 'collect') {
      const next = BigInt(this.state.bookHbarTinybar) + inHbar - (outHbar > 0n ? outHbar : 0n);
      this.state.bookHbarTinybar = (next > 0n ? next : 0n).toString();
    }
  }

  private async afterMove(s: Situation, receipt: ActionReceipt, publishNow = true, under?: Call): Promise<void> {
    this.report.moved.push(receipt);
    this.movedHere.push(receipt);
    this.movedHere.splice(0, Math.max(0, this.movedHere.length - 50));
    this.state.ownMove = true;
    this.countBookHbar(receipt);
    if (receipt.action === 'exit') {
      // The call is handed in: one that went ahead of a slow log is not in the record yet, and a part
      // taken out must not be scored as the whole.
      const call = under ?? this.record.calls.find((c) => c.call.seq === receipt.callSeq)?.call;
      this.upkeep.rememberExit(s, receipt, call?.word === 'PARTIAL' ? (call.fractionBps ?? FULL) : FULL);
      // An exit that went through starts the count of the model's exits asked for again there afresh.
      if (this.state.exitReasks?.[receipt.venueId] !== undefined) delete this.state.exitReasks[receipt.venueId];
    }
    this.save();
    if (publishNow) await this.publishReceipt(s, receipt);
    await this.upkeep.bookReceipt(s, receipt);
  }

  private async publishReceipt(_s: Situation | null, r: ActionReceipt): Promise<void> {
    try {
      await this.publish({ v: 1, type: 'receipt', callSeq: r.callSeq, action: r.action, venueId: r.venueId, txId: r.txId, consensusAt: r.consensusAt });
    } catch (err) {
      this.note(`the receipt of ${r.txId} could not be published: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async failed(s: Situation, call: Call, action: Action, err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    this.note(`the ${action.kind} under call #${call.seq} did not go through: ${message}`);
    // The transactions of the action that did run before it stopped (an allowance, an association) cost money too.
    const failedTxId = err instanceof TxFailed ? err.txId : null;
    await this.upkeep.bookLines(unfinishedActionLines({ action: action.kind, venueId: call.venueId, steps: ranStepsOf(err), failedTxId }, this.upkeep.pricing(s)));
    if (err instanceof TxFailed && err.txId) await this.upkeep.bookFailure(s, err.txId, `${action.kind} in ${call.venueId} under call #${call.seq}`);
    if (err instanceof ActionRefused || err instanceof PlanRefused) return;
    // A send that failed on chain or whose outcome is unknown: the agent says so itself.
    await this.publish({
      v: 1,
      type: 'incident',
      what: `The ${action.kind} in ${call.venueId} under call #${call.seq} did not go through: ${message}`.slice(0, 1500),
      at: this.parts.now().toISOString(),
      evidence: [],
    }).catch(() => undefined);
  }

  /** The question a round's model call may open, as the brain and the market both read it. */
  questionFrom(s: Situation, decision: BrainDecision, seq: number): Question | null {
    if (!decision.ask || !decision.askPlan?.worthAsking) return null;
    // The window runs from now, not from the start of the round: reading, grading and the model took time.
    const opens = this.parts.now();
    const closes = Math.floor((opens.getTime() + this.parts.tune.marketWindowMs) / 1000) * 1000;
    return {
      id: `q${seq}-${s.at.slice(0, 19).replace(/[-:T]/g, '')}`,
      venueId: decision.venueId,
      text: decision.ask.text,
      opensAt: opens.toISOString(),
      closesAt: new Date(closes).toISOString(),
      settlesBy: decision.ask.settlesBy,
      holdingCall: 'PARTIAL',
      rule: { yesMeans: 'danger', leaveIfYesPctAtLeast: this.parts.tune.marketLeavePct },
      answerValueUsd: decision.askPlan.valueUsd,
      valueNote: decision.askPlan.valueNote,
      rewardUsd: decision.askPlan.rewardUsd,
    };
  }
}

/** A position that holds liquidity in a pool's range. */
type PoolPositionState = PositionState & { range: NonNullable<PositionState['range']> };

/**
 * The agent's own open pool position in a venue, as this situation read it: the one a RE-ENTER there adds to.
 * Undefined where none is open, and for a held token, whose position has no range.
 */
function openPool(s: Pick<Situation, 'positions'>, venueId: string): PoolPositionState | undefined {
  const p = s.positions.find((x) => x.venueId === venueId);
  return p?.open && p.range ? (p as PoolPositionState) : undefined;
}

/**
 * A pool's state and a position in it as a read would give them at another price. The token priced through the
 * other moves with the price, as SaucerV2Pool.dollarPrices moves it, and the other keeps its price; the position
 * holds what its liquidity holds at that price, valued as readPositions values it, with its unclaimed fees as read.
 * A state with no pool figures is taken as it is.
 */
function atPrice(state: VenueState, position: PoolPositionState, adapter: SaucerV2Adapter, sqrtPriceX96: bigint): { state: VenueState; position: PoolPositionState } {
  const pool = state.pool;
  if (!pool) return { state, position };
  const { tokens, pricedInToken0 } = adapter.pool;
  // The price the pool quotes, token1 per token0, goes with the square of its root.
  const ratio = (Number(sqrtPriceX96) / Number(pool.sqrtPriceX96)) ** 2;
  const priceUsd = { ...state.priceUsd };
  const moving = pricedInToken0 ? tokens[1] : tokens[0];
  const was = priceUsd[moving.id];
  if (typeof was !== 'number' || !Number.isFinite(was)) throw new Error(`${state.venueId} gives no dollar price for ${moving.label}`);
  priceUsd[moving.id] = pricedInToken0 ? was / ratio : was * ratio;
  if (moving.isHbar) priceUsd[NATIVE] = priceUsd[moving.id]!;
  const { tickLower, tickUpper, liquidity } = position.range;
  const held = amountsForLiquidity(sqrtPriceX96, sqrtRatioAtTick(tickLower), sqrtRatioAtTick(tickUpper), liquidity, false);
  const amounts = [held.amount0, held.amount1];
  let valueUsd = 0;
  tokens.forEach((token, i) => {
    const unclaimed = position.unclaimed.find((u) => u.token === token.label)?.amount ?? 0n;
    valueUsd += (Number(amounts[i]! + unclaimed) / 10 ** token.decimals) * (priceUsd[token.id] ?? 0);
  });
  const tick = tickAtSqrtRatio(sqrtPriceX96);
  return {
    state: { ...state, priceUsd, pool: { ...pool, sqrtPriceX96, tick } },
    position: {
      ...position,
      holdings: tokens.map((token, i) => ({ token: token.label, amount: amounts[i]! })),
      valueUsd,
      range: { ...position.range, inRange: tickLower <= tick && tick < tickUpper },
    },
  };
}

/** What an addition to an open pool position names: the serial and the liquidity read, and the position's own range. */
function additionTo(p: PoolPositionState): { into: { tokenSerial: number; liquidity: bigint }; range: { tickLower: number; tickUpper: number } } {
  return { into: { tokenSerial: p.range.tokenSerial, liquidity: p.range.liquidity }, range: { tickLower: p.range.tickLower, tickUpper: p.range.tickUpper } };
}

/**
 * Why money may not be added to this open pool position on this read, or null. It needs a serial and liquidity
 * to add to, and the pool's price inside its range with the allowed price move to spare (insideWithMargin, the
 * one test of that): out of the range the range rule takes it out, and at an edge the money would land on one
 * side, or outside the range once the price slips.
 */
function addBlock(s: Pick<Situation, 'states'>, p: PoolPositionState): string | null {
  const { tokenSerial, liquidity, tickLower, tickUpper } = p.range;
  if (!Number.isSafeInteger(tokenSerial) || tokenSerial < 1 || !(liquidity > 0n)) return 'its pool position has no serial or no liquidity to add to';
  const pool = s.states.find((v) => v.venueId === p.venueId)?.pool;
  if (!pool) return "the pool's price was not read, so whether its position is in range is not known";
  if (insideWithMargin(pool.sqrtPriceX96, tickLower, tickUpper, LIMITS.slippageBps)) return null;
  if (!tickInRange(pool.tick, tickLower, tickUpper)) return 'its pool position is out of its range: the range rule takes it out, and money added there would earn nothing';
  return `the price is at the edge of its pool position's range, within the ${LIMITS.slippageBps / 100}% move allowed: money added there could land outside it`;
}

/** The pool quote a held token's plans need: the pool it is bought and sold through. A pool needs none. */
async function tradedThrough(adapter: AgentAdapter): Promise<{ tradedThrough?: PoolQuote }> {
  return adapter instanceof TokenHoldingAdapter ? { tradedThrough: await adapter.poolQuote() } : {};
}

/** The price and fee of every liquidity pool read this round, for the loss stop's sales. */
function poolQuotes(s: Situation): PoolQuote[] {
  const out: PoolQuote[] = [];
  s.adapters.forEach((a, i) => {
    const pool = s.states[i]?.pool;
    if (!(a instanceof SaucerV2Adapter) || !pool || a.ref.tokens.length !== 2) return;
    out.push({ venueId: a.ref.id, token0: a.ref.tokens[0]!, token1: a.ref.tokens[1]!, sqrtPriceX96: pool.sqrtPriceX96, feePips: pool.feePips });
  });
  return out;
}

/** The words of an answer, one per venue. */
function wordsOf(decision: BrainDecision): BrainDecision[] {
  return decision.perVenue ?? [decision];
}

/** When nothing at all changed, the model is still asked this often, in hours. */
export const QUIET_RECHECK_HOURS = 6;

/**
 * How many times the model is asked again about one venue, each the round after its LEAVE or PARTIAL there did
 * not go through. Without a cap an exit that keeps failing would call the model every round for hours. Past
 * it the usual rules for asking stand (an unusual signal, a change, the hourly check, six quiet hours). The
 * count starts again once an exit there goes through or its position is read closed.
 */
export const EXIT_REASKS_MAX = 6;

/**
 * What going into a venue with `usd` and out again costs: network and venue fees as measured on testnet
 * (set in dollars, see src/actions/fees.ts), and the pool's swap fee on what is swapped. A pool: a swap and
 * its allowance, an allowance for the position, the position, the venue's charge for it, and leaving. A held
 * token: a buy and a sale with its allowance.
 */
function moveCostUsd(s: Situation, venueId: string, kind: string, usd: number, feePips?: number): number {
  const adapter = s.adapters.find((a) => a.ref.id === venueId);
  const feesUsd = roundTripUsd(kind === 'token-holding' ? 'token' : 'pool', adapter instanceof TokenHoldingAdapter ? adapter.money.isHbar : false);
  // A pool entry swaps about half, at the pool's own fee; a held token is swapped whole, in and out, through
  // a pool whose fee is not read here, so at the common 0.3%.
  const swapped = kind === 'token-holding' ? 2 * usd : usd / 2;
  const fee = typeof feePips === 'number' && feePips > 0 ? feePips / 1_000_000 : 0.003;
  return feesUsd + swapped * fee;
}

/**
 * What the steps of a move that goes through are charged, the venue's charge included, in dollars. They are
 * counted as moveCostUsd counts a whole move (roundTripUsd): the messages on the log are left out, and so is
 * every step sent only when one before it fails or leaves part of an allowance unused (the take-backs).
 */
function chargedUsd(steps: FeeStep[]): number {
  return steps.filter((st) => !st.onLog && !st.onlyIfFails).reduce((sum, st) => sum + st.chargeUsd + (st.venueUsd ?? 0), 0);
}

/**
 * A venue state as the model is shown it: without the decimals of its tokens. Those are for code to value
 * amounts with; the model names no amount, and what it is shown, and a trial's fingerprint of it, stay as
 * they were.
 */
function shownToModel(state: VenueStateWithDecimals): VenueState {
  const { decimals: _decimals, ...shown } = state;
  return shown;
}

/** The dollars that sit idle and free to place: the account's USDC and the book's own HBAR. */
function idleUsdOf(s: Situation): number {
  return Number(s.idleUsdc) / 1e6 + (Number(s.bookHbar) / TINYBAR) * s.hbarUsd;
}

const roomOf = (placements: PlacementView[], venueId: string): number => placements.find((p) => p.venueId === venueId)?.roomUsd ?? 0;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 10_000) / 10_000;
/** Dollars to the cent, rounded down, for a figure said to be under a bound: it never reads as the bound itself. */
const centsDown = (n: number): string => (Math.floor(Math.max(0, n) * 100) / 100).toFixed(2);

function withDrill(msg: LogMessage): LogMessage {
  switch (msg.type) {
    case 'call':
      return { ...msg, call: { ...msg.call, drill: true } };
    case 'receipt':
    case 'question':
    case 'answer':
    case 'proposal':
    case 'profile':
    case 'books':
    case 'incident':
    case 'heir-candidate':
      return { ...msg, drill: true };
    default:
      return msg;
  }
}

/** One line for the operator's log: what a message says, in short. */
export function describe(msg: LogMessage): string {
  const drill = ('drill' in msg && msg.drill) || (msg.type === 'call' && msg.call.drill) ? ' [DRILL]' : '';
  switch (msg.type) {
    case 'call': {
      const c = msg.call;
      const by = c.decidedBy.by === 'rule' ? `rule: ${c.decidedBy.rule}` : `model ${c.decidedBy.model}`;
      const looked = (c.lookups?.length ? ` [looked up: ${c.lookups.map(lookupWords).join('; ')}]` : '') + (c.lookupsDropped?.length ? ` [looked up, in a try that was dropped: ${c.lookupsDropped.map(lookupWords).join('; ')}]` : '');
      return `call #${c.seq}${drill} ${c.word}${c.fractionBps ? ` ${c.fractionBps} bps` : ''} ${c.venueId} (${c.kind}; ${by}): ${c.reason}${looked}`;
    }
    case 'receipt':
      return `receipt${drill} for call #${msg.callSeq}: ${msg.action} in ${msg.venueId}, ${msg.txId}`;
    case 'profile':
      return `profile${drill} ${msg.venueId}: grade ${msg.grade}`;
    case 'question':
      return `question${drill} ${msg.question.id}: ${msg.question.text} (closes ${msg.question.closesAt}; leave if YES >= ${msg.question.rule.leaveIfYesPctAtLeast}%; reward $${msg.question.rewardUsd})`;
    case 'answer':
      return `answer${drill} to ${msg.questionId}: ${msg.answer}`;
    case 'proposal':
      return `proposal${drill} ${msg.proposal.id} (${msg.proposal.kind})${msg.proposal.promise ? `, promise: ${msg.proposal.promise}` : ''}`;
    case 'leash':
      return `leash version ${msg.leash.version}${msg.leash.exitOnly ? ' (exit-only)' : ''}: total $${msg.leash.maxTotalUsd}`;
    case 'books':
      return `books${drill}: revenue $${msg.totals.revenueUsd.toFixed(4)}, cost $${msg.totals.costUsd.toFixed(4)}, book $${msg.capital.nowUsd.toFixed(2)} (ghost $${msg.capital.ghostUsd.toFixed(2)}, hold $${msg.capital.holdUsd.toFixed(2)})`;
    case 'incident':
      return `incident${drill}: ${msg.what}`;
    default:
      return msg.type;
  }
}

/** How long after a send its transaction may still reach consensus: the longest valid window, three minutes, and a minute for the mirror node. */
const TX_SETTLE_MS = 4 * 60_000;

/**
 * True when the error says for certain what the send did: refused by code before sending, refused by the
 * network at precheck (it never ran), or failed on the chain. A send with no answer stays unknown.
 */
export function outcomeKnown(err: unknown): boolean {
  if (err instanceof ActionRefused || err instanceof PlanRefused || err instanceof VenueRefused) return true;
  if (!(err instanceof TxFailed)) return false;
  if (err.refusedAtPrecheck) return true;
  return err.txId !== null && err.reason !== 'no receipt';
}
