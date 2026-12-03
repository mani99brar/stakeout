// These tests start a real child process: a small stand-in for the claude CLI that lives beside this file.
// They need no network.
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { type BrainTrace, ClaudeBrain } from '../../src/brain/claude-brain.js';
import { readStream, spawnRunner } from '../../src/brain/runner.js';
import { POOL } from '../leash/fixtures.js';
import { decisionInput } from './fixtures.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
const PARENT = { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_CODE_OAUTH_TOKEN: 'a-test-token', SECRET_OF_THE_PARENT: 'must-not-pass' };

function brain(model: string, over: { parentEnv?: Record<string, string | undefined>; screenTimeoutMs?: number } = {}) {
  const traces: BrainTrace[] = [];
  const b = new ClaudeBrain({
    settings: { bin: FAKE, screenModel: model, screenTimeoutMs: over.screenTimeoutMs ?? 20_000 },
    parentEnv: over.parentEnv ?? PARENT,
    onTrace: (t) => traces.push(t),
  });
  return { b, traces };
}

describe('the child process, end to end', () => {
  it('returns the model\'s decision through the real spawn path', async () => {
    const { b, traces } = brain('fake-ok');
    const d = await b.screen(decisionInput());
    expect(d).toMatchObject({ venueId: POOL, word: 'STAY', decidedBy: { by: 'model', model: 'fake-ok' } });
    expect(traces[0]).toMatchObject({ childTools: ['StructuredOutput'], toolCalls: ['StructuredOutput'], attempts: 1 });
  });

  it('really gets only the allowlisted environment, an empty working directory, an empty config directory and the prompt on stdin', async () => {
    const { b } = brain('fake-report');
    const d = await b.screen(decisionInput());
    expect(d.decidedBy.by).toBe('model');
    const said = Object.fromEntries(d.reason.split(' ').map((kv) => kv.split('=') as [string, string]));
    expect(said.env!.split(',')).toEqual(
      ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'DISABLE_AUTOUPDATER', 'HOME', 'LANG', 'PATH', 'TZ'],
    );
    expect(said.cwd).toBe('0');
    expect(said.config).toBe('0');
    expect(Number(said.stdin)).toBeGreaterThan(3000);
    expect(said['prompt-in-args']).toBe('false');
  });

  it('falls back to the rule when the private config directory has no login', async () => {
    const { b, traces } = brain('fake-ok', { parentEnv: { PATH: process.env.PATH, HOME: process.env.HOME } });
    const d = await b.screen(decisionInput());
    expect(d.decidedBy).toEqual({ by: 'rule', rule: 'model-unavailable' });
    expect(traces[0]!.cause).toBe('not-logged-in');
  });

  it('stops a child that does not answer in time and falls back to the rule', async () => {
    const { b, traces } = brain('fake-hang', { screenTimeoutMs: 700 });
    const started = Date.now();
    const d = await b.screen(decisionInput());
    expect(Date.now() - started).toBeLessThan(5000);
    expect(d.decidedBy).toEqual({ by: 'rule', rule: 'model-unavailable' });
    expect(traces[0]!.cause).toBe('timeout');
  });

  it('falls back to the rule on output that is not the CLI\'s', async () => {
    const { b, traces } = brain('fake-garbage');
    expect((await b.screen(decisionInput())).decidedBy).toEqual({ by: 'rule', rule: 'model-unavailable' });
    expect(traces[0]!.cause).toBe('cli-error');
  });

  it('falls back to the rule when the child crashes', async () => {
    const { b, traces } = brain('fake-crash');
    expect((await b.screen(decisionInput())).decidedBy).toEqual({ by: 'rule', rule: 'model-unavailable' });
    expect(traces[0]!.cause).toBe('cli-error');
  });

  it('falls back to the rule on a usage limit', async () => {
    const { b, traces } = brain('fake-limit');
    expect((await b.screen(decisionInput())).decidedBy).toEqual({ by: 'rule', rule: 'model-unavailable' });
    expect(traces[0]!.cause).toBe('usage-limit');
  });

  it('falls back to the rule when the program is not there', async () => {
    const traces: BrainTrace[] = [];
    const b = new ClaudeBrain({ settings: { bin: '/nonexistent/claude' }, parentEnv: PARENT, onTrace: (t) => traces.push(t) });
    expect((await b.screen(decisionInput())).decidedBy).toEqual({ by: 'rule', rule: 'model-unavailable' });
    expect(traces[0]!.cause).toBe('spawn-failed');
  });
});

describe('the runner', () => {
  const base = { bin: process.execPath, env: { PATH: process.env.PATH ?? '' }, cwd: process.cwd(), timeoutMs: 10_000 };

  it('passes arguments without a shell, so nothing in them is expanded or run', async () => {
    const tricky = ['$(echo injected)', '`echo injected`', '; echo injected', '', "it's"];
    const r = await spawnRunner({ ...base, args: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...tricky], stdin: '' });
    expect(JSON.parse(r.stdout)).toEqual(tricky);
  });

  it('gives the child exactly the environment it is handed', async () => {
    const r = await spawnRunner({ ...base, env: { PATH: process.env.PATH ?? '', ONLY: 'this' }, args: ['-e', 'process.stdout.write(Object.keys(process.env).sort().join(","))'], stdin: '' });
    expect(r.stdout.split(',').filter((n) => n !== '__CF_USER_TEXT_ENCODING')).toEqual(['ONLY', 'PATH']);
  });

  it('writes stdin and collects stdout, stderr and the exit code', async () => {
    const script = 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(s.toUpperCase());process.stderr.write("warn");process.exit(3)})';
    const r = await spawnRunner({ ...base, args: ['-e', script], stdin: 'hello' });
    expect(r).toMatchObject({ stdout: 'HELLO', stderr: 'warn', exitCode: 3, timedOut: false });
  });

  it('kills a child that runs past its time, and anything that child started', async () => {
    const script = 'require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"inherit"});setInterval(()=>{},1000)';
    const started = Date.now();
    const r = await spawnRunner({ ...base, args: ['-e', script], stdin: '', timeoutMs: 500 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(4000); // stdout closes only once the grandchild is gone too
  });

  it('reads a character whose bytes arrive in two pieces as one character', async () => {
    // The euro sign is three bytes; the child writes two, waits, then writes the third.
    const script = 'const b=Buffer.from("a\u20acb");process.stdout.write(b.subarray(0,3),()=>setTimeout(()=>process.stdout.write(b.subarray(3)),150))';
    const r = await spawnRunner({ ...base, args: ['-e', script], stdin: '' });
    expect(r.stdout).toBe('a\u20acb');
  });

  it('says so when it stops a child for writing too much', async () => {
    const script = 'const big=Buffer.alloc(1024*1024,120);const more=()=>{while(process.stdout.write(big));process.stdout.once("drain",more)};more()';
    const r = await spawnRunner({ ...base, args: ['-e', script], stdin: '' });
    expect(r.tooMuchOutput).toBe(true);
    expect(r.exitCode).not.toBe(0);
  });

  it('survives a child that exits without reading its input', async () => {
    const r = await spawnRunner({ ...base, args: ['-e', 'process.exit(0)'], stdin: 'x'.repeat(2_000_000) });
    expect(r.exitCode).toBe(0);
  });

  it('reports a program that cannot be started', async () => {
    const r = await spawnRunner({ ...base, bin: '/nonexistent/program', args: [], stdin: '' });
    expect(r.spawnError).toBe('ENOENT');
  });
});

describe('reading the CLI\'s event stream', () => {
  it('reads tools, servers, tool calls, the answer and the models from the events', () => {
    const out = [
      'not json',
      JSON.stringify({ type: 'system', subtype: 'ui_invalidate' }),
      JSON.stringify({ type: 'system', subtype: 'init', tools: ['StructuredOutput'], mcp_servers: [{ name: 'files' }], model: 'm-1' }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'StructuredOutput' }, { type: 'server_tool_use', name: 'web_search' }] } }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, structured_output: { a: 1 }, modelUsage: { 'm-1': {} }, total_cost_usd: 0.02 }),
    ].join('\n');
    expect(readStream(out)).toEqual({
      init: { tools: ['StructuredOutput'], mcpServers: ['files'], model: 'm-1' },
      toolCalls: ['StructuredOutput', 'web_search'],
      result: { isError: false, subtype: 'success', apiError: '', apiStatus: null, text: '', structured: { a: 1 }, models: ['m-1'], costUsd: 0.02 },
    });
  });

  it('treats a result that does not say it succeeded as an error', () => {
    expect(readStream(JSON.stringify({ type: 'result', subtype: 'success' })).result!.isError).toBe(true);
  });

  it('reports nothing it did not see', () => {
    expect(readStream('')).toEqual({ toolCalls: [] });
  });
});
