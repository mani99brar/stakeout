// Runs the claude CLI as a child process and reads what it reports about itself.
//
// The child is started without a shell, in an empty working directory, with an environment built from
// nothing, and is killed if it runs past its time. Its output is a stream of JSON events: the first says
// which tools it has, the last carries the answer.
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

export interface RunRequest {
  bin: string;
  args: string[];
  stdin: string;
  env: Record<string, string>;
  cwd: string;
  timeoutMs: number;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  spawnError?: string;
  tooMuchOutput?: boolean; // the child was stopped for writing more than it may; what was read is not complete
}

export type Runner = (req: RunRequest) => Promise<RunResult>;

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export const spawnRunner: Runner = (req) =>
  new Promise<RunResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let timedOut = false;
    let tooMuchOutput = false;
    let done = false;
    // One decoder per stream: a character whose bytes arrive in two chunks is still read as one character.
    const decoders = { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') };
    const finish = (r: Partial<RunResult>) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stdout += decoders.out.end();
      stderr += decoders.err.end();
      resolve({ stdout, stderr, exitCode: null, timedOut, ...(tooMuchOutput ? { tooMuchOutput } : {}), ...r });
    };

    let child: ReturnType<typeof spawn>;
    try {
      // detached: the child leads its own process group, so the whole group can be stopped at once.
      child = spawn(req.bin, req.args, { cwd: req.cwd, env: req.env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ stdout, stderr, exitCode: null, timedOut: false, spawnError: errorName(e) });
      return;
    }
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, req.timeoutMs);

    const take = (which: 'out' | 'err') => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        tooMuchOutput = true;
        return kill();
      }
      if (which === 'out') stdout += decoders.out.write(chunk);
      else stderr += decoders.err.write(chunk);
    };
    child.stdout?.on('data', take('out'));
    child.stderr?.on('data', take('err'));
    child.on('error', (e) => finish({ spawnError: errorName(e) }));
    child.on('close', (code) => finish({ exitCode: code }));
    // The child may exit before it reads its input; that shows up as its exit code, not as a crash here.
    child.stdin?.on('error', () => {});
    child.stdin?.end(req.stdin);
  });

const errorName = (e: unknown): string => (e instanceof Error ? ((e as NodeJS.ErrnoException).code ?? e.name) : 'error');

// ---------- reading the event stream ----------

export interface StreamReport {
  // Every tool and server named by any start-up event: a second event can add to the list, never clear it.
  init?: { tools: string[]; mcpServers: string[]; model: string };
  conflict?: string; // set when the stream says two different things, so neither can be trusted
  toolCalls: string[]; // the name of every tool the model called
  result?: {
    isError: boolean;
    subtype: string;
    apiError: string;
    apiStatus: number | null;
    text: string;
    structured: unknown;
    models: string[]; // every model that produced tokens
    costUsd: number;
  };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const names = (v: unknown): string[] =>
  Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : isObject(x) ? str(x.name) || 'unnamed' : 'unnamed')) : ['unreadable'];

/**
 * Reads the CLI's stream-json output. Lines that are not JSON are skipped; a missing event stays missing.
 * A later event never quietly replaces an earlier one: tool lists add up, and two start-up events that name
 * different models, or two result events, are reported as a conflict.
 */
export function readStream(stdout: string): StreamReport {
  const report: StreamReport = { toolCalls: [] };
  for (const line of stdout.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    let ev: unknown;
    try {
      ev = JSON.parse(t);
    } catch {
      continue;
    }
    if (!isObject(ev)) continue;
    if (ev.type === 'system' && ev.subtype === 'init') {
      const next = { tools: names(ev.tools), mcpServers: names(ev.mcp_servers), model: str(ev.model) };
      if (!report.init) {
        report.init = next;
      } else {
        if (next.model !== report.init.model) report.conflict = 'two start-up events name different models';
        report.init.tools = [...new Set([...report.init.tools, ...next.tools])];
        report.init.mcpServers = [...new Set([...report.init.mcpServers, ...next.mcpServers])];
      }
    } else if (ev.type === 'assistant' && isObject(ev.message) && Array.isArray(ev.message.content)) {
      for (const part of ev.message.content) {
        if (isObject(part) && typeof part.type === 'string' && part.type.endsWith('tool_use')) report.toolCalls.push(str(part.name) || 'unnamed');
      }
    } else if (ev.type === 'result') {
      if (report.result) report.conflict = 'more than one result event';
      report.result = {
        isError: ev.is_error !== false,
        subtype: str(ev.subtype),
        apiError: str(ev.api_error),
        apiStatus: typeof ev.api_error_status === 'number' ? ev.api_error_status : null,
        text: str(ev.result),
        structured: ev.structured_output,
        models: isObject(ev.modelUsage) ? Object.keys(ev.modelUsage) : [],
        costUsd: typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : 0,
      };
    }
  }
  return report;
}
