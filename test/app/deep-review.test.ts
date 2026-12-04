// Money goes in only on the deep review's word. A quick check's RE-ENTER always asks for the deep review,
// whose word decides the entry; when it gives none, nothing is entered, and the quick check's LEAVE and
// PARTIAL still act. On mainnet a quick check alone once said RE-ENTER for a pool.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AnswerRecord } from '../../src/app/answers.js';
import { tokenRecord, when } from '../watch/fake.js';
import { ENTER, makeHarness, type Harness, type ModelAnswer } from './harness.js';

const TOKEN = '0.0.1183558';
const TOKEN_POOL = '0.0.2661057';
const HOLDING = `hedera:token:${TOKEN}`;
const TOKEN_PAGE = `https://hashscan.io/testnet/token/${TOKEN}`;
const SCORES = { security: 85, price: 70, profit: 70, sentiment: 80 };

const recordsOf = (h: Harness): AnswerRecord[] => {
  const file = join(h.parts.dataDir, 'model-answers.testnet.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as AnswerRecord) : [];
};

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.STAKEOUT_TOKEN_POOLS;
  process.env.STAKEOUT_TOKEN_POOLS = `${TOKEN}=${TOKEN_POOL}`;
});
afterEach(() => {
  if (saved === undefined) delete process.env.STAKEOUT_TOKEN_POOLS;
  else process.env.STAKEOUT_TOKEN_POOLS = saved;
});

function drillBoth(h: Harness): void {
  writeFileSync(
    h.parts.drillFile!,
    JSON.stringify({
      drill: true,
      note: 'a test rehearsal',
      profiles: [
        { venueId: h.venueId, grade: 'B', scores: SCORES, summary: 'the pool is graded B for this rehearsal' },
        { venueId: HOLDING, grade: 'B', scores: SCORES, summary: 'the token is graded B for this rehearsal' },
      ],
      signals: [],
    }),
  );
}
const BUY: ModelAnswer = { venueId: HOLDING, word: 'RE-ENTER', kind: 'allocation', reason: 'The token is graded B and the book holds HBAR.', evidence: [TOKEN_PAGE] };
const LEAVE_POOL: ModelAnswer = { word: 'LEAVE', kind: 'allocation', reason: 'The fees here do not pay for the risk this week.', evidence: [] };

describe('an entry needs the deep review', () => {
  it("asks the deep review after a quick check's RE-ENTER, and its STAY keeps the money out", async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.checks(ENTER, { word: 'STAY', kind: 'allocation', reason: 'The fees do not pay for the move yet.' });
    const report = await h.round();
    expect(h.asked.length).toBe(2);
    expect(h.position().open).toBe(false);
    expect(h.world.sent).toEqual([]);
    expect(report.notes).toContain(`the quick check said RE-ENTER for ${h.venueId}: the deep review decides every entry`);
    expect(recordsOf(h).map((r) => `${r.check} ${r.word}`)).toEqual(['quick RE-ENTER', 'deep STAY']);
    expect(report.notes).not.toContain('the quick check asked for the deep review');
  });

  it('asks nothing more after a quick STAY', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.checks({ word: 'STAY' }, { ...ENTER, needsDeepReview: false });
    // The second answer stays unused.
    await h.round();
    expect(h.asked.length).toBe(1);
    expect(h.position().open).toBe(false);
  });

  it('enters nothing when the deep review gives no word, while the quick check\'s LEAVE still acts', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    h.extraRoutes.push(when([`/api/v1/tokens/${TOKEN}`], tokenRecord(TOKEN, 'OTHER')));
    await h.signLeash({ allowedVenues: [h.venueId, HOLDING] });
    h.agent.state.bookHbarTinybar = String(20n * 100_000_000n);
    drillBoth(h);
    h.model({ venues: [ENTER, { venueId: HOLDING, word: 'STAY' }] });
    await h.round();
    expect(h.position().open).toBe(true);

    h.advance(7 * 3_600_000);
    drillBoth(h);
    h.checks({ venues: [LEAVE_POOL, BUY] }, { unavailable: true }, { unavailable: true }, { unavailable: true });
    const report = await h.round();
    expect(report.notes).toContain('the deep review gave no word: nothing is entered, and the quick check\'s other words stand');
    expect(h.position().open).toBe(false); // the pool was left on the quick check's word
    expect(h.world.tokenOf(TOKEN, h.account.evm)).toBe(0n); // and the token was not bought
    expect(report.moved.map((r) => r.action)).not.toContain('enter');
  });

  it("still leaves on the quick check's LEAVE when the quick check itself asked for the deep review and it gives no word", async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);

    h.advance(7 * 3_600_000);
    h.drill('B');
    h.checks({ ...LEAVE_POOL, needsDeepReview: true }, { unavailable: true }, { unavailable: true }, { unavailable: true });
    const report = await h.round();
    expect(report.notes).toContain('the quick check asked for the deep review');
    expect(h.position().open).toBe(false);
    expect(report.moved.map((r) => r.action)).toContain('exit');
  });
});
