import { describe, expect, it } from 'vitest';
import { modelCostUsd } from '../../scripts/sim/answers.js';
import { decisionRows } from '../../scripts/sim/decisions.js';
import type { Call } from '../../src/types.js';

const POOL = 'hedera:saucerswap-v2:0.0.3964804';
const STABLE = 'hedera:saucerswap-v2:0.0.10418141';
const QUICK = 'claude-haiku-5-5';
const DEEP = 'claude-opus-5-5';

const call = (at: string, venueId: string, word: string, reason: string, by: { by: 'model'; model: string } | { by: 'rule'; rule: string }): Call =>
  ({ seq: 1, at, venueId, word, kind: 'allocation', reason, evidence: [], decidedBy: by.by === 'model' ? { ...by, promptHash: 'p' } : by, leashVersion: 1 }) as unknown as Call;

const rec = (at: string, venueId: string, check: 'quick' | 'deep', word: string, reason: string, costUsd: number) => ({
  at,
  asked: 'the situation changed',
  check,
  model: check === 'deep' ? DEEP : QUICK,
  answeredBy: check === 'deep' ? DEEP : QUICK,
  venueId,
  outcome: 'answered' as const,
  word,
  reason,
  seconds: check === 'deep' ? 60 : 6,
  attempts: 1,
  costUsd,
});

describe('decisions.csv', () => {
  const T1 = '2026-11-26T00:00:00.000Z';
  const T2 = '2026-11-26T01:00:00.000Z';
  const T3 = '2026-11-26T02:00:00.000Z';
  const records = [
    // Round 1: the quick check said RE-ENTER, the deep review decided it. One record per venue, each with the call's cost.
    rec(T1, POOL, 'quick', 'RE-ENTER', 'quick says in', 0.0056),
    rec(T1, STABLE, 'quick', 'STAY', 'quick keeps out', 0.0056),
    rec(T1, POOL, 'deep', 'RE-ENTER', 'deep says in', 0.2596),
    rec(T1, STABLE, 'deep', 'STAY', 'deep keeps out', 0.2596),
    // Round 2: the quick check alone.
    rec(T2, POOL, 'quick', 'STAY', 'all is well', 0.0057),
    rec(T2, STABLE, 'quick', 'STAY', 'still out', 0.0057),
    // Round 3: asked, and no call was published.
    rec(T3, STABLE, 'quick', 'STAY', 'still out', 0.006),
  ];
  const calls = [
    call(T1, POOL, 'RE-ENTER', 'deep says in', { by: 'model', model: DEEP }),
    call(T1, STABLE, 'STAY', 'deep keeps out', { by: 'model', model: DEEP }),
    call(T2, POOL, 'STAY', 'all is well', { by: 'model', model: QUICK }),
    call(T2, POOL, 'PARTIAL', 'the leash caps grade B at $300', { by: 'rule', rule: 'leash' }),
  ];
  const rows = decisionRows(calls, records);

  it('names the check that decided each call and that check\'s cost', () => {
    expect(rows.map((r) => [r.at, r.venueId, r.word, r.check, r.model, r.checkCostUsd])).toEqual([
      [T1, POOL, 'RE-ENTER', 'deep', DEEP, 0.2596],
      [T1, STABLE, 'STAY', 'deep', DEEP, 0.2596],
      [T2, POOL, 'STAY', 'quick', QUICK, 0.0057],
      [T2, POOL, 'PARTIAL', '', '', ''],
      [T3, '', '', '', '', ''],
    ]);
    expect(rows[3]!.decidedBy).toBe('rule:leash');
  });

  it('counts each round\'s model cost once, so the column adds up to the run\'s cost', () => {
    expect(rows.map((r) => r.roundCostUsd)).toEqual([0.0056 + 0.2596, '', 0.0057, '', 0.006]);
    const sum = rows.reduce((n, r) => n + (r.roundCostUsd === '' ? 0 : r.roundCostUsd), 0);
    expect(sum).toBeCloseTo(modelCostUsd(records), 12);
  });

  it('gives a quick check\'s RE-ENTER that the deep review did not back, now a STAY, to the quick check', () => {
    const at = '2026-11-27T00:00:00.000Z';
    const r = [rec(at, POOL, 'quick', 'RE-ENTER', 'fees pay', 0.005), { ...rec(at, POOL, 'deep', 'STAY', '', 0.2), outcome: 'missing' as const, word: null, reason: null }];
    const c = call(at, POOL, 'STAY', 'fees pay (no entry: the deep review did not say RE-ENTER here)', { by: 'model', model: QUICK });
    const row = decisionRows([c], r)[0]!;
    expect(row).toMatchObject({ check: 'quick', model: QUICK, checkCostUsd: 0.005 });
    expect(row.roundCostUsd).toBeCloseTo(0.205, 12);
  });

  it('gives a quick check\'s PARTIAL that stands beside a deep review to the quick check', () => {
    const at = '2026-11-28T00:00:00.000Z';
    const r = [rec(at, POOL, 'quick', 'PARTIAL', 'too much in one place', 0.005), rec(at, POOL, 'deep', 'STAY', 'fine as it is', 0.2)];
    const c = call(at, POOL, 'PARTIAL', 'too much in one place', { by: 'model', model: QUICK });
    expect(decisionRows([c], r)[0]).toMatchObject({ check: 'quick', model: QUICK, checkCostUsd: 0.005 });
  });
});
