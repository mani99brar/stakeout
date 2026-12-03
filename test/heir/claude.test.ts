import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeError, askClaude, claudeArgs, claudeEnv, readEnvelope } from '../../src/heir/claude.js';

const schema = { type: 'object', properties: { word: { type: 'string' } }, required: ['word'], additionalProperties: false };
const envelope = (extra: Record<string, unknown>): string =>
  JSON.stringify({ type: 'result', subtype: 'success', is_error: false, duration_ms: 12, total_cost_usd: 0.01, modelUsage: { 'claude-opus-5-5': {} }, ...extra });

describe('the arguments', () => {
  const args = claudeArgs({ prompt: 'secret prompt text', schema, model: 'claude-opus-5-5', effort: 'high' });
  it('switch off tools, MCP servers, settings, saved sessions and slash commands', () => {
    expect(args[0]).toBe('-p');
    expect(args).toContain('--safe-mode');
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--no-session-persistence');
    expect(args).toContain('--disable-slash-commands');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    expect(args[args.indexOf('--output-format') + 1]).toBe('json');
    expect(JSON.parse(args[args.indexOf('--json-schema') + 1] as string)).toEqual(schema);
    expect(args[args.indexOf('--model') + 1]).toBe('claude-opus-5-5');
    expect(args[args.indexOf('--effort') + 1]).toBe('high');
  });
  it('never carry the prompt', () => {
    expect(args.join(' ')).not.toContain('secret prompt text');
  });
});

describe('the environment', () => {
  const parent = {
    PATH: '/usr/bin',
    HOME: '/home/someone',
    STAKEOUT_KEYRING_SERVICE: 'svc',
    STAKEOUT_AGENT_KEY: 'entry',
    CLAUDE_CODE_OAUTH_TOKEN: 'token-value',
    CLAUDE_CODE_SESSION_ID: 'abc',
    ANTHROPIC_API_KEY: 'paid-key',
    SSH_AUTH_SOCK: '/tmp/sock',
  };
  it('is an allow-list: nothing else the parent knows gets through', () => {
    expect(claudeEnv({}, parent)).toEqual({ LANG: 'C.UTF-8', PATH: '/usr/bin', HOME: '/home/someone' });
  });
  it('passes the login token only together with a config directory of its own', () => {
    expect(claudeEnv({ configDir: '/var/lib/x' }, parent)).toEqual({
      LANG: 'C.UTF-8',
      PATH: '/usr/bin',
      HOME: '/home/someone',
      CLAUDE_CONFIG_DIR: '/var/lib/x',
      CLAUDE_CODE_OAUTH_TOKEN: 'token-value',
    });
  });
});

describe('the reply envelope', () => {
  it('yields the structured object', () => {
    const a = readEnvelope(envelope({ structured_output: { word: 'yes' } }));
    expect(a.output).toEqual({ word: 'yes' });
    expect(a.models).toEqual(['claude-opus-5-5']);
  });
  it('is refused when the tool reports an error, whatever its subtype says', () => {
    expect(() => readEnvelope(envelope({ is_error: true, result: 'Not logged in', structured_output: { word: 'yes' } }))).toThrow(/Not logged in/);
  });
  it('is refused without a structured object', () => {
    expect(() => readEnvelope(envelope({ result: "/help isn't available in this environment.", structured_output: null }))).toThrow(/no structured object/);
    expect(() => readEnvelope(envelope({ structured_output: ['yes'] }))).toThrow(ClaudeError);
    expect(() => readEnvelope('Welcome!')).toThrow(/did not print JSON/);
    expect(() => readEnvelope(JSON.stringify({ type: 'assistant' }))).toThrow(/no result/);
  });
});

// A stand-in for the real tool: a script that records what it was given, then behaves as told.
describe('a call', () => {
  let dir: string;
  let bin: string;
  const stub = (body: string): void => {
    writeFileSync(
      bin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const here = path.dirname(process.argv[1]);
let stdin = '';
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(here, 'seen.json'), JSON.stringify({ args: process.argv.slice(2), env: process.env, cwd: process.cwd(), files: fs.readdirSync(process.cwd()), stdin }));
  ${body}
});
`,
    );
    chmodSync(bin, 0o755);
  };
  const seen = (): { args: string[]; env: Record<string, string>; cwd: string; files: string[]; stdin: string } =>
    JSON.parse(readFileSync(join(dir, 'seen.json'), 'utf8'));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'heir-claude-'));
    bin = join(dir, 'fake-claude');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('sends the prompt on stdin, from an empty folder, with a bare environment', async () => {
    process.env.STAKEOUT_TEST_SECRET = 'must-not-leak';
    stub(`console.log(${JSON.stringify(envelope({ structured_output: { word: 'yes' } }))});`);
    const answer = await askClaude({ prompt: '/logout\nAnswer yes.', schema, model: 'claude-opus-5-5', bin });
    delete process.env.STAKEOUT_TEST_SECRET;
    expect(answer.output).toEqual({ word: 'yes' });
    const s = seen();
    expect(s.stdin.startsWith('/')).toBe(false); // input that starts with a slash would be read as a command
    expect(s.stdin.endsWith('/logout\nAnswer yes.')).toBe(true);
    expect(s.args).toEqual(claudeArgs({ prompt: '', schema, model: 'claude-opus-5-5' }));
    expect(s.files).toEqual([]);
    expect(s.cwd).not.toBe(process.cwd());
    expect(existsSync(s.cwd)).toBe(false); // the folder is removed afterwards
    expect(Object.keys(s.env).filter((k) => /STAKEOUT|CLAUDE|ANTHROPIC|TOKEN|KEY/i.test(k))).toEqual([]);
    expect(JSON.stringify(s.env)).not.toContain('must-not-leak');
  });

  it('is cut off at its deadline', async () => {
    stub('setTimeout(() => {}, 60000);');
    const started = Date.now();
    await expect(askClaude({ prompt: 'x', schema, model: 'm', bin, timeoutMs: 300 })).rejects.toMatchObject({ kind: 'timeout' });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('fails when the tool exits with an error, and says why when the tool does', async () => {
    stub(`console.log(${JSON.stringify(envelope({ is_error: true, result: 'Not logged in' }))}); process.exit(1);`);
    await expect(askClaude({ prompt: 'x', schema, model: 'm', bin })).rejects.toMatchObject({ kind: 'refused' });
    stub('process.exit(3);');
    await expect(askClaude({ prompt: 'x', schema, model: 'm', bin })).rejects.toMatchObject({ kind: 'exit' });
    stub(`console.log(${JSON.stringify(envelope({ structured_output: { word: 'yes' } }))}); process.exit(2);`);
    await expect(askClaude({ prompt: 'x', schema, model: 'm', bin })).rejects.toMatchObject({ kind: 'exit' });
  });

  it('fails on output that is too large or not there at all', async () => {
    stub(`process.stdout.write('x'.repeat(5000)); setTimeout(() => {}, 60000);`);
    await expect(askClaude({ prompt: 'x', schema, model: 'm', bin, maxOutputBytes: 1000 })).rejects.toMatchObject({ kind: 'too-large' });
    await expect(askClaude({ prompt: 'x', schema, model: 'm', bin: join(dir, 'no-such-tool') })).rejects.toMatchObject({ kind: 'spawn' });
  });
});
