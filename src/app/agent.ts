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
import { join } from 'node:path';
import { LIMITS, NETWORKS, type Feature } from '../config.js';
import { ActionModule, ActionRefused } from '../actions/action-module.js';
import { FileDoneLedger } from '../actions/done-ledger.js';
import { PlanRefused, planEnter, planEntry, planExit, planFullExit, planStopSales, usdcAmount } from '../actions/plan.js';
import { allocate, type Allocation } from '../allocator/allocate.js';
import { brainFromVersion, type BrainDecision, type BrainTrace } from '../brain/claude-brain.js';
import { loadActiveJudgement } from '../heir/active.js';
import { makeGuard } from '../leash/guard.js';
import { ranStepsOf, readNetworkHbarUsd, unfinishedActionLines } from '../log/book-lines.js';
import { isLogSlow, type LateOutcome } from '../log/errors.js';
import type { GovernanceState } from '../log/governance.js';
import { readGovernance } from '../log/standing.js';
import { collectFacts, watchTargetFor } from '../profile/collect.js';
import { scoreVenue } from '../profile/score.js';
import { forMoney, steadyFromLetter, steadyGrade, type SteadyGrade } from '../profile/steady.js';
import { floorRule, logSlowRule, plainRules } from '../rules/plain.js';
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
import type { SaucerV2Adapter } from '../venues/saucer-v2-adapter.js';
import { TxFailed } from '../venues/ports.js';
import { allWatchers, nextWindow, runWatchers, SeenSignals, type WatchTarget } from '../watch/index.js';
import { isDollarToken } from '../watch/registry.js';
import { drillProfile, loadDrill, type Drill } from './drill.js';
import { HeirFlow } from './heir-flow.js';
import { emptyState, readState, readSteadyFile, writeState, writeSteadyFile, type LocalState } from './local.js';
import { MarketFlow } from './market-flow.js';
import type { Parts } from './parts.js';
import { LogRecord } from './record.js';
import { Upkeep } from './upkeep.js';
import { hbarUsd, idleDollarsUsd, priceOf, Venues } from './venues.js';

const NATIVE = 'HBAR';
const FULL = 10_000;
const TINYBAR = 100_000_000;

/** What one round saw, said and did. A dry run fills `wouldDo` instead of `moved`. */
export interface RoundReport {
  at: string;
  drill: boolean;
  leash: { version: number; exitOnly: boolean; via: string } | null;
  profiles: RiskProfile[];
  entryChecks: { venueId: string; targetUsd: number; ok: boolean; why: string }[];
  allocation: Allocation | null;
  capitalUsd: number;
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
  adapters: SaucerV2Adapter[];
  states: VenueState[];
  positions: PositionState[];
  wallet: TokenAmount[];
  hbarUsd: number; // for sizing and scoring: a pool's price where one pairs HBAR
  /** The network's own exchange rate, the one HBAR price of the books. Undefined when the mirror node gave none. */
  networkHbarUsd: number | undefined;
  profiles: RiskProfile[];
  signals: Signal[]; // new this round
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
  private readonly guard = makeGuard();
  private readonly stateFile: string;
  private readonly steadyFile: string;
  private readonly seen = new SeenSignals();
  private readonly supply = new Map<string, bigint>();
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
    else if (this.report) writeSteadyFile(this.steadyFile, this.state.steadyGrades ?? {});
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
    this.started = true;
  }

  // ---------- one round ----------

  async round(): Promise<RoundReport> {
    await this.start();
    const at = this.parts.now().toISOString();
    this.report = { at, drill: false, leash: null, profiles: [], entryChecks: [], allocation: null, capitalUsd: 0, signals: [], said: [], moved: [], wouldDo: [], modelCalls: 0, notes: [] };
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

    await this.publishGrades(s);
    await this.upkeep.keepScore(s);

    if (!s.leash) {
      this.note('no leash is in force: watching and publishing only, nothing moves');
    } else {
      // A cut made this round counts in this round: it is applied before anything is planned or checked.
      await this.upkeep.snapBacks(s);
      this.report.leash = { version: s.leash.version, exitOnly: s.leash.exitOnly, via: s.leashVia };
      this.report.allocation = allocate({ leash: s.leash, profiles: s.profiles, positions: s.positions, capitalUsd: s.capitalUsd });
      this.report.entryChecks = this.entryChecks(s, this.report.allocation);
      const ruled = await this.rulesFirst(s);
      const closed = ruled ? false : await this.market.closeDue(s);
      if (!ruled && !closed) {
        await this.judge(s, this.report.allocation);
        await this.placeByGrade(s, this.report.allocation);
      }
      await this.market.settle(s);
      if (this.has('leash-requests')) await this.upkeep.leashRequests(s, this.report.allocation);
    }
    if (this.has('heir')) await this.heir.tick(s);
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
    if (ids.size === 0) ids.add(`hedera:saucerswap-v2:${NETWORKS[parts.network].saucer.pool}`);
    const read = await this.venues.read([...ids], parts.agentAccount, at);
    for (const u of read.unreadable) this.note(`venue ${u.venueId} could not be read: ${u.why}`);
    const incomplete = parts.agentAccount ? read.unreadable.filter((u) => !u.unsupported).map((u) => u.venueId) : [];
    if (incomplete.length > 0) this.note(`the book is not whole this round (${incomplete.join(', ')} unread): the loss stop is not measured and nothing is entered`);
    for (const p of read.positions) {
      const known = this.state.heldVenues.includes(p.venueId);
      if (p.open && !known) this.state.heldVenues.push(p.venueId);
      if (!p.open && known) this.state.heldVenues = this.state.heldVenues.filter((id) => id !== p.venueId);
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
        { token: NATIVE, amount: parts.tune.feeReserveTinybar * 2n },
        { token: usdc, amount: usdcAmount(parts.network, parts.tune.assumeCapitalUsd).amount },
      ];
      this.note(`no agent account is set: assuming it holds $${parts.tune.assumeCapitalUsd} of USDC and no position`);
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
        if (drilled) acted = drillProfile(acted, drilled);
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
        supplyMemory: { get: (id) => this.supply.get(id), set: (id, v) => void this.supply.set(id, v) },
      });
      const window = nextWindow(this.state.watchedUntil, Date.parse(at));
      const run = await runWatchers(watchers, window, this.seen);
      this.state.watchedUntil = window.until;
      for (const f of run.failed) this.note(`watcher ${f.watcher} could not read: ${f.error}`);
      signals.push(...run.signals);
    }
    if (this.drill) signals.push(...this.seen.fresh(this.drill.signals));
    for (const sig of signals) this.state.seenSignals.push(sig.id);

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
      capitalUsd,
      idleUsdc,
      bookHbar,
      thresholds: judgement.thresholds,
      incomplete,
    };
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

    // The owner's order: exit-only by the owner's own message means everything comes out.
    if (leash.exitOnly && s.leashVia === 'exit-only') {
      for (const p of open) {
        decisions.push({
          venueId: p.venueId,
          word: 'LEAVE',
          reason: "Plain rule (owner's order): the owner ordered exit-only on the public log. Leaving this venue and staying out until the owner re-arms.",
          kind: 'owner',
          evidence: s.gov?.leash ? [{ what: "The owner's order on the public log", url: s.gov.leash.logRef.url }] : [],
          decidedBy: { by: 'rule', rule: 'owner-order' },
        });
      }
    }

    if (decisions.length === 0 && open.length > 0) {
      const armed = this.upkeep.armed(s);
      const quotes = s.adapters.map((a, i) => ({ venueId: a.ref.id, token0: a.ref.tokens[0]!, token1: a.ref.tokens[1]!, sqrtPriceX96: s.states[i]!.pool!.sqrtPriceX96, feePips: s.states[i]!.pool!.feePips }));
      const dollarTokens = [...new Set(s.refs.flatMap((r) => r.tokens))].filter((t) => t !== usdc && isDollarToken(parts.network, t));
      const fired = plainRules({
        // A book with a venue missing from it looks like a loss. The stop is measured on a whole book only.
        leash: s.incomplete.length > 0 ? { ...leash, lossStopPct: null } : leash,
        startUsd: armed.startUsd,
        bookUsd: s.capitalUsd,
        positions: s.positions,
        venues: s.states,
        network: parts.network,
        dollarTokens,
        pools: quotes,
        idle: s.bookHbar > 0n ? [{ token: NATIVE, amount: s.bookHbar }] : [],
        evidence: open.map((p) => this.venueLink(s, p.venueId)),
        rangeEvidence: Object.fromEntries(open.map((p) => [p.venueId, [this.venueLink(s, p.venueId)]])),
      });
      stopFired = fired.stopFired;
      decisions.push(...fired.decisions.filter((d) => open.some((p) => p.venueId === d.venueId)));
    }

    if (decisions.length === 0) {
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

    if (decisions.length === 0) return false;
    for (const decision of decisions) await this.sayAndAct(s, decision);
    if (stopFired) await this.upkeep.afterStop(s);
    return true;
  }

  venueLink(s: Situation, venueId: string): Evidence {
    const ref = s.refs.find((r) => r.id === venueId);
    return { what: `${ref?.name ?? venueId} on HashScan`, url: `${NETWORKS[this.parts.network].hashscan}/contract/${ref?.contract ?? ''}` };
  }

  // ---------- (f) the model, only when something changed ----------

  private situationPrint(s: Situation, allocation: Allocation): string {
    const lines = allocation.targets.map((t) => {
      const gap = t.changeUsd;
      const line = Math.abs(gap) < this.parts.tune.minMoveUsd ? 'in line' : gap > 0 ? 'under' : 'over';
      return `${t.venueId}:${t.grade}:${line}:${s.positions.find((p) => p.venueId === t.venueId)?.open ? 'open' : 'closed'}`;
    });
    return [`leash ${s.leash!.version} ${s.leash!.exitOnly ? 'exit-only' : 'armed'}`, ...lines.sort(), ...this.market.openForBrain().map((q) => `question ${q.id}`)].join('|');
  }

  private async judge(s: Situation, allocation: Allocation): Promise<void> {
    const { parts } = this;
    const leash = s.leash!;
    const print = this.situationPrint(s, allocation);
    const unusual = s.signals.filter((sig) => sig.severity !== 'routine');
    const lastAsked = this.state.lastModelAt ? Date.parse(this.state.lastModelAt) : 0;
    const hourDue = Date.parse(s.at) - lastAsked >= parts.tune.hourlyMs;
    if (this.state.ownMove && unusual.length === 0 && !hourDue && this.state.lastModelPrint !== undefined) {
      // The only thing that changed since the model was asked is the agent's own move: that is no news.
      this.state.lastModelPrint = print;
    }
    this.state.ownMove = false;
    const why = unusual.length > 0 ? `${unusual.length} new signal(s)` : print !== this.state.lastModelPrint ? 'the situation changed' : hourDue ? 'the hourly check is due' : null;
    if (why === null) {
      this.note('a quiet round: nothing changed, the model is not asked');
      return;
    }
    const venuesInPlay = new Set([...leash.allowedVenues, ...s.positions.filter((p) => p.open).map((p) => p.venueId)]);
    if (venuesInPlay.size === 0) return;

    const input: DecisionInput = {
      now: s.at,
      policy: parts.policy.text,
      leash,
      profiles: s.profiles,
      positions: s.positions,
      venues: s.states,
      signals: s.signals,
      lastCalls: this.record.lastCalls(12),
      openQuestions: this.market.openForBrain(),
    };
    const judgement = loadActiveJudgement(parts.brainsDir);
    const traces: BrainTrace[] = [];
    const brain = brainFromVersion(judgement.version, {
      ...parts.brain,
      feesPerHourUsd: (venueId) => this.upkeep.feesPerHourUsd(s, venueId),
      onTrace: (t) => traces.push(t),
    });
    this.note(`asking the model (${why})`);
    let mode: 'screen' | 'review' = 'screen';
    let decision: BrainDecision = await brain.screen(input);
    if (decision.needsDeepReview) {
      mode = 'review';
      decision = await brain.review(input);
    }
    // Every start of the model's CLI counts, a second try inside one check included; a check that never
    // reached the model counts nothing.
    this.report.modelCalls += traces.reduce((n, t) => n + t.attempts, 0);
    for (const t of traces) await this.upkeep.bookModelCall(s, t);
    this.state.lastModelAt = s.at;
    this.state.lastModelPrint = print;
    if (this.has('heir')) await this.heir.saw(input, decision, mode);

    if (decision.venueId === 'none' || !venuesInPlay.has(decision.venueId)) {
      this.note(`the model gave no usable answer: ${decision.reason}`);
      return;
    }
    if (decision.ask) {
      await this.market.ask(s, decision);
      return;
    }
    if (decision.word === 'RE-ENTER') {
      // The policy's wait: no going back in sooner than the live version's thresholds say after a security exit.
      const left = [...this.record.calls].reverse().find((c) => c.call.venueId === decision.venueId && c.call.kind === 'security' && (c.call.word === 'LEAVE' || c.call.word === 'PARTIAL'));
      const waitMs = judgement.thresholds.reenterAfterHours * 3_600_000;
      if (left && Date.parse(s.at) - Date.parse(left.ref.consensusAt) < waitMs) {
        this.note(`the model said RE-ENTER for ${decision.venueId}, but call #${left.call.seq} took money out on a security reason less than ${judgement.thresholds.reenterAfterHours} hours ago; nothing moves`);
        return;
      }
      const target = allocation.targets.find((t) => t.venueId === decision.venueId);
      if (!target || target.changeUsd < parts.tune.minMoveUsd) {
        this.note(`the model said RE-ENTER for ${decision.venueId}, but the allocator has no room there (${target?.why ?? 'no target'}); nothing moves`);
        return;
      }
    }
    await this.sayAndAct(s, decision);
  }

  // ---------- (i) where the money goes ----------

  /**
   * The owner's policy: money goes among the venues the leash allows, by grade. When nothing was said this
   * round that takes money out, and no alarm stands on a venue, the gap to the allocator's target is entered.
   * It is a rule and is labelled as one. A venue the agent left on an alarm is different: going back there
   * is a judgement, and waits for the model's own RE-ENTER.
   */
  private async placeByGrade(s: Situation, allocation: Allocation): Promise<void> {
    const leash = s.leash!;
    if (leash.exitOnly || this.stopping) return;
    const saidThisRound = this.report.said.flatMap((m) => (m.type === 'call' ? [m.call] : []));
    if (saidThisRound.some((c) => c.word !== 'STAY')) return;
    const targets = [...allocation.targets].sort((x, y) => y.changeUsd - x.changeUsd);
    for (const target of targets) {
      if (target.changeUsd < this.parts.tune.minMoveUsd) continue;
      const venueId = target.venueId;
      if (this.market.holds(venueId)) continue;
      if (s.signals.some((sig) => sig.severity === 'alarm' && (sig.venueId === undefined || sig.venueId === venueId))) continue;
      const last = [...this.record.calls].reverse().find((c) => c.call.venueId === venueId && c.call.word !== 'STAY');
      if (last && last.call.word !== 'RE-ENTER') {
        this.note(`${venueId}: the allocator has room for $${target.changeUsd.toFixed(2)}, but the agent left it under call #${last.call.seq}; going back waits for the model's RE-ENTER`);
        continue;
      }
      const check = this.report.entryChecks.find((c) => c.venueId === venueId);
      if (check && !check.ok) continue;
      if (this.entryGive(s, venueId).length === 0) continue;
      const profile = s.profiles.find((p) => p.venue.id === venueId);
      const evidence: Evidence[] = [this.venueLink(s, venueId)];
      await this.sayAndAct(s, {
        venueId,
        word: 'RE-ENTER',
        reason:
          `Plain rule (allocation): ${profile?.venue.name ?? venueId} is graded ${target.grade ?? '-'} and the leash allows it. ` +
          `The agent holds $${target.currentUsd.toFixed(2)} there and the target is $${target.targetUsd.toFixed(2)} (${target.why}). ` +
          'No alarm is on record for it, so the gap is placed.',
        kind: 'allocation',
        evidence,
        decidedBy: { by: 'rule', rule: 'allocation' },
      });
      return; // one entry a round: the next round reads the chain again before placing more
    }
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
    } else {
      // Not known yet: the report and the receipts follow at the start of the next round, once the topic was read.
      this.pendingReport = { missed, receipts };
    }
    return receipts;
  }

  private pendingReport: { missed: { decision: Decision; seq: number; deadlineMs: number; at: string }; receipts: ActionReceipt[] } | null = null;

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
        return position.open ? [planExit({ venue: adapter.ref, position, fractionBps: call.fractionBps ?? 0, state })] : [];
      case 'LEAVE':
        return position.open ? [planFullExit({ venue: adapter.ref, position, state })] : [];
      case 'RE-ENTER': {
        const give = this.entryGive(s, call.venueId);
        if (give.length === 0) return [];
        return planEntry({ venue: adapter.ref, state, wallet: s.wallet, give, feeReserveTinybar: this.parts.tune.feeReserveTinybar }).actions;
      }
    }
  }

  /** What an entry into a venue places: the allocator's gap, paid from idle USDC first and then from the book's own HBAR. */
  private entryGive(s: Situation, venueId: string): TokenAmount[] {
    const target = this.report.allocation?.targets.find((t) => t.venueId === venueId);
    const ref = s.refs.find((r) => r.id === venueId);
    if (!target || !ref || !(target.changeUsd > 0)) return [];
    const { usdc, whbar } = NETWORKS[this.parts.network].tokens;
    const give: TokenAmount[] = [];
    const gap = target.changeUsd;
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
    const run = async (action: Action): Promise<ActionReceipt | null> => {
      if (this.stopping) {
        this.note(`stopping: the ${action.kind} under call #${call.seq} is not sent`);
        return null;
      }
      try {
        const sending = module.execute(published, action, this.guard, ctx);
        this.inFlight = sending.catch(() => undefined);
        const receipt = await sending;
        receipts.push(receipt);
        await this.afterMove(s, receipt, true, call);
        return receipt;
      } catch (err) {
        await this.failed(s, call, action, err);
        return null;
      }
    };

    try {
      if (call.word === 'RE-ENTER') {
        await this.enter(s, published, run);
      } else {
        for (const action of await this.plan(s, call)) await run(action);
        const lossStop = call.decidedBy.by === 'rule' && call.decidedBy.rule === 'loss-stop';
        if (lossStop && call.word === 'LEAVE') await this.sellAfterStop(s, published, receipts, run);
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
      for (const action of await this.plan(s, call)) {
        if (action.kind !== 'exit') continue;
        const sending = module.executeLateExit(call, { topicId: this.parts.log!.topics.calls }, action, this.guard, this.guardCtx(s));
        this.inFlight = sending.catch(() => undefined);
        const receipt = await sending;
        receipts.push(receipt);
        await this.afterMove(s, receipt, false, call);
      }
    } catch (err) {
      await this.failed(s, call, { kind: 'exit', venueId: call.venueId, fractionBps: call.fractionBps ?? FULL, min: [] }, err);
    }
    return receipts;
  }

  /** RE-ENTER: the swap that balances the two tokens, if one is needed, then the enter planned again from what came back. */
  private async enter(s: Situation, published: PublishedCall, run: (a: Action) => Promise<ActionReceipt | null>): Promise<void> {
    const { call } = published;
    const adapter = s.adapters.find((a) => a.ref.id === call.venueId)!;
    const state = s.states.find((v) => v.venueId === call.venueId)!;
    const give = this.entryGive(s, call.venueId);
    if (give.length === 0) {
      this.note(`call #${call.seq}: there is nothing to place in ${call.venueId}`);
      return;
    }
    const feeReserveTinybar = this.parts.tune.feeReserveTinybar;
    const plan = planEntry({ venue: adapter.ref, state, wallet: s.wallet, give, feeReserveTinybar });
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
    if (!plan.swap) {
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
    const second = planEnter({ venue: adapter.ref, state: freshState, wallet, give: both, feeReserveTinybar, ...(plan.range ? { range: plan.range } : {}) });
    // The swap took a transaction's time. What it bought waits in the agent's own account if the leash changed meanwhile.
    if (!(await this.leashStillStands(s, `the enter under call #${call.seq} is not sent`))) return;
    await run(second.enter);
  }

  /** The loss stop's sale: the moving side the exits paid out, for USDC, in slices, each planned from fresh reads. */
  private async sellAfterStop(s: Situation, published: PublishedCall, exits: ActionReceipt[], run: (a: Action) => Promise<ActionReceipt | null>): Promise<void> {
    const { usdc } = NETWORKS[this.parts.network].tokens;
    const dollars = new Set([usdc, ...s.refs.flatMap((r) => r.tokens).filter((t) => isDollarToken(this.parts.network, t))]);
    let sell = exits.flatMap((r) => r.received).filter((t) => !dollars.has(t.token) && t.amount > 0n);
    if (sell.length === 0) return;
    for (let slices = LIMITS.stopSaleSlices; slices > 0 && sell.length > 0; slices--) {
      const wallet = await this.venues.wallet(this.parts.agentAccount!, s.refs);
      const pools = await Promise.all(s.adapters.map((a) => a.poolQuote()));
      const planned = planStopSales({ network: this.parts.network, wallet, sell, pools, feeReserveTinybar: this.parts.tune.feeReserveTinybar, slices });
      for (const n of planned.notes) this.note(n);
      // Each sale goes out under the call of the venue whose pool it uses.
      const next = planned.actions.find((a) => a.venueId === published.call.venueId);
      if (!next) {
        if (planned.unsold.length > 0) this.note(`the loss stop could not sell ${planned.unsold.map((u) => `${u.amount} of ${u.token}`).join(', ')} through ${published.call.venueId}`);
        return;
      }
      const receipt = await run(next);
      if (!receipt) return;
      sell = sell.map((t) => (t.token === next.give.token ? { token: t.token, amount: t.amount - next.give.amount } : t)).filter((t) => t.amount > 0n);
    }
  }

  private async afterMove(s: Situation, receipt: ActionReceipt, publishNow = true, under?: Call): Promise<void> {
    this.report.moved.push(receipt);
    this.state.ownMove = true;
    // HBAR that came out of a position belongs to the book; HBAR that went into one leaves it.
    const venueFee = (receipt as { venueFee?: TokenAmount }).venueFee;
    const inHbar = receipt.received.filter((t) => t.token === NATIVE).reduce((sum, t) => sum + t.amount, 0n);
    const outHbar = receipt.spent.filter((t) => t.token === NATIVE).reduce((sum, t) => sum + t.amount, 0n) - (venueFee?.token === NATIVE ? venueFee.amount : 0n);
    if (receipt.action !== 'collect') {
      const next = BigInt(this.state.bookHbarTinybar) + inHbar - (outHbar > 0n ? outHbar : 0n);
      this.state.bookHbarTinybar = (next > 0n ? next : 0n).toString();
    }
    if (receipt.action === 'exit') {
      // The call is handed in: one that went ahead of a slow log is not in the record yet, and a part
      // taken out must not be scored as the whole.
      const call = under ?? this.record.calls.find((c) => c.call.seq === receipt.callSeq)?.call;
      this.upkeep.rememberExit(s, receipt, call?.word === 'PARTIAL' ? (call.fractionBps ?? FULL) : FULL);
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
      return `call #${c.seq}${drill} ${c.word}${c.fractionBps ? ` ${c.fractionBps} bps` : ''} ${c.venueId} (${c.kind}; ${by}): ${c.reason}`;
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
