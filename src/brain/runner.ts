// Runs the claude CLI as a child process and reads what it reports about itself.
//
// The child is started without a shell, in an empty working directory, with an environment built from
// nothing, and is killed if it runs past its time. Its output is a stream of JSON events: the first says
// which tools it has, the last carries the answer.
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import type { Lookup } from '../types.js';
import { ANSWER_TOOL, cleanTarget, redirectTarget } from './lookups.js';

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

/** What the child says about itself when it starts. Every list holds names only. */
export interface InitReport {
  tools: string[];
  mcpServers: string[];
  model: string;
  // Customizations a user's settings could bring in. A clean launch reports none of them.
  slashCommands: string[];
  skills: string[];
  plugins: string[]; // plugins that are not built into the CLI itself
  agents: string[]; // reported for the record; the CLI lists its built-in agents here even with no tools
  apiKeySource: string; // what the CLI says it authenticates with besides its login; for the record
}

export interface StreamReport {
  // Every tool, server and customization named by any start-up event: a second event can add to a list, never clear it.
  init?: InitReport;
  conflict?: string; // set when the stream says two different things, so neither can be trusted
  toolCalls: string[]; // the name of every tool the model called
  /** Every web fetch and web search the model made, in order, each with its fate. Empty in a run without tools. */
  lookups: Lookup[];
  /**
   * How many different answers the CLI accepted from the model. An answer the CLI sent back for not fitting
   * the schema is not counted: the model then tries again, and that is one answer. Two accepted answers that
   * differ cannot both be the model's word.
   */
  answers: number;
  authors: string[]; // every model that wrote a turn of the conversation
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
// For lists an older CLI may not report at all: absent means nothing was reported, anything else must be a list.
const namesIfGiven = (v: unknown): string[] => (v === undefined ? [] : names(v));
// A plugin counts as the CLI's own only when the CLI itself marks it built in; any other entry is named.
const addedPlugins = (v: unknown): string[] =>
  v === undefined ? [] : Array.isArray(v) ? v.filter((x) => !(isObject(x) && x.path === 'builtin')).map((x) => (isObject(x) ? str(x.name) || 'unnamed' : typeof x === 'string' ? x : 'unnamed')) : ['unreadable'];
const isoTime = (v: unknown): boolean => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(v);
const union = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])];

/**
 * Reads the CLI's stream-json output. Lines that are not JSON are skipped; a missing event stays missing.
 * A later event never quietly replaces an earlier one: tool lists add up, and two start-up events that name
 * different models, or two result events, are reported as a conflict.
 */
export function readStream(stdout: string): StreamReport {
  const report: StreamReport = { toolCalls: [], lookups: [], answers: 0, authors: [] };
  const open = new Map<string, Lookup>(); // lookups asked for and not yet answered, by the tool call's id
  const answersSeen = new Map<string, string>(); // the answers handed back: tool call id -> the answer's text
  const answersRefused = new Set<string>(); // the ids of those the CLI sent back
  let lastAt = '';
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
      const next: InitReport = {
        tools: names(ev.tools),
        mcpServers: names(ev.mcp_servers),
        model: str(ev.model),
        slashCommands: namesIfGiven(ev.slash_commands),
        skills: namesIfGiven(ev.skills),
        plugins: addedPlugins(ev.plugins),
        agents: namesIfGiven(ev.agents),
        apiKeySource: ev.apiKeySource === undefined ? 'none' : str(ev.apiKeySource) || 'unreadable',
      };
      if (!report.init) {
        report.init = next;
      } else {
        const first = report.init;
        if (next.model !== first.model) report.conflict = 'two start-up events name different models';
        if (next.apiKeySource !== first.apiKeySource) report.conflict = 'two start-up events name different key sources';
        for (const list of ['tools', 'mcpServers', 'slashCommands', 'skills', 'plugins', 'agents'] as const) first[list] = union(first[list], next[list]);
      }
    } else if (ev.type === 'assistant' && isObject(ev.message) && Array.isArray(ev.message.content)) {
      if (str(ev.message.model) && !report.authors.includes(str(ev.message.model))) report.authors.push(str(ev.message.model));
      if (isoTime(ev.timestamp)) lastAt = str(ev.timestamp);
      for (const part of ev.message.content) {
        if (!(isObject(part) && typeof part.type === 'string' && part.type.endsWith('tool_use'))) continue;
        const name = str(part.name) || 'unnamed';
        report.toolCalls.push(name);
        const given = isObject(part.input) ? part.input : {};
        if (name === ANSWER_TOOL) answersSeen.set(str(part.id) || `unnamed-${answersSeen.size}`, JSON.stringify(part.input ?? null));
        if (name !== 'WebFetch' && name !== 'WebSearch') continue;
        // A lookup counts from the moment it is asked for. Until its result is seen it is not known to have
        // worked: a run cut short leaves it 'failed'.
        const lookup: Lookup = name === 'WebFetch' ? { tool: 'fetch', target: cleanTarget(given.url), at: lastAt, outcome: 'failed' } : { tool: 'search', target: cleanTarget(given.query), at: lastAt, outcome: 'failed' };
        report.lookups.push(lookup);
        if (str(part.id)) open.set(str(part.id), lookup);
      }
    } else if (ev.type === 'user' && isObject(ev.message) && Array.isArray(ev.message.content)) {
      // The result of a tool call. The CLI says beside it whether its permission rules let the call run.
      const meta = Array.isArray(ev.tool_result_meta) ? ev.tool_result_meta.filter(isObject) : [];
      for (const part of ev.message.content) {
        if (!isObject(part) || part.type !== 'tool_result') continue;
        if (part.is_error === true && answersSeen.has(str(part.tool_use_id))) answersRefused.add(str(part.tool_use_id));
        const lookup = open.get(str(part.tool_use_id));
        if (!lookup) continue;
        open.delete(str(part.tool_use_id));
        const m = meta.find((x) => x.id === part.tool_use_id);
        const rejected = m !== undefined && (m.non_execution_kind !== undefined || (isObject(m.permission_decision) && m.permission_decision.decision === 'reject'));
        lookup.outcome = rejected ? 'refused' : part.is_error === true ? 'failed' : 'ok';
        if (isoTime(ev.timestamp)) lookup.at = str(ev.timestamp);
        // The CLI names the address a fetch really read. Where that is not the one asked for (a redirect),
        // both are kept, and the check of the allowed hosts then sees an address that is not on the list.
        const read = isObject(ev.tool_use_result) ? str(ev.tool_use_result.url) : '';
        if (lookup.tool === 'fetch' && read && cleanTarget(read) !== lookup.target) lookup.target = redirectTarget(lookup.target, read);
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
      // The CLI's own list of calls its rules denied: a lookup named there was refused, whatever else was read.
      for (const d of Array.isArray(ev.permission_denials) ? ev.permission_denials : []) {
        if (!isObject(d) || !isObject(d.tool_input)) continue;
        const target = cleanTarget(d.tool_name === 'WebFetch' ? d.tool_input.url : d.tool_input.query);
        for (const l of report.lookups) if (l.target === target && l.tool === (d.tool_name === 'WebFetch' ? 'fetch' : 'search') && l.outcome !== 'ok') l.outcome = 'refused';
      }
    }
  }
  report.answers = new Set([...answersSeen].filter(([id]) => !answersRefused.has(id)).map(([, said]) => said)).size;
  return report;
}
