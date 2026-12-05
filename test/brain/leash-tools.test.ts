// The deep review reads its tools from the leash of the records it judges, before the CLI flags are built.
// The setting can only take tools away. A candidate's own tools exist in a ghost run's brain and nowhere else.
import { describe, expect, it } from 'vitest';
import { type BrainOptions, type BrainTrace, brainFromVersion, ghostBrainFromVersion } from '../../src/brain/claude-brain.js';
import type { RunRequest, RunResult } from '../../src/brain/runner.js';
import { AT, STABLE, leash } from '../leash/fixtures.js';
import { answer, CLEAN_INIT, decisionInput, fakeRunner, stream, TEST_MODEL, testVersion } from './fixtures.js';

const PRESENT = () => new Date(AT);
const STRUCTURED = { needsDeepReview: false, venues: [answer(), answer({ venueId: STABLE, evidence: [] })] };
const flagOf = (req: RunRequest, name: string): string | undefined => req.args[req.args.indexOf(name) + 1];
/** A clean run with lookups that looked nothing up, reporting the tools the flags gave it. */
const looked = (req: RunRequest): Partial<RunResult> => ({
  stdout:
    [
      { type: 'system', subtype: 'init', tools: ['StructuredOutput', ...flagOf(req, '--tools')!.split(',').filter((t) => t !== '')], mcp_servers: [], model: TEST_MODEL, ...CLEAN_INIT },
      { type: 'assistant', message: { model: TEST_MODEL, content: [{ type: 'tool_use', id: 'a', name: 'StructuredOutput', input: STRUCTURED }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'Structured output provided successfully' }] } },
      { type: 'result', subtype: 'success', is_error: false, api_error: null, api_error_status: null, result: '', structured_output: STRUCTURED, modelUsage: { [TEST_MODEL]: {} }, total_cost_usd: 0.05 },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
});
const plain = (): Partial<RunResult> => ({ stdout: stream({ structured: STRUCTURED }) });

function brainWith(replies: Parameters<typeof fakeRunner>[0], over: BrainOptions = {}, trial?: string[]) {
  const { runner, recorded } = fakeRunner(replies);
  const traces: BrainTrace[] = [];
  const opts = { runner, parentEnv: { PATH: '/usr/bin:/bin' }, onTrace: (t: BrainTrace) => traces.push(t), now: PRESENT, ...over };
  const brain = trial ? ghostBrainFromVersion(testVersion(), opts, trial) : brainFromVersion(testVersion(), opts);
  return { brain, recorded, traces };
}
const COINGECKO = 'fetch:api.coingecko.com';

describe('the deep review has the tools its leash lists', () => {
  it('a leash that lists one more host and no web search: the child gets exactly that', async () => {
    const { brain, recorded, traces } = brainWith([looked]);
    const d = await brain.review(decisionInput({ leash: leash({ tools: { review: ['fetch:hashscan.io', COINGECKO], writer: ['search'] } }) }));
    expect(d.decidedBy.by).toBe('model');
    const req = recorded.requests[0]!;
    expect(flagOf(req, '--tools')).toBe('WebFetch');
    expect(flagOf(req, '--allowedTools')).toBe('WebFetch(domain:hashscan.io),WebFetch(domain:api.coingecko.com)');
    expect(req.args.join(' ')).not.toContain('WebSearch');
    // The model is told the same hosts, and that it has no web search.
    expect(req.stdin).toContain('these hosts, over https: hashscan.io, api.coingecko.com.');
    expect(req.stdin).toContain('You have no web search.');
    expect(traces[0]!.toolsRefused).toEqual([]);
  });

  it('the writer\'s list gives the deep review nothing', async () => {
    const { brain, recorded, traces } = brainWith([plain()]);
    await brain.review(decisionInput({ leash: leash({ tools: { review: [], writer: ['search', COINGECKO] } }) }));
    expect(recorded.requests).toHaveLength(1);
    expect(flagOf(recorded.requests[0]!, '--tools')).toBe('');
    expect(recorded.requests[0]!.stdin).toContain('You have no tools');
    expect(traces[0]!.lookupProblem).toBe('not tried: the leash gives the deep review no tool');
  });

  it('the setting turns the review\'s tools off below what the leash allows', async () => {
    const { brain, recorded } = brainWith([plain()], { settings: { lookups: { review: false, writer: true } } });
    await brain.review(decisionInput({ leash: leash({ tools: { review: ['search', COINGECKO], writer: [] } }) }));
    expect(recorded.requests).toHaveLength(1);
    expect(flagOf(recorded.requests[0]!, '--tools')).toBe('');
  });

  it('the setting cannot turn a tool on above the leash: on, with a leash that gives none, is no tool', async () => {
    const { brain, recorded } = brainWith([plain()], { settings: { lookups: { review: true, writer: true } } });
    await brain.review(decisionInput({ leash: leash({ tools: { review: [], writer: [] } }) }));
    expect(recorded.requests.map((r) => flagOf(r, '--tools'))).toEqual(['']);
  });

  it('an entry outside the two kinds is refused with a note before the flags are built, and the rest of the list still counts', async () => {
    const { brain, recorded, traces } = brainWith([looked]);
    await brain.review(decisionInput({ leash: leash({ tools: { review: ['bash', 'fetch:hashscan.io', 'mcp:wallet', 'fetch:localhost', 'read:/etc/passwd'], writer: [] } }) }));
    const req = recorded.requests[0]!;
    expect(flagOf(req, '--tools')).toBe('WebFetch');
    expect(flagOf(req, '--allowedTools')).toBe('WebFetch(domain:hashscan.io)');
    for (const never of ['Bash', 'bash', 'mcp:', 'wallet', 'localhost', 'passwd', 'Read']) expect(req.args.join(' ')).not.toContain(never);
    expect(traces[0]!.toolsRefused).toHaveLength(4);
    expect(traces[0]!.toolsRefused[0]).toMatch(/"bash" is not a tool that can be granted/);
  });

  it('a leash whose only entries are no tools gives no tool at all', async () => {
    const { brain, recorded, traces } = brainWith([plain()]);
    await brain.review(decisionInput({ leash: leash({ tools: { review: ['bash', 'sign'], writer: [] } }) }));
    expect(recorded.requests.map((r) => flagOf(r, '--tools'))).toEqual(['']);
    expect(traces[0]!.toolsRefused).toHaveLength(2);
  });

  it('the quick check gets no tool whatever the leash lists', async () => {
    const { brain, recorded } = brainWith([plain()]);
    await brain.screen(decisionInput({ leash: leash({ tools: { review: ['search', COINGECKO], writer: ['search'] } }) }));
    expect(recorded.requests.map((r) => flagOf(r, '--tools'))).toEqual(['']);
  });
});

describe('a candidate\'s own tools exist in its ghost run only', () => {
  const WISH = [COINGECKO, 'bash'];

  it('the ghost run\'s brain adds the candidate\'s tool to what the leash gives, and says which', async () => {
    const { brain, recorded, traces } = brainWith([looked], {}, WISH);
    await brain.review(decisionInput());
    const allowed = flagOf(recorded.requests[0]!, '--allowedTools')!;
    expect(allowed).toContain('WebFetch(domain:api.coingecko.com)');
    expect(allowed).toContain('WebFetch(domain:hashscan.io)');
    expect(traces[0]!.toolsTried).toEqual([COINGECKO]);
    // The candidate's list is read like a leash's: what is no tool gives nothing.
    expect(recorded.requests[0]!.args.join(' ')).not.toMatch(/bash/i);
    expect(traces[0]!.toolsRefused).toHaveLength(1);
  });

  it('the live brain of the same version under the same leash never has it', async () => {
    const { brain, recorded, traces } = brainWith([looked]);
    await brain.review(decisionInput());
    expect(brain.trialTools).toEqual([]);
    expect(recorded.requests[0]!.args.join(' ')).not.toContain('coingecko');
    expect(traces[0]!.toolsTried).toEqual([]);
  });

  it('a tool the leash already gives is not named as tried', async () => {
    const { brain, traces } = brainWith([looked], {}, ['fetch:hashscan.io', 'search']);
    await brain.review(decisionInput());
    expect(traces[0]!.toolsTried).toEqual([]);
  });

  it('the setting switches a ghost run\'s tools off too', async () => {
    const { brain, recorded } = brainWith([plain()], { settings: { lookups: { review: false, writer: false } } }, WISH);
    await brain.review(decisionInput());
    expect(recorded.requests.map((r) => flagOf(r, '--tools'))).toEqual(['']);
  });
});
