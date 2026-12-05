// The heir: a new version of the judgement runs as a ghost beside the live one, sees every live
// decision, and takes over only after its comparison was posted and the challenge period passed.
// The agent tells the cycle about each live decision and moves it on once a round.
//
// The agent also drafts its own heir. At the hourly pass, once a day at most, when enough of the live
// version's calls are scored and some were wrong, it asks the writer for a candidate from that record, keeps
// it, and says so on the public log; the next step then starts its ghost run. The owner's public order
// `draft-heir` asks for a draft at once, without the day's wait or the count, and its note is the owner's
// direction for that draft: the writer is shown it and must try it, also when every scored call was right.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ClaudeBrain, brainFromVersion, ghostBrainFromVersion } from '../brain/claude-brain.js';
import { DEFAULT_SETTINGS } from '../brain/settings.js';
import { LIMITS, NETWORKS } from '../config.js';
import { type AskClaude, type ClaudeAnswer, askClaude } from '../heir/claude.js';
import type { CaseOutcome } from '../heir/compare.js';
import { HeirCycle } from '../heir/cycle.js';
import { type BuiltRecord, buildTrackRecord, recordCounts, takenOut } from '../heir/record.js';
import { BrainStore, type StoredVersion } from '../heir/store.js';
import { type BrainVersion, changedParts } from '../heir/version.js';
import { type OwnerDirection, clip, directionQuote, writeCandidate } from '../heir/writer.js';
import { grantIsEmpty, lookupWords } from '../brain/lookups.js';
import { ROLE_WORDS, lookupGrant, owedTools, toolsInForce, toolWords, trialTools } from '../leash/tools.js';
import { LOOKUPS_MAX } from '../log/schema.js';
import { proposalStanding } from '../log/governance.js';
import { bookFromPositions, bookValueUsd, ghostLine, type SeriesPoint, type TokenTable } from '../score/index.js';
import type { Decision, DecisionInput, CandidateRecord, LeashTools, PositionState, ProposalState } from '../types.js';
import type { Agent, Situation } from './agent.js';
import type { Parts } from './parts.js';

export class HeirFlow {
  private cycle: HeirCycle | null = null;
  private latest: Situation | null = null;

  constructor(private readonly agent: Agent) {}

  /** The cycle is made on first use, so an agent with the heir switched off never touches the store. */
  private cycleNow(): HeirCycle | null {
    const { parts } = this.agent;
    if (parts.dryRun || !parts.log || !parts.roles) return null;
    if (this.cycle) return this.cycle;
    const log = {
      // Ghost calls and the comparison go out through the agent's own publish, so a drill round labels them too.
      publish: (msg: Parameters<Agent['publish']>[0]) => this.agent.publish(msg),
      read: parts.log.read.bind(parts.log),
    };
    const store = new BrainStore(parts.brainsDir);
    this.cycle = new HeirCycle({
      store,
      log,
      brainFor: (version) => this.trialBrain(store, version),
      toolsOwed: (hash) => owedTools(this.wishOf(store, hash), this.latest?.leash),
      outcomes: async (trialCase) => this.outcome(trialCase.input),
      stateOf: async (proposalId): Promise<ProposalState> => {
        const standing = this.latest?.gov ? proposalStanding(this.latest.gov, proposalId) : undefined;
        return standing?.state ?? 'waiting';
      },
      stateFile: join(parts.dataDir, 'heir', 'cycle.json'),
      ownerAccount: parts.roles.owner,
      ...(parts.tune.ghostSettleMs !== undefined ? { settleMs: parts.tune.ghostSettleMs } : {}),
      now: parts.now,
    });
    if (this.cycle.droppedOnStart) this.agent.note(`heir: ${this.cycle.droppedOnStart}`);
    return this.cycle;
  }

  /**
   * The Brain a version answers with inside a trial. A candidate's ghost run may use the tools it asks for
   * for the deep review. The version in the seat gets none of its own, in a trial's replays too. Nothing
   * built here ever answers for the live agent: that brain is built in the round, from the leash alone.
   */
  trialBrain(store: BrainStore, version: BrainVersion): ClaudeBrain {
    const { parts } = this.agent;
    if (version.hash === store.activeHash()) return brainFromVersion(version, parts.brain);
    return ghostBrainFromVersion(version, parts.brain, trialTools(this.wishOf(store, version.hash)));
  }

  /** The tools a stored version asks for, or nothing when it asks for none or cannot be read. */
  private wishOf(store: BrainStore, hash: string): LeashTools | undefined {
    try {
      return store.get(hash).meta.tools;
    } catch {
      return undefined;
    }
  }

  /**
   * The tools the version in the seat asks for and the leash does not give: owed. Its ghost run used the deep
   * review's; the writer's were only asked for. The live brain reads its tools from the leash alone, so none of
   * these is used before a leash in force lists it.
   */
  toolsOwed(s: Pick<Situation, 'leash'>): LeashTools | undefined {
    const store = new BrainStore(this.agent.parts.brainsDir);
    const live = store.activeHash();
    return live === null ? undefined : owedTools(this.wishOf(store, live), s.leash);
  }

  private async outcome(input: DecisionInput): Promise<CaseOutcome[] | null> {
    return this.latest ? outcomesSince(input, this.latest, this.valuer(this.latest)) : null;
  }

  /**
   * Values one position the agent held at a case along the price series it keeps: the position left alone
   * against the same position taken out at the case (a pool's tokens held as they came out, a held token sold
   * for dollars). It reads the case's own quantities, so what the live version did since does not count as a
   * change in value. Null when the series cannot say.
   */
  private valuer(s: Situation): PositionValuer {
    const { agent } = this;
    const { usdc, whbar } = NETWORKS[agent.parts.network].tokens;
    return valueAlongSeries({
      series: agent.upkeep.seriesSoFar(),
      tokens: agent.upkeep.tokenTable(s),
      pairs: Object.fromEntries(s.refs.filter((r) => r.tokens.length === 2).map((r) => [r.id, { token0: r.tokens[0]!, token1: r.tokens[1]! }])),
      wrappedHbar: whbar,
      dollarToken: usdc,
    });
  }

  async saw(input: DecisionInput, decision: Decision, mode: 'screen' | 'review'): Promise<void> {
    const cycle = this.cycleNow();
    if (!cycle || cycle.where !== 'ghost') return;
    try {
      const trial = await cycle.saw(input, decision, mode);
      if (trial) {
        this.agent.report.modelCalls += 1;
        this.agent.note('heir: the candidate was shown the same records as the live version');
      }
    } catch (err) {
      this.agent.note(`heir: the candidate could not be shown this decision: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async tick(s: Situation): Promise<void> {
    this.latest = s;
    const cycle = this.cycleNow();
    if (!cycle || cycle.where === 'idle') return;
    try {
      const result = await cycle.tick();
      if (result.did === 'waiting' && result.phase === 'ghost') return;
      this.agent.note(`heir: ${result.did}${'comparison' in result ? ` (live ${result.comparison.scoreFrom.toFixed(2)}, candidate ${result.comparison.scoreTo.toFixed(2)}, ${result.comparison.scored.length} case(s) scored)` : ''}${'result' in result && !result.result.switched ? `: ${result.result.why}` : ''}`);
      const beyond = 'comparison' in result ? result.comparison.handover.toolsOwed : undefined;
      if (beyond) this.agent.note(`heir: the candidate ${owedWords(beyond)}. The leash does not give that; the comparison says so`);
      if ('result' in result && result.result.switched) {
        const owed = this.toolsOwed(s);
        if (owed) this.agent.note(`heir: the version now in the seat ${owedWords(owed)}. The leash does not give that: the grant is owed (the handover on the log says so), it is asked for with the next tier, and it is not used before a leash in force lists it`);
      }
    } catch (err) {
      this.agent.note(`heir: the cycle could not move on: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * The hourly step before `startNext`: drafts a candidate when one is due, or when the owner ordered one.
   * Nothing here moves money; the draft is only kept and announced. A dry run drafts nothing.
   */
  async draftNext(s: Situation): Promise<void> {
    this.latest = s;
    const cycle = this.cycleNow();
    if (!cycle) return;
    try {
      await this.draftWith(s, cycle);
    } catch (err) {
      this.agent.note(`heir: no draft this pass: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async draftWith(s: Situation, cycle: HeirCycle): Promise<void> {
    const { parts, state } = this.agent;
    const d = (state.ownDrafts ??= { since: s.at });

    // The owner's orders since the agent began keeping drafts, not yet applied. Several count as one: the latest
    // is the one answered and its note the direction; the earlier are folded into it. They are marked applied on
    // disk before anything else is done, so each causes at most one draft, across a restart; an order that
    // cannot be acted on now is answered with the reason and not kept for later: its direction is lost with it,
    // and the note says so, so the owner knows to send it again.
    const orders = (s.gov?.ownerNotes ?? []).filter(
      (n) => n.what === 'draft-heir' && n.ref.sequenceNumber > (d.ordersThrough ?? 0) && Date.parse(n.ref.consensusAt) >= Date.parse(d.since),
    );
    const order = orders.at(-1);
    if (order) {
      d.ordersThrough = Math.max(...orders.map((o) => o.ref.sequenceNumber));
      this.agent.save();
    }
    const refuse = (why: string): void => {
      if (!order) return;
      const directed = order.note.trim().length > 0;
      this.agent.note(
        `heir: the owner's order to draft (message #${order.ref.sequenceNumber}` +
          (orders.length > 1 ? `, the latest of ${orders.length} pending` : '') +
          `) is refused: ${why}.` +
          (directed
            ? ` Its direction was not tried and is not kept for later; send the order again to have it tried: ${directionQuote(order.note)}`
            : ''),
      );
    };

    if (d.unannounced && !(await this.announce(s))) return refuse('a kept draft is not on the public log yet');
    if (!s.leash) return refuse('no leash is in force');
    if (s.leash.exitOnly) return refuse('the leash is exit-only');
    if (cycle.where !== 'idle') return refuse('a trial is under way');
    const store = new BrainStore(parts.brainsDir);
    const live = store.active();
    if (this.untriedChildOf(store, live.hash)) return refuse('a draft of the live version is kept and not tried yet');
    const built = this.record(s, live);

    if (order) {
      if (built.record.outcomes.length === 0) {
        return refuse(`none of the live version's calls is scored yet (${built.pending.length} waiting for their time, ${built.leftOut.length} left out)`);
      }
      await this.draft(s, store, live, built, { order: order.ref.sequenceNumber, note: order.note, folded: orders.length - 1 });
      return;
    }

    // A day of real time, whatever the hourly pass is tuned to.
    const due = Date.parse(d.lastAt ?? d.since) + LIMITS.heirWriteEveryHours * 3_600_000;
    if (Date.parse(s.at) < due) return;
    const scored = built.record.outcomes;
    const fresh = scored.filter((o) => o.call.seq > (d.throughSeq ?? 0));
    if (fresh.length < LIMITS.heirMinScoredCalls) return; // too few scored calls newer than the last draft's record
    if (!scored.some((o) => o.result !== 'right')) return; // every call was right: nothing to draft from, and no model call
    if (built.fingerprint === d.lastRecord) return; // a draft was already tried on exactly this record
    await this.draft(s, store, live, built);
  }

  /** The live version's record, from the calls on the log, the books kept at them and the price series. */
  private record(s: Situation, live: StoredVersion): BuiltRecord {
    const { agent } = this;
    return buildTrackRecord({
      live: live.config,
      calls: agent.record.calls,
      books: agent.upkeep.heirBooks(),
      series: agent.upkeep.seriesSoFar(),
      tokens: agent.upkeep.tokenTable(s),
      dollarToken: NETWORKS[agent.parts.network].tokens.usdc,
      now: s.at,
      scoreDrills: agent.parts.network !== 'mainnet',
    });
  }

  private untriedChildOf(store: BrainStore, liveHash: string): boolean {
    return store.list().some((hash) => {
      if (hash === liveHash || this.agent.state.heirTried.includes(hash)) return false;
      try {
        return store.get(hash).meta.parent === liveHash;
      } catch {
        return false;
      }
    });
  }

  /** Asks the writer once. The attempt is on disk before the model is asked: it is never retried on the same record. */
  private async draft(s: Situation, store: BrainStore, live: StoredVersion, built: BuiltRecord, ordered?: OwnerDirection): Promise<void> {
    const order = ordered?.order;
    const folded = ordered?.folded ?? 0;
    const directed = ordered !== undefined && ordered.note.trim().length > 0;
    const { agent } = this;
    const { parts, state } = agent;
    const d = state.ownDrafts!;
    d.lastAt = s.at;
    d.lastRecord = built.fingerprint;
    d.throughSeq = Math.max(d.throughSeq ?? 0, ...built.record.outcomes.map((o) => o.call.seq));
    agent.save();
    const counts = recordCounts(built);
    agent.note(
      `heir: drafting the next version from ${counts.scored} scored call(s): ${counts.misses} miss(es), ${counts.falseAlarms} false alarm(s), ${counts.leftOut} left out` +
        (order !== undefined
          ? ` (the owner's order, message #${order}` +
            (folded > 0 ? `, the latest of ${folded + 1} pending; the ${folded} earlier folded into it` : '') +
            (directed ? '; its note goes to the writer as the owner\'s direction' : '; its note is blank, so no direction') +
            ')'
          : ''),
    );
    const ask = parts.heirAsk ?? writerAsk(parts);
    let answer: ClaudeAnswer | undefined;
    let asked = 0;
    // What the writer may look up: the leash's list for it, read now. The setting can only take it away.
    const writerOn = (parts.brain.settings?.lookups ?? DEFAULT_SETTINGS.lookups).writer;
    const read = lookupGrant(s.leash, 'writer');
    for (const why of writerOn ? read.refused : []) agent.note(`heir: a tool on the leash is refused and gives the writer nothing: ${why}`);
    const lookups = writerOn && !grantIsEmpty(read.grant) ? read.grant : false;
    const result = await writeCandidate({
      parent: live,
      record: built.record,
      policy: parts.policy.text,
      ...(ordered && directed ? { direction: ordered } : {}),
      writerModel: live.model,
      store,
      now: parts.now,
      // The round waits for the writer: it gets no longer than a deep review.
      timeoutMs: parts.brain.settings?.reviewTimeoutMs ?? DEFAULT_SETTINGS.reviewTimeoutMs,
      // The writer may look things up, read-only, in one first call; code records each lookup.
      lookups,
      toolsNow: toolsInForce(s.leash),
      ask: async (a) => {
        asked += 1;
        answer = await ask(a);
        return answer;
      },
    });
    agent.report.modelCalls += asked;
    if (result.lookupProblem) agent.note(`heir: the writer's call with lookups was dropped and it was asked again without them: ${result.lookupProblem}`);
    const looked = [...(result.droppedLookups ?? []), ...result.lookups];
    if (looked.length > 0) agent.note(`heir: the writer looked up${result.lookups.length > 0 ? '' : ', in the call that was dropped'}: ${looked.map(lookupWords).join('; ')}`);
    for (const why of result.toolsRefused ?? []) agent.note(`heir: the draft asked for something that is no tool, and it is left out: ${why}`);
    const kept = result.ok && result.stored !== undefined;
    if (kept) {
      // On disk before anything else can fail, so a kept draft is never tried before its message is public.
      const hash = result.stored!.hash;
      d.last = { at: s.at, ok: true, why: clip(result.why, 1000), hash };
      // The public message opens with the order and direction the draft answers, as its meta does.
      const why = result.answers ? `${result.answers} ${result.why}` : result.why;
      d.unannounced = {
        hash,
        why,
        record: counts,
        changed: result.changed,
        ...(order !== undefined ? { order } : {}),
        // What the writer looked up before this draft is announced with it.
        ...(result.lookups.length > 0 ? { lookups: result.lookups.slice(0, LOOKUPS_MAX) } : {}),
        ...(result.droppedLookups && result.droppedLookups.length > 0 ? { lookupsDropped: result.droppedLookups.slice(0, LOOKUPS_MAX) } : {}),
      };
      agent.save();
    }
    // The call with lookups that was dropped cost money too: it is booked on its own line, so the books show
    // as many calls as the round counted.
    if (result.droppedCall) {
      try {
        await agent.upkeep.bookWriterCall(s, { output: {}, ...result.droppedCall }, 'a call with lookups that was dropped');
      } catch (err) {
        agent.note(`heir: the cost of the writer's dropped call could not be booked: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (answer) {
      try {
        await agent.upkeep.bookWriterCall(s, answer, kept ? 'a draft kept' : 'a draft dropped');
      } catch (err) {
        agent.note(`heir: the writer's cost could not be booked: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!result.ok || !result.stored) {
      const why = result.ok ? 'the draft was not kept' : result.dropped.join('; ');
      d.last = { at: s.at, ok: false, why: clip(why, 1000) };
      agent.save();
      agent.note(`heir: no draft this time, and none is tried again before the next order or the next day: ${why}`);
      return;
    }
    const hash = result.stored.hash;
    agent.note(`heir: kept the draft ${hash.slice(0, 12)} (${result.changed.join(', ')} changed)${directed ? `, written to the owner's direction in message #${order}` : ''}: ${result.why}`);
    const wish = owedTools(result.tools, s.leash);
    if (wish) agent.note(`heir: the draft asks for ${toolWords(wish)}, which the leash does not give. Its ghost run may use the deep review's; in the seat it uses none before a leash in force lists it`);
    await this.announce(s);
  }

  /** Says on the public log that a draft was kept. True once it is there; tried again at the next pass otherwise. */
  private async announce(s: Situation): Promise<boolean> {
    const { agent } = this;
    const d = agent.state.ownDrafts;
    const pending = d?.unannounced;
    if (!d || !pending) return true;
    const store = new BrainStore(agent.parts.brainsDir);
    if (!store.has(pending.hash)) {
      d.unannounced = undefined;
      agent.save();
      agent.note(`heir: the kept draft ${pending.hash.slice(0, 12)} is no longer in the store and is not announced`);
      return true;
    }
    let draft: StoredVersion;
    try {
      draft = store.get(pending.hash);
    } catch (err) {
      // It stays marked: not tried and not announced until it can be read, so a passing fault cannot let it run unannounced.
      agent.note(`heir: the kept draft ${pending.hash.slice(0, 12)} could not be read; tried again at the next pass: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    const parent = draft.meta.parent && store.has(draft.meta.parent) ? store.get(draft.meta.parent) : null;
    if (!parent) {
      d.unannounced = undefined;
      agent.save();
      agent.note(`heir: the kept draft ${pending.hash.slice(0, 12)} has no parent in the store and is not announced`);
      return true;
    }
    const record: CandidateRecord = pending.record;
    try {
      await agent.publish({
        v: 1,
        type: 'heir-candidate',
        version: draft.config,
        parent: parent.config,
        why: clip(pending.why, 1500),
        record,
        ...(pending.order !== undefined ? { order: pending.order } : {}),
        at: s.at,
        hash: draft.hash,
        parentHash: parent.hash,
        changed: pending.changed ?? changedParts(parent.config, draft.config),
        ...(pending.lookups && pending.lookups.length > 0 ? { lookups: pending.lookups } : {}),
        ...(pending.lookupsDropped && pending.lookupsDropped.length > 0 ? { lookupsDropped: pending.lookupsDropped } : {}),
        // The tools its ghost run adds for the deep review are said with the draft, before the run starts: the
        // very list the ghost brain is built from, whatever the leash gives now. What the draft asks for the
        // writer is not tried by any ghost call, so it is not named here; the handover names it as owed.
        ...(trialTools(draft.meta.tools).length > 0 ? { toolsTried: { review: trialTools(draft.meta.tools), writer: [] } } : {}),
      });
    } catch (err) {
      agent.note(`heir: the draft ${pending.hash.slice(0, 12)} is kept but its message did not reach the log; tried again at the next pass: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    d.unannounced = undefined;
    agent.save();
    return true;
  }

  /** Starts the ghost run of a stored candidate that was written from the live version and not tried yet. */
  async startNext(s: Situation): Promise<void> {
    this.latest = s;
    const cycle = this.cycleNow();
    if (!cycle || cycle.where !== 'idle') return;
    const store = new BrainStore(this.agent.parts.brainsDir);
    const live = store.activeHash();
    for (const hash of store.list()) {
      if (hash === live || this.agent.state.heirTried.includes(hash)) continue;
      if (this.agent.state.ownDrafts?.unannounced?.hash === hash) continue; // a draft is tried only once it is public
      let candidate;
      try {
        candidate = store.get(hash);
      } catch {
        continue;
      }
      if (candidate.meta.parent !== live) continue;
      this.agent.state.heirTried.push(hash);
      this.agent.save();
      try {
        const run = await cycle.begin(hash);
        this.agent.note(`heir: ghost run ${run.runId} started for version ${hash.slice(0, 12)}; it ends at ${run.endsAt.toISOString()} unless the owner ends it early on the public log`);
      } catch (err) {
        this.agent.note(`heir: the ghost run of ${hash.slice(0, 12)} could not start: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
  }

  get phase(): string {
    return this.cycle?.where ?? 'idle';
  }
}

/**
 * A valuer over a price series: the position as held at the case, left alone, against the same position taken
 * out at the case. The first point must sit within 15 minutes of the case, and at least one later point no
 * later than the time asked for; otherwise, or when a price is missing, it says nothing (null).
 */
export function valueAlongSeries(opts: {
  series: readonly SeriesPoint[];
  tokens: TokenTable;
  pairs: Record<string, { token0: string; token1: string }>;
  wrappedHbar: string;
  dollarToken: string;
}): PositionValuer {
  const series = [...opts.series].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return (then, from, to) => {
    const start = series.findIndex((p) => Date.parse(p.at) >= Date.parse(from));
    if (start < 0 || Date.parse(series[start]!.at) - Date.parse(from) > 15 * 60_000) return null;
    let end = start;
    while (end + 1 < series.length && Date.parse(series[end + 1]!.at) <= Date.parse(to)) end += 1;
    if (end === start) return null;
    const span = series.slice(start, end + 1);
    try {
      const book = bookFromPositions([then], opts.pairs, [], opts.wrappedHbar);
      if (book.placements.length !== 1) return null;
      const left = ghostLine(book, span, opts.tokens).points;
      const out = takenOut(book, then.venueId, span[0]!, opts.tokens, opts.dollarToken);
      const inPnlUsd = left.at(-1)!.valueUsd - left[0]!.valueUsd;
      const outPnlUsd = bookValueUsd(out, span.at(-1)!, opts.tokens) - bookValueUsd(out, span[0]!, opts.tokens);
      if (!Number.isFinite(inPnlUsd) || !Number.isFinite(outPnlUsd)) return null;
      return { inPnlUsd, outPnlUsd, basis: `The position as held at the case, valued along the price record from ${span[0]!.at} to ${span.at(-1)!.at}, left alone and taken out.` };
    } catch {
      return null;
    }
  };
}

/** Values one held position from a case to a later time: left alone (in) and taken out at the case (out). Null: not known. */
export type PositionValuer = (then: PositionState, from: string, to: string) => { inPnlUsd: number; outPnlUsd: number; basis: string } | null;

/**
 * What happened after a case, for the comparison: one outcome for every venue the agent held at the case,
 * each venue once. Each position is valued as it was held at the case, so a later exit or sale by the live
 * version is not read as a loss. Null while nothing can be said yet, or while any held venue cannot be valued.
 */
export function outcomesSince(input: DecisionInput, latest: Pick<Situation, 'at'>, value: PositionValuer): CaseOutcome[] | null {
  const hours = (Date.parse(latest.at) - Date.parse(input.now)) / 3_600_000;
  if (!(hours > 0)) return null;
  const open = input.positions.filter((p) => p.open);
  const held = open.filter((p, i) => open.findIndex((q) => q.venueId === p.venueId) === i);
  if (held.length === 0) return null;
  const outcomes: CaseOutcome[] = [];
  for (const then of held) {
    const v = value(then, input.now, latest.at);
    if (v === null) return null;
    outcomes.push({ venueId: then.venueId, inPnlUsd: v.inPnlUsd, outPnlUsd: v.outPnlUsd, moveCostUsd: 0.25, horizonHours: hours, basis: v.basis, estimate: true });
  }
  return outcomes;
}

/**
 * Owed tools in words that keep tried and asked apart: a ghost run uses the deep review's entries only, so the
 * writer's were asked for and never tried.
 */
export function owedWords(owed: LeashTools): string {
  const parts: string[] = [];
  if (owed.review.length > 0) parts.push(`was tried with ${owed.review.join(', ')} for ${ROLE_WORDS.review}`);
  if (owed.writer.length > 0) parts.push(`asks for ${owed.writer.join(', ')} for ${ROLE_WORDS.writer} (asked for only: no ghost call used it)`);
  return parts.join(' and ');
}

/** The writer's way to the model: the `claude` tool, with the same login choice as the brain. */
function writerAsk(parts: Parts): AskClaude {
  const settings = parts.brain.settings ?? {};
  const bin = settings.bin ?? DEFAULT_SETTINGS.bin;
  if ((settings.login ?? DEFAULT_SETTINGS.login) === 'own-login') return (a) => askClaude({ ...a, bin });
  // A token login: an empty config directory of its own, so nothing of a user's settings or memory loads.
  return async (a) => {
    const dir = mkdtempSync(join(tmpdir(), 'stakeout-writer-'));
    try {
      return await askClaude({ ...a, bin, configDir: dir });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}
