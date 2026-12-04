// The watchers that compare two looks keep their last look on disk, so a change that happens while the agent
// is stopped is seen at the first look after it starts again.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readBaselinesChecked } from '../../src/app/local.js';
import { KEYS, tokenRecord, when, type Route } from '../watch/fake.js';
import { ENTER, makeHarness, type Harness } from './harness.js';

describe('the supply watcher across a restart', () => {
  it('compares the first look after a start with the last look before it', async () => {
    const h = makeHarness({ leash: null });
    h.drill('B');
    const first = await h.round();
    expect(first.signals.filter((s) => s.watcher === 'token-supply')).toEqual([]); // the first look ever only sets the baseline

    // USDC is minted while the agent is stopped: 30% more of it than at the last look.
    h.extraRoutes.push(when([`/api/v1/tokens/${h.usdc}`], tokenRecord(h.usdc, 'USDC', { admin_key: KEYS.twoOfFour, freeze_key: KEYS.twoOfFour, supply_key: KEYS.twoOfFour, total_supply: '1300000000000' })));
    h.restart();
    const after = await h.round();
    const supply = after.signals.filter((s) => s.watcher === 'token-supply');
    expect(supply.map((s) => [s.severity, s.venueId])).toEqual([['alarm', h.venueId]]);
    expect(supply[0]!.summary).toContain('1000000000000 -> 1300000000000');
  });
});

describe('a record of the last looks that is missing or damaged', () => {
  it('says at the first round that the watchers have nothing to compare with, and not after a restart', async () => {
    const h = makeHarness({ leash: null });
    h.drill('B');
    const first = await h.round();
    expect(first.notes.join('\n')).toContain('have no earlier look on record (agent-state.testnet.json holds none');
    expect((await h.round()).notes.join('\n')).not.toContain('no earlier look');
    h.restart();
    expect((await h.round()).notes.join('\n')).not.toContain('no earlier look');
  });

  it('drops one stored look that cannot be read, says so, and sets a fresh baseline in its place', async () => {
    const h = makeHarness({ leash: null });
    h.drill('B');
    await h.round();
    h.agent.state.baselines!.supply![h.usdc] = { amount: 'not a number', at: 'then' };
    h.agent.save();
    h.restart();
    const after = await h.round();
    const notes = after.notes.join('\n');
    expect(notes).toContain(`the supply watcher's last look at ${h.usdc} on record could not be read`);
    expect(notes).not.toContain('watcher token-supply could not read');
    expect(h.agent.state.baselines?.supply?.[h.usdc]?.amount).toBe('1000000000000');
  });

  it('tells a dry run whether its file of last looks is missing or unreadable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'baselines-'));
    const file = join(dir, 'watch-baselines.dry-run.testnet.json');
    expect(readBaselinesChecked(file)).toEqual({ baselines: {}, problem: 'missing' });
    for (const text of ['{ not json', '[]', 'null']) {
      writeFileSync(file, text);
      expect(readBaselinesChecked(file)).toEqual({ baselines: {}, problem: 'unreadable' });
    }
    writeFileSync(file, JSON.stringify({ supply: { '0.0.5449': { amount: '7', at: 'then' } } }));
    expect(readBaselinesChecked(file)).toEqual({ baselines: { supply: { '0.0.5449': { amount: '7', at: 'then' } } } });
  });
});

describe('the liquidity watcher in the running agent', () => {
  // The pool account's rows as the mirror node answers them, at a share of what the harness pool holds: asked
  // with ?token.id= it answers with that token's row only.
  const rowsAt = (h: Harness, pct: bigint): Route =>
    when([`/api/v1/accounts/${h.poolId}/tokens`], (url) => {
      const rows = [
        { token_id: h.usdc, balance: Number((30_000_000_000n * pct) / 100n), freeze_status: 'UNFROZEN', kyc_status: 'NOT_APPLICABLE' },
        { token_id: h.whbar, balance: Number((800_000_000_000n * pct) / 100n), freeze_status: 'UNFROZEN', kyc_status: 'NOT_APPLICABLE' },
      ];
      const asked = url.searchParams.get('token.id');
      return { tokens: asked ? rows.filter((r) => r.token_id === asked) : rows, links: { next: null } };
    });

  it('compares the first look after a start with the last look before it', async () => {
    const h = makeHarness({ leash: null });
    h.drill('B');
    const first = await h.round();
    expect(first.signals.filter((s) => s.watcher === 'pool-liquidity')).toEqual([]);
    expect(first.notes.join('\n')).not.toContain('pool-liquidity');
    expect(h.agent.state.baselines?.pools?.[h.poolId]?.reserve0).toBe('30000000000');

    // Most of the pool is withdrawn while the agent is stopped.
    h.extraRoutes.push(rowsAt(h, 40n));
    h.restart();
    const after = await h.round();
    const fell = after.signals.filter((s) => s.watcher === 'pool-liquidity');
    expect(fell.map((s) => [s.severity, s.venueId])).toEqual([['alarm', h.venueId]]);
    expect(fell[0]!.summary).toContain('fell 60%');
  });

  it("does not report the agent's own entry, and reports a fall after it", async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);
    // The pool holds less at the next look, and a receipt of the agent's own landed after the last one.
    h.extraRoutes.unshift(rowsAt(h, 60n));
    h.model({});
    const own = await h.round();
    expect(own.signals.filter((s) => s.watcher === 'pool-liquidity')).toEqual([]);
    // A further fall, with no move of the agent's own since the last look, is reported.
    h.extraRoutes.unshift(rowsAt(h, 30n));
    h.model({});
    const next = await h.round();
    expect(next.signals.filter((s) => s.watcher === 'pool-liquidity').map((s) => s.severity)).toEqual(['alarm']);
  });
});

describe('the price watcher in the running agent', () => {
  it("does not report a price move in a round where the agent's own entry landed, and reports the next one", async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);
    // The pool's price is about 6.2% higher at the next look, and a receipt of the agent's own landed since the last.
    h.world.setTick(h.poolId, 37524 + 600);
    h.model({});
    const own = await h.round();
    expect(own.signals.filter((s) => s.watcher === 'price-move')).toEqual([]);
    // A further move, with no move of the agent's own since the last look, is reported.
    h.world.setTick(h.poolId, 37524);
    h.model({});
    const next = await h.round();
    expect(next.signals.filter((s) => s.watcher === 'price-move').map((s) => s.severity)).toEqual(['unusual']);
  });

  it('compares the price at the first look after a start with the last look before it', async () => {
    const h = makeHarness({ leash: null });
    h.drill('B');
    const first = await h.round();
    expect(first.signals.filter((s) => s.watcher === 'price-move')).toEqual([]);
    expect(h.agent.state.baselines?.prices?.[h.venueId]?.sqrtPriceX96).toBe(String(h.world.poolOf(h.poolId).sqrtPriceX96));

    // While the agent is stopped the pool's price moves about 6.2% (600 ticks), then about 17% more.
    h.world.setTick(h.poolId, 37524 + 600);
    h.restart();
    const moved = (await h.round()).signals.filter((s) => s.watcher === 'price-move');
    expect(moved.map((s) => [s.severity, s.venueId])).toEqual([['unusual', h.venueId]]);
    expect(moved[0]!.summary).toMatch(/rose 6\.\d+%/);
    h.world.setTick(h.poolId, 37524 + 600 - 1900);
    const fell = (await h.round()).signals.filter((s) => s.watcher === 'price-move');
    expect(fell.map((s) => s.severity)).toEqual(['alarm']);
  });
});
