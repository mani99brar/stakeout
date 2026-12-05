// What the model looked up is said with the call: on the public log, in the round's notes and in the
// answers file. The stand-in below prints what the real CLI prints for a run with lookups.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AnswerRecord } from '../../src/app/answers.js';
import type { Lookup } from '../../src/types.js';
import { ENTER, MODEL, makeHarness, type Harness } from './harness.js';

const MIRROR = 'https://testnet.mirrornode.hedera.com/api/v1/tokens/0.0.5449';
const recordsOf = (h: Harness): AnswerRecord[] => {
  const file = join(h.parts.dataDir, 'model-answers.testnet.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as AnswerRecord) : [];
};

/** Lets the harness's model look things up: a start with the lookup flags gets a fetch and a search put before its answer. */
function withLookups(h: Harness, opts: { hang?: boolean } = {}): { at: () => string } {
  let lookedAt = '';
  const inner = h.parts.brain.runner!;
  h.parts.brain = {
    ...h.parts.brain,
    now: h.parts.now, // the harness runs on its own clock; the records of a round are "the present" on it
    runner: async (req) => {
      if (!req.args.includes('WebFetch,WebSearch')) return inner(req);
      const at = (lookedAt = h.parts.now().toISOString());
      const looked = [
        { type: 'assistant', timestamp: at, message: { model: MODEL, content: [{ type: 'tool_use', id: 't1', name: 'WebFetch', input: { url: MIRROR, prompt: 'keys' } }] } },
        { type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a page' }] }, tool_result_meta: [{ id: 't1', permission_decision: { decision: 'accept' } }] },
        { type: 'assistant', timestamp: at, message: { model: MODEL, content: [{ type: 'tool_use', id: 't2', name: 'WebSearch', input: { query: 'saucerswap incident' } }] } },
        { type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'results' }] }, tool_result_meta: [{ id: 't2', permission_decision: { decision: 'accept' } }] },
      ];
      if (opts.hang) return { stdout: looked.slice(0, 1).map((l) => JSON.stringify(l)).join('\n'), stderr: '', exitCode: null, timedOut: true };
      const run = await inner(req);
      // The harness's stream names no author for its turns; the real CLI names the model on each.
      const lines = run.stdout.trim().split('\n').map((l) => {
        const ev = JSON.parse(l) as { type: string; message?: { model?: string } };
        if (ev.type === 'assistant' && ev.message) ev.message.model = MODEL;
        return JSON.stringify(ev);
      });
      return { ...run, stdout: [lines[0], ...looked.map((l) => JSON.stringify(l)), ...lines.slice(1)].join('\n') + '\n' };
    },
  };
  return { at: () => lookedAt };
}

describe('lookups in a round', () => {
  it('the deep review looked two things up: the call on the log, the note and the answers file all name them; the quick check has none', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    const looked = withLookups(h);
    await h.signLeash();
    h.drill('B');
    h.checks({ venues: [{ word: 'STAY', reason: 'Something needs a closer look.' }], needsDeepReview: true }, { ...ENTER, reason: 'The mirror node shows the freeze key unused; the pool is graded B.' });
    const report = await h.round();
    const expected: Lookup[] = [
      { tool: 'fetch', target: MIRROR, at: looked.at(), outcome: 'ok' },
      { tool: 'search', target: 'saucerswap incident', at: looked.at(), outcome: 'ok' },
    ];

    // The quick check was started without tools, the deep review with the two lookup tools, and nothing after.
    const starts = h.asked.map((a) => (JSON.parse(a) as { args: string[] }).args);
    expect(starts).toHaveLength(2);
    expect(starts[0]![starts[0]!.indexOf('--tools') + 1]).toBe('');
    expect(starts[1]![starts[1]!.indexOf('--tools') + 1]).toBe('WebFetch,WebSearch');
    expect(report.modelCalls).toBe(2);

    const calls = await h.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ word: 'RE-ENTER', decidedBy: { by: 'model' }, lookups: expected, reason: 'The mirror node shows the freeze key unused; the pool is graded B.' });
    expect(calls[0]!.lookupsDropped).toBeUndefined();
    expect(h.position().open).toBe(true);

    const records = recordsOf(h);
    expect(records.map((r) => r.check)).toEqual(['quick', 'deep']);
    expect(records[0]!.lookups).toBeUndefined();
    expect(records[1]).toMatchObject({ lookups: expected, lookupsUsed: true, word: 'RE-ENTER' });
    expect(report.notes.some((n) => n.startsWith('model answer (deep review') && n.includes(`[looked up: fetch ${MIRROR}; search "saucerswap incident"]`))).toBe(true);
    expect(h.lines.some((l) => l.startsWith('SAY call #') && l.includes(`[looked up: fetch ${MIRROR}`))).toBe(true);
  });

  it('a lookup that hangs: the review is asked again without tools in the same round, the entry still goes ahead, and the call carries no list', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    withLookups(h, { hang: true });
    await h.signLeash();
    h.drill('B');
    h.model({ venues: [{ word: 'STAY', reason: 'Something needs a closer look.' }], needsDeepReview: true }, { ...ENTER, reason: 'The closer look finds nothing; the pool is graded B.' });
    const report = await h.round();
    expect(report.modelCalls).toBe(3); // the quick check, the try with lookups, the review without them
    const calls = await h.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.word).toBe('RE-ENTER');
    expect(calls[0]!.lookups).toBeUndefined();
    // The dropped try's lookup informed no word of the call, and is on the public log under its own name.
    expect(calls[0]!.lookupsDropped).toMatchObject([{ tool: 'fetch', target: MIRROR, outcome: 'failed' }]);
    expect(h.lines.some((l) => l.startsWith('SAY call #') && l.includes(`[looked up, in a try that was dropped: fetch ${MIRROR} (failed)]`))).toBe(true);
    expect(h.position().open).toBe(true);
    const deep = recordsOf(h).find((r) => r.check === 'deep')!;
    expect(deep).toMatchObject({ outcome: 'answered', lookupsUsed: false, attempts: 2 });
    expect(deep.lookups).toMatchObject([{ tool: 'fetch', target: MIRROR, outcome: 'failed' }]);
    expect(deep.lookupProblem).toMatch(/^timeout/);
  });

  it('RE-ENTER after a lookup goes ahead on its own: no review without lookups is asked to confirm it', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    withLookups(h);
    await h.signLeash();
    h.drill('B');
    h.checks(
      { venues: [{ word: 'STAY', reason: 'Something needs a closer look.' }], needsDeepReview: true },
      { ...ENTER, reason: 'A search result says the pool is safe again.' },
      // What a review without lookups would say. It is never asked, so it never holds the entry back.
      { venues: [{ word: 'STAY', reason: 'The records alone do not show the cause resolved.' }] },
    );
    const report = await h.round();
    expect(report.modelCalls).toBe(2);
    const calls = await h.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ word: 'RE-ENTER', decidedBy: { by: 'model' }, reason: 'A search result says the pool is safe again.' });
    expect(h.position().open).toBe(true);
    const deep = recordsOf(h).find((r) => r.check === 'deep')!;
    expect(deep).toMatchObject({ word: 'RE-ENTER', outcome: 'answered', lookupsUsed: true, attempts: 1 });
    expect(deep.lookups).toHaveLength(2);
    expect(deep.lookupProblem).toBeUndefined();
  });
});
