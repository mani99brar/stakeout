import { describe, expect, it } from 'vitest';
import {
  LATE_CALL,
  logSlowRule,
  lossStopFires,
  lossStopFloorUsd,
  lossStopRule,
  plainRules,
  rangeRule,
  rulesOnly,
  type MissedPublish,
  type RulesInput,
} from '../../src/rules/plain.js';
import type { VenueRef } from '../../src/types.js';
import { HBAR, leash, NETWORK, POOL, position, quote, RECORD, STABLE, USDC, USDT, venue, WHBAR } from './fixtures.js';

describe('range rule', () => {
  // The fixture position spans ticks 77280 up to 79200.
  it('stays quiet while the tick is inside, counting the lower tick as inside', () => {
    expect(rangeRule({ position: position(), venue: venue(78000) })).toBeNull();
    expect(rangeRule({ position: position(), venue: venue(77280) })).toBeNull();
    expect(rangeRule({ position: position(), venue: venue(79199) })).toBeNull();
  });

  it('says LEAVE one tick below the range', () => {
    const d = rangeRule({ position: position(), venue: venue(77279), evidence: [RECORD] });
    expect(d).toMatchObject({ venueId: POOL, word: 'LEAVE', kind: 'price', decidedBy: { by: 'rule', rule: 'range' }, evidence: [RECORD] });
    expect(d!.reason).toContain('77279');
  });

  it('says LEAVE on the upper tick itself, which the pool counts as outside', () => {
    expect(rangeRule({ position: position(), venue: venue(79200) })).toMatchObject({ word: 'LEAVE', decidedBy: { by: 'rule', rule: 'range' } });
    expect(rangeRule({ position: position(), venue: venue(90000) })?.word).toBe('LEAVE');
  });

  it('trusts the pool tick over a stale inRange flag', () => {
    expect(rangeRule({ position: position({}, { inRange: true }), venue: venue(79200) })?.word).toBe('LEAVE');
    expect(rangeRule({ position: position({}, { inRange: false }), venue: venue(78000) })).toBeNull();
  });

  it('falls back on the position flag when no pool state is given', () => {
    expect(rangeRule({ position: position({}, { inRange: true }) })).toBeNull();
    expect(rangeRule({ position: position({}, { inRange: false }) })?.word).toBe('LEAVE');
  });

  it('has nothing to say about a closed, empty or rangeless position', () => {
    expect(rangeRule({ position: position({ open: false }), venue: venue(90000) })).toBeNull();
    expect(rangeRule({ position: position({}, { liquidity: 0n }), venue: venue(90000) })).toBeNull();
    expect(rangeRule({ position: position({ range: undefined }), venue: venue(90000) })).toBeNull();
  });

  it('refuses pool state from another venue', () => {
    expect(() => rangeRule({ position: position(), venue: venue(78000, STABLE) })).toThrow();
  });
});

describe('loss stop: where it fires', () => {
  it('fires at the floor and under it, not above', () => {
    // 6% under $500 is $470
    expect(lossStopFloorUsd(500, 6)).toBe(470);
    expect(lossStopFires(500, 470.01, 6)).toBe(false);
    expect(lossStopFires(500, 470.000001, 6)).toBe(false);
    expect(lossStopFires(500, 470, 6)).toBe(true);
    expect(lossStopFires(500, 469.999999, 6)).toBe(true);
    expect(lossStopFires(500, 0, 6)).toBe(true);
  });

  it('fires exactly at the floor where a float product would miss it', () => {
    // 7% under $500 is $465, but 500 * (1 - 0.07) is 464.99999999999994 in floating point.
    expect(500 * (1 - 0.07)).toBeLessThan(465);
    expect(lossStopFloorUsd(500, 7)).toBe(465);
    expect(lossStopFires(500, 465, 7)).toBe(true);
    expect(lossStopFires(500, 465.000001, 7)).toBe(false);
    expect(lossStopFires(1000, 930, 7)).toBe(true);
    expect(lossStopFires(1100, 1023, 7)).toBe(true);
    expect(lossStopFires(100, 93, 7)).toBe(true);
    expect(lossStopFires(100, 93.000001, 7)).toBe(false);
  });

  it('reads the stop as the owner wrote it, not rounded to a hundredth of a percent', () => {
    // 2.5% under $200 is $195
    expect(lossStopFires(200, 195, 2.5)).toBe(true);
    expect(lossStopFires(200, 195.01, 2.5)).toBe(false);
    // 6.004% under $1,000 is $939.96: a book of $940 is still above it.
    expect(lossStopFloorUsd(1000, 6.004)).toBe(939.96);
    expect(lossStopFires(1000, 940, 6.004)).toBe(false);
    expect(lossStopFires(1000, 939.96, 6.004)).toBe(true);
    // 6.006% under $1,000 is $939.94: a book of $939.94 or less is at or under it.
    expect(lossStopFloorUsd(1000, 6.006)).toBe(939.94);
    expect(lossStopFires(1000, 939.95, 6.006)).toBe(false);
    expect(lossStopFires(1000, 939.94, 6.006)).toBe(true);
    expect(lossStopFires(1000, 939.93, 6.006)).toBe(true);
    // A large book keeps its floor exact.
    expect(lossStopFloorUsd(5_000_000_000, 6.004)).toBe(4_699_800_000);
  });

  it('never fires when the owner switched the stop off', () => {
    expect(lossStopFires(500, 0, null)).toBe(false);
    expect(lossStopFires(500, 100, null)).toBe(false);
  });

  it('refuses numbers that would hide a loss', () => {
    expect(() => lossStopFires(500, Number.NaN, 6)).toThrow();
    expect(() => lossStopFires(Number.NaN, 400, 6)).toThrow();
    expect(() => lossStopFires(0, 400, 6)).toThrow();
    expect(() => lossStopFires(500, 400, 0)).toThrow();
    expect(() => lossStopFires(500, 400, 100)).toThrow();
    expect(() => lossStopFires(500, 400, -6)).toThrow();
  });
});

function stopInput(change: Partial<RulesInput> = {}): RulesInput {
  return {
    leash: leash(),
    startUsd: 500,
    bookUsd: 470,
    positions: [position()],
    venues: [venue(78000)],
    network: NETWORK,
    dollarTokens: [USDT],
    pools: [quote],
    ...change,
  };
}

describe('loss stop: what it orders', () => {
  it('returns null above the floor and when the stop is off', () => {
    expect(lossStopRule(stopInput({ bookUsd: 470.01 }))).toBeNull();
    expect(lossStopRule(stopInput({ bookUsd: 100, leash: leash({ lossStopPct: null }) }))).toBeNull();
  });

  it('says LEAVE for every open position, labelled as the loss-stop rule and as a price exit', () => {
    const closed = position({ venueId: STABLE, open: false });
    const out = lossStopRule(stopInput({ positions: [position(), closed], evidence: [RECORD] }))!;
    expect(out.floorUsd).toBe(470);
    expect(out.decisions).toHaveLength(1);
    expect(out.decisions[0]).toMatchObject({
      venueId: POOL,
      word: 'LEAVE',
      kind: 'price',
      decidedBy: { by: 'rule', rule: 'loss-stop' },
      evidence: [RECORD],
    });
    expect(out.decisions[0]!.reason).toContain('$470.00');
  });

  it('plans the sale of the moving side only, holdings plus unclaimed fees, in slices with minimums', () => {
    const out = lossStopRule(stopInput())!;
    // The position holds 1,000 WHBAR plus 3 tinybars of unclaimed fees: 100,000,000,003 tinybars.
    expect(out.sale).toHaveLength(4);
    expect(out.sale.map((s) => s.give.amount)).toEqual([25_000_000_000n, 25_000_000_000n, 25_000_000_000n, 25_000_000_003n]);
    // The HBAR side is given under its native name whichever name the holding came under.
    expect(out.sale.every((s) => s.kind === 'swap' && s.venueId === POOL && s.give.token === HBAR && s.min.token === USDC)).toBe(true);
    // 250 WHBAR at $0.04 is 10 USDC; less the 0.15% fee and the 0.5% margin: 9,935,075 units
    expect(out.sale[0]!.min.amount).toBe(9_935_075n);
    expect(out.sale.every((s) => s.min.amount > 0n)).toBe(true);
    expect(out.unsold).toEqual([]);
  });

  it('still orders every exit when a sale cannot be planned, and reports that sale as unsold', () => {
    const whbar = { token: HBAR, amount: 100_000_000_003n };
    // A pool read that came back with no price.
    const noPrice = lossStopRule(stopInput({ pools: [{ ...quote, sqrtPriceX96: 0n }] }))!;
    expect(noPrice.decisions.map((d) => [d.venueId, d.word])).toEqual([[POOL, 'LEAVE']]);
    expect(noPrice.sale).toEqual([]);
    expect(noPrice.unsold).toEqual([whbar]);
    // A setting the sale refuses.
    for (const change of [{ slices: 1_000_000_000 }, { slices: 0 }, { slippageBps: 10_000 }, { pools: [{ ...quote, feePips: -1 }] }]) {
      const out = plainRules(stopInput(change));
      expect(out.stopFired).toBe(true);
      expect(out.decisions.map((d) => [d.venueId, d.word])).toEqual([[POOL, 'LEAVE']]);
      expect(out.sale).toEqual([]);
      expect(out.unsold).toEqual([whbar]);
    }
  });

  it('never sells a dollar token', () => {
    const stable = position({
      venueId: STABLE,
      holdings: [
        { token: USDC, amount: 100_000_000n },
        { token: USDT, amount: 100_000_000n },
      ],
      unclaimed: [],
    });
    const out = lossStopRule(stopInput({ positions: [stable] }))!;
    expect(out.decisions).toHaveLength(1);
    expect(out.sale).toEqual([]);
    expect(out.unsold).toEqual([]);
  });

  it('also sells idle moving tokens it is handed', () => {
    const out = lossStopRule(stopInput({ idle: [{ token: WHBAR, amount: 100_000_000_001n }], slices: 1 }))!;
    expect(out.sale).toHaveLength(1);
    expect(out.sale[0]!.give.amount).toBe(200_000_000_004n);
  });

  it('gives a sale of idle tokens its own LEAVE when the agent has no position in the pool it sells through', () => {
    const out = lossStopRule(stopInput({ positions: [], idle: [{ token: WHBAR, amount: 100_000_000_000n }] }))!;
    expect(out.sale).toHaveLength(4);
    expect(out.decisions).toHaveLength(1);
    expect(out.decisions[0]).toMatchObject({ venueId: POOL, word: 'LEAVE', kind: 'price', decidedBy: { by: 'rule', rule: 'loss-stop' } });
    expect(new Set(out.sale.map((s) => s.venueId))).toEqual(new Set(out.decisions.map((d) => d.venueId)));
  });

  it('fires with nothing to do when the book holds only dollars', () => {
    const out = lossStopRule(stopInput({ positions: [], idle: [{ token: USDC, amount: 5n }] }))!;
    expect(out).toMatchObject({ decisions: [], sale: [], unsold: [] });
  });

  it('lists a moving token as unsold when no pool pairs it with USDC', () => {
    const out = lossStopRule(stopInput({ pools: [] }))!;
    expect(out.sale).toEqual([]);
    expect(out.unsold).toEqual([{ token: HBAR, amount: 100_000_000_003n }]);
  });
});

describe('loss stop: the HBAR side', () => {
  // A pool position as the pool adapter reports it: the dollar side by its token id, the HBAR side as 'HBAR'.
  const reported = position({
    holdings: [
      { token: USDC, amount: 250_000_000n },
      { token: HBAR, amount: 100_000_000_000n },
    ],
    unclaimed: [
      { token: USDC, amount: 1_000_000n },
      { token: HBAR, amount: 3n },
    ],
  });

  it('sells the HBAR of a USDC/HBAR position through the pool that pairs the wrapped token', () => {
    const out = lossStopRule(stopInput({ positions: [reported] }))!;
    expect(out.unsold).toEqual([]);
    expect(out.sale).toHaveLength(4);
    expect(out.sale.map((s) => s.give)).toEqual([
      { token: HBAR, amount: 25_000_000_000n },
      { token: HBAR, amount: 25_000_000_000n },
      { token: HBAR, amount: 25_000_000_000n },
      { token: HBAR, amount: 25_000_000_003n },
    ]);
    // Every step is a swap in the pool's venue that pays out the network's USDC, with a minimum above zero.
    for (const step of out.sale) {
      expect(step).toMatchObject({ kind: 'swap', venueId: POOL, min: { token: USDC } });
      expect(step.min.amount).toBeGreaterThan(0n);
    }
    expect(out.sale[0]!.min.amount).toBe(9_935_075n);
    expect(out.decisions.map((d) => [d.venueId, d.word, d.decidedBy])).toEqual([[POOL, 'LEAVE', { by: 'rule', rule: 'loss-stop' }]]);
  });

  it('counts HBAR once when records name it both ways', () => {
    const out = lossStopRule(stopInput({ positions: [reported], idle: [{ token: WHBAR, amount: 100_000_000_001n }], slices: 1 }))!;
    expect(out.sale).toEqual([
      { kind: 'swap', venueId: POOL, give: { token: HBAR, amount: 200_000_000_004n }, min: { token: USDC, amount: 79_480_600n } },
    ]);
    expect(out.unsold).toEqual([]);
  });

  it('sells through a pool quoted with its HBAR side under the native name too', () => {
    const out = lossStopRule(stopInput({ positions: [reported], pools: [{ ...quote, token1: HBAR }] }))!;
    expect(out.unsold).toEqual([]);
    expect(out.sale).toHaveLength(4);
  });

  it('still lists as unsold a token that no pool pairs with USDC', () => {
    const SAUCE = '0.0.731861';
    const mixed = position({ holdings: [...reported.holdings, { token: SAUCE, amount: 5_000_000n }] });
    // One pool pairs SAUCE with HBAR only: that is not a way into dollars.
    const sauceHbar = { ...quote, venueId: 'hedera:saucerswap-v2:SAUCE-HBAR-3000', token0: SAUCE, token1: WHBAR };
    const out = lossStopRule(stopInput({ positions: [mixed], pools: [quote, sauceHbar] }))!;
    expect(out.unsold).toEqual([{ token: SAUCE, amount: 5_000_000n }]);
    expect(out.sale).toHaveLength(4);
    expect(out.sale.every((s) => s.give.token === HBAR)).toBe(true);
    // And HBAR itself, when the only pool listed does not pair it with USDC.
    const alone = lossStopRule(stopInput({ positions: [reported], pools: [sauceHbar] }))!;
    expect(alone.sale).toEqual([]);
    expect(alone.unsold).toEqual([{ token: HBAR, amount: 100_000_000_003n }]);
  });

  it('reports an amount too small for any minimum as unsold, and plans no swap the venue would refuse', () => {
    const dusty = position({ holdings: [{ token: HBAR, amount: 6_000n }], unclaimed: [] });
    const out = lossStopRule(stopInput({ positions: [dusty] }))!;
    expect(out.sale).toEqual([]);
    expect(out.unsold).toEqual([{ token: HBAR, amount: 6_000n }]);
    expect(out.decisions.map((d) => d.word)).toEqual(['LEAVE']);
  });

  it('takes the dollar token from the network: on testnet the same ids are not USDC or wrapped HBAR', () => {
    // The fixture ids are mainnet's. Read as a testnet book, the mainnet USDC is one more moving token.
    const out = lossStopRule(stopInput({ positions: [position()], network: 'testnet' }))!;
    expect(out.sale).toEqual([]);
    expect(out.unsold.map((t) => t.token)).toEqual([USDC, WHBAR]);
  });
});

describe('log-slow rule', () => {
  const missed: MissedPublish = {
    venueId: POOL,
    word: 'LEAVE',
    kind: 'security',
    evidence: [RECORD],
    seq: 12,
    deadlineMs: 8000,
    at: '2026-12-04T10:00:08Z',
  };

  it('leaves anyway and writes the incident', () => {
    const { decision, incident } = logSlowRule(missed, position());
    expect(decision).toMatchObject({ venueId: POOL, word: 'LEAVE', decidedBy: { by: 'rule', rule: 'log-slow' } });
    expect(decision!.reason).toContain('8000 ms');
    expect(incident.v).toBe(1);
    expect(incident.type).toBe('incident');
    expect(incident.at).toBe('2026-12-04T10:00:08Z');
    expect(incident.what.startsWith(LATE_CALL)).toBe(true);
    expect(incident.what).toContain('LEAVE call #12');
    expect(incident.what).toContain('before a call was public');
  });

  it('reports the missed deadline without claiming an exit that has no receipt yet', () => {
    expect(logSlowRule(missed, position()).incident.what).not.toMatch(/\bleft\b/);
    expect(logSlowRule(missed, position()).incident.what).toContain('receipt');
    expect(logSlowRule(missed).incident.what).not.toContain('had no money');
  });

  it('keeps a security exit labelled security only with its public records', () => {
    expect(logSlowRule(missed, position()).decision).toMatchObject({ kind: 'security', evidence: [RECORD] });
    expect(logSlowRule({ ...missed, evidence: [] }, position()).decision).toMatchObject({ kind: 'allocation', evidence: [] });
    // Evidence with no link anyone can open is not a public record.
    for (const url of ['', 'x']) {
      const unlinked = logSlowRule({ ...missed, evidence: [{ what: 'alarm', url }] }, position()).decision;
      expect(unlinked).toMatchObject({ kind: 'allocation', evidence: [] });
    }
  });

  it('keeps a price exit labelled price', () => {
    expect(logSlowRule({ ...missed, kind: 'price', word: 'PARTIAL' }, position()).decision).toMatchObject({ word: 'LEAVE', kind: 'price' });
  });

  it('leaves on a missed STAY too, and never calls that a security or price exit', () => {
    const { decision } = logSlowRule({ ...missed, word: 'STAY', kind: 'security' }, position());
    expect(decision).toMatchObject({ word: 'LEAVE', kind: 'allocation', evidence: [], decidedBy: { by: 'rule', rule: 'log-slow' } });
  });

  it('never enters on a missed RE-ENTER: with no money in the venue nothing moves', () => {
    for (const pos of [undefined, position({ open: false })]) {
      const { decision, incident } = logSlowRule({ ...missed, word: 'RE-ENTER', kind: 'allocation' }, pos);
      expect(decision).toBeNull();
      expect(incident.what.startsWith(LATE_CALL)).toBe(true);
      expect(incident.what).toContain('ordered no move');
    }
  });

  it('carries evidence for the incident when given, and refuses a mismatched position', () => {
    expect(logSlowRule(missed, position(), [RECORD]).incident.evidence).toEqual([RECORD]);
    expect(() => logSlowRule(missed, position({ venueId: STABLE }))).toThrow();
    expect(() => logSlowRule({ ...missed, deadlineMs: Number.NaN }, position())).toThrow();
  });
});

describe('the rules together', () => {
  it('returns nothing when no rule fires', () => {
    expect(plainRules(stopInput({ bookUsd: 500 }))).toEqual({ stopFired: false, decisions: [], sale: [], unsold: [] });
  });

  it('pulls a position that is out of range', () => {
    const out = plainRules(stopInput({ bookUsd: 500, venues: [venue(79200)], rangeEvidence: { [POOL]: [RECORD] } }));
    expect(out.stopFired).toBe(false);
    expect(out.decisions).toHaveLength(1);
    expect(out.decisions[0]).toMatchObject({ word: 'LEAVE', decidedBy: { by: 'rule', rule: 'range' }, evidence: [RECORD] });
    expect(out.sale).toEqual([]);
  });

  it('lets the loss stop outrank the range rule', () => {
    const out = plainRules(stopInput({ bookUsd: 470, venues: [venue(79200)] }));
    expect(out.stopFired).toBe(true);
    expect(out.decisions.map((d) => d.decidedBy)).toEqual([{ by: 'rule', rule: 'loss-stop' }]);
    expect(out.sale).toHaveLength(4);
  });
});

describe('model unavailable: the rules alone', () => {
  it('answers STAY for every open position where no rule fires, labelled model-unavailable', () => {
    const holding = position({ venueId: STABLE, range: undefined });
    const out = rulesOnly(stopInput({ bookUsd: 500, positions: [position(), holding, position({ venueId: 'x', open: false })] }));
    expect(out.decisions).toHaveLength(2);
    for (const d of out.decisions) {
      expect(d).toMatchObject({ word: 'STAY', decidedBy: { by: 'rule', rule: 'model-unavailable' } });
      expect(d.reason).toContain('The model did not answer');
    }
  });

  it('still fires the range rule, and only fills in STAY for the rest', () => {
    const second = position({ venueId: STABLE }, { tickLower: -60, tickUpper: 60 });
    const out = rulesOnly(stopInput({ bookUsd: 500, positions: [position(), second], venues: [venue(79200), venue(0, STABLE)] }));
    expect(out.decisions.map((d) => [d.venueId, d.word, d.decidedBy])).toEqual([
      [POOL, 'LEAVE', { by: 'rule', rule: 'range' }],
      [STABLE, 'STAY', { by: 'rule', rule: 'model-unavailable' }],
    ]);
  });

  it('still fires the loss stop', () => {
    const out = rulesOnly(stopInput());
    expect(out.stopFired).toBe(true);
    expect(out.decisions.every((d) => d.word === 'LEAVE')).toBe(true);
  });

  it('never enters or re-enters', () => {
    const out = rulesOnly(stopInput({ bookUsd: 900, positions: [position({ open: false })] }));
    expect(out.decisions).toEqual([]);
  });

  describe('with risk profiles to hand', () => {
    const ref: VenueRef = { id: POOL, chain: 'hedera', network: 'testnet', kind: 'saucerswap-v2-pool', name: 'test pool', tokens: [USDC, WHBAR], exposure: 'moving' };
    const profile = (security: number, evidence = [RECORD], venueId: string = POOL): NonNullable<RulesInput['profiles']>[number] => ({
      venue: { ...ref, id: venueId },
      scores: { security, price: 70, profit: 70, sentiment: 70 },
      factors: [
        { key: 'activity', finding: 'steady volume', concern: 'none', evidence: [{ what: 'volume', url: 'https://example.org/volume' }] },
        { key: 'token-admin-keys', finding: 'the freeze key was used', concern: 'high', evidence },
      ],
    });

    it('says LEAVE, not STAY, for a venue whose security score is under the floor of the leash', () => {
      // The fixture leash sets the floor at 60; the position is in range and the book is above the stop.
      const out = rulesOnly(stopInput({ bookUsd: 500, profiles: [profile(45)] }));
      expect(out.stopFired).toBe(false);
      expect(out.decisions).toHaveLength(1);
      expect(out.decisions[0]).toMatchObject({ venueId: POOL, word: 'LEAVE', kind: 'security', evidence: [RECORD], decidedBy: { by: 'rule', rule: 'leash' } });
      expect(out.decisions[0]!.reason).toContain('45');
      expect(out.decisions[0]!.reason).toContain('60');
      expect(out.decisions[0]!.reason).toContain('The model did not answer');
    });

    it('stays at the floor and above it, and for a venue with no profile', () => {
      for (const profiles of [[profile(60)], [profile(95)], [profile(10, [RECORD], STABLE)], []]) {
        const out = rulesOnly(stopInput({ bookUsd: 500, profiles }));
        expect(out.decisions.map((d) => [d.venueId, d.word, d.decidedBy])).toEqual([[POOL, 'STAY', { by: 'rule', rule: 'model-unavailable' }]]);
      }
    });

    it('leaves on a score that is not a number, and never calls an exit with no public record a security exit', () => {
      expect(rulesOnly(stopInput({ bookUsd: 500, profiles: [profile(Number.NaN)] })).decisions[0]).toMatchObject({ word: 'LEAVE' });
      const bare = rulesOnly(stopInput({ bookUsd: 500, profiles: [{ ...profile(45), factors: [] }] })).decisions[0];
      expect(bare).toMatchObject({ word: 'LEAVE', kind: 'allocation', evidence: [], decidedBy: { by: 'rule', rule: 'leash' } });
    });

    it('lets the range rule and the loss stop speak first', () => {
      const ranged = rulesOnly(stopInput({ bookUsd: 500, venues: [venue(79200)], profiles: [profile(45)] }));
      expect(ranged.decisions.map((d) => d.decidedBy)).toEqual([{ by: 'rule', rule: 'range' }]);
      const stopped = rulesOnly(stopInput({ profiles: [profile(45)] }));
      expect(stopped.decisions.map((d) => d.decidedBy)).toEqual([{ by: 'rule', rule: 'loss-stop' }]);
    });
  });

  it('says so when the stop is switched off', () => {
    const out = rulesOnly(stopInput({ bookUsd: 100, leash: leash({ lossStopPct: null }) }));
    expect(out.decisions[0]).toMatchObject({ word: 'STAY' });
    expect(out.decisions[0]!.reason).toContain('switched off');
  });
});
