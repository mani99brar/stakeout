// Asks a Claude model one question through the `claude` command-line tool and returns its structured answer.
//
// The call is boxed in on every side:
//   - the prompt travels on stdin, never on the command line;
//   - the model gets no tools, no MCP servers, no settings files, no project instructions, no saved session
//     (with `lookups`, by the owner's ruling, it gets web fetch to a short list of hosts and web search and
//     nothing else; every lookup is read from the tool's own event stream and returned with the answer);
//   - the child runs in a new empty folder and sees only a short allow-list of environment variables,
//     so nothing the parent process knows (keyring names, tokens, paths) leaks into it;
//   - it has a deadline, and the whole process group is killed when the deadline passes;
//   - only a reply that the tool marks as error-free and that carries a structured object is accepted.
// The caller still validates the object itself: the schema shapes the reply, it does not make it trustworthy.
import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { DEFAULT_GRANT, type LookupGrant, lookupFault, lookupFlags, strangerFault } from '../brain/lookups.js';
import { readStream } from '../brain/runner.js';
import type { Lookup } from '../types.js';

export interface ClaudeAsk {
  prompt: string;
  schema: Record<string, unknown>; // JSON Schema the reply must fit
  model: string;
  system?: string; // replaces the tool's default system prompt
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  timeoutMs?: number; // default 5 minutes
  maxOutputBytes?: number; // default 4 MiB
  bin?: string; // the executable; default "claude" from PATH
  /**
   * A config directory used by this caller alone. It must already hold a login, or the parent must have
   * CLAUDE_CODE_OAUTH_TOKEN set, which is then passed through by name. When absent, the tool's default
   * login is used; the flags below still keep every customization of that login out of the call.
   */
  configDir?: string;
  /**
   * Read-only lookups: web fetch on the granted hosts and web search if granted, and no other tool. `true`
   * stands for the fixed set; the agent hands in the grant it read from the leash. Default: no tools.
   */
  lookups?: boolean | LookupGrant;
}

/** The grant a call runs under, or undefined for a call without tools. */
const grantOf = (ask: Pick<ClaudeAsk, 'lookups'>): LookupGrant | undefined => (ask.lookups === true ? DEFAULT_GRANT : ask.lookups || undefined);

export interface ClaudeAnswer {
  output: Record<string, unknown>;
  models: string[]; // the model ids the tool reports having used
  durationMs: number;
  costUsd: number; // the tool's own estimate; on a subscription plan nothing is billed per call
  lookups?: Lookup[]; // every lookup the model made, in order; absent in a call without tools
}

export class ClaudeError extends Error {
  constructor(
    readonly kind: 'spawn' | 'timeout' | 'too-large' | 'exit' | 'not-json' | 'refused' | 'no-object' | 'lookups',
    message: string,
    readonly lookups: Lookup[] = [], // what a call with lookups had looked up before it failed
    /** What the tool reported the failed call cost, and for how long and on which models it ran; zero when it printed no result. */
    readonly spent: { costUsd: number; durationMs: number; models: string[] } = { costUsd: 0, durationMs: 0, models: [] },
  ) {
    super(message);
    this.name = 'ClaudeError';
  }
}

export type AskClaude = (ask: ClaudeAsk) => Promise<ClaudeAnswer>;

// The tool treats input that starts with "/" as one of its own commands, even with those commands
// switched off. A fixed first line keeps the prompt from ever being read that way.
const STDIN_HEADER = 'The task follows.\n\n';

const DEFAULT_SYSTEM = 'You are a careful analyst. Reply only in the required JSON shape.';

/** The exact arguments for one call. Exported so a test can pin them. */
export function claudeArgs(ask: ClaudeAsk): string[] {
  const args = [
    '-p',
    '--safe-mode',
    ...(ask.lookups ? lookupFlags(grantOf(ask)) : ['--tools', '']),
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--no-session-persistence',
    '--disable-slash-commands',
    // With lookups the reply is read as a stream of events: only there does each tool call show.
    ...(ask.lookups ? ['--output-format', 'stream-json', '--verbose'] : ['--output-format', 'json']),
    '--json-schema',
    JSON.stringify(ask.schema),
    '--system-prompt',
    ask.system ?? DEFAULT_SYSTEM,
    '--model',
    ask.model,
  ];
  if (ask.effort) args.push('--effort', ask.effort);
  return args;
}

/** The child's whole environment, built from an allow-list. The parent's environment is never spread. */
export function claudeEnv(ask: Pick<ClaudeAsk, 'configDir'>, parent: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = { LANG: 'C.UTF-8' };
  if (parent.PATH) env.PATH = parent.PATH;
  if (parent.HOME) env.HOME = parent.HOME;
  if (ask.configDir) {
    env.CLAUDE_CONFIG_DIR = ask.configDir;
    if (parent.CLAUDE_CODE_OAUTH_TOKEN) env.CLAUDE_CODE_OAUTH_TOKEN = parent.CLAUDE_CODE_OAUTH_TOKEN;
  }
  return env;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Reads the tool's reply envelope. Exported for tests. */
export function readEnvelope(stdout: string): ClaudeAnswer {
  let envelope: unknown;
  try {
    envelope = JSON.parse(stdout);
  } catch {
    throw new ClaudeError('not-json', 'the claude tool did not print JSON');
  }
  if (!isRecord(envelope) || envelope.type !== 'result') throw new ClaudeError('not-json', 'the claude tool printed no result');
  // `subtype` reads "success" even for a failed call, so `is_error` is the only field trusted here.
  if (envelope.is_error !== false) {
    const said = typeof envelope.result === 'string' ? envelope.result.slice(0, 200) : 'no reason given';
    throw new ClaudeError('refused', `the claude tool reported an error: ${said}`);
  }
  if (!isRecord(envelope.structured_output)) throw new ClaudeError('no-object', 'the reply carried no structured object');
  return {
    output: envelope.structured_output,
    models: isRecord(envelope.modelUsage) ? Object.keys(envelope.modelUsage) : [],
    durationMs: typeof envelope.duration_ms === 'number' ? envelope.duration_ms : 0,
    costUsd: typeof envelope.total_cost_usd === 'number' ? envelope.total_cost_usd : 0,
  };
}

/**
 * Reads the reply of a call with lookups: the stream of events the tool printed. The answer counts only when
 * the run stayed inside the fence (see lookupFault) and, when `model` is given, was that model's own clean
 * answer (see strangerFault), as the deep review requires of its run. The lookups are returned either way:
 * with the answer, or on the error, which also carries what the failed call cost. Exported for tests.
 */
export function readLookupReply(stdout: string, now: () => Date = () => new Date(), model?: string, grant: LookupGrant = DEFAULT_GRANT): ClaudeAnswer {
  const report = readStream(stdout);
  const at = now().toISOString();
  const lookups = report.lookups.map((l) => ({ ...l, at: l.at || at }));
  const results = stdout.split('\n').filter((line) => line.trim().startsWith('{') && /"type"\s*:\s*"result"/.test(line));
  try {
    if (results.length !== 1) throw new ClaudeError('not-json', 'the claude tool printed no result, or more than one');
    const answer = readEnvelope(results[0] as string);
    const fault = lookupFault(report, grant) ?? report.conflict ?? (model === undefined ? null : strangerFault(report, model));
    if (fault) throw new ClaudeError('lookups', `the call with lookups cannot be used: ${fault}`);
    return { ...answer, lookups };
  } catch (err) {
    if (err instanceof ClaudeError) throw new ClaudeError(err.kind, err.message, lookups, spentIn(results));
    throw err;
  }
}

/** What a printed result says the call cost, read without trusting anything else of it. */
function spentIn(results: string[]): { costUsd: number; durationMs: number; models: string[] } {
  const spent = { costUsd: 0, durationMs: 0, models: [] as string[] };
  for (const line of results) {
    try {
      const ev: unknown = JSON.parse(line);
      if (!isRecord(ev)) continue;
      if (typeof ev.total_cost_usd === 'number' && Number.isFinite(ev.total_cost_usd) && ev.total_cost_usd > 0) spent.costUsd += ev.total_cost_usd;
      if (typeof ev.duration_ms === 'number' && Number.isFinite(ev.duration_ms) && ev.duration_ms > 0) spent.durationMs += ev.duration_ms;
      if (isRecord(ev.modelUsage)) for (const m of Object.keys(ev.modelUsage)) if (!spent.models.includes(m)) spent.models.push(m);
    } catch {
      // not a result that can be read: it adds nothing
    }
  }
  return spent;
}

export const askClaude: AskClaude = (ask) => {
  const timeoutMs = ask.timeoutMs ?? 5 * 60_000;
  const maxBytes = ask.maxOutputBytes ?? 4 * 1024 * 1024;
  const cwd = mkdtempSync(join(tmpdir(), 'stakeout-ask-'));

  return new Promise<ClaudeAnswer>((resolve, reject) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let size = 0;

    // `detached` gives the child its own process group, so the deadline can stop anything it started too.
    let child: ChildProcessByStdio<Writable, Readable, null>;
    try {
      child = spawn(ask.bin ?? 'claude', claudeArgs(ask), {
        cwd,
        env: claudeEnv(ask),
        stdio: ['pipe', 'pipe', 'ignore'],
        detached: true,
      });
    } catch (err) {
      rmSync(cwd, { recursive: true, force: true });
      reject(new ClaudeError('spawn', `the claude tool could not start: ${err instanceof Error ? err.message : String(err)}`));
      return;
    }

    const stop = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const finish = (err: ClaudeError | null, answer?: ClaudeAnswer): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rmSync(cwd, { recursive: true, force: true });
      if (err) reject(err);
      else resolve(answer as ClaudeAnswer);
    };
    const timer = setTimeout(() => {
      stop();
      // What a call with lookups had looked up before it ran out of time stays on record.
      const made = ask.lookups ? readStream(Buffer.concat(chunks).toString('utf8')).lookups.map((l) => ({ ...l, at: l.at || new Date().toISOString() })) : [];
      finish(new ClaudeError('timeout', `the claude tool gave no answer within ${timeoutMs} ms`, made));
    }, timeoutMs);

    child.on('error', (err) => finish(new ClaudeError('spawn', `the claude tool could not start: ${err.message}`)));
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        stop();
        finish(new ClaudeError('too-large', `the claude tool printed more than ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    child.on('close', (code) => {
      if (settled) return;
      let answer: ClaudeAnswer;
      try {
        const printed = Buffer.concat(chunks).toString('utf8');
        answer = ask.lookups ? readLookupReply(printed, undefined, ask.model, grantOf(ask)) : readEnvelope(printed);
      } catch (err) {
        // A failed call exits non-zero and still prints an envelope that says why; prefer that reason.
        if (err instanceof ClaudeError && (err.kind !== 'not-json' || code === 0)) finish(err);
        else finish(new ClaudeError('exit', `the claude tool exited with code ${String(code)}`, err instanceof ClaudeError ? err.lookups : [], err instanceof ClaudeError ? err.spent : undefined));
        return;
      }
      if (code !== 0) finish(new ClaudeError('exit', `the claude tool exited with code ${String(code)}`, answer.lookups ?? [], { costUsd: answer.costUsd, durationMs: answer.durationMs, models: answer.models }));
      else finish(null, answer);
    });
    child.stdin.on('error', () => undefined); // a child that died early closes its stdin; `close` reports it
    child.stdin.end(STDIN_HEADER + ask.prompt, 'utf8');
  });
};
