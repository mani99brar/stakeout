// The model's judgement, asked through the claude CLI running as a child process.
//
// A brain is built from one version of the judgement (a prompt template, thresholds and a model name) by
// `brainFromVersion`, and from nothing else. The live agent and a ghost run of a candidate both use that one
// function, so a candidate is tried on exactly the code and the prompt it would run with.
//
// The child has no tools: it can only return one answer in a fixed shape. That answer is checked here
// before it becomes a decision, and anything that goes wrong on the way (no answer, a late answer, a usage
// limit, an answer that fails a check) ends in a labelled rule decision that changes nothing.
//
// One exception, by the owner's ruling: a deep review first tries once with two read-only tools, web fetch
// (to a short list of hosts) and web search (see lookups.ts). Every lookup it makes is recorded and travels
// with its answer. If that try fails in any way, the review is asked again without tools, as before, inside
// the same time limit. The quick check never gets a tool.
//
// Which hosts, and whether web search: the leash of the very records being judged says (src/leash/tools.ts),
// read again at every review. The setting can switch the review's lookups off; it cannot add one. A brain
// built for a ghost run (ghostBrainFromVersion) may add a candidate's own tools on top. That brain answers
// only into a ghost run, where no money moves; the live agent never builds one.
//
// Money goes in on a lookup's word only when the records alone say so too: a RE-ENTER given after a lookup
// is asked once more without tools, and stands only where that second answer also says RE-ENTER. What a
// stranger can publish for a search to find may make the agent more careful; it cannot by itself put money in.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BrainVersion,
  checkTemplate,
  checkThresholds,
  makeVersion,
  stampOf,
  type VersionedDecision,
} from '../heir/version.js';
import { isLater } from '../leash/value.js';
import type { Brain, DecisionInput, Lookup, PositionState } from '../types.js';
import { type FailureCause, ruleDecision } from './fallback.js';
import { lookupGrant } from '../leash/tools.js';
import { ANSWER_TOOL, grantIsEmpty, lookupFault, lookupFlags, type LookupGrant, MAX_LOOKUPS } from './lookups.js';
import { type JudgementInput, type Mode, renderPrompt, venuesInPlay, venuesWithOpenQuestion } from './prompt.js';
import { type Runner, readStream, spawnRunner, type StreamReport } from './runner.js';
import { answerListSchema } from './schema.js';
import { type BrainSettings, DEFAULT_SETTINGS, EFFORT, lookupBudgetMs } from './settings.js';
import { checkAnswers } from './validate.js';
import { type AskPlan, answerValue, planAsk } from './value.js';

/** A decision that names its version in full, plus the sums behind a question when one is asked. */
export type BrainDecision = VersionedDecision & {
  askPlan?: AskPlan;
  /**
   * The answer for every venue the model was shown, most urgent first (LEAVE, PARTIAL, RE-ENTER, STAY). The
   * decision itself is the first of them. Absent on a rule decision, which speaks for one venue only.
   */
  perVenue?: BrainDecision[];
};

const URGENCY: Record<string, number> = { LEAVE: 0, PARTIAL: 1, 'RE-ENTER': 2, STAY: 3 };
/** The same decisions, most urgent first; the model's own order within one word. */
function byUrgency(decisions: BrainDecision[]): BrainDecision[] {
  return decisions.map((d, i) => ({ d, i })).sort((a, b) => (URGENCY[a.d.word] ?? 9) - (URGENCY[b.d.word] ?? 9) || a.i - b.i).map((x) => x.d);
}

/** What one call looked like from outside. Holds names and counts only, never a secret. */
export interface BrainTrace {
  mode: Mode;
  version: string; // the hash of the version that was asked
  seconds: number;
  attempts: number;
  cause?: FailureCause; // set when the model's answer was not used
  detail?: string; // which check failed, for the operator's own log
  flags: string[]; // the child's arguments, without the schema's text
  envNames: string[]; // the names of the variables the child received
  childTools: string[]; // what the child said it could use
  childServers: string[];
  childCommands: string[]; // slash commands, skills and added plugins the child reported: all empty in a clean launch
  childSkills: string[];
  childPlugins: string[];
  childAgents: string[]; // the CLI's built-in agents; without tools none can be started
  childKeySource: string;
  toolCalls: string[];
  model: string; // the model the child resolved
  costUsd: number; // every start of the child added up, the try with lookups included
  /**
   * Every lookup the model made in this call, in order (a try with lookups that was dropped included).
   * `lookupsUsed` says whether the answer that stands came from the try that made them.
   */
  lookups: Lookup[];
  lookupsUsed: boolean;
  lookupProblem?: string; // why the try with lookups was dropped and the model asked again without them
  toolsRefused: string[]; // entries of the leash's (or a candidate's) tool list that are no tool, each with why; they gave nothing
  toolsTried: string[]; // a ghost run only: the candidate's own tools this review had beyond the leash
  readerModels: string[]; // the small models the CLI used to read fetched pages; they never wrote a word of the answer
  asked: string; // the model this call was made for
  /**
   * What came back for each venue, in the model's own words, before code changed anything; `refused` says why
   * the answer check dropped one. Empty when no answer came back.
   */
  answers: TraceAnswer[];
  needsDeepReview?: boolean;
}

/** One venue's answer as the model wrote it. Text only: the model never sees a key. */
export interface TraceAnswer {
  venueId: string;
  word: string;
  fractionBps?: number;
  kind?: string;
  reason: string;
  unsure?: { question: string; chancePct: number };
  refused?: string;
}

export interface BrainOptions {
  settings?: Partial<BrainSettings>;
  runner?: Runner;
  parentEnv?: Record<string, string | undefined>; // where PATH, HOME and the login token are read from
  /** Fees the position earns per hour, used to price a cautious exit. Default: the last call's own estimate, else 0. */
  feesPerHourUsd?: (venueId: string, input: DecisionInput) => number;
  onTrace?: (trace: BrainTrace) => void;
  /** How long a question stays open in the market, as the market will really run it. Default: one hour. */
  marketWindowMs?: number;
  /** The clock that says whether the records are from the present (lookups are for the present only). Default: the system's. */
  now?: () => Date;
}

// Without lookups the child may report one tool only: ANSWER_TOOL, the channel the CLI itself uses to hand
// back the structured answer.
// Faults a second start of the child would only repeat: the try with lookups is not followed by another.
const NO_SECOND_TRY: readonly FailureCause[] = ['not-logged-in', 'usage-limit', 'spawn-failed'];
// Records count as the present when their time is within half an hour of the clock: a round's review starts
// minutes after the round's own time.
const PRESENT_MS = 30 * 60 * 1000;
const aboutNow = (at: string, now: number): boolean => Math.abs(now - Date.parse(at)) <= PRESENT_MS;
const MARKET_OPEN_MS = 60 * 60 * 1000; // a question stays open one hour unless the agent says otherwise
const HALF_BPS = 5000; // while a market runs, exactly half is out
/** The fixed words of an unsure call, with the market's real window in them. */
export const unsureNote = (windowMs: number): string =>
  `I cannot tell, and a better answer is worth paying for: I am asking a market, open for ${windowWords(windowMs)}, and exactly half comes out while it runs.`;

/** A window in plain words: "one hour", "90 minutes", "2 hours". */
export function windowWords(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes === 60) return 'one hour';
  if (minutes % 60 === 0) return `${minutes / 60} hours`;
  return minutes === 1 ? 'one minute' : `${minutes} minutes`;
}
const HELD_NOTE = 'A question about this venue is already open in a market and half is out while it runs, so nothing more moves on this call.';
// Variables a network may need to reach the provider. Nothing else of the parent's environment passes.
const NETWORK_VARS = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'];
const TOKEN_VAR = 'CLAUDE_CODE_OAUTH_TOKEN';
const REFUSED = /safeguards flagged|anthropic\.com\/legal\/aup/i;
const LIMIT = /usage limit|rate limit|limit reached|quota|too many requests|overloaded/i;
// A model id may carry a context-size suffix such as "[1m]"; it is the same model.
const baseModel = (m: string): string => m.replace(/\[.*\]$/, '');

/** Carries the answer that stands out of the try with lookups: the review without tools was already asked. */
class Standing extends Error {
  constructor(readonly outcome: BrainDecision | Failed) {
    super('the answer without lookups stands');
  }
}

class Failed extends Error {
  constructor(
    readonly cause: FailureCause,
    readonly detail: string,
  ) {
    super(detail);
  }
}

/**
 * Builds the Brain that answers as one version of the judgement. This is the only way to get one: the live
 * agent calls it with the active version, a ghost run with the candidate, both with the same options.
 * Throws if the version's contents do not match its fingerprints or its template cannot be rendered.
 */
export function brainFromVersion(version: BrainVersion, opts: BrainOptions = {}): ClaudeBrain {
  return new ClaudeBrain(version, opts);
}

/**
 * The same Brain for a candidate's ghost run, with the candidate's own tools for the deep review added to
 * what the leash gives. Only a ghost run may be handed this: its answers go on the log as ghost calls and
 * move no money. The entries are read like a leash's: one that is no tool is refused and gives nothing.
 */
export function ghostBrainFromVersion(version: BrainVersion, opts: BrainOptions = {}, trialTools: readonly string[] = []): ClaudeBrain {
  return new ClaudeBrain(version, opts, [...trialTools]);
}

export class ClaudeBrain implements Brain {
  readonly version: BrainVersion;
  readonly settings: BrainSettings;
  private readonly runner: Runner;
  private readonly parentEnv: Record<string, string | undefined>;
  private readonly opts: BrainOptions;

  /** Use `brainFromVersion`. */
  constructor(
    version: BrainVersion,
    opts: BrainOptions = {},
    /** A ghost run only: the candidate's own tools for the deep review, beyond the leash. Empty for the live brain. */
    readonly trialTools: readonly string[] = [],
  ) {
    // The parts are read once and the fingerprints worked out again from them, so what this brain runs is
    // exactly what its stamp names, whatever object it was handed.
    const problems = [...checkTemplate(version.promptTemplate), ...checkThresholds(version.thresholds)];
    if (typeof version.model !== 'string' || version.model.trim() === '' || version.model !== version.model.trim()) problems.push('the model name is empty or padded');
    if (problems.length > 0) throw new Error(`this version cannot be run: ${problems.join('; ')}`);
    const built = makeVersion({ promptTemplate: version.promptTemplate, thresholds: structuredClone(version.thresholds), model: version.model });
    if (built.hash !== version.hash) throw new Error('this version cannot be run: its contents do not match its hash');
    this.version = built;
    this.opts = opts;
    this.settings = { ...DEFAULT_SETTINGS, ...opts.settings, ask: { ...DEFAULT_SETTINGS.ask, ...opts.settings?.ask } };
    this.runner = opts.runner ?? spawnRunner;
    this.parentEnv = opts.parentEnv ?? process.env;
  }

  screen(input: JudgementInput): Promise<BrainDecision> {
    return this.decide('screen', input);
  }

  review(input: JudgementInput): Promise<BrainDecision> {
    return this.decide('review', input);
  }

  /** Never throws: every failure becomes a rule decision. */
  private async decide(mode: Mode, input: JudgementInput): Promise<BrainDecision> {
    const started = Date.now();
    const trace: BrainTrace = {
      mode,
      version: this.version.hash,
      seconds: 0,
      attempts: 0,
      flags: [],
      envNames: [],
      childTools: [],
      childServers: [],
      childCommands: [],
      childSkills: [],
      childPlugins: [],
      childAgents: [],
      childKeySource: '',
      toolCalls: [],
      model: '',
      costUsd: 0,
      lookups: [],
      lookupsUsed: false,
      toolsRefused: [],
      toolsTried: [],
      readerModels: [],
      asked: this.modelFor(mode),
      answers: [],
    };
    let decision: BrainDecision;
    try {
      decision = await this.ask(mode, input, trace);
    } catch (e) {
      trace.cause = e instanceof Failed ? e.cause : 'internal';
      trace.detail = e instanceof Failed ? e.detail : 'the request could not be built';
      try {
        decision = ruleDecision(input, mode, trace.cause);
      } catch {
        decision = {
          venueId: 'none',
          word: 'STAY',
          reason: 'The model could not answer and the input could not be read. No judgement was made; the plain rules alone are running.',
          kind: 'allocation',
          evidence: [],
          decidedBy: { by: 'rule', rule: 'model-unavailable' },
        };
      }
    }
    // Lookups of a try that was dropped informed no word of this answer. They were still made in this call,
    // so they travel with it under their own name, and a reader of the log sees them too.
    if (!trace.lookupsUsed && trace.lookups.length > 0) {
      const dropped = trace.lookups.slice(0, MAX_LOOKUPS);
      decision.lookupsDropped = dropped;
      for (const d of decision.perVenue ?? []) d.lookupsDropped = dropped;
    }
    trace.seconds = (Date.now() - started) / 1000;
    try {
      this.opts.onTrace?.(trace);
    } catch {
      // a listener's fault is not the decision's
    }
    return decision;
  }

  private async ask(mode: Mode, given: JudgementInput, trace: BrainTrace): Promise<BrainDecision> {
    // The answer is checked against the records the model was shown, so they are copied before the child
    // starts: a record the caller adds while the child runs is not one the model may cite.
    const input = snapshot(given);
    const schema = JSON.stringify(answerListSchema(venuesInPlay(input)));
    const model = this.modelFor(mode);
    const timeoutMs = mode === 'screen' ? this.settings.screenTimeoutMs : this.settings.reviewTimeoutMs;
    const deadline = Date.now() + timeoutMs;

    // The deep review's one try with lookups. It gets a part of the review's time; whatever goes wrong in it
    // (a slow page, a refused fetch the model would not let go of, a tool it must not have, an answer that
    // fails the check), the review is asked again below without tools, on the time that is left.
    // What this review may look up: the leash's list for the deep review, read now, entry by entry. The
    // setting can only take it away.
    let grant: LookupGrant | undefined;
    if (mode === 'review' && this.settings.lookups.review) {
      const read = lookupGrant(input.leash, 'review', this.trialTools);
      trace.toolsRefused = read.refused;
      trace.toolsTried = read.tried;
      if (!grantIsEmpty(read.grant)) grant = read.grant;
      else trace.lookupProblem = 'not tried: the leash gives the deep review no tool';
    }
    if (grant && !aboutNow(input.now, (this.opts.now?.() ?? new Date()).getTime())) {
      // A lookup shows the web as it is today. Records from another time (a replay of a past incident, a
      // trial on old data) are judged on the records alone, or the answer would know what came after.
      trace.lookupProblem = 'not tried: the records are not from the present, and a lookup would show a later time';
    } else if (grant) {
      const flags = this.flagsFor(mode, model, grant);
      trace.flags = [...flags, '<schema>'];
      trace.attempts += 1;
      try {
        const prompt = renderPrompt(this.version, mode, input, undefined, { lookups: grant });
        const report = await this.runOnce([...flags, schema], prompt.text, lookupBudgetMs(timeoutMs, this.settings.lookupTimeoutMs), trace, model, grant);
        let decision = this.decisionFrom(report, input, mode, model, trace);
        const made = trace.lookups.slice();
        const entries = (decision.perVenue ?? [decision]).filter((d) => d.word === 'RE-ENTER').map((d) => d.venueId);
        // Money in after a lookup: the records alone must say so too.
        if (made.length > 0 && entries.length > 0) decision = await this.confirmEntries(decision, entries, input, schema, model, deadline, trace);
        // The lookups travel with every word of this answer: a reader of a call sees what the model looked at.
        if (made.length > 0) for (const d of decision.perVenue ?? [decision]) d.lookups = made;
        trace.lookupsUsed = true;
        return made.length > 0 ? { ...decision, lookups: made } : decision;
      } catch (e) {
        // The review without lookups has already been asked, to confirm an entry: what it gave is what stands.
        if (e instanceof Standing) {
          if (e.outcome instanceof Failed) throw e.outcome;
          return e.outcome;
        }
        if (!(e instanceof Failed) || NO_SECOND_TRY.includes(e.cause)) throw e;
        trace.lookupProblem = `${e.cause}: ${e.detail}`.slice(0, 500);
        // What the dropped try said is not the answer on record; the next try's is.
        trace.answers = [];
        delete trace.needsDeepReview;
        delete trace.detail;
      }
    }

    return this.askWithoutTools(mode, input, schema, model, deadline, trace);
  }

  /** The answer without tools, as every check was asked before lookups: on the time left, checked like any answer. */
  private async askWithoutTools(mode: Mode, input: JudgementInput, schema: string, model: string, deadline: number, trace: BrainTrace): Promise<BrainDecision> {
    const prompt = renderPrompt(this.version, mode, input);
    const flags = this.flagsFor(mode, model, undefined);
    trace.flags = [...flags, '<schema>'];
    let report: StreamReport | undefined;
    // One more try only when the provider declined the request, which is known to happen at random.
    for (let attempt = 1; attempt <= 2; attempt++) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Failed('timeout', 'no time left for another try');
      trace.attempts += 1;
      try {
        report = await this.runOnce([...flags, schema], prompt.text, left, trace, model, undefined);
        break;
      } catch (e) {
        if (!(e instanceof Failed && e.cause === 'refused' && attempt === 1)) throw e;
      }
    }
    if (!report?.result || !report.init) throw new Failed('cli-error', 'no report');
    return this.decisionFrom(report, input, mode, model, trace);
  }

  /**
   * A RE-ENTER given after a lookup, asked once more without tools. Returns the answer with lookups when the
   * second answer says RE-ENTER for every one of `entries` too. Where it does not, those entries are taken
   * out and the other words of the answer with lookups stand: a lookup may always make the agent more
   * careful. When no word is left, the second answer stands whole, or its failure does (thrown as Standing).
   */
  private async confirmEntries(looked: BrainDecision, entries: string[], input: JudgementInput, schema: string, model: string, deadline: number, trace: BrainTrace): Promise<BrainDecision> {
    // The trace keeps the answer with lookups as the one on record; the second answer only confirms it.
    const kept = { ...trace };
    const keep = (): void => {
      const { attempts, costUsd, lookups } = trace;
      for (const key of ['needsDeepReview', 'detail', 'cause'] as const) delete trace[key];
      Object.assign(trace, kept, { attempts, costUsd, lookups });
    };
    let second: BrainDecision | undefined;
    let failed: Failed | undefined;
    try {
      second = await this.askWithoutTools('review', input, schema, model, deadline, trace);
    } catch (e) {
      failed = e instanceof Failed ? e : new Failed('internal', 'the request could not be built');
    }
    const agreed = new Set((second?.perVenue ?? (second ? [second] : [])).filter((d) => d.word === 'RE-ENTER').map((d) => d.venueId));
    const open = entries.filter((id) => !agreed.has(id));
    if (open.length === 0) {
      keep();
      return looked;
    }
    const note = `RE-ENTER after a lookup was not confirmed by the review without lookups${failed ? ` (${failed.cause}: ${failed.detail})` : ''}`.slice(0, 300);
    const rest = (looked.perVenue ?? [looked]).filter((d) => !open.includes(d.venueId));
    if (rest.length === 0) {
      // Nothing of the answer with lookups is left. The second answer stands whole: it is the review as it
      // was before lookups, and the trace already holds it. If there is none, its failure stands.
      trace.lookupProblem = `${note}: ${open.join(', ')}`.slice(0, 500);
      if (failed) trace.answers = kept.answers.map((a) => ({ ...a, refused: a.refused ?? note }));
      throw new Standing(second ?? failed!);
    }
    keep();
    for (const a of trace.answers) if (open.includes(a.venueId) && a.refused === undefined) a.refused = note;
    trace.detail = `answers dropped: ${open.map((id) => `${id} (${note})`).join('; ')}`.slice(0, 500);
    const urgent = byUrgency(rest);
    return { ...urgent[0]!, perVenue: urgent };
  }

  /** The child's arguments, without the schema's text. With a grant, its read-only tools replace the empty tool list. */
  private flagsFor(mode: Mode, model: string, lookups: LookupGrant | undefined): string[] {
    return [
      '-p',
      '--safe-mode',
      ...(lookups ? lookupFlags(lookups) : ['--tools', '']),
      '--strict-mcp-config',
      '--setting-sources',
      '',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--model',
      model,
      '--effort',
      EFFORT[mode],
      '--output-format',
      'stream-json',
      '--verbose',
      '--json-schema',
    ];
  }

  /** Checks the answer a clean run carried and turns it into decisions. Throws the reason it cannot be used. */
  private decisionFrom(report: StreamReport, input: JudgementInput, mode: Mode, model: string, trace: BrainTrace): BrainDecision {
    if (!report.result) throw new Failed('cli-error', 'no report');
    trace.answers = rawAnswers(report.result.structured);
    const checked = checkAnswers(report.result.structured, input);
    if (!checked.ok) {
      for (const a of trace.answers) a.refused ??= checked.why;
      throw new Failed('invalid-answer', checked.why);
    }
    trace.needsDeepReview = checked.needsDeepReview;
    for (const d of checked.dropped) {
      const a = trace.answers.find((x) => x.venueId === d.venueId && x.refused === undefined);
      if (a) a.refused = d.why;
    }
    if (checked.dropped.length > 0) trace.detail = `answers dropped: ${checked.dropped.map((d) => `${d.venueId} (${d.why})`).join('; ')}`.slice(0, 500);

    // The stamp comes from the version and the model this call ran on, never from what the child says about
    // itself; runOnce has already refused an answer from any other model.
    const stamp = { ...stampOf(this.version.config), model };
    const decisions: BrainDecision[] = checked.answers.map((a) => ({
      venueId: a.venueId,
      word: a.word,
      ...(a.fractionBps === undefined ? {} : { fractionBps: a.fractionBps }),
      reason: a.reason,
      kind: a.kind,
      evidence: a.evidence,
      decidedBy: stamp,
    }));
    // At most one market a round: the first unsure answer, in the order of urgency, may ask one.
    const ordered = byUrgency(decisions);
    let asked = false;
    for (const decision of ordered) {
      const unsure = checked.answers.find((a) => a.venueId === decision.venueId)?.unsure ?? null;
      if (venuesWithOpenQuestion(input).has(decision.venueId)) holdWhileMarketRuns(decision);
      else if (unsure && !asked) {
        this.weighQuestion(decision, unsure, input);
        asked = decision.ask !== undefined;
      }
    }
    const urgent = byUrgency(ordered);
    const primary = urgent[0]!;
    return { ...primary, ...(mode === 'screen' && checked.needsDeepReview ? { needsDeepReview: true } : {}), perVenue: urgent };
  }

  /** The quick check runs on the screen model when one is set; the deep review always on the version's own. */
  modelFor(mode: Mode): string {
    return mode === 'screen' && this.settings.screenModel ? this.settings.screenModel : this.version.model;
  }

  /** Starts the child once and returns its report, or throws the reason it cannot be used. */
  private async runOnce(args: string[], stdin: string, timeoutMs: number, trace: BrainTrace, wanted: string, lookups: LookupGrant | undefined): Promise<StreamReport> {
    const dir = mkdtempSync(join(tmpdir(), 'stakeout-brain-'));
    try {
      const cwd = join(dir, 'cwd');
      mkdirSync(cwd);
      const env = this.childEnv(dir);
      trace.envNames = Object.keys(env).sort();
      const run = await this.runner({ bin: this.settings.bin, args, stdin, env, cwd, timeoutMs });
      // Read first, whatever became of the run: a lookup made by a child that was then stopped for running
      // late was still made, and stays on record.
      const report = readStream(run.stdout ?? '');
      const madeAt = new Date().toISOString();
      trace.lookups.push(...report.lookups.map((l) => ({ ...l, at: l.at || madeAt })));
      if (run.spawnError) throw new Failed('spawn-failed', run.spawnError);
      if (run.timedOut) throw new Failed('timeout', `no answer within ${Math.round(timeoutMs / 1000)} s`);
      if (run.tooMuchOutput) throw new Failed('cli-error', 'the child was stopped for writing too much');

      trace.childTools = report.init?.tools ?? [];
      trace.childServers = report.init?.mcpServers ?? [];
      trace.childCommands = report.init?.slashCommands ?? [];
      trace.childSkills = report.init?.skills ?? [];
      trace.childPlugins = report.init?.plugins ?? [];
      trace.childAgents = report.init?.agents ?? [];
      trace.childKeySource = report.init?.apiKeySource ?? '';
      trace.toolCalls = report.toolCalls;
      trace.model = report.init?.model ?? '';
      trace.costUsd += report.result?.costUsd ?? 0;

      const r = report.result;
      if (!r) throw new Failed(REFUSED.test(run.stderr) ? 'refused' : 'cli-error', `no result event, exit code ${run.exitCode}`);
      if (r.isError || r.subtype !== 'success') {
        const said = `${r.apiError} ${r.text}`;
        if (r.apiError === 'no_credential' || /not logged in/i.test(said)) throw new Failed('not-logged-in', 'the CLI has no login');
        if (REFUSED.test(said)) throw new Failed('refused', 'the provider declined the request');
        if (r.apiStatus === 429 || LIMIT.test(said)) throw new Failed('usage-limit', 'the provider reported a limit');
        throw new Failed('cli-error', `the CLI reported an error (${r.subtype || 'no subtype'})`);
      }
      // An answer counts only from a run that ended cleanly and told one story.
      if (run.exitCode !== 0) throw new Failed('cli-error', `the CLI gave a result and then exited with code ${run.exitCode}`);
      if (report.conflict) throw new Failed('cli-error', `the CLI's output contradicts itself: ${report.conflict}`);
      // The child must be in its no-tools shape, and must say so itself.
      if (!report.init) throw new Failed('tools-present', 'the child never reported its tools');
      if (lookups) {
        // The try with lookups: web fetch and web search and nothing else, every fetch inside the allowed
        // hosts or refused, no more lookups than the limit, one answer.
        const fault = lookupFault(report, lookups);
        if (fault) throw new Failed('tools-present', fault);
      } else {
        const extraTools = report.init.tools.filter((t) => t !== ANSWER_TOOL);
        if (extraTools.length) throw new Failed('tools-present', `the child has tools: ${extraTools.join(', ')}`);
        if (report.init.mcpServers.length) throw new Failed('tools-present', 'the child has a tool server');
        const extraCalls = report.toolCalls.filter((t) => t !== ANSWER_TOOL);
        if (extraCalls.length) throw new Failed('tools-present', `the model called: ${extraCalls.join(', ')}`);
      }
      // Nothing of a user's settings may have loaded: no command, no skill, no plugin beyond the CLI's own.
      const custom = [
        ...report.init.slashCommands.map((n) => `command ${n}`),
        ...report.init.skills.map((n) => `skill ${n}`),
        ...report.init.plugins.map((n) => `plugin ${n}`),
      ];
      if (custom.length) throw new Failed('settings-present', `the child loaded: ${custom.join(', ')}`);
      // Only the model this call was made for counts: the child must have resolved exactly that name, and no
      // other model may have produced tokens (a fallback model can answer in silence).
      const others = r.models.filter((m) => baseModel(m) !== wanted);
      if (baseModel(report.init.model) !== wanted) throw new Failed('other-model', "a model other than the version's own produced the answer");
      if (lookups) {
        // The CLI reads a fetched page with a small model of its own and hands the main model a summary, so
        // a second model may be on the bill. It may not have written a turn: every turn names its author,
        // and each must be the model this call was made for. With no lookup made, no second model is explained.
        const strangers = report.authors.filter((m) => baseModel(m) !== wanted);
        if (report.authors.length === 0 || strangers.length > 0 || (others.length > 0 && report.lookups.length === 0)) {
          throw new Failed('other-model', "a model other than the version's own produced the answer");
        }
        trace.readerModels = others;
      } else if (others.length > 0) {
        throw new Failed('other-model', "a model other than the version's own produced the answer");
      }
      if (r.structured === undefined || r.structured === null) throw new Failed('no-answer', 'the result carries no structured answer');
      return report;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The child's whole environment, built from nothing. */
  private childEnv(privateDir: string): Record<string, string> {
    const parent = this.parentEnv;
    const env: Record<string, string> = {
      PATH: parent.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
      TZ: 'UTC',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };
    for (const name of NETWORK_VARS) {
      const v = parent[name];
      if (v) env[name] = v;
    }
    if (this.settings.login === 'token') {
      // Its own empty home and config directory: nothing of the user's memory or settings is there to load.
      const config = join(privateDir, 'config');
      mkdirSync(config);
      env.HOME = privateDir;
      env.CLAUDE_CONFIG_DIR = config;
      const token = parent[TOKEN_VAR];
      if (token) env[TOKEN_VAR] = token;
    } else {
      env.HOME = parent.HOME ?? privateDir;
    }
    return env;
  }

  /**
   * The model cannot tell. Work out what a better answer is worth; if that is more than a market costs,
   * attach the question and take exactly half out while it runs. Otherwise the model's own cautious word stands.
   */
  private weighQuestion(decision: BrainDecision, unsure: { question: string; settlesBy: string; chance: number }, input: DecisionInput): void {
    const position = latestPosition(input.positions, decision.venueId);
    if (!position?.open || !(position.valueUsd > 0)) return; // no money there: nothing at risk, nothing to ask
    const now = Date.parse(input.now);
    if (!Number.isFinite(now)) return;
    let plan: AskPlan;
    try {
      const perHour = this.opts.feesPerHourUsd ? this.opts.feesPerHourUsd(decision.venueId, input) : feesPerHourFromLastCall(decision.venueId, input);
      const value = answerValue({
        moneyAtRiskUsd: position.valueUsd,
        chanceFearIsRight: unsure.chance,
        // Money that leaves on a fear stays out at least as long as this version's re-entry wait.
        feesLostByLeavingUsd: Math.max(0, perHour) * this.version.thresholds.reenterAfterHours,
      });
      plan = planAsk(value, this.settings.ask);
    } catch {
      return; // a sum that cannot be done is never a bid
    }
    decision.askPlan = plan;
    if (!plan.worthAsking) return;
    const windowMs = this.opts.marketWindowMs ?? MARKET_OPEN_MS;
    decision.ask = { text: unsure.question, closesAt: new Date(now + windowMs).toISOString(), settlesBy: unsure.settlesBy };
    // The owner's ruling: while a market runs, half is out. Not less, and not more because the model said so.
    decision.word = 'PARTIAL';
    decision.fractionBps = HALF_BPS;
    // The model's sentences argued for its own word; say in fixed words why the call is now PARTIAL.
    decision.reason = `${unsureNote(windowMs)} What the model saw: ${decision.reason}`;
  }
}

/**
 * A question about this venue is already open, and half came out when it opened. Nothing is asked again, and
 * a further PARTIAL would take out more than half, so it is held at STAY. LEAVE passes untouched: caution is
 * always allowed. (RE-ENTER never reaches here; the answer check refuses it.)
 */
function holdWhileMarketRuns(decision: BrainDecision): void {
  if (decision.word !== 'PARTIAL') return;
  decision.word = 'STAY';
  delete decision.fractionBps;
  decision.reason = `${HELD_NOTE} What the model saw: ${decision.reason}`;
}

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/**
 * The model's answer for each venue, read as plainly as it can be from whatever came back, so that what the
 * model said is on record even when the check refuses it. Only short text and numbers are kept.
 */
export function rawAnswers(structured: unknown): TraceAnswer[] {
  if (typeof structured !== 'object' || structured === null) return [];
  const list = Array.isArray((structured as { venues?: unknown }).venues) ? ((structured as { venues: unknown[] }).venues) : [structured];
  const out: TraceAnswer[] = [];
  for (const item of list.slice(0, 50)) {
    if (typeof item !== 'object' || item === null) continue;
    const r = item as Record<string, unknown>;
    const unsure = r.unsure as Record<string, unknown> | null | undefined;
    out.push({
      venueId: text(r.venueId, 120) || '?',
      word: text(r.word, 20) || '(no word)',
      ...(typeof r.fractionBps === 'number' ? { fractionBps: r.fractionBps } : {}),
      ...(typeof r.kind === 'string' ? { kind: text(r.kind, 20) } : {}),
      reason: text(r.reason, 2000),
      ...(unsure && typeof unsure === 'object' ? { unsure: { question: text(unsure.question, 500), chancePct: typeof unsure.chancePct === 'number' ? unsure.chancePct : NaN } } : {}),
    });
  }
  return out;
}

function latestPosition(positions: PositionState[], venueId: string): PositionState | undefined {
  let best: PositionState | undefined;
  for (const p of positions) if (p.venueId === venueId && (!best || isLater(p.at, best.at))) best = p;
  return best;
}

/** A copy the caller cannot change afterwards. Records that cannot be copied are used as they are. */
function snapshot(input: JudgementInput): JudgementInput {
  try {
    return structuredClone(input);
  } catch {
    return input;
  }
}

function feesPerHourFromLastCall(venueId: string, input: DecisionInput): number {
  let best: { at: string; fees: number } | undefined;
  for (const c of input.lastCalls) {
    const fees = c.expects?.feesGivenUpPerHourUsd;
    if (c.venueId === venueId && typeof fees === 'number' && Number.isFinite(fees) && (!best || isLater(c.at, best.at))) best = { at: c.at, fees };
  }
  return best?.fees ?? 0;
}
