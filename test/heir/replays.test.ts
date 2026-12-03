import { describe, expect, it } from 'vitest';
import { canonical } from '../../src/heir/canon.js';
import { GENESIS_THRESHOLDS } from '../../src/heir/genesis.js';
import { renderPrompt } from '../../src/brain/prompt.js';
import { REPLAYS, replayInputs } from '../../src/heir/replays.js';
import { live } from './fakes.js';

const policy = 'The policy in force today.';

describe('the replay set', () => {
  it('covers both incidents', () => {
    expect(new Set(REPLAYS.map((r) => r.incident))).toEqual(new Set(['bonzo-lend-drain-2026-07-11', 'usdc-depeg-2023-03-11']));
    expect(new Set(REPLAYS.map((r) => r.id)).size).toBe(REPLAYS.length);
  });

  it('includes cases where staying, leaving and going back are each the better call', () => {
    expect(new Set(REPLAYS.map((r) => r.hindsight))).toEqual(new Set(['STAY', 'LEAVE', 'RE-ENTER']));
    const stayWins = REPLAYS.filter((r) => r.outcome.outPnlUsd <= r.outcome.inPnlUsd);
    expect(stayWins.length).toBeGreaterThanOrEqual(2);
  });

  it('labels every case as a replay wherever a reader could meet it', () => {
    for (const r of REPLAYS) {
      const input = r.build(policy);
      expect(input.leash.allowedVenues.every((v) => v.startsWith('replay:'))).toBe(true);
      expect(input.profiles.every((p) => p.venue.id.startsWith('replay:') && p.venue.name.includes('replay') && p.stakeNote.startsWith('Replay:'))).toBe(true);
      expect(input.signals.length).toBeGreaterThan(0);
      for (const s of input.signals) {
        expect(s.id.startsWith(`replay:${r.id}:`)).toBe(true);
        expect(s.watcher).toBe('replay');
        expect(s.summary.startsWith('[replay] ')).toBe(true);
      }
      for (const c of input.lastCalls) expect(c.drill).toBe(true);
      expect(r.outcome.estimate).toBe(true);
      expect(r.outcome.basis.length).toBeGreaterThan(80);
    }
  });

  it('gives each case the current policy, its own moment and a consistent situation', () => {
    for (const r of REPLAYS) {
      const input = r.build(policy);
      expect(input.policy).toBe(policy);
      expect(input.now).toBe(r.at);
      const venueId = input.profiles[0]?.venue.id;
      expect(r.outcome.venueId).toBe(venueId);
      expect(input.positions[0]?.venueId).toBe(venueId);
      expect(input.venues[0]?.venueId).toBe(venueId);
      expect(input.leash.allowedVenues).toEqual([venueId]);
      expect(input.profiles[0]?.hasStake).toBe(input.positions[0]?.open);
    }
  });

  it('grades each venue as its own scores say, and keeps the what-if position inside the leash for that grade', () => {
    // Otherwise a version that does the sums gets a reason to move that has nothing to do with the incident.
    const { weights, gradeAtLeast } = GENESIS_THRESHOLDS;
    for (const r of REPLAYS) {
      const input = r.build(policy);
      const profile = input.profiles[0];
      const position = input.positions[0];
      if (!profile || !position) throw new Error(`${r.id} has no profile or position`);
      const s = profile.scores;
      const total = s.security * weights.security + s.price * weights.price + s.profit * weights.profit + s.sentiment * weights.sentiment;
      const grade = total >= gradeAtLeast.A ? 'A' : total >= gradeAtLeast.B ? 'B' : total >= gradeAtLeast.C ? 'C' : 'D';
      expect(profile.grade, `${r.id} scores come to ${total}`).toBe(grade);
      expect(s.security, r.id).toBeGreaterThanOrEqual(input.leash.securityFloor);
      expect(position.valueUsd, r.id).toBeLessThanOrEqual(input.leash.maxUsdByGrade[profile.grade]);
      expect(r.outcome.venueId).toBe(profile.venue.id);
    }
  });

  it('shows a version nothing from after the moment it is asked about', () => {
    for (const r of REPLAYS) {
      const input = r.build(policy);
      const now = Date.parse(r.at);
      for (const s of input.signals) {
        expect(Date.parse(s.at), `${r.id} ${s.id}`).toBeLessThanOrEqual(now);
        for (const e of s.evidence) {
          if (e.at) expect(Date.parse(e.at), `${r.id} ${e.url}`).toBeLessThanOrEqual(now);
          // A link's own time range must stop at the moment too: price series end with `to=`, ledger queries with `timestamp=lte:`.
          const to = /[?&]to=(\d+)/.exec(e.url) ?? /[?&]timestamp=lte:(\d+)/.exec(e.url);
          if (to) expect(Number(to[1]) * 1000, `${r.id} ${e.url}`).toBeLessThanOrEqual(now);
        }
      }
      const text = canonical(input);
      expect(text).not.toContain('incident-report');
      expect(text).not.toContain(r.outcome.basis);
      expect(text).not.toContain('hindsight');
    }
  });

  it('cites only public web addresses', () => {
    for (const r of REPLAYS) {
      const all = [...r.sources, ...r.build(policy).signals.flatMap((s) => s.evidence), ...r.build(policy).profiles.flatMap((p) => p.factors.flatMap((f) => f.evidence))];
      expect(r.sources.length).toBeGreaterThan(0);
      for (const e of all) expect(e.url).toMatch(/^https:\/\/[a-z0-9.-]+\.[a-z]+\//);
    }
  });

  it('holds amounts as whole numbers of the smallest unit, in line with the prices', () => {
    for (const r of REPLAYS) {
      const input = r.build(policy);
      const position = input.positions[0];
      const prices = input.venues[0]?.priceUsd ?? {};
      if (!position?.open) continue;
      let usd = 0;
      for (const h of position.holdings) {
        expect(typeof h.amount).toBe('bigint');
        const decimals = h.token === '0.0.1456986' ? 8 : 6;
        usd += (Number(h.amount) / 10 ** decimals) * (prices[h.token] ?? Number.NaN);
      }
      expect(Math.abs(usd - position.valueUsd), r.id).toBeLessThan(5);
    }
  });

  it('builds inputs a version can be asked about', () => {
    const inputs = replayInputs(policy);
    expect(inputs.map((i) => i.id)).toEqual(REPLAYS.map((r) => r.id));
    for (const i of inputs) expect(renderPrompt(live, i.start, i.input).text).toContain('[replay] ');
  });
});

describe('each replay and the default score', () => {
  it('agree on which word was best', async () => {
    const { dollarsSaved } = await import('../../src/heir/compare.js');
    const score = dollarsSaved();
    for (const r of REPLAYS) {
      const input = r.build(policy);
      const venueId = r.outcome.venueId;
      const scoreOf = (word: 'STAY' | 'PARTIAL' | 'LEAVE' | 'RE-ENTER'): number =>
        score([{ caseId: r.id, input, outcome: r.outcome, decision: { venueId, word, reason: 'r', kind: 'security', evidence: [], decidedBy: { by: 'rule', rule: 'range' } } }]) as number;
      const best = (['STAY', 'PARTIAL', 'LEAVE', 'RE-ENTER'] as const).reduce((a, b) => (scoreOf(b) > scoreOf(a) ? b : a));
      expect(best, r.id).toBe(r.hindsight);
    }
  });
});
