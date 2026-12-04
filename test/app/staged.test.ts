import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkDrill, DRILL_MARK } from '../../src/app/drill.js';
import { STAGED_SECTION, stagedDrill, stageJudgement } from '../../src/app/staged.js';
import { loadActiveJudgement } from '../../src/heir/active.js';

const A = 'hedera:saucerswap-v2:0.0.1001';
const B = 'hedera:saucerswap-v2:0.0.1002';
const dirs: string[] = [];
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'staged-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('a staged run', () => {
  it('states the same profile for every venue, apart from its id and its link', () => {
    const drill = stagedDrill('testnet', [A, B], { note: 'Staged on testnet, 5 Dec 2026' }) as { profiles: Record<string, unknown>[] };
    const blank = (p: Record<string, unknown>): string => JSON.stringify(p).replaceAll(String(p.venueId), 'V').replace(/0\.0\.\d+/g, 'N');
    expect(blank(drill.profiles[0]!)).toBe(blank(drill.profiles[1]!));
    // Nothing in the file may tell one venue from another, or say what the run stages.
    expect(JSON.stringify(drill)).not.toMatch(/attack|hack|\brug\b|look-alike|victim/i);
  });

  it('writes a drill the agent accepts, with the pool-size floor waived and no signal', () => {
    const checked = checkDrill('testnet', stagedDrill('testnet', [A, B], { note: 'Staged on testnet' }));
    expect(checked.signals).toEqual([]);
    expect(checked.profiles.map((p) => p.venueId)).toEqual([A, B]);
    for (const p of checked.profiles) {
      expect(p.grade).toBe('B');
      expect(p.waive).toEqual(['depth']);
      expect(p.summary.startsWith(DRILL_MARK)).toBe(true);
    }
  });

  it('sets aside the findings the owner names, and refuses a key that is not a finding', () => {
    const checked = checkDrill('testnet', stagedDrill('testnet', [A], { note: 'Staged on testnet', waive: ['depth', 'peg'] }));
    expect(checked.profiles[0]!.waive).toEqual(['depth', 'peg']);
    expect(() => stagedDrill('testnet', [A], { note: 'x', waive: ['everything' as never] })).toThrow(/waive must list finding keys/);
  });

  it('refuses mainnet, an empty list, a venue listed twice and an id it cannot hold', () => {
    expect(() => stagedDrill('mainnet', [A], { note: 'x' })).toThrow(/test network/);
    expect(() => stagedDrill('testnet', [], { note: 'x' })).toThrow(/at least one venue/);
    expect(() => stagedDrill('testnet', [A, A], { note: 'x' })).toThrow(/twice/);
    expect(() => stagedDrill('testnet', ['base:aave:usdc'], { note: 'x' })).toThrow(/not a venue id/);
    expect(() => stagedDrill('testnet', [A], { note: '  ' })).toThrow(/note/);
    expect(() => stageJudgement('mainnet', scratch(), { at: '2026-12-05T00:00:00.000Z', note: 'x' })).toThrow(/test network/);
  });

  it('seeds a judgement store from the live version, with the staged section and the live thresholds', () => {
    const dir = scratch();
    const live = loadActiveJudgement().version;
    const made = stageJudgement('testnet', dir, { at: '2026-12-05T00:00:00.000Z', note: 'Staged on testnet' });
    expect(made.created).toBe(true);
    const staged = loadActiveJudgement(dir).version;
    expect(staged.hash).toBe(made.hash);
    expect(staged.hash).not.toBe(live.hash);
    expect(staged.model).toBe(live.model);
    expect(staged.thresholds).toEqual(live.thresholds);
    expect(staged.promptTemplate).toContain(STAGED_SECTION);
    expect(staged.promptTemplate.replace(STAGED_SECTION, '')).toBe(live.promptTemplate);
    // A second call leaves the store as it is.
    expect(stageJudgement('testnet', dir, { at: '2026-12-06T00:00:00.000Z', note: 'again' })).toEqual({ hash: made.hash, created: false });
  });
});
