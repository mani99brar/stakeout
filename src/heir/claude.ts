// Asks a Claude model one question through the `claude` command-line tool and returns its structured answer.
//
// The call is boxed in on every side:
//   - the prompt travels on stdin, never on the command line;
//   - the model gets no tools, no MCP servers, no settings files, no project instructions, no saved session;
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
}

export interface ClaudeAnswer {
  output: Record<string, unknown>;
  models: string[]; // the model ids the tool reports having used
  durationMs: number;
  costUsd: number; // the tool's own estimate; on a subscription plan nothing is billed per call
}

export class ClaudeError extends Error {
  constructor(
    readonly kind: 'spawn' | 'timeout' | 'too-large' | 'exit' | 'not-json' | 'refused' | 'no-object',
    message: string,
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
    '--tools',
    '',
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--no-session-persistence',
    '--disable-slash-commands',
    '--output-format',
    'json',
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
      finish(new ClaudeError('timeout', `the claude tool gave no answer within ${timeoutMs} ms`));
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
        answer = readEnvelope(Buffer.concat(chunks).toString('utf8'));
      } catch (err) {
        // A failed call exits non-zero and still prints an envelope that says why; prefer that reason.
        if (err instanceof ClaudeError && (err.kind !== 'not-json' || code === 0)) finish(err);
        else finish(new ClaudeError('exit', `the claude tool exited with code ${String(code)}`));
        return;
      }
      if (code !== 0) finish(new ClaudeError('exit', `the claude tool exited with code ${String(code)}`));
      else finish(null, answer);
    });
    child.stdin.on('error', () => undefined); // a child that died early closes its stdin; `close` reports it
    child.stdin.end(STDIN_HEADER + ask.prompt, 'utf8');
  });
};
