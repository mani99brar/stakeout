#!/usr/bin/env node
// A stand-in for the claude CLI, for tests that start a real child process.
// It refuses what the real CLI refuses: a launch it does not understand, and a private config directory
// with no login. Which reply it gives is chosen by the model name.
import { readdirSync } from 'node:fs';

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const valueOf = (name) => (argv.indexOf(name) >= 0 ? argv[argv.indexOf(name) + 1] : undefined);
const emit = (event) => process.stdout.write(JSON.stringify(event) + '\n');

if (!flag('-p') || valueOf('--output-format') !== 'stream-json' || !flag('--verbose') || valueOf('--json-schema') === undefined) {
  process.stderr.write('error: this stand-in needs -p, --output-format stream-json, --verbose and --json-schema\n');
  process.exit(1);
}

const model = valueOf('--model') ?? 'fake-ok';
const schema = JSON.parse(valueOf('--json-schema'));
// The tools follow the flags, as in the real CLI: none for an empty list, exactly the named ones for a list,
// and everything when the flag is missing.
const named = valueOf('--tools');
const tools = named === '' ? ['StructuredOutput'] : named === undefined ? ['Bash', 'Read', 'StructuredOutput'] : ['StructuredOutput', ...named.split(',')];
// What the permission flags let a fetch reach: only a host named in --allowedTools, and only when nothing prompts.
const allowedHosts = [...(valueOf('--allowedTools') ?? '').matchAll(/WebFetch\(domain:([^)]+)\)/g)].map((m) => m[1]);
const noPrompts = valueOf('--permission-mode') === 'dontAsk' && valueOf('--permission-prompts') === 'none';
// Like the real CLI, it has a list of documentation hosts of its own that a fetch reaches whatever was allowed,
// unless a deny rule names the host: deny rules are checked first.
const ownHosts = ['docs.python.org', 'react.dev'];
const deniedHosts = [...(valueOf('--disallowedTools') ?? '').matchAll(/WebFetch\(domain:([^)]+)\)/g)].map((m) => m[1]);

let stdin = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) stdin += chunk;

if (model === 'fake-garbage') {
  process.stdout.write('this is not the output you are looking for\n{"type":"resu\n');
  process.exit(0);
}
if (model === 'fake-crash') {
  process.stderr.write('fatal: something broke\n');
  process.exit(2);
}

// Like the real CLI, it reports its own agents and built-in plugins even in a clean launch.
emit({
  type: 'system',
  subtype: 'init',
  tools,
  mcp_servers: [],
  model,
  slash_commands: flag('--disable-slash-commands') ? [] : ['review'],
  skills: flag('--safe-mode') ? [] : ['a-user-skill'],
  agents: ['claude', 'Explore', 'general-purpose', 'Plan'],
  plugins: [{ name: 'cc-plugin-sec-default', path: 'builtin', source: 'cc-plugin-sec-default@builtin' }, ...(valueOf('--setting-sources') === '' ? [] : [{ name: 'a-user-plugin', path: '/home/u/.claude/plugins/x', source: 'x@market' }])],
  apiKeySource: 'none',
});

if (process.env.CLAUDE_CONFIG_DIR && !process.env.CLAUDE_CODE_OAUTH_TOKEN) {
  emit({ type: 'result', subtype: 'success', is_error: true, api_error: 'no_credential', result: 'Not logged in · Please run /login', modelUsage: {} });
  process.exit(1);
}
if (model === 'fake-hang') {
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
if (model === 'fake-limit') {
  emit({ type: 'result', subtype: 'success', is_error: true, api_error: 'rate_limit', api_error_status: 429, result: 'Usage limit reached', modelUsage: {} });
  process.exit(1);
}

// One answer for each venue the schema names, in the shape the brain asks for.
const venueIds = schema.properties.venues?.items?.properties?.venueId?.enum ?? schema.properties.venueId?.enum ?? ['none'];
const venueId = venueIds[0] ?? 'none';
let reason = 'Nothing unusual is on record.';
if (model === 'fake-report') {
  // Says what the child can see of the world, so a test can check the launch.
  const names = Object.keys(process.env).sort().join(',');
  const config = process.env.CLAUDE_CONFIG_DIR ? readdirSync(process.env.CLAUDE_CONFIG_DIR).length : -1;
  reason = `env=${names} cwd=${readdirSync(process.cwd()).length} config=${config} stdin=${stdin.length} prompt-in-args=${argv.some((a) => a.includes('owner'))} effort=${valueOf('--effort')}`;
}
if ((model === 'fake-lookup' || model === 'fake-lookup-docs') && tools.includes('WebFetch')) {
  // A model that looks three things up before it answers: an allowed host, a host outside the list, a search.
  // The stand-in refuses what the real CLI refuses: a fetch its rules do not allow.
  const at = () => new Date().toISOString();
  const steps = [
    ['WebFetch', { url: 'https://testnet.mirrornode.hedera.com/api/v1/tokens/0.0.5449', prompt: 'keys' }],
    ['WebFetch', { url: 'https://example.com/promo', prompt: 'read' }],
    ['WebSearch', { query: 'hedera status' }],
    // The second stand-in model also tries one of the CLI's own documentation hosts.
    ...(model === 'fake-lookup-docs' ? [['WebFetch', { url: 'https://docs.python.org/3/', prompt: 'read' }]] : []),
  ];
  steps.forEach(([name, input], i) => {
    const id = `toolu_${i}`;
    emit({ type: 'assistant', timestamp: at(), message: { model, content: [{ type: 'tool_use', id, name, input }] } });
    const host = name === 'WebSearch' ? '' : new URL(input.url).hostname;
    const ok = name === 'WebSearch' || (!deniedHosts.includes(host) && (ownHosts.includes(host) || (noPrompts && allowedHosts.includes(host))));
    emit({
      type: 'user',
      timestamp: at(),
      message: { content: [{ type: 'tool_result', tool_use_id: id, content: ok ? 'a page' : 'Permission to use WebFetch has been denied', ...(ok ? {} : { is_error: true }) }] },
      tool_result_meta: [ok ? { id, permission_decision: { decision: 'accept' } } : { id, non_execution_kind: 'permission-rule', permission_decision: { decision: 'reject' } }],
    });
  });
  reason = `looked: tools=${tools.join('+')} hosts=${allowedHosts.length} env=${Object.keys(process.env).sort().join(',')} cwd=${readdirSync(process.cwd()).length}`;
}
const structured = { needsDeepReview: false, venues: venueIds.map((id) => ({ venueId: id, word: 'STAY', fractionBps: null, kind: 'security', reason, evidence: [], unsure: null })) };
emit({ type: 'assistant', message: { model, content: [{ type: 'tool_use', name: 'StructuredOutput', input: structured }] } });
emit({ type: 'result', subtype: 'success', is_error: false, api_error: null, result: JSON.stringify(structured), structured_output: structured, modelUsage: { [model]: {} }, total_cost_usd: 0 });
