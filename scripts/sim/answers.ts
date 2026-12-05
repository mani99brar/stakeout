// The model at the BrainOptions.runner seam: records each real answer to sim/answers.jsonl, or replays it.
// The key is the hash of what the child is given (its arguments and its input) with the per-call working
// folder taken out, so the same question asked in two runs finds the same answer. A replay never guesses:
// a question with no recorded answer stops the run.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { spawnRunner, type Runner, type RunResult } from '../../src/brain/runner.js';

export type ModelMode = 'record' | 'replay' | 'off';

export class MissingAnswer extends Error {}

export function answerKey(req: { args: string[]; stdin: string; cwd: string }): string {
  const dir = dirname(req.cwd);
  // The prompt fences outsiders' text with a code made fresh for each call (src/brain/prompt.ts); it says nothing
  // about the question, so it is taken out of the key, like the call's own working folder.
  const fence = /<<<POLICY ([0-9a-f]{24})>>>/.exec(req.stdin)?.[1];
  const scrub = (s: string): string => {
    let out = s.split(dir).join('<dir>').split(dir.replace(/\\/g, '/')).join('<dir>');
    if (fence) out = out.split(fence).join('<fence>');
    return out;
  };
  return createHash('sha256').update(JSON.stringify({ args: req.args.map(scrub), stdin: scrub(req.stdin) })).digest('hex');
}

export class AnswerBook {
  private readonly answers = new Map<string, RunResult>();
  missing: string | null = null;
  recorded = 0;
  replayed = 0;

  constructor(
    readonly file: string,
    readonly mode: ModelMode,
  ) {
    if (existsSync(file)) {
      for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
        const row = JSON.parse(line) as { key: string; result: RunResult };
        this.answers.set(row.key, row.result);
      }
    }
  }

  get size(): number {
    return this.answers.size;
  }

  runner(): Runner {
    return async (req) => {
      if (this.mode === 'off') return { stdout: '', stderr: 'the model is off in this simulation', exitCode: 1, timedOut: false };
      const key = answerKey(req);
      const known = this.answers.get(key);
      if (known) {
        this.replayed++;
        return known;
      }
      if (this.mode === 'replay') {
        this.missing ??= key;
        throw new MissingAnswer(`no recorded answer for question ${key.slice(0, 12)}`);
      }
      const result = await spawnRunner(req);
      // Only a finished answer is kept; a failure is asked again next time rather than replayed as one.
      if (result.exitCode === 0 && !result.timedOut && !result.spawnError) {
        this.answers.set(key, result);
        appendFileSync(this.file, JSON.stringify({ key, result: { stdout: result.stdout, stderr: '', exitCode: 0, timedOut: false } }) + '\n');
        this.recorded++;
      }
      return result;
    };
  }
}
