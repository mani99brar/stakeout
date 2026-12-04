// Every time the model is asked, what came back for each venue it was shown is on record: one line in the
// round's notes and one JSON line in the data folder, whatever the word was and whether it was used.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AnswerRecord } from '../../src/app/answers.js';
import { tokenRecord, when } from '../watch/fake.js';
import { ENTER, MODEL, makeHarness, type Harness } from './harness.js';

const TOKEN = '0.0.1183558';
const HOLDING = `hedera:token:${TOKEN}`;
const SCORES = { security: 85, price: 70, profit: 70, sentiment: 80 };

const fileOf = (h: Harness): string => join(h.parts.dataDir, 'model-answers.testnet.jsonl');
const recordsOf = (h: Harness): AnswerRecord[] =>
  existsSync(fileOf(h)) ? readFileSync(fileOf(h), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as AnswerRecord) : [];
const answerNotes = (notes: string[]): string[] => notes.filter((n) => n.startsWith('model answer ('));

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.STAKEOUT_TOKEN_POOLS;
  process.env.STAKEOUT_TOKEN_POOLS = `${TOKEN}=0.0.2661057`;
});
afterEach(() => {
  if (saved === undefined) delete process.env.STAKEOUT_TOKEN_POOLS;
  else process.env.STAKEOUT_TOKEN_POOLS = saved;
});

describe("the model's answers on record", () => {
  it('a STAY that keeps an empty venue empty: the word, the reason, the check, the model and what it was shown', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model({ word: 'STAY', kind: 'allocation', reason: 'Entering costs more than the fees would earn in days.' });
    const report = await h.round();
    expect(await h.calls()).toEqual([]); // nothing is said on the log for an empty venue kept empty

    const notes = answerNotes(report.notes);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('quick check');
    expect(notes[0]).toContain(MODEL);
    expect(notes[0]).toContain(`${h.venueId} STAY (allocation): "Entering costs more than the fees would earn in days."`);
    expect(notes[0]).toContain('decided by model');
    expect(h.lines).toContain(notes[0]); // and it reaches the process log

    const records = recordsOf(h);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      check: 'quick',
      model: MODEL,
      answeredBy: MODEL,
      venueId: h.venueId,
      outcome: 'answered',
      word: 'STAY',
      kind: 'allocation',
      reason: 'Entering costs more than the fees would earn in days.',
      decidedBy: 'model',
      drill: true,
      attempts: 1,
      shown: { grade: 'B', placedUsd: 0, roomUsd: 40 },
    });
    expect(typeof records[0]!.costUsd).toBe('number');
    expect(typeof records[0]!.seconds).toBe('number');
    expect(records[0]!.asked).toBe('the situation changed');
  });

  it('a model that cannot answer: every venue it was shown is on record with exactly why', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model({ unavailable: true });
    const report = await h.round();
    const records = recordsOf(h);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ venueId: h.venueId, outcome: 'failed', word: null, reason: null });
    expect(records[0]!.decidedBy).toContain('rule (model-unavailable)');
    expect(records[0]!.problem).toMatch(/^cli-error/);
    expect(answerNotes(report.notes)[0]).toContain('NOT USED: cli-error');
  });

  it('a RE-ENTER the answer check refuses: the model\'s word and reason are kept beside the refusal', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model({ word: 'RE-ENTER', kind: 'allocation', reason: 'Graded B and room is there.', evidence: [] });
    const report = await h.round();
    expect(h.position().open).toBe(false);
    const records = recordsOf(h);
    expect(records[0]).toMatchObject({ outcome: 'refused', word: 'RE-ENTER', reason: 'Graded B and room is there.' });
    expect(records[0]!.problem).toContain('RE-ENTER without a public record');
    expect(answerNotes(report.notes)[0]).toContain('RE-ENTER (allocation): "Graded B and room is there."; NOT USED: the answer check refused it');
  });

  it('a quick check that asks for a deep review: both answers are on record, each with its own check', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model({ venues: [{ word: 'STAY', reason: 'Something needs a closer look.' }], needsDeepReview: true }, { ...ENTER, reason: 'The closer look finds nothing; the pool is graded B.' });
    const report = await h.round();
    expect(report.modelCalls).toBe(2);
    const records = recordsOf(h);
    expect(records.map((r) => `${r.check} ${r.word} ${r.outcome}`)).toEqual(['quick STAY answered', 'deep RE-ENTER answered']);
    expect(records[0]!.needsDeepReview).toBe(true);
    expect(h.position().open).toBe(true);
  });

  it('entries refused because a venue got no usable word: the note names that venue, and both answers are on record', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    h.extraRoutes.push(when([`/api/v1/tokens/${TOKEN}`], tokenRecord(TOKEN, 'OTHER')));
    await h.signLeash({ allowedVenues: [h.venueId, HOLDING] });
    writeFileSync(
      h.parts.drillFile!,
      JSON.stringify({
        drill: true,
        note: 'a test rehearsal',
        profiles: [
          { venueId: h.venueId, grade: 'B', scores: SCORES, summary: 'the pool is graded B' },
          { venueId: HOLDING, grade: 'B', scores: SCORES, summary: 'the token is graded B' },
        ],
        signals: [],
      }),
    );
    // The token's RE-ENTER cites no record, so the check drops it; the pool's RE-ENTER passes.
    h.model({ venues: [ENTER, { venueId: HOLDING, word: 'RE-ENTER', kind: 'allocation', reason: 'Room is there.', evidence: [] }] });
    const report = await h.round();
    expect(h.position().open).toBe(false);
    // The pool's RE-ENTER asks for the deep review, which gives the same answer and so no word for the token.
    expect(report.notes).toContain(`the deep review gave no word for ${HOLDING}: nothing is entered this round`);
    const records = recordsOf(h);
    expect(records.map((r) => `${r.check} ${r.venueId} ${r.word} ${r.outcome}`).sort()).toEqual(
      ['quick', 'deep'].flatMap((check) => [`${check} ${h.venueId} RE-ENTER answered`, `${check} ${HOLDING} RE-ENTER refused`]).sort(),
    );
  });

  it('a dry run prints the answers and writes nothing', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    (h.parts as { dryRun: boolean }).dryRun = true;
    h.model({ word: 'STAY', kind: 'allocation', reason: 'Not worth the cost.' });
    const report = await h.round();
    expect(answerNotes(report.notes)).toHaveLength(1);
    expect(existsSync(fileOf(h))).toBe(false);
  });
});
