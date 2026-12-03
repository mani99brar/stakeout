// The model's judgement, asked through the claude CLI running as a child process.
//
// The child has no tools: it can only return one answer in a fixed shape. That answer is checked here
// before it becomes a decision, and anything that goes wrong on the way (no answer, a late answer, a usage
// limit, an answer that fails a check) ends in a labelled rule decision that changes nothing.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Brain, Decision, DecisionInput, PositionState } from '../types.js';
import { type FailureCause, ruleDecision } from './fallback.js';
import { hashTemplate, loadTemplate, type Mode, renderPrompt, venuesInPlay } from './prompt.js';
import { type Runner, readStream, spawnRunner, type StreamReport } from './runner.js';
import { isLater } from '../leash/value.js';
import { answerSchema } from './schema.js';
import { type BrainSettings, DEFAULT_SETTINGS } from './settings.js';
import { checkAnswer } from './validate.js';
import { type AskPlan, answerValue, planAsk } from './value.js';

/** A decision, plus the sums behind a question when one is asked. */
export type BrainDecision = Decision & { askPlan?: AskPlan };

/** What one call looked like from outside. Holds names and counts only, never a secret. */
export interface BrainTrace {
  mode: Mode;
  seconds: number;
  attempts: number;
  cause?: FailureCause; // set when the model's answer was not used
  detail?: string; // which check failed, for the operator's own log
  flags: string[]; // the child's arguments, without the schema's text
  envNames: string[]; // the names of the variables the child received
  childTools: string[]; // what the child said it could use
  childServers: string[];
  toolCalls: string[];
  model: string; // the model the child resolved
  costUsd: number;
}

export interface ClaudeBrainOptions {
  settings?: Partial<BrainSettings>;
  runner?: Runner;
  template?: string; // the prompt template, when not the one on disk
  parentEnv?: Record<string, string | undefined>; // where PATH, HOME and the login token are read from
  /** Fees the position earns per hour, used to price a cautious exit. Default: the last call's own estimate, else 0. */
  feesPerHourUsd?: (venueId: string, input: DecisionInput) => number;
  onTrace?: (trace: BrainTrace) => void;
}

// The one tool the child may report: the channel the CLI itself uses to hand back the structured answer.
const ANSWER_TOOL = 'StructuredOutput';
const MARKET_OPEN_MS = 60 * 60 * 1000; // a question stays open one hour
const HALF_BPS = 5000; // while a market runs, half comes out
const UNSURE_NOTE = 'I cannot tell, and a better answer is worth paying for: I am asking a market, open for one hour, and at least half comes out while it runs.';
// Variables a network may need to reach the provider. Nothing else of the parent's environment passes.
const NETWORK_VARS = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'];
const TOKEN_VAR = 'CLAUDE_CODE_OAUTH_TOKEN';
const REFUSED = /safeguards flagged|anthropic\.com\/legal\/aup/i;
const LIMIT = /usage limit|rate limit|limit reached|quota|too many requests|overloaded/i;

class Failed extends Error {
  constructor(
    readonly cause: FailureCause,
    readonly detail: string,
  ) {
    super(detail);
  }
}

export class ClaudeBrain implements Brain {
  readonly settings: BrainSettings;
  readonly promptHash: string;
  private readonly template: string;
  private readonly runner: Runner;
  private readonly parentEnv: Record<string, string | undefined>;
  private readonly opts: ClaudeBrainOptions;

  constructor(opts: ClaudeBrainOptions = {}) {
    this.opts = opts;
    this.settings = { ...DEFAULT_SETTINGS, ...opts.settings, ask: { ...DEFAULT_SETTINGS.ask, ...opts.settings?.ask } };
    this.template = opts.template ?? loadTemplate();
    this.promptHash = hashTemplate(this.template);
    this.runner = opts.runner ?? spawnRunner;
    this.parentEnv = opts.parentEnv ?? process.env;
  }

  screen(input: DecisionInput): Promise<BrainDecision> {
    return this.decide('screen', input);
  }

  review(input: DecisionInput): Promise<BrainDecision> {
    return this.decide('review', input);
  }

  /** Never throws: every failure becomes a rule decision. */
  private async decide(mode: Mode, input: DecisionInput): Promise<BrainDecision> {
    const started = Date.now();
    const trace: BrainTrace = { mode, seconds: 0, attempts: 0, flags: [], envNames: [], childTools: [], childServers: [], toolCalls: [], model: '', costUsd: 0 };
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
    trace.seconds = (Date.now() - started) / 1000;
    try {
      this.opts.onTrace?.(trace);
    } catch {
      // a listener's fault is not the decision's
    }
    return decision;
  }

  private async ask(mode: Mode, given: DecisionInput, trace: BrainTrace): Promise<BrainDecision> {
    // The answer is checked against the records the model was shown, so they are copied before the child
    // starts: a record the caller adds while the child runs is not one the model may cite.
    const input = snapshot(given);
    const prompt = renderPrompt(this.template, mode, input);
    const schema = JSON.stringify(answerSchema(venuesInPlay(input)));
    const model = mode === 'screen' ? this.settings.screenModel : this.settings.reviewModel;
    const timeoutMs = mode === 'screen' ? this.settings.screenTimeoutMs : this.settings.reviewTimeoutMs;
    const flags = [
      '-p',
      '--safe-mode',
      '--tools',
      '',
      '--strict-mcp-config',
      '--setting-sources',
      '',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--model',
      model,
      '--output-format',
      'stream-json',
      '--verbose',
      '--json-schema',
    ];
    trace.flags = [...flags, '<schema>'];

    const deadline = Date.now() + timeoutMs;
    let report: StreamReport | undefined;
    // One more try only when the provider declined the request, which is known to happen at random.
    for (let attempt = 1; attempt <= 2; attempt++) {
      trace.attempts = attempt;
      const left = deadline - Date.now();
      if (left <= 0) throw new Failed('timeout', 'no time left for another try');
      try {
        report = await this.runOnce([...flags, schema], prompt.text, left, trace);
        break;
      } catch (e) {
        if (!(e instanceof Failed && e.cause === 'refused' && attempt === 1)) throw e;
      }
    }
    if (!report?.result || !report.init) throw new Failed('cli-error', 'no report');

    const checked = checkAnswer(report.result.structured, input);
    if (!checked.ok) throw new Failed('invalid-answer', checked.why);

    const decision: BrainDecision = {
      venueId: checked.venueId,
      word: checked.word,
      ...(checked.fractionBps === undefined ? {} : { fractionBps: checked.fractionBps }),
      reason: checked.reason,
      kind: checked.kind,
      evidence: checked.evidence,
      decidedBy: { by: 'model', model: report.init.model, promptHash: this.promptHash },
      ...(mode === 'screen' && checked.needsDeepReview ? { needsDeepReview: true } : {}),
    };
    if (checked.unsure) this.weighQuestion(decision, checked.unsure, input);
    return decision;
  }

  /** Starts the child once and returns its report, or throws the reason it cannot be used. */
  private async runOnce(args: string[], stdin: string, timeoutMs: number, trace: BrainTrace): Promise<StreamReport> {
    const dir = mkdtempSync(join(tmpdir(), 'stakeout-brain-'));
    try {
      const cwd = join(dir, 'cwd');
      mkdirSync(cwd);
      const env = this.childEnv(dir);
      trace.envNames = Object.keys(env).sort();
      const run = await this.runner({ bin: this.settings.bin, args, stdin, env, cwd, timeoutMs });
      if (run.spawnError) throw new Failed('spawn-failed', run.spawnError);
      if (run.timedOut) throw new Failed('timeout', `no answer within ${Math.round(timeoutMs / 1000)} s`);
      if (run.tooMuchOutput) throw new Failed('cli-error', 'the child was stopped for writing too much');

      const report = readStream(run.stdout);
      trace.childTools = report.init?.tools ?? [];
      trace.childServers = report.init?.mcpServers ?? [];
      trace.toolCalls = report.toolCalls;
      trace.model = report.init?.model ?? '';
      trace.costUsd = report.result?.costUsd ?? 0;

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
      const extraTools = report.init.tools.filter((t) => t !== ANSWER_TOOL);
      if (extraTools.length) throw new Failed('tools-present', `the child has tools: ${extraTools.join(', ')}`);
      if (report.init.mcpServers.length) throw new Failed('tools-present', 'the child has a tool server');
      const extraCalls = report.toolCalls.filter((t) => t !== ANSWER_TOOL);
      if (extraCalls.length) throw new Failed('tools-present', `the model called: ${extraCalls.join(', ')}`);
      // A fallback model can answer in silence; only the model the child resolved at the start counts.
      const base = (m: string) => m.replace(/\[.*\]$/, '');
      if (!report.init.model || r.models.some((m) => base(m) !== base(report.init!.model))) {
        throw new Failed('other-model', 'a model other than the configured one produced the answer');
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
   * attach the question and take half out while it runs. Otherwise the model's own cautious word stands.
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
        feesLostByLeavingUsd: Math.max(0, perHour) * this.settings.hoursOutIfLeaving,
      });
      plan = planAsk(value, this.settings.ask);
    } catch {
      return; // a sum that cannot be done is never a bid
    }
    decision.askPlan = plan;
    if (!plan.worthAsking) return;
    decision.ask = { text: unsure.question, closesAt: new Date(now + MARKET_OPEN_MS).toISOString(), settlesBy: unsure.settlesBy };
    decision.word = 'PARTIAL';
    decision.fractionBps = Math.max(HALF_BPS, decision.fractionBps ?? 0);
    // The model's sentences argued for its own word; say in fixed words why the call is now PARTIAL.
    decision.reason = `${UNSURE_NOTE} What the model saw: ${decision.reason}`;
  }
}

function latestPosition(positions: PositionState[], venueId: string): PositionState | undefined {
  let best: PositionState | undefined;
  for (const p of positions) if (p.venueId === venueId && (!best || isLater(p.at, best.at))) best = p;
  return best;
}

/** A copy the caller cannot change afterwards. Records that cannot be copied are used as they are. */
function snapshot(input: DecisionInput): DecisionInput {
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
