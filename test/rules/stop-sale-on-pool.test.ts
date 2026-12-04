// The loss stop against the pool adapter itself: the position, the pool state and the swap are the
// adapter's own, run on the in-memory chain the adapter's tests use. Nothing here is typed in by hand
// except the stop's settings.
import { describe, expect, it } from 'vitest';
import { ActionModule } from '../../src/actions/index.js';
import { checkAction } from '../../src/leash/guard.js';
import { lossStopRule, type StopInput } from '../../src/rules/plain.js';
import { poolQuoteOf } from '../../src/rules/sale.js';
import type { Call, GuardContext, Leash, PublishedCall, TokenAmount } from '../../src/types.js';
import { HBAR, SaucerV2Adapter } from '../../src/venues/index.js';
import { standardWorld } from '../venues/fakes.js';

const noPause = async (): Promise<void> => {};

const leash: Leash = {
  version: 1,
  network: 'testnet',
  allowedVenues: [],
  maxTotalUsd: 500,
  maxUsdByGrade: { A: 300, B: 200, C: 50, D: 0 },
  maxMovingUsd: 250,
  securityFloor: 60,
  dataBudgetUsdPerDay: 0,
  paidSources: [],
  lossStopPct: 6,
  exitOnly: false,
};

async function setup() {
  const s = standardWorld();
  const now = (): number => s.world.nowSeconds * 1000;
  const adapter = await SaucerV2Adapter.open({ chain: s.world, poolId: s.poolId, sender: s.world.sender(s.agent), pause: noPause, now });
  const enter = await adapter.planEnter({ give: [{ token: s.usdc, amount: 4_000_000n }, { token: HBAR, amount: 180_000_000n }], rangePct: 10, slippageBps: 100 });
  await adapter.execute(enter, 1);
  return { ...s, adapter };
}

/** A LEAVE the loss-stop rule made, as it stands on the public log. */
function onTheLog(venueId: string, decision: { reason: string; kind: Call['kind']; decidedBy: Call['decidedBy'] }, seq: number): PublishedCall {
  const consensusAt = '2026-12-04T10:00:00.000000000Z';
  return {
    call: { seq, at: consensusAt, venueId, word: 'LEAVE', reason: decision.reason, kind: decision.kind, evidence: [], decidedBy: decision.decidedBy, policyHash: 'h', leashVersion: 1 },
    ref: { topicId: '0.0.7001', sequenceNumber: seq, consensusAt, url: `https://hashscan.io/testnet/topic/0.0.7001/message/${seq}` },
  };
}

const amountOf = (list: TokenAmount[], token: string): bigint => list.filter((t) => t.token === token).reduce((sum, t) => sum + t.amount, 0n);

describe('the loss stop on a USDC/HBAR pool position, as the pool adapter reports it', () => {
  it('plans the sale of the HBAR side: swaps in slices, each ending in the network USDC with a minimum', async () => {
    const { adapter, agent, usdc, whbar } = await setup();
    const position = await adapter.readPosition(agent.id);
    const state = await adapter.readVenue();
    // The shapes this test stands on: the adapter names the HBAR side 'HBAR', and the venue lists the wrapped id.
    expect(position.holdings.map((t) => t.token)).toEqual([usdc, HBAR]);
    expect(adapter.ref.tokens).toEqual([usdc, whbar]);
    const hbarHeld = amountOf([...position.holdings, ...position.unclaimed], HBAR);
    expect(hbarHeld).toBeGreaterThan(0n);

    const out = lossStopRule({
      leash,
      startUsd: 100,
      bookUsd: 90,
      positions: [position],
      network: 'testnet',
      dollarTokens: [],
      pools: [poolQuoteOf(adapter.ref, state)],
    })!;

    expect(out.unsold).toEqual([]);
    expect(out.sale).toHaveLength(4);
    expect(out.sale.reduce((sum, s) => sum + s.give.amount, 0n)).toBe(hbarHeld);
    for (const step of out.sale) {
      expect(step.kind).toBe('swap');
      expect(step.venueId).toBe(adapter.ref.id);
      expect(step.give.token).toBe(HBAR);
      expect(step.min.token).toBe(usdc);
      expect(step.min.amount).toBeGreaterThan(0n);
    }
    expect(out.decisions.map((d) => [d.venueId, d.word, d.decidedBy])).toEqual([[adapter.ref.id, 'LEAVE', { by: 'rule', rule: 'loss-stop' }]]);
  });

  it('carries the whole stop through the action module: the exit, then every slice of HBAR sold for USDC', async () => {
    const { world, adapter, agent, usdc } = await setup();
    const module = new ActionModule([adapter]);
    const position = await adapter.readPosition(agent.id);
    const stop = (change: Partial<StopInput>, state: Awaited<ReturnType<typeof adapter.readVenue>>) =>
      lossStopRule({ leash, startUsd: 100, bookUsd: 90, positions: [], network: 'testnet', dollarTokens: [], pools: [poolQuoteOf(adapter.ref, state)], ...change })!;

    const first = await adapter.readVenue();
    const fired = stop({ positions: [position] }, first);
    const call = onTheLog(adapter.ref.id, fired.decisions[0]!, 2);
    const ctx: GuardContext = { leash, profiles: [], positions: [position], venues: [first] };

    // The exit pays the HBAR side out as native HBAR.
    const exit = await module.execute(call, await adapter.planExit(agent.id, 10_000), checkAction, ctx);
    const hbarOut = amountOf(exit.received, HBAR);
    expect(hbarOut).toBeGreaterThan(0n);
    expect((await adapter.readPosition(agent.id)).open).toBe(false);

    // The sale is planned again from what the exit paid, and again from a fresh pool read before each slice.
    const usdcBefore = world.tokenOf(usdc, agent.evm);
    let left = hbarOut;
    let slices = 4;
    let sold = 0n;
    let gained = 0n;
    while (left > 0n) {
      const plan = stop({ idle: [{ token: HBAR, amount: left }], slices }, await adapter.readVenue());
      expect(plan.unsold).toEqual([]);
      const step = plan.sale[0]!;
      expect(step).toMatchObject({ kind: 'swap', venueId: adapter.ref.id, give: { token: HBAR }, min: { token: usdc } });
      const receipt = await module.execute(call, step, checkAction, ctx);
      expect(receipt.action).toBe('swap');
      const got = amountOf(receipt.received, usdc);
      expect(got).toBeGreaterThanOrEqual(step.min.amount);
      sold += step.give.amount;
      gained += got;
      left -= step.give.amount;
      slices -= 1;
    }
    expect(slices).toBe(0);
    expect(sold).toBe(hbarOut);
    expect(world.tokenOf(usdc, agent.evm)).toBe(usdcBefore + gained);
    expect(world.openAllowances()).toEqual([]);
  });
});
