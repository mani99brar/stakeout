import { describe, expect, it } from 'vitest';
import { renderPrompt } from '../../src/brain/prompt.js';
import { answerKey, modelCostUsd, shownOf } from '../../scripts/sim/answers.js';
import { decisionInput, testVersion } from '../brain/fixtures.js';

const req = (dir: string, fence: string, extra = '') => ({
  cwd: `${dir}/cwd`,
  args: ['--model', 'claude-haiku-5-5', '--settings', `${dir}/settings.json`],
  stdin: `<<<POLICY ${fence}>>>\nbe careful\n<<<END POLICY ${fence}>>>\n<<<DATA ${fence}>>>{"a":1${extra}}<<<END DATA ${fence}>>>`,
});

describe('the recorded answer key', () => {
  it('ignores the per-call working folder and fence code', () => {
    expect(answerKey(req('/tmp/stakeout-brain-AAA', 'a'.repeat(24)))).toBe(answerKey(req('/tmp/stakeout-brain-BBB', 'b'.repeat(24))));
  });
  it('changes with the question itself', () => {
    expect(answerKey(req('/tmp/x', 'a'.repeat(24)))).not.toBe(answerKey(req('/tmp/x', 'a'.repeat(24), ',"b":2')));
  });
});

describe('the model\'s cost in a replay', () => {
  // As the agent writes them (src/app/answers.ts): one record per venue shown, each with the whole call's cost.
  const rec = (at: string, check: 'quick' | 'deep', venueId: string, costUsd: number) => ({ at, check, model: 'claude-opus-5-5', venueId, seconds: 31.4, attempts: 1, costUsd });
  const venues = ['hedera:saucerswap-v2:0.0.3964804', 'hedera:saucerswap-v2:0.0.10418141'];

  it('counts a call shown two venues once, as the live books do', () => {
    expect(modelCostUsd(venues.map((v) => rec('2026-11-26T00:15:00.000Z', 'quick', v, 0.12)))).toBeCloseTo(0.12, 10);
  });

  it('counts a quick check and the deep review of one round, and calls of two rounds, each once', () => {
    const records = [
      ...venues.map((v) => rec('2026-11-26T00:15:00.000Z', 'quick', v, 0.1)),
      ...venues.map((v) => rec('2026-11-26T00:15:00.000Z', 'deep', v, 0.4)),
      ...venues.map((v) => rec('2026-11-26T00:20:00.000Z', 'quick', v, 0.1)),
    ];
    expect(modelCostUsd(records)).toBeCloseTo(0.6, 10);
    expect(modelCostUsd([])).toBe(0);
  });
});

describe('what the model is shown', () => {
  it('reads the records back out of the prompt the agent writes, with the check', () => {
    const input = decisionInput();
    const quick = shownOf(renderPrompt(testVersion(), 'screen', input).text);
    const deep = shownOf(renderPrompt(testVersion(), 'review', input).text);
    expect(quick?.check).toBe('quick');
    expect(deep?.check).toBe('deep');
    expect(quick?.records.venues).toEqual(JSON.parse(JSON.stringify(input.venues, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))));
    expect(shownOf('no records here')).toBeUndefined();
  });
});
