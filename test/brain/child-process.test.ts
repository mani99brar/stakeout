// These tests start a real child process: a small stand-in for the claude CLI that lives beside this file.
// They need no network.
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { type BrainTrace, brainFromVersion } from '../../src/brain/claude-brain.js';
import { readStream, spawnRunner } from '../../src/brain/runner.js';
import type { BrainSettings } from '../../src/brain/settings.js';
import { POOL } from '../leash/fixtures.js';
import { decisionInput, testVersion } from './fixtures.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
// What a parent process that runs the agent would hold: a login token for the child, and names and values
// the child must never see (the keyring entries of the agent's keys, an API key, an agent socket).
const PARENT = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  CLAUDE_CODE_OAUTH_TOKEN: 'a-test-token',
  SECRET_OF_THE_PARENT: 'must-not-pass',
  STAKEOUT_KEYRING_SERVICE: 'must-not-pass',
  STAKEOUT_AGENT_KEY: 'must-not-pass',
  ANTHROPIC_API_KEY: 'must-not-pass',
  SSH_AUTH_SOCK: 'must-not-pass',
  CLAUDE_CONFIG_DIR: '/somewhere/else',
};

// The stand-in picks its reply by the model's name, so each test runs a version on that model.
function brain(model: string, over: { parentEnv?: Record<string, string | undefined>; screenTimeoutMs?: number; login?: BrainSettings['login'] } = {}) {
  const traces: BrainTrace[] = [];
  const b = brainFromVersion(testVersion({ model }), {
    settings: { bin: FAKE, screenTimeoutMs: over.screenTimeoutMs ?? 20_000, ...(over.login ? { login: over.login } : {}) },
    parentEnv: over.parentEnv ?? PARENT,
    onTrace: (t) => traces.push(t),
  });
  return { b, traces };
}
const saidBy = (reason: string): Record<string, string> => Object.fromEntries(reason.split(' ').map((kv) => kv.split('=') as [string, string]));

describe('the child process, end to end', () => {
  it('returns the model\'s decision through the real spawn path', async () => {
    const { b, traces } = brain('fake-ok');
    const d = await b.screen(decisionInput());
    expect(d).toMatchObject({ venueId: POOL, word: 'STAY', decidedBy: { by: 'model', model: 'fake-ok' } });
    expect(traces[0]).toMatchObject({ childTools: ['StructuredOutput'], toolCalls: ['StructuredOutput'], attempts: 1 });
  });

  // Both ways to sign the child in are launched for real below. In each, the child itself reports what it
  // was given: its tools, its servers, what it loaded from settings, and the names of its variables.
  for (const login of ['token', 'own-login'] as const) {
    it(`with the ${login} login: the child reports no tools, no servers, nothing loaded from settings, and no key in its environment`, async () => {
      const { b, traces } = brain('fake-report', { login });
      const d = await b.screen(decisionInput());
      expect(d.decidedBy.by).toBe('model');
      const t = traces[0]!;
      expect(t.cause).toBeUndefined();
      expect(t.childTools).toEqual(['StructuredOutput']); // the answer channel only
      expect(t.toolCalls).toEqual(['StructuredOutput']);
      expect(t.childServers).toEqual([]);
      expect(t.childCommands).toEqual([]);
      expect(t.childSkills).toEqual([]);
      expect(t.childPlugins).toEqual([]);
      for (const flag of ['--safe-mode', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands']) expect(t.flags).toContain(flag);
      expect(t.flags[t.flags.indexOf('--tools') + 1]).toBe('');
      expect(t.flags[t.flags.indexOf('--setting-sources') + 1]).toBe('');
      // What the child itself saw of its environment: the allowlist for that login, and nothing else.
      const said = saidBy(d.reason);
      const always = ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_AUTOUPDATER', 'HOME', 'LANG', 'PATH', 'TZ'];
      const expected = login === 'token' ? [...always, 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR'].sort() : always;
      expect(said.env!.split(',')).toEqual(expected);
      expect(said.env).not.toMatch(/STAKEOUT|KEYRING|ANTHROPIC|SSH|SECRET/);
      expect(said.cwd).toBe('0'); // an empty working directory: no project settings or instructions to find
      expect(said.config).toBe(login === 'token' ? '0' : '-1'); // token: its own empty config directory; own-login: none is named
      expect(t.envNames).toEqual(expected);
    });
  }

  it('drops the answer of a child that started with a customization, as a real launch without the flags would show', async () => {
    // The stand-in reports a user skill, command and plugin whenever the flags that keep them out are missing.
    const noFlags = await spawnRunner({
      bin: FAKE,
      args: ['-p', '--tools', '', '--model', 'fake-ok', '--output-format', 'stream-json', '--verbose', '--json-schema', '{"type":"object","properties":{"venueId":{"type":"string"}}}'],
      stdin: 'x',
      env: { PATH: process.env.PATH ?? '' },
      cwd: process.cwd(),
      timeoutMs: 20_000,
    });
    const init = readStream(noFlags.stdout).init!;
    expect(init).toMatchObject({ skills: ['a-user-skill'], slashCommands: ['review'], plugins: ['a-user-plugin'] });
    const traces: BrainTrace[] = [];
    const d = await brainFromVersion(testVersion({ model: 'fake-ok' }), { runner: async () => noFlags, parentEnv: PARENT, onTrace: (t) => traces.push(t) }).screen(decisionInput());
    expect(d.decidedBy).toEqual({ by: 'rule', rule: 'model-unavailable' });
    expect(traces[0]!.cause).toBe('settings-present');
  });

  it('really gets only the allowlisted environment, an empty working directory, an empty config directory and the prompt on stdin', async () => {
    const { b } = brain('fake-report');
    const d = await b.screen(decisionInput());
    expect(d.decidedBy.by).toBe('model');
    const said = saidBy(d.reason);
    expect(said.env!.split(',')).toEqual(
      ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'DISABLE_AUTOUPDATER', 'HOME', 'LANG', 'PATH', 'TZ'],
    );
    expect(said.cwd).toBe('0');
    expect(said.config).toBe('0');
    expect(Number(said.stdin)).toBeGreaterThan(3000);
    expect(said['prompt-in-args']).toBe('false');
    expect(said.effort).toBe('low');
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
    const b = brainFromVersion(testVersion(), { settings: { bin: '/nonexistent/claude' }, parentEnv: PARENT, onTrace: (t) => traces.push(t) });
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
      init: { tools: ['StructuredOutput'], mcpServers: ['files'], model: 'm-1', slashCommands: [], skills: [], plugins: [], agents: [], apiKeySource: 'none' },
      toolCalls: ['StructuredOutput', 'web_search'],
      lookups: [],
      answers: 1,
      authors: [],
      result: { isError: false, subtype: 'success', apiError: '', apiStatus: null, text: '', structured: { a: 1 }, models: ['m-1'], costUsd: 0.02 },
    });
  });

  it('treats a result that does not say it succeeded as an error', () => {
    expect(readStream(JSON.stringify({ type: 'result', subtype: 'success' })).result!.isError).toBe(true);
  });

  it('reads what a user\'s settings could have brought in, and leaves out the plugins built into the CLI', () => {
    const init = (over: Record<string, unknown>) => readStream(JSON.stringify({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], model: 'm', ...over })).init!;
    const report = init({
      slash_commands: ['review'],
      skills: ['a-skill'],
      agents: ['claude', 'Explore'],
      plugins: [{ name: 'built-in', path: 'builtin', source: 'built-in@builtin' }, { name: 'added', path: '/home/u/.claude/plugins/added' }, 'bare-name'],
      apiKeySource: 'ANTHROPIC_API_KEY',
    });
    expect(report).toMatchObject({ slashCommands: ['review'], skills: ['a-skill'], agents: ['claude', 'Explore'], plugins: ['added', 'bare-name'], apiKeySource: 'ANTHROPIC_API_KEY' });
    // A list that is not a list cannot be read as empty.
    expect(init({ skills: 'all', plugins: {} })).toMatchObject({ skills: ['unreadable'], plugins: ['unreadable'] });
  });

  it('reports nothing it did not see', () => {
    expect(readStream('')).toEqual({ toolCalls: [], lookups: [], answers: 0, authors: [] });
  });
});
