// The ghost run: for a set period a candidate version sees exactly what the live version sees and answers
// in public, while its answers move nothing.
//
// This module can publish one kind of message only, `ghost-call`. It never publishes `call`, the message
// the action module follows, and it holds no handle to that module, a venue or a signer. Its whole reach
// is a Brain to ask and a PublicLog to write to.
import { SCREEN_MODELS } from '../brain/settings.js';
import { WORDS } from '../config.js';
import { LOOKUPS_MAX } from '../log/schema.js';
import type { Brain, BrainConfig, Call, Decision, DecisionInput, Evidence, LogRef, Lookup, PublicLog } from '../types.js';
import { canonical, fromCanonical, hashOf, sha256Hex } from './canon.js';
import { type BrainVersion, sameConfig, sharedDecidedBy, stampedBy, stampOf, type VersionedDecidedBy, type VersionedDecision } from './version.js';

export const GHOST_RUN_MS = 6 * 60 * 60_000; // six hours, the owner's ruling

/** Which check the live version began with. The candidate begins with the same one. */
export type Start = 'screen' | 'review';

/** One moment both versions answered. */
export interface TrialCase {
  id: string; // "live:<n>" or "replay:<name>"
  replay: boolean; // true for a labelled replay of a past incident
  start: Start;
  input: DecisionInput;
  inputHash: string;
  live: VersionedDecision | null; // the live version's answer (given by the caller, or asked here for a replay)
  candidate: VersionedDecision | null; // null when the candidate gave no usable answer
  candidateFault?: string; // why not; this counts against the candidate
  liveFault?: string; // replays only: the live version gave no usable answer
  unpublished?: string; // the log refused or timed out; the case is left out of the comparison
  refs: { candidate?: LogRef; live?: LogRef };
}

/** A canned input from a past incident. See replays.ts. */
export interface ReplayInput {
  id: string;
  start: Start;
  input: DecisionInput;
}

export interface GhostRunOptions {
  runId: string;
  live: BrainConfig;
  candidate: BrainVersion;
  candidateBrain: Brain;
  log: PublicLog;
  startsAt?: Date;
  durationMs?: number; // default six hours; shorter in tests
  now?: () => Date;
  publishDeadlineMs?: number;
}

const KINDS: readonly Call['kind'][] = ['security', 'price', 'allocation', 'owner'];
const RULES = ['range', 'loss-stop', 'log-slow', 'model-unavailable', 'leash', 'owner-order', 'market', 'allocation'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function venueIdsIn(input: DecisionInput): Set<string> {
  return new Set([
    ...input.leash.allowedVenues,
    ...input.profiles.map((p) => p.venue.id),
    ...input.positions.map((p) => p.venueId),
    ...input.venues.map((v) => v.venueId),
  ]);
}

/**
 * Turns whatever a Brain returned into a clean Decision, or lists why it cannot be used. The result is
 * rebuilt field by field, so nothing a Brain adds beyond the Decision shape can reach the log.
 */
export function cleanDecision(raw: unknown, input: DecisionInput, version: BrainConfig): { decision: VersionedDecision } | { problems: string[] } {
  const problems: string[] = [];
  if (!isRecord(raw)) return { problems: ['the answer is not an object'] };
  const { venueId, word, fractionBps, reason, kind, evidence, decidedBy } = raw;

  if (typeof venueId !== 'string' || !venueIdsIn(input).has(venueId)) problems.push('the answer names a venue that is not in its input');
  if (typeof word !== 'string' || !(WORDS as readonly string[]).includes(word)) problems.push('the answer is not one of the four words');
  if (fractionBps !== undefined) {
    if (word !== 'PARTIAL') problems.push('only PARTIAL carries a fraction');
    else if (typeof fractionBps !== 'number' || !Number.isInteger(fractionBps) || fractionBps < 1 || fractionBps > 10_000) {
      problems.push('the fraction must be a whole number of basis points from 1 to 10000');
    }
  }
  if (typeof reason !== 'string' || reason.trim().length === 0 || reason.length > 2000) problems.push('the reason must be 1 to 2000 characters');
  if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind)) problems.push('the kind is not security, price, allocation or owner');

  const cleanEvidence: Evidence[] = [];
  if (!Array.isArray(evidence)) problems.push('the evidence must be a list');
  else {
    for (const item of evidence) {
      if (!isRecord(item) || typeof item.what !== 'string' || typeof item.url !== 'string' || (item.at !== undefined && typeof item.at !== 'string')) {
        problems.push('an evidence item is malformed');
        break;
      }
      cleanEvidence.push(item.at === undefined ? { what: item.what, url: item.url } : { what: item.what, url: item.url, at: item.at });
    }
  }

  let cleanBy: VersionedDecidedBy | undefined;
  if (!isRecord(decidedBy)) problems.push('the answer does not say who decided');
  else if (decidedBy.by === 'model') {
    // An answer from a different prompt, model or set of thresholds is not this version's answer. All three
    // must be named: two versions that differ in thresholds alone share a model and a prompt.
    if (!stampedBy(decidedBy, version, SCREEN_MODELS)) problems.push('the answer was not made by the version under trial');
    else cleanBy = { ...stampOf(version), model: decidedBy.model as string };
  } else if (decidedBy.by === 'rule' && typeof decidedBy.rule === 'string' && RULES.includes(decidedBy.rule)) {
    cleanBy = { by: 'rule', rule: decidedBy.rule as Extract<Decision['decidedBy'], { by: 'rule' }>['rule'] };
  } else problems.push('the answer does not say who decided');

  if (problems.length > 0 || cleanBy === undefined) return { problems };
  const decision: VersionedDecision = {
    venueId: venueId as string,
    word: word as Decision['word'],
    reason: (reason as string).trim(),
    kind: kind as Decision['kind'],
    evidence: cleanEvidence,
    decidedBy: cleanBy,
  };
  if (fractionBps !== undefined) decision.fractionBps = fractionBps as number;
  // What the version looked up before it answered is rebuilt the same way, and goes on the log with its call.
  const looked = cleanLookups(raw.lookups);
  if (looked.length > 0) decision.lookups = looked;
  const dropped = cleanLookups(raw.lookupsDropped);
  if (dropped.length > 0) decision.lookupsDropped = dropped;
  return { decision };
}

/** The lookups of an answer, rebuilt field by field; anything that is not one is left out. */
function cleanLookups(raw: unknown): Lookup[] {
  if (!Array.isArray(raw)) return [];
  const out: Lookup[] = [];
  for (const item of raw.slice(0, LOOKUPS_MAX)) {
    if (!isRecord(item) || (item.tool !== 'fetch' && item.tool !== 'search') || typeof item.target !== 'string' || typeof item.at !== 'string') continue;
    if (item.outcome !== 'ok' && item.outcome !== 'refused' && item.outcome !== 'failed') continue;
    out.push({ tool: item.tool, target: item.target, at: item.at, outcome: item.outcome });
  }
  return out;
}

interface Snapshot {
  runId: string;
  live: BrainConfig;
  candidateHash: string;
  startsAt: string;
  durationMs: number;
  endedEarlyAt: string | null;
  seq: number;
  liveCount: number;
  cases: TrialCase[];
}

export class GhostRun {
  readonly runId: string;
  readonly live: BrainConfig;
  readonly candidate: BrainVersion;
  readonly startsAt: Date;
  readonly durationMs: number;
  private readonly brain: Brain;
  private readonly log: PublicLog;
  private readonly now: () => Date;
  private readonly publishDeadlineMs: number | undefined;
  private endedEarlyAt: Date | null = null;
  private seq = 0; // ghost calls published so far in this run; the next one is seq + 1
  private liveCount = 0;
  private readonly list: TrialCase[] = [];
  private tail: Promise<unknown> = Promise.resolve();

  constructor(opts: GhostRunOptions) {
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(opts.runId)) throw new Error('a run id is 1 to 64 letters, digits, dots, dashes, colons or underscores');
    if (sameConfig(opts.live, opts.candidate.config)) throw new Error('the candidate is the live version; there is nothing to try');
    const durationMs = opts.durationMs ?? GHOST_RUN_MS;
    if (!Number.isFinite(durationMs) || durationMs <= 0) throw new Error('a ghost run needs a positive length');
    this.runId = opts.runId;
    this.live = opts.live;
    this.candidate = opts.candidate;
    this.brain = opts.candidateBrain;
    this.log = opts.log;
    this.now = opts.now ?? (() => new Date());
    this.startsAt = opts.startsAt ?? this.now();
    this.durationMs = durationMs;
    this.publishDeadlineMs = opts.publishDeadlineMs;
  }

  get endsAt(): Date {
    return this.endedEarlyAt ?? new Date(this.startsAt.getTime() + this.durationMs);
  }

  /** True once the period has run its course, or the owner ended it early. */
  isOver(): boolean {
    return this.endedEarlyAt !== null || this.now().getTime() >= this.startsAt.getTime() + this.durationMs;
  }

  /** Every case so far, in order. */
  cases(): readonly TrialCase[] {
    return this.list;
  }

  /**
   * Ends the run early if, and only if, the owner said so in public: a `bypass` message for this run on the
   * approvals topic, paid for by the owner's account. Returns that message's reference, or null.
   */
  async endEarlyOnBypass(ownerAccount: string): Promise<LogRef | null> {
    if (this.isOver()) return null;
    const messages = await this.log.read('approvals');
    const found = messages.find(
      (m) => m.payer === ownerAccount && m.msg.type === 'bypass' && m.msg.target === 'ghost-run' && m.msg.proposalId === this.runId,
    );
    if (!found) return null;
    this.endedEarlyAt = this.now();
    return found.ref;
  }

  /**
   * Shows the candidate the very input the live version just decided on, and publishes its answer as a
   * ghost call. `liveDecision` is what the live version answered; it is recorded for the comparison and
   * is not asked for again. Hand in the Brain's own decision, whose `decidedBy` names the whole version
   * (model, prompt hash, thresholds hash): a model answer without all three is not counted as the live
   * version's, and the case is left out of the comparison.
   */
  observe(input: DecisionInput, liveDecision: Decision, start: Start): Promise<TrialCase> {
    // Both are copied now, not when this case's turn comes: the caller may go on to change its own objects
    // while an earlier case is still being answered, and the candidate must see what the live version saw.
    let frozen: DecisionInput;
    let liveAnswer: Decision;
    try {
      frozen = structuredClone(input);
      liveAnswer = structuredClone(liveDecision);
    } catch (err) {
      return Promise.reject(err);
    }
    return this.inTurn(async () => {
      this.assertOpen();
      const liveClean = cleanDecision(liveAnswer, frozen, this.live);
      const entry: TrialCase = {
        id: `live:${++this.liveCount}`,
        replay: false,
        start,
        input: frozen,
        inputHash: hashOf(frozen),
        live: 'decision' in liveClean ? liveClean.decision : null,
        candidate: null,
        refs: {},
      };
      if ('problems' in liveClean) entry.liveFault = liveClean.problems.join('; ');
      await this.askAndPublish(entry, 'candidate', this.brain, this.candidate.config);
      this.list.push(entry);
      return entry;
    });
  }

  /**
   * Mixes labelled replays of past incidents into the run. Neither version has seen them, so both are asked,
   * and both answers go on the log as ghost calls marked as drills. `liveBrain` answers for the live version;
   * like the candidate here, it is only asked, and nothing it says is acted on.
   */
  replay(replays: readonly ReplayInput[], liveBrain: Brain): Promise<TrialCase[]> {
    return this.inTurn(async () => {
      this.assertOpen();
      const added: TrialCase[] = [];
      for (const r of replays) {
        if (!/^[a-z0-9-]{1,48}$/.test(r.id)) throw new Error(`not a replay id: ${r.id}`);
        const id = `replay:${r.id}`;
        if (this.list.some((c) => c.id === id)) continue; // each replay counts once per run
        const frozen = structuredClone(r.input);
        const entry: TrialCase = { id, replay: true, start: r.start, input: frozen, inputHash: hashOf(frozen), live: null, candidate: null, refs: {} };
        await this.askAndPublish(entry, 'live', liveBrain, this.live);
        await this.askAndPublish(entry, 'candidate', this.brain, this.candidate.config);
        this.list.push(entry);
        added.push(entry);
      }
      return added;
    });
  }

  /** The run as text, for keeping across a restart. Amounts survive as exact integers. */
  snapshot(): string {
    const state: Snapshot = {
      runId: this.runId,
      live: this.live,
      candidateHash: this.candidate.hash,
      startsAt: this.startsAt.toISOString(),
      durationMs: this.durationMs,
      endedEarlyAt: this.endedEarlyAt ? this.endedEarlyAt.toISOString() : null,
      seq: this.seq,
      liveCount: this.liveCount,
      cases: this.list,
    };
    return canonical(state);
  }

  /** Picks a run up again from its snapshot. The candidate handed in must be the one the run began with. */
  static resume(snapshot: string, deps: Omit<GhostRunOptions, 'runId' | 'live' | 'startsAt' | 'durationMs'>): GhostRun {
    const state = fromCanonical(snapshot) as Snapshot;
    if (state.candidateHash !== deps.candidate.hash) throw new Error('this snapshot belongs to a run of a different candidate');
    const run = new GhostRun({ ...deps, runId: state.runId, live: state.live, startsAt: new Date(state.startsAt), durationMs: state.durationMs });
    run.endedEarlyAt = state.endedEarlyAt ? new Date(state.endedEarlyAt) : null;
    run.seq = state.seq;
    run.liveCount = state.liveCount;
    run.list.push(...state.cases);
    return run;
  }

  private assertOpen(): void {
    if (this.now().getTime() < this.startsAt.getTime()) throw new Error('the ghost run has not started');
    if (this.isOver()) throw new Error('the ghost run is over');
  }

  /** One case at a time: sequence numbers stay in order and the log gets one message at a time. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(work, work);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async askAndPublish(entry: TrialCase, side: 'candidate' | 'live', brain: Brain, version: BrainConfig): Promise<void> {
    const fault = (why: string): void => {
      if (side === 'candidate') entry.candidateFault = why;
      else entry.liveFault = why;
    };
    let decision: VersionedDecision;
    try {
      // Each side gets its own copy, so neither can change what the other, or the caller, sees.
      let raw: unknown = entry.start === 'review' ? await brain.review(structuredClone(entry.input)) : await brain.screen(structuredClone(entry.input));
      if (entry.start === 'screen' && isRecord(raw) && raw.needsDeepReview === true) raw = await brain.review(structuredClone(entry.input));
      const clean = cleanDecision(raw, entry.input, version);
      if ('problems' in clean) return fault(clean.problems.join('; '));
      decision = clean.decision;
    } catch (err) {
      return fault(`no answer: ${err instanceof Error ? err.message : String(err)}`);
    }
    entry[side] = decision;

    const call: Call = {
      seq: this.seq + 1,
      at: this.now().toISOString(),
      venueId: decision.venueId,
      word: decision.word,
      reason: entry.replay ? `[${entry.id}] ${decision.reason}` : decision.reason,
      kind: decision.kind,
      evidence: decision.evidence,
      // The log's `call` shape has no thresholds fingerprint; the message's own `version` field carries all three.
      decidedBy: sharedDecidedBy(decision.decidedBy),
      policyHash: sha256Hex(entry.input.policy),
      leashVersion: entry.input.leash.version,
    };
    if (decision.fractionBps !== undefined) call.fractionBps = decision.fractionBps;
    if (decision.lookups && decision.lookups.length > 0) call.lookups = decision.lookups;
    if (decision.lookupsDropped && decision.lookupsDropped.length > 0) call.lookupsDropped = decision.lookupsDropped;
    if (entry.replay) call.drill = true;
    try {
      const ref = await this.log.publish(
        { v: 1, type: 'ghost-call', runId: this.runId, version, call },
        this.publishDeadlineMs === undefined ? undefined : { deadlineMs: this.publishDeadlineMs },
      );
      this.seq += 1; // a number is used up only by a message that reached the log
      entry.refs[side] = ref;
    } catch (err) {
      entry.unpublished = `${side} answer did not reach the log: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
}
