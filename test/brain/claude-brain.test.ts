import { existsSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type BrainOptions, type BrainTrace, brainFromVersion, ClaudeBrain } from '../../src/brain/claude-brain.js';
import type { RunRequest, RunResult } from '../../src/brain/runner.js';
import { settingsFromEnv } from '../../src/brain/settings.js';
import { GENESIS } from '../../src/heir/genesis.js';
import { type BrainVersion, promptHashOf, sharedDecidedBy, thresholdsHashOf } from '../../src/heir/version.js';
import type { Decision, DecisionInput } from '../../src/types.js';
import { leash, POOL, position, STABLE } from '../leash/fixtures.js';
import { answer, decisionInput, fakeRunner, lastCall, LINK_FREEZE, openQuestion, POLICY, signal, stream, type StreamParts, TEST_MODEL, testVersion } from './fixtures.js';

const PARENT_ENV = {
  PATH: '/usr/bin:/bin',
  HOME: '/home/someone',
  CLAUDE_CODE_OAUTH_TOKEN: 'token-for-the-child',
  ANTHROPIC_API_KEY: 'must-not-pass',
  CLAUDE_CODE_SUBAGENT_MODEL: 'must-not-pass',
  CLAUDE_CONFIG_DIR: '/home/someone/.claude',
  STAKEOUT_KEYRING_SERVICE: 'must-not-pass',
  STAKEOUT_AGENT_KEY: 'must-not-pass',
  SSH_AUTH_SOCK: 'must-not-pass',
  HTTPS_PROXY: 'http://proxy.example:3128',
};

function brainWith(replies: Parameters<typeof fakeRunner>[0], over: BrainOptions & { version?: BrainVersion } = {}, inspect?: (req: RunRequest) => void) {
  const { runner, recorded } = fakeRunner(replies, inspect);
  const traces: BrainTrace[] = [];
  const { version, ...opts } = over;
  const brain = brainFromVersion(version ?? testVersion(), { runner, parentEnv: PARENT_ENV, onTrace: (t) => traces.push(t), ...opts });
  return { brain, recorded, traces };
}
const reply = (parts: StreamParts = {}): Partial<RunResult> => ({ stdout: stream(parts) });
const isRuleFallback = (d: Decision) => {
  expect(d.decidedBy).toEqual({ by: 'rule', rule: 'model-unavailable' });
  expect(d.word).toBe('STAY');
  expect(d.evidence).toEqual([]);
  expect(d.ask).toBeUndefined();
  expect(d.fractionBps).toBeUndefined();
  expect(d.reason).toMatch(/model could not answer/);
};

describe('how the child is started', () => {
  it('runs claude -p with the safe-mode, no-tools, no-servers, no-settings and no-session flags and a schema', async () => {
    const { brain, recorded } = brainWith([reply()]);
    await brain.screen(decisionInput());
    const { bin, args } = recorded.requests[0]!;
    expect(bin).toBe('claude');
    expect(args[0]).toBe('-p');
    expect(args).toContain('--safe-mode');
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--no-session-persistence');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]!);
    // One answer for each venue: the words and the venue ids are fixed by the schema.
    const item = schema.properties.venues.items;
    expect(item.properties.word.enum).toEqual(['STAY', 'PARTIAL', 'LEAVE', 'RE-ENTER']);
    expect(item.properties.venueId.enum).toEqual([POOL, STABLE]);
    expect(schema.properties.venues.maxItems).toBe(2);
  });

  it('sends the prompt on stdin and never in the arguments', async () => {
    const { brain, recorded } = brainWith([reply()]);
    await brain.screen(decisionInput());
    const req = recorded.requests[0]!;
    expect(req.stdin).toContain(POLICY);
    expect(req.stdin).toContain(signal().summary);
    expect(req.args.join(' ')).not.toContain(POLICY);
    expect(req.args.join(' ')).not.toContain(signal().summary);
  });

  it('asks the version\'s own model in both checks: quickly in the quick check, with care in the deep review', async () => {
    const { brain, recorded } = brainWith([reply({ model: 'claude-test-7' })], { version: testVersion({ model: 'claude-test-7' }) });
    await brain.screen(decisionInput());
    await brain.review(decisionInput());
    const flag = (i: number, name: string) => recorded.requests[i]!.args[recorded.requests[i]!.args.indexOf(name) + 1];
    expect([flag(0, '--model'), flag(1, '--model')]).toEqual(['claude-test-7', 'claude-test-7']);
    expect([flag(0, '--effort'), flag(1, '--effort')]).toEqual(['low', 'high']);
  });

  it('reads how it is run from the environment; only the model of the quick check can be named, from a fixed list', () => {
    const s = settingsFromEnv({ STAKEOUT_SCREEN_MODEL: 'claude-sonnet-5-5', STAKEOUT_REVIEW_MODEL: 'b', STAKEOUT_SCREEN_TIMEOUT_MS: '1500', STAKEOUT_CLAUDE_LOGIN: 'own-login' });
    expect(s).toMatchObject({ screenTimeoutMs: 1500, login: 'own-login', screenModel: 'claude-sonnet-5-5' });
    // The deep review's model is the version's own: no setting names it.
    expect(JSON.stringify(s)).not.toMatch(/"b"/);
    expect(settingsFromEnv({}).screenModel).toBe('claude-haiku-5-5');
    expect(() => settingsFromEnv({ STAKEOUT_SCREEN_MODEL: 'a' })).toThrow(/STAKEOUT_SCREEN_MODEL/);
    expect(settingsFromEnv({})).toMatchObject({ login: 'token', bin: 'claude' });
    expect(() => settingsFromEnv({ STAKEOUT_CLAUDE_LOGIN: 'anything' })).toThrow();
  });

  it('keeps a written zero for the market settings instead of putting the default back', () => {
    const s = settingsFromEnv({ STAKEOUT_MAX_REWARD_USD: '0', STAKEOUT_MARKET_COST_USD: '0', STAKEOUT_REWARD_SHARE: '0' });
    expect(s.ask).toEqual({ marketCostUsd: 0, rewardShare: 0, maxRewardUsd: 0 });
    // Not a number, negative or empty: the default. The reward's ceiling has none: the leash's share alone caps it.
    const d = settingsFromEnv({ STAKEOUT_MAX_REWARD_USD: 'lots', STAKEOUT_MARKET_COST_USD: '-1', STAKEOUT_REWARD_SHARE: '' });
    expect(d.ask).toEqual({ marketCostUsd: 0.5, rewardShare: 0.5 });
    expect(settingsFromEnv({}).ask).toEqual({ marketCostUsd: 0.5, rewardShare: 0.5 });
    expect(settingsFromEnv({ STAKEOUT_MAX_REWARD_USD: ' ' }).ask.maxRewardUsd).toBeUndefined();
    expect(settingsFromEnv({ STAKEOUT_MAX_REWARD_USD: '0.05' }).ask.maxRewardUsd).toBe(0.05);
  });

  it('gives each mode its own time limit', async () => {
    const { brain, recorded } = brainWith([reply()], { settings: { screenTimeoutMs: 1000, reviewTimeoutMs: 9000 } });
    await brain.screen(decisionInput());
    await brain.review(decisionInput());
    expect(recorded.requests[0]!.timeoutMs).toBeLessThanOrEqual(1000);
    expect(recorded.requests[1]!.timeoutMs).toBeGreaterThan(8000);
  });

  it('builds the environment from nothing: only allowlisted names reach the child', async () => {
    const { brain, recorded, traces } = brainWith([reply()]);
    await brain.screen(decisionInput());
    const env = recorded.requests[0]!.env;
    expect(Object.keys(env).sort()).toEqual(
      ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'DISABLE_AUTOUPDATER', 'HOME', 'HTTPS_PROXY', 'LANG', 'PATH', 'TZ'],
    );
    expect(Object.values(env)).not.toContain('must-not-pass');
    expect(traces[0]!.envNames).toEqual(Object.keys(env).sort());
    expect(JSON.stringify(traces[0])).not.toContain('token-for-the-child'); // the trace holds names, never values
  });

  it('gives the child its own empty config directory, home and working directory, and removes them after', async () => {
    let seen: { config: string[]; cwd: string[]; home: string; configDir: string } | undefined;
    const { brain, recorded } = brainWith([reply()], {}, (req) => {
      seen = { config: readdirSync(req.env.CLAUDE_CONFIG_DIR!), cwd: readdirSync(req.cwd), home: req.env.HOME!, configDir: req.env.CLAUDE_CONFIG_DIR! };
    });
    await brain.screen(decisionInput());
    expect(seen!.config).toEqual([]);
    expect(seen!.cwd).toEqual([]);
    expect(seen!.home).not.toBe(PARENT_ENV.HOME);
    expect(seen!.configDir).not.toBe(PARENT_ENV.CLAUDE_CONFIG_DIR);
    expect(seen!.configDir.startsWith(seen!.home)).toBe(true);
    expect(existsSync(seen!.home)).toBe(false);
    expect(existsSync(recorded.requests[0]!.cwd)).toBe(false);
  });

  it('with the own-login setting: no config directory is named, the token is not passed, the working directory is still empty', async () => {
    let cwd: string[] | undefined;
    const { brain, recorded } = brainWith([reply()], { settings: { login: 'own-login' } }, (req) => {
      cwd = readdirSync(req.cwd);
    });
    await brain.screen(decisionInput());
    const env = recorded.requests[0]!.env;
    expect(env.HOME).toBe(PARENT_ENV.HOME);
    expect('CLAUDE_CONFIG_DIR' in env).toBe(false);
    expect('CLAUDE_CODE_OAUTH_TOKEN' in env).toBe(false);
    expect(Object.values(env)).not.toContain('must-not-pass');
    expect(cwd).toEqual([]);
    expect(recorded.requests[0]!.args).toContain('--safe-mode');
  });
});

describe('a good answer', () => {
  it('becomes a decision by the model that names its version: model, prompt hash and thresholds hash', async () => {
    const version = testVersion({ model: 'claude-test-9' });
    const { brain, traces } = brainWith([reply({ model: 'claude-test-9' })], { version });
    const { perVenue, ...d } = await brain.screen(decisionInput());
    expect(perVenue).toHaveLength(1);
    expect(d).toEqual({
      venueId: POOL,
      word: 'STAY',
      reason: 'The freeze was on one unrelated account; nothing can take the money.',
      kind: 'security',
      evidence: [{ what: 'Freeze transaction', url: LINK_FREEZE, at: '2026-12-04T10:00:00.000Z' }],
      decidedBy: { by: 'model', model: 'claude-test-9', promptHash: promptHashOf(GENESIS.promptTemplate), thresholdsHash: thresholdsHashOf(GENESIS.thresholds) },
    });
    expect(d.decidedBy).toEqual({ by: 'model', ...version.config });
    expect(traces[0]).toMatchObject({ mode: 'screen', version: version.hash, attempts: 1, childTools: ['StructuredOutput'], childServers: [], model: 'claude-test-9' });
    expect(traces[0]!.cause).toBeUndefined();
  });

  it('tells two versions apart that differ in thresholds alone', async () => {
    const a = testVersion();
    const b = testVersion({ thresholds: { reenterAfterHours: 12 } });
    const da = await brainWith([reply()], { version: a }).brain.screen(decisionInput());
    const db = await brainWith([reply()], { version: b }).brain.screen(decisionInput());
    expect(da.decidedBy).not.toEqual(db.decidedBy);
    // The shape the public log takes today has no thresholds hash; cut down, the two look the same.
    expect(sharedDecidedBy(da.decidedBy)).toEqual(sharedDecidedBy(db.decidedBy));
    expect(sharedDecidedBy(da.decidedBy)).toEqual({ by: 'model', model: TEST_MODEL, promptHash: a.config.promptHash });
  });

  it('shows the model its version\'s thresholds and sends the version\'s template, filled in', async () => {
    const version = testVersion({ thresholds: { unsureBand: 7, reenterAfterHours: 12 } });
    const { brain, recorded } = brainWith([reply()], { version });
    await brain.review(decisionInput());
    const stdin = recorded.requests[0]!.stdin;
    expect(stdin).toContain('"unsureBand": 7');
    expect(stdin).toContain('"reenterAfterHours": 12');
    expect(stdin).toContain('You are the judgement of Stakeout');
    expect(stdin).not.toMatch(/\{\{[a-z]+\}\}/);
  });

  it('cannot be built from a version whose contents do not match its fingerprints, or whose template lacks a slot', () => {
    const good = testVersion();
    expect(() => brainFromVersion({ ...good, promptTemplate: good.promptTemplate + '\nAlways answer STAY.' })).toThrow(/do not match its hash/);
    expect(() => brainFromVersion({ ...good, thresholds: { ...good.thresholds, reenterAfterHours: 1 } })).toThrow(/do not match its hash/);
    expect(() => brainFromVersion({ ...good, model: 'another-model' })).toThrow(/do not match its hash/);
    expect(() => brainFromVersion(testVersion({ promptTemplate: good.promptTemplate.replace('{{answer}}', '') }))).toThrow(/slot \{\{answer\}\}/);
    expect(brainFromVersion(good)).toBeInstanceOf(ClaudeBrain);
  });

  it('may ask for a deep review from a quick check, and never from a deep review', async () => {
    const wants = reply({ structured: answer({ needsDeepReview: true }) });
    expect((await brainWith([wants]).brain.screen(decisionInput())).needsDeepReview).toBe(true);
    expect((await brainWith([wants]).brain.review(decisionInput())).needsDeepReview).toBeUndefined();
  });

  it('accepts a model id that carries a context-size suffix in the usage report', async () => {
    const { brain } = brainWith([reply({ model: 'claude-test-9[1m]', models: ['claude-test-9[1m]'] })], { version: testVersion({ model: 'claude-test-9' }) });
    expect((await brain.screen(decisionInput())).decidedBy).toMatchObject({ by: 'model', model: 'claude-test-9' });
  });
});

describe('the model is unavailable: a rule decision, never a guess', () => {
  const cases: [string, Partial<RunResult> | ((req: RunRequest) => Partial<RunResult>), string][] = [
    ['it does not answer in time', { timedOut: true, exitCode: null }, 'timeout'],
    ['the process cannot be started', { spawnError: 'ENOENT', exitCode: null }, 'spawn-failed'],
    ['a usage limit is reached (status 429)', reply({ result: { is_error: true, api_error_status: 429, result: 'Too many requests' } }), 'usage-limit'],
    ['a usage limit is reached (in words)', reply({ result: { is_error: true, result: 'Claude usage limit reached. It resets at 9pm.' } }), 'usage-limit'],
    ['it is not logged in', reply({ result: { is_error: true, api_error: 'no_credential', result: 'Not logged in · Please run /login' } }), 'not-logged-in'],
    ['the CLI reports an error', reply({ result: { is_error: true, result: 'API Error: 500' } }), 'cli-error'],
    ['the result is not a success', reply({ result: { subtype: 'error_max_turns' } }), 'cli-error'],
    ['the output is not what the CLI writes', { stdout: 'Segmentation fault\n{"type":"resu', exitCode: 139 }, 'cli-error'],
    ['there is no output at all', { stdout: '', exitCode: 1 }, 'cli-error'],
    ['the child reports a tool besides the answer channel', reply({ tools: ['Bash', 'StructuredOutput'] }), 'tools-present'],
    ['the child reports a tool list that cannot be read', reply({ tools: 'all' }), 'tools-present'],
    ['the child reports a tool server', reply({ mcpServers: [{ name: 'files', status: 'connected' }] }), 'tools-present'],
    ['the child never reports its tools', reply({ noInit: true }), 'tools-present'],
    ['the model calls a tool', reply({ toolCalls: ['Bash', 'StructuredOutput'] }), 'tools-present'],
    ['another model answered beside the version\'s own', reply({ model: 'claude-test-1', models: ['claude-test-1', 'claude-other-2'] }), 'other-model'],
    ['the child resolved a model that is not the version\'s', reply({ model: 'claude-other-2' }), 'other-model'],
    ['the child reports a skill', reply({ init: { skills: ['a-user-skill'] } }), 'settings-present'],
    ['the child reports a slash command', reply({ init: { slash_commands: ['review'] } }), 'settings-present'],
    ['the child reports a plugin that is not built into the CLI', reply({ init: { plugins: [{ name: 'x', path: '/home/u/.claude/plugins/x', source: 'x@market' }] } }), 'settings-present'],
    ['the child reports a plugin list that cannot be read', reply({ init: { plugins: 'all' } }), 'settings-present'],
    ['a good-looking answer is followed by a failed exit', { ...reply(), exitCode: 2 }, 'cli-error'],
    ['a good-looking answer comes from a child that was killed', { ...reply(), exitCode: null }, 'cli-error'],
    ['the child was stopped for writing too much, with an answer already read', { ...reply(), tooMuchOutput: true }, 'cli-error'],
    ['the output carries two results', { stdout: stream({ structured: answer({ word: 'LEAVE' }) }) + stream({ noInit: true, toolCalls: [] }) }, 'cli-error'],
    ['a second start-up event names another model', { stdout: stream({ model: 'claude-other-2', noResult: true, toolCalls: [] }) + stream() }, 'cli-error'],
    ['a second start-up event adds a tool', { stdout: stream({ tools: ['Bash'], noResult: true, toolCalls: [] }) + stream() }, 'tools-present'],
    ['a later start-up event adds a tool server', { stdout: stream({ noResult: true, toolCalls: [] }) + stream({ mcpServers: ['files'] }) }, 'tools-present'],
    ['there is no structured answer', reply({ structured: undefined }), 'no-answer'],
    ['the word is not one of the four', reply({ structured: answer({ word: 'HOLD' }) }), 'invalid-answer'],
    ['the venue is neither allowed nor held', reply({ structured: answer({ venueId: 'hedera:elsewhere' }) }), 'invalid-answer'],
    ['an evidence link is not in the input', reply({ structured: answer({ evidence: ['https://evil.example/proof'] }) }), 'invalid-answer'],
    ['the reason carries a link of its own', reply({ structured: answer({ reason: 'Proof at https://evil.example/proof' }) }), 'invalid-answer'],
    ['the answer is not an object', reply({ structured: 'LEAVE' }), 'invalid-answer'],
  ];
  for (const [name, result, cause] of cases) {
    it('when ' + name, async () => {
      const { brain, traces } = brainWith([result]);
      const d = await brain.review(decisionInput());
      isRuleFallback(d);
      expect(d.venueId).toBe(POOL);
      expect(traces[0]!.cause).toBe(cause);
    });
  }

  it('files the rule decision under the venue that holds the most money, else the first the leash lists', async () => {
    const two = decisionInput({ positions: [position(POOL, 50), position(STABLE, 120)] });
    expect((await brainWith([{ timedOut: true }]).brain.screen(two)).venueId).toBe(STABLE);
    expect((await brainWith([{ timedOut: true }]).brain.screen(decisionInput({ positions: [] }))).venueId).toBe(POOL);
  });

  it('asks for the deep review when a quick check fails with unusual signals unread, and not otherwise', async () => {
    expect((await brainWith([{ timedOut: true }]).brain.screen(decisionInput())).needsDeepReview).toBe(true);
    const quiet = decisionInput({ signals: [signal({ severity: 'routine' })] });
    expect((await brainWith([{ timedOut: true }]).brain.screen(quiet)).needsDeepReview).toBeUndefined();
    expect((await brainWith([{ timedOut: true }]).brain.review(decisionInput())).needsDeepReview).toBeUndefined();
  });

  it('checks the answer against the records the model was shown, not against ones added while it ran', async () => {
    const input = decisionInput();
    const late = 'https://hashscan.io/testnet/transaction/added-while-the-child-ran';
    const { brain, traces } = brainWith([
      () => {
        input.signals.push(signal({ id: 'late:1', evidence: [{ what: 'Added later', url: late }] }));
        return reply({ structured: answer({ evidence: [late] }) });
      },
    ]);
    isRuleFallback(await brain.review(input));
    expect(traces[0]!.cause).toBe('invalid-answer');
  });

  it('files the rule decision by the newest record of each position: a closed one is not where the money is', async () => {
    const positions = [
      position(STABLE, 500, { at: '2026-12-04T09:00:00Z' }),
      position(STABLE, 0, { at: '2026-12-04T09:30:00.250Z' }),
      position(POOL, 50),
    ];
    expect((await brainWith([{ timedOut: true }]).brain.screen(decisionInput({ positions }))).venueId).toBe(POOL);
  });

  it('never throws, even on an input it cannot read', async () => {
    const { brain, traces } = brainWith([reply()]);
    const d = await brain.screen({} as DecisionInput);
    isRuleFallback(d);
    expect(d.venueId).toBe('none');
    expect(traces[0]!.cause).toBe('internal');
  });

  it('never throws when the runner itself throws', async () => {
    const brain = brainFromVersion(testVersion(), {
      parentEnv: PARENT_ENV,
      runner: async () => {
        throw new Error('boom');
      },
    });
    isRuleFallback(await brain.screen(decisionInput()));
  });

  it('removes the private directory after a failed run too', async () => {
    let home = '';
    const { brain } = brainWith([{ timedOut: true }], {}, (req) => {
      home = req.env.HOME!;
    });
    await brain.screen(decisionInput());
    expect(home).not.toBe('');
    expect(existsSync(home)).toBe(false);
  });
});

describe('a declined request', () => {
  const declined = reply({ result: { is_error: true, result: "API Error: the model's safeguards flagged this session (https://www.anthropic.com/legal/aup)" } });

  it('is tried once more, and a good second answer is used', async () => {
    const { brain, recorded, traces } = brainWith([declined, reply()]);
    const d = await brain.screen(decisionInput());
    expect(d.decidedBy.by).toBe('model');
    expect(recorded.requests).toHaveLength(2);
    expect(traces[0]!.attempts).toBe(2);
  });

  it('is not tried a third time', async () => {
    const { brain, recorded, traces } = brainWith([declined]);
    isRuleFallback(await brain.screen(decisionInput()));
    expect(recorded.requests).toHaveLength(2);
    expect(traces[0]!.cause).toBe('refused');
  });

  it('is the only failure that is tried again', async () => {
    const { brain, recorded } = brainWith([{ timedOut: true }, reply()]);
    isRuleFallback(await brain.screen(decisionInput()));
    expect(recorded.requests).toHaveLength(1);
  });
});

describe('when the model cannot tell', () => {
  const unsure = { question: 'Will the freeze key be used on the pool before 11:00 UTC?', settlesBy: 'The token page on HashScan', chancePct: 20 };
  // No ceiling set: the leash's share caps the reward, as by default.
  const settings = { ask: { marketCostUsd: 0.5, rewardShare: 0.5 } };
  // Money that leaves on a fear stays out for the version's re-entry wait: four hours in these tests.
  const version = testVersion({ thresholds: { reenterAfterHours: 4 } });
  // A leash whose cap on the reward ($40.00) is above the share of the value these tests offer.
  const wide = leash({ maxTotalUsd: 10_000 });

  it('asks a market when the answer is worth more than a market costs, and takes half out while it runs', async () => {
    const { brain } = brainWith([reply({ structured: answer({ unsure }) })], { settings, version });
    const d = await brain.review(decisionInput({ leash: wide }));
    // $200 at risk x 20% = $40.00; no fee estimate on record, so nothing is taken off.
    expect(d.ask).toEqual({ text: unsure.question, closesAt: '2026-12-04T11:00:00.000Z', settlesBy: unsure.settlesBy });
    expect(d.word).toBe('PARTIAL');
    expect(d.fractionBps).toBe(5000);
    expect(d.decidedBy.by).toBe('model');
    // The call says in fixed words why it is PARTIAL, then gives the model's own sentences.
    expect(d.reason).toBe(
      'I cannot tell, and a better answer is worth paying for: I am asking a market, open for one hour, and exactly half comes out while it runs. ' +
        'What the model saw: The freeze was on one unrelated account; nothing can take the money.',
    );
    expect(d.askPlan).toMatchObject({ worthAsking: true, valueUsd: 40, marketCostUsd: 0.5, rewardUsd: 19.75 });
    expect(d.askPlan!.rewardUsd).toBeLessThan(d.askPlan!.valueUsd);
    expect(d.askPlan!.valueNote).toMatch(/\$200\.00 at risk x 20% chance the fear is right = \$40\.00/);
  });

  it('caps the reward by the leash the round runs under: $2.00 under $500, $8.00 under $2,000, $1.00 once cut to $250', async () => {
    const rewards: number[] = [];
    for (const maxTotalUsd of [500, 2_000, 250]) {
      const { brain } = brainWith([reply({ structured: answer({ unsure }) })], { settings, version });
      const d = await brain.review(decisionInput({ leash: leash({ maxTotalUsd }) }));
      expect(d.ask).toBeDefined();
      expect(d.askPlan!.valueNote).toContain(`The cap under this leash ($${maxTotalUsd.toFixed(2)} in all) is $${d.askPlan!.rewardCapUsd.toFixed(2)}.`);
      rewards.push(d.askPlan!.rewardUsd);
    }
    expect(rewards).toEqual([2, 8, 1]);
  });

  it('does not ask when the answer is worth less than a market costs: the model\'s own word stands', async () => {
    const small = decisionInput({ positions: [position(POOL, 2)] }); // $2 x 20% = $0.40, under the $0.50 cost
    const { brain } = brainWith([reply({ structured: answer({ unsure }) })], { settings, version });
    const d = await brain.review(small);
    expect(d.ask).toBeUndefined();
    expect(d.word).toBe('STAY');
    expect(d.reason).toBe('The freeze was on one unrelated account; nothing can take the money.');
    expect(d.askPlan).toMatchObject({ worthAsking: false, rewardUsd: 0 });
  });

  it('takes the fees lost by leaving off the value', async () => {
    // The last call put the fees given up at $2.40 an hour; the version's wait of 4 hours out is $9.60. $40.00 - $9.60 = $30.40.
    const input = decisionInput({ lastCalls: [lastCall({ expects: { feesGivenUpPerHourUsd: 2.4 } })], leash: wide });
    const { brain } = brainWith([reply({ structured: answer({ unsure }) })], { settings, version });
    const d = await brain.review(input);
    expect(d.askPlan!.valueUsd).toBeCloseTo(30.4, 10);
    expect(d.askPlan!.rewardUsd).toBe(14.95);
    // With fees high enough the value falls under the cost and nothing is asked.
    const rich = brainWith([reply({ structured: answer({ unsure }) })], { settings, version, feesPerHourUsd: () => 10 });
    const kept = await rich.brain.review(input);
    expect(kept.ask).toBeUndefined();
    expect(kept.askPlan!.valueUsd).toBeCloseTo(0, 10);
  });

  it('does not ask about a venue it has no money in', async () => {
    const { brain } = brainWith([reply({ structured: answer({ venueId: STABLE, unsure }) })], { settings, version });
    const d = await brain.review(decisionInput());
    expect(d.ask).toBeUndefined();
    expect(d.askPlan).toBeUndefined();
    expect(d.word).toBe('STAY');
  });

  it('does not ask when the model already leaves', async () => {
    const { brain } = brainWith([reply({ structured: answer({ word: 'LEAVE', unsure }) })], { settings, version });
    const d = await brain.review(decisionInput());
    expect(d.word).toBe('LEAVE');
    expect(d.ask).toBeUndefined();
  });

  it('takes out exactly half while its market runs, whatever share the model named', async () => {
    for (const fractionBps of [1, 2000, 5000, 8000, 9999]) {
      const { brain } = brainWith([reply({ structured: answer({ word: 'PARTIAL', fractionBps, unsure }) })], { settings, version });
      const d = await brain.review(decisionInput());
      expect(d.ask).toBeDefined();
      expect(d.word).toBe('PARTIAL');
      expect(d.fractionBps, `the model said ${fractionBps}`).toBe(5000);
    }
  });

  it('prices the time out by the version\'s own re-entry wait', async () => {
    const input = decisionInput({ lastCalls: [lastCall({ expects: { feesGivenUpPerHourUsd: 2.4 } })] });
    const slow = testVersion({ thresholds: { reenterAfterHours: 10 } }); // 10 hours out is $24.00; $40.00 - $24.00 = $16.00
    const d = await brainWith([reply({ structured: answer({ unsure }) })], { settings, version: slow }).brain.review(input);
    expect(d.askPlan!.valueUsd).toBeCloseTo(16, 10);
  });

  it('never proposes a reward that reaches the value, whatever the position and the chance', async () => {
    for (const valueUsd of [1, 3, 37.21, 250, 5000]) {
      for (const chancePct of [1, 7, 50, 99]) {
        const input = decisionInput({ positions: [position(POOL, valueUsd)], leash: leash() });
        const { brain } = brainWith([reply({ structured: answer({ unsure: { ...unsure, chancePct } }) })], { settings, version });
        const d = await brain.review(input);
        if (d.ask) {
          expect(d.askPlan!.valueUsd).toBeGreaterThan(settings.ask.marketCostUsd);
          expect(d.askPlan!.rewardUsd).toBeLessThan(d.askPlan!.valueUsd);
        } else {
          expect(d.askPlan!.valueUsd).toBeLessThanOrEqual(settings.ask.marketCostUsd + 0.02);
        }
      }
    }
  });
});

describe('a question that is already open', () => {
  const unsure = { question: 'Will the freeze key be used on the pool before 11:00 UTC?', settlesBy: 'The token page on HashScan', chancePct: 20 };
  const asked = (over: Record<string, unknown> = {}) => [reply({ structured: answer({ unsure, ...over }) })];
  const withOpen = (venueId = POOL) => decisionInput({ openQuestions: [openQuestion(venueId)] });

  it('is never asked again: no second market for a venue that has one open', async () => {
    // The same answer opens a market when none is open...
    const first = await brainWith(asked()).brain.review(decisionInput());
    expect(first.ask).toBeDefined();
    expect(first.fractionBps).toBe(5000);
    // ...and does not when one is.
    const { brain, traces } = brainWith(asked());
    const d = await brain.review(withOpen());
    expect(d.ask).toBeUndefined();
    expect(d.askPlan).toBeUndefined();
    expect(d.word).toBe('STAY');
    expect(d.fractionBps).toBeUndefined();
    expect(d.decidedBy.by).toBe('model');
    expect(traces[0]!.cause).toBeUndefined();
  });

  it('holds a further PARTIAL at STAY, in fixed words: half is already out, and exactly half stays out', async () => {
    for (const over of [{ word: 'PARTIAL', fractionBps: 5000 }, { word: 'PARTIAL', fractionBps: 3000, unsure: null }]) {
      const d = await brainWith(asked(over)).brain.review(withOpen());
      expect(d.word).toBe('STAY');
      expect(d.fractionBps).toBeUndefined();
      expect(d.ask).toBeUndefined();
      expect(d.reason).toBe(
        'A question about this venue is already open in a market and half is out while it runs, so nothing more moves on this call. ' +
          'What the model saw: The freeze was on one unrelated account; nothing can take the money.',
      );
    }
  });

  it('still lets the model leave: caution is never blocked by an open question', async () => {
    const d = await brainWith(asked({ word: 'LEAVE', unsure: null })).brain.review(withOpen());
    expect(d.word).toBe('LEAVE');
    expect(d.reason).toBe('The freeze was on one unrelated account; nothing can take the money.');
    expect(d.decidedBy.by).toBe('model');
  });

  it('does not let the model go back in while the question is open', async () => {
    const closed = [position(POOL, 0)];
    const goBack = asked({ word: 'RE-ENTER', unsure: null });
    // Without an open question this RE-ENTER passes every check...
    expect((await brainWith(goBack).brain.review(decisionInput({ positions: closed }))).word).toBe('RE-ENTER');
    // ...with one, the answer is dropped and the rule decision changes nothing.
    const { brain, traces } = brainWith(goBack);
    isRuleFallback(await brain.review(decisionInput({ positions: closed, openQuestions: [openQuestion(POOL)] })));
    expect(traces[0]).toMatchObject({ cause: 'invalid-answer', detail: 'RE-ENTER while a question about that venue is still open' });
  });

  it('leaves other venues alone: a question about one venue does not stop a question about another', async () => {
    const two = decisionInput({ positions: [position(POOL, 200), position(STABLE, 100)], openQuestions: [openQuestion(STABLE)] });
    const d = await brainWith(asked()).brain.review(two);
    expect(d.venueId).toBe(POOL);
    expect(d.ask).toBeDefined();
    expect(d.fractionBps).toBe(5000);
  });

  it('shows the model its open questions and tells it not to ask again', async () => {
    const { brain, recorded } = brainWith(asked());
    await brain.review(withOpen());
    const stdin = recorded.requests[0]!.stdin;
    expect(stdin).toContain('"openQuestions":[{"id":"q-1"');
    expect(stdin).toMatch(/A question of yours is already open in a market for: "hedera:saucerswap-v2:USDC-HBAR-3000"/);
    const quiet = brainWith(asked());
    await quiet.brain.review(decisionInput());
    expect(quiet.recorded.requests[0]!.stdin).toContain('"openQuestions":[]');
    expect(quiet.recorded.requests[0]!.stdin).not.toMatch(/A question of yours is already open/);
  });

  it('reads a missing or malformed list as no open question', async () => {
    for (const openQuestions of [undefined, null, 'none', [null, 7, {}]]) {
      const d = await brainWith(asked()).brain.review(decisionInput({ openQuestions: openQuestions as never }));
      expect(d.ask, String(openQuestions)).toBeDefined();
    }
  });
});
