import { describe, expect, it } from 'vitest';
import { answerKey } from '../../scripts/sim/answers.js';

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
