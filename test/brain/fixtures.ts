// A canned decision input and stand-ins for the claude CLI, shared by the brain tests.
import type { JudgementInput } from '../../src/brain/prompt.js';
import type { Runner, RunRequest, RunResult } from '../../src/brain/runner.js';
import { GENESIS } from '../../src/heir/genesis.js';
import { type BrainVersion, makeVersion } from '../../src/heir/version.js';
import type { Call, Question, Signal, Thresholds } from '../../src/types.js';
import { AT, leash, POOL, position, profile, STABLE, venueState } from '../leash/fixtures.js';

export const LINK_FREEZE = 'https://hashscan.io/testnet/transaction/1764842400.000000001';
export const LINK_NOTICE = 'https://status.hedera.com/incidents/abc123';
export const LINK_PROFILE = 'https://hashscan.io/testnet/token/0.0.5449';
export const POLICY = 'STAY when nothing unusual is on record. LEAVE when a public record shows the money can be taken or locked.';

/** The model name the stand-in CLI reports unless a test says otherwise. */
export const TEST_MODEL = 'claude-test-1';

/** A version of the judgement for tests: the first version's template and thresholds, on a made-up model. */
export function testVersion(over: { model?: string; promptTemplate?: string; thresholds?: Partial<Thresholds> } = {}): BrainVersion {
  return makeVersion({
    promptTemplate: over.promptTemplate ?? GENESIS.promptTemplate,
    thresholds: { ...structuredClone(GENESIS.thresholds), ...over.thresholds },
    model: over.model ?? TEST_MODEL,
  });
}

/** A question the agent already has open in a market. */
export function openQuestion(venueId: string = POOL, over: Partial<Question> = {}): Question {
  return {
    id: 'q-1',
    venueId,
    text: 'Will the freeze key be used on the pool before 11:00 UTC?',
    opensAt: '2026-12-04T09:40:00.000Z',
    closesAt: '2026-12-04T10:40:00.000Z',
    settlesBy: 'The token page on HashScan',
    holdingCall: 'PARTIAL',
    rule: { yesMeans: 'danger', leaveIfYesPctAtLeast: 60 },
    answerValueUsd: 40,
    valueNote: '$200.00 at risk x 20% chance the fear is right = $40.00',
    rewardUsd: 19.75,
    ...over,
  };
}

export function signal(over: Partial<Signal> = {}): Signal {
  return {
    id: 'token-keys:1764842400.000000001',
    at: AT,
    watcher: 'token-keys',
    venueId: POOL,
    severity: 'unusual',
    summary: 'The freeze key of a token in the pool was used on one account.',
    evidence: [{ what: 'Freeze transaction', url: LINK_FREEZE, at: AT }],
    ...over,
  };
}

export function lastCall(over: Partial<Call> = {}): Call {
  return {
    seq: 7,
    at: '2026-12-04T09:55:00.000Z',
    venueId: POOL,
    word: 'STAY',
    reason: 'Nothing unusual on record.',
    kind: 'security',
    evidence: [{ what: 'Status page', url: LINK_NOTICE }],
    decidedBy: { by: 'rule', rule: 'model-unavailable' },
    policyHash: 'policy-hash',
    leashVersion: 1,
    ...over,
  };
}

/** The agent holds $200 in POOL; STABLE is allowed and empty; one unusual signal is new. */
export function decisionInput(over: Partial<JudgementInput> = {}): JudgementInput {
  const pool = profile(POOL, 'B', 'moving');
  pool.factors = [{ key: 'token-admin-keys', finding: 'The dollar token has a freeze key.', concern: 'medium', evidence: [{ what: 'Token page', url: LINK_PROFILE }] }];
  return {
    now: AT,
    policy: POLICY,
    leash: leash(),
    profiles: [pool, profile(STABLE, 'A', 'steady')],
    positions: [position(POOL, 200, { holdings: [{ token: '0.0.5449', amount: 100_000_000n }] })],
    venues: [venueState(POOL), venueState(STABLE)],
    signals: [signal()],
    lastCalls: [lastCall()],
    ...over,
  };
}

export const answer = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  venueId: POOL,
  word: 'STAY',
  fractionBps: null,
  kind: 'security',
  reason: 'The freeze was on one unrelated account; nothing can take the money.',
  evidence: [LINK_FREEZE],
  needsDeepReview: false,
  unsure: null,
  ...over,
});

export interface StreamParts {
  tools?: unknown;
  mcpServers?: unknown;
  model?: string;
  toolCalls?: string[];
  structured?: unknown;
  result?: Record<string, unknown>; // overrides fields of the result event
  models?: string[];
  noInit?: boolean;
  noResult?: boolean;
  init?: Record<string, unknown>; // overrides fields of the start-up event
}

/** What a clean launch of the CLI reports besides its tools: its own agents and plugins, and nothing a user added. */
export const CLEAN_INIT = {
  slash_commands: [],
  skills: [],
  agents: ['claude', 'Explore', 'general-purpose', 'Plan'],
  plugins: [{ name: 'cc-plugin-sec-default', path: 'builtin', source: 'cc-plugin-sec-default@builtin' }],
  apiKeySource: 'none',
};

/** The CLI's stream-json output for one run, as the real CLI shapes it. */
export function stream(parts: StreamParts = {}): string {
  const model = parts.model ?? TEST_MODEL;
  const lines: unknown[] = [];
  if (!parts.noInit) {
    lines.push({ type: 'system', subtype: 'init', tools: parts.tools ?? ['StructuredOutput'], mcp_servers: parts.mcpServers ?? [], model, ...CLEAN_INIT, ...parts.init });
  }
  for (const name of parts.toolCalls ?? ['StructuredOutput']) {
    lines.push({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: {} }] } });
  }
  if (!parts.noResult) {
    const usage: Record<string, unknown> = {};
    for (const m of parts.models ?? [model]) usage[m] = { outputTokens: 10 };
    lines.push({
      type: 'result',
      subtype: 'success',
      is_error: false,
      api_error: null,
      api_error_status: null,
      result: '',
      structured_output: 'structured' in parts ? parts.structured : answer(),
      modelUsage: usage,
      total_cost_usd: 0.01,
      ...parts.result,
    });
  }
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}

export interface Recorded {
  requests: RunRequest[];
  seen: { configDirEntries?: string[]; cwdEntries?: string[] }[];
}

/** A runner that never starts a process: it records each request and replies with the given outputs in turn. */
export function fakeRunner(replies: (Partial<RunResult> | ((req: RunRequest) => Partial<RunResult>))[], inspect?: (req: RunRequest) => void): { runner: Runner; recorded: Recorded } {
  const recorded: Recorded = { requests: [], seen: [] };
  let i = 0;
  const runner: Runner = async (req) => {
    recorded.requests.push(req);
    inspect?.(req);
    const next = replies[Math.min(i++, replies.length - 1)]!;
    const reply = typeof next === 'function' ? next(req) : next;
    return { stdout: '', stderr: '', exitCode: 0, timedOut: false, ...reply };
  };
  return { runner, recorded };
}
