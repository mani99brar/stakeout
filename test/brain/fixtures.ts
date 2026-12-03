// A canned decision input and stand-ins for the claude CLI, shared by the brain tests.
import type { Runner, RunRequest, RunResult } from '../../src/brain/runner.js';
import type { Call, DecisionInput, Signal } from '../../src/types.js';
import { AT, leash, POOL, position, profile, STABLE, venueState } from '../leash/fixtures.js';

export const LINK_FREEZE = 'https://hashscan.io/testnet/transaction/1764842400.000000001';
export const LINK_NOTICE = 'https://status.hedera.com/incidents/abc123';
export const LINK_PROFILE = 'https://hashscan.io/testnet/token/0.0.5449';
export const POLICY = 'STAY when nothing unusual is on record. LEAVE when a public record shows the money can be taken or locked.';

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
export function decisionInput(over: Partial<DecisionInput> = {}): DecisionInput {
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
}

/** The CLI's stream-json output for one run, as the real CLI shapes it. */
export function stream(parts: StreamParts = {}): string {
  const model = parts.model ?? 'claude-test-1';
  const lines: unknown[] = [];
  if (!parts.noInit) {
    lines.push({ type: 'system', subtype: 'init', tools: parts.tools ?? ['StructuredOutput'], mcp_servers: parts.mcpServers ?? [], model });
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
