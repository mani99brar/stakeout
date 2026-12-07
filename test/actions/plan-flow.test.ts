// The planner, the action module, the real venue adapters and the real leash check, run together against the
// in-memory stand-in for SaucerSwap V2: a whole life of a position, driven only by planned actions.
import { describe, expect, it } from 'vitest';
import { ActionModule, ActionRefused, PlanRefused, planEnter, planEntry, planExit, planFullExit, planStopSales, usdcAmount } from '../../src/actions/index.js';
import { makeGuard } from '../../src/leash/guard.js';
import { lossStopRule } from '../../src/rules/plain.js';
import type { Action, ActionReceipt, Call, GuardContext, Leash, PublishedCall, RiskProfile, TokenAmount, VenueAdapter, Word } from '../../src/types.js';
import { HBAR, SaucerV2Adapter, TokenHoldingAdapter, VenueRefused, readWallet, type PoolActionReceipt, type PoolPosition } from '../../src/venues/index.js';
import { standardWorld } from '../venues/fakes.js';

const ONE_HBAR = 100_000_000n;
const RESERVE = 10n * ONE_HBAR; // HBAR the account keeps for fees
const DOLLARS = 5; // what the allocator asked to place, and also the most a grade A venue may hold
const noPause = async (): Promise<void> => {};

async function setup() {
  const s = standardWorld();
  const now = (): number => s.world.nowSeconds * 1000;
  const sender = s.world.sender(s.agent);
  const pool = await SaucerV2Adapter.open({ chain: s.world, poolId: s.poolId, sender, pause: noPause, now });
  const holding = await TokenHoldingAdapter.open({ chain: s.world, tokenId: s.other, poolId: s.otherPoolId, sender, pause: noPause, now });
  const module = new ActionModule([pool, holding]);
  const guard = makeGuard({ decimals: { [s.other]: 6 } });
  const leash: Leash = {
    version: 1,
    network: 'testnet',
    allowedVenues: [pool.ref.id, holding.ref.id],
    maxTotalUsd: 100,
    maxUsdByGrade: { A: DOLLARS, B: 3, C: 1, D: 0 },
    maxMovingUsd: 100,
    securityFloor: 50,
    dataBudgetUsdPerDay: 0,
    paidSources: [],
    lossStopPct: 6,
    exitOnly: false,
  };
  const profile = (adapter: VenueAdapter): RiskProfile => ({
    venue: adapter.ref,
    at: '2027-01-15T07:00:00.000Z',
    grade: 'A',
    scores: { security: 80, price: 60, profit: 60, sentiment: 50 },
    summary: 'test profile',
    factors: [],
    hasStake: false,
    stakeNote: '',
  });
  /** What the leash check is shown: fresh reads of every venue and position, as the running agent would pass. */
  const context = async (): Promise<GuardContext> => ({
    leash,
    profiles: [profile(pool), profile(holding)],
    positions: [await pool.readPosition(s.agent.id), await holding.readPosition(s.agent.id)],
    venues: [await pool.readVenue(), await holding.readVenue()],
  });
  let seq = 0;
  const call = (word: Word, venueId: string, extra: Partial<Call> = {}): PublishedCall => {
    seq += 1;
    return {
      call: { seq, at: '2027-01-15T07:59:58.000Z', venueId, word, reason: 'test', kind: 'allocation', evidence: [], decidedBy: { by: 'model', model: 'test-model', promptHash: 'abc' }, policyHash: 'def', leashVersion: 1, ...extra },
      ref: { topicId: '0.0.7001', sequenceNumber: 100 + seq, consensusAt: '2027-01-15T08:00:00.000Z', url: 'https://hashscan.io/testnet/topic/0.0.7001' },
    };
  };
  const run = async (published: PublishedCall, action: Action): Promise<ActionReceipt> => module.execute(published, action, guard, await context());
  const walletNow = (): Promise<TokenAmount[]> => readWallet(s.world, s.agent.id, [s.usdc, s.other]);
  const got = (receipt: ActionReceipt, token: string): bigint => receipt.received.find((r) => r.token === token)?.amount ?? 0n;
  return { ...s, pool, holding, module, guard, leash, context, call, run, walletNow, got };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** Opens the agent's position under a RE-ENTER call of its own, as the first test does: the swap, then the enter planned again. */
async function openPosition(t: Setup, dollars: number): Promise<PoolPosition> {
  const { pool, usdc } = t;
  const call = t.call('RE-ENTER', pool.ref.id);
  const usd = usdcAmount('testnet', dollars);
  const first = planEntry({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give: [usd], feeReserveTinybar: RESERVE });
  const bought = t.got(await t.run(call, first.swap!), HBAR);
  const give = [{ token: usdc, amount: usd.amount - first.swap!.give.amount }, { token: HBAR, amount: bought }];
  await t.run(call, planEnter({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give, feeReserveTinybar: RESERVE, range: first.range }).enter);
  const open = (await pool.readPositions(t.agent.id)).filter((p) => p.open);
  expect(open).toHaveLength(1);
  return open[0]!;
}

/** The range and the `into` of an addition to this position, as the agent takes them from its own read. */
function target(position: PoolPosition): { range: { tickLower: number; tickUpper: number }; into: { tokenSerial: number; liquidity: bigint } } {
  const { tokenSerial, tickLower, tickUpper, liquidity } = position.range;
  return { range: { tickLower, tickUpper }, into: { tokenSerial, liquidity } };
}

function planRefusalOf(plan: () => unknown): string | undefined {
  try {
    plan();
  } catch (err) {
    if (err instanceof PlanRefused) return err.code;
    throw err;
  }
  return undefined;
}

describe('a pool position, from dollars to actions and back', () => {
  it('enters with a swap and an enter, takes a share out, leaves when the price has left the range, and sells the HBAR side in slices', async () => {
    const t = await setup();
    const { world, agent, usdc, pool } = t;
    const hbarAtStart = world.hbarOf(agent.evm);

    // ----- RE-ENTER: $5 of USDC into the USDC/HBAR pool -----
    const reenter = t.call('RE-ENTER', pool.ref.id);
    const first = planEntry({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give: [usdcAmount('testnet', DOLLARS)], feeReserveTinybar: RESERVE });
    expect(first.actions.map((a) => a.kind)).toEqual(['swap', 'enter']);
    const swapReceipt = await t.run(reenter, first.swap!);
    const bought = t.got(swapReceipt, HBAR);
    expect(bought >= first.swap!.min.amount).toBe(true);
    expect(swapReceipt.spent).toEqual([{ token: usdc, amount: first.swap!.give.amount }]);

    // Plan again from what the swap really paid and a fresh read: the enter alone, in the range first chosen.
    const give = [{ token: usdc, amount: 5_000_000n - first.swap!.give.amount }, { token: HBAR, amount: bought }];
    const second = planEntry({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give, feeReserveTinybar: RESERVE, range: first.range });
    expect(second.actions.map((a) => a.kind)).toEqual(['enter']);
    expect(second.enter).toEqual(planEnter({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give, feeReserveTinybar: RESERVE, range: first.range }).enter);
    const enterReceipt = await t.run(reenter, second.enter);
    expect(enterReceipt.action).toBe('enter');

    let position = await pool.readPosition(agent.id);
    expect(position.open).toBe(true);
    expect(position.range).toMatchObject({ ...first.range, inRange: true });
    // All five dollars are placed, less the pool's fee on the half that was swapped and a few units of rounding.
    expect(position.valueUsd).toBeGreaterThan(DOLLARS * 0.995);
    expect(position.valueUsd).toBeLessThanOrEqual(DOLLARS);
    expect(world.tokenOf(usdc, agent.evm) >= 5_000_000n).toBe(true); // the other $5 of USDC never moved
    // The entry's HBAR was bought, not taken from the account: only fees left it, and the reserve is whole.
    const hbarAfterEntry = world.hbarOf(agent.evm);
    expect(hbarAtStart - hbarAfterEntry < 2n * ONE_HBAR).toBe(true); // network fees and the venue's mint fee of one HBAR
    expect(hbarAfterEntry >= RESERVE).toBe(true);
    // The call is spent: no second swap, no second enter.
    await expect(t.run(reenter, first.swap!)).rejects.toMatchObject({ code: 'already-done' });
    await expect(t.run(reenter, second.enter)).rejects.toMatchObject({ code: 'already-done' });

    // ----- PARTIAL: a quarter out -----
    const liquidity = position.range!.liquidity;
    const quarter = planExit({ venue: pool.ref, position, state: await pool.readVenue(), fractionBps: 2_500 });
    const partialReceipt = await t.run(t.call('PARTIAL', pool.ref.id, { fractionBps: 2_500 }), quarter);
    for (const min of quarter.min) expect(t.got(partialReceipt, min.token) >= min.amount).toBe(true);
    position = await pool.readPosition(agent.id);
    expect(position.range!.liquidity).toBe(liquidity - liquidity / 4n);

    // ----- the price leaves the range; the loss stop fires: LEAVE -----
    world.setTick(t.poolId, 40_000); // HBAR has fallen about 22%; the position is all HBAR now
    position = await pool.readPosition(agent.id);
    expect(position.range!.inRange).toBe(false);
    // The rules part plans the stop from the position as the adapter reports it and the adapter's own quote.
    const stop = lossStopRule({
      leash: t.leash,
      startUsd: DOLLARS,
      bookUsd: position.valueUsd,
      positions: [position],
      network: 'testnet',
      dollarTokens: [],
      pools: [await pool.poolQuote()],
    });
    expect(stop).not.toBeNull();
    expect(stop!.unsold).toEqual([]);
    expect(stop!.sale.every((s) => s.give.token === HBAR && s.min.token === usdc)).toBe(true);

    const leave = t.call('LEAVE', pool.ref.id, { kind: 'price', decidedBy: { by: 'rule', rule: 'loss-stop' } });
    const out = planFullExit({ venue: pool.ref, position, state: await pool.readVenue() });
    expect(out.min[0]).toEqual({ token: usdc, amount: 0n }); // past the edge the USDC side really is zero
    expect(out.min[1]!.amount > 0n).toBe(true);
    const exitReceipt = await t.run(leave, out);
    expect((await pool.readPosition(agent.id)).open).toBe(false);
    const paidOut = t.got(exitReceipt, HBAR);
    expect(paidOut >= out.min[1]!.amount).toBe(true);

    // ----- the loss stop's sales: one slice at a time, planned again before each -----
    const usdcBefore = world.tokenOf(usdc, agent.evm);
    const hbarBeforeSale = world.hbarOf(agent.evm);
    let left = paidOut;
    let slices = 4;
    let sent = 0;
    while (left > 0n && slices > 0) {
      const plan = planStopSales({ network: 'testnet', wallet: await t.walletNow(), sell: [{ token: HBAR, amount: left }], pools: [await pool.poolQuote()], feeReserveTinybar: RESERVE, slices });
      expect(plan.unsold).toEqual([]);
      expect(plan.actions).toHaveLength(slices);
      const slice = plan.actions[0]!;
      const receipt = await t.run(leave, slice);
      expect(t.got(receipt, usdc) >= slice.min.amount).toBe(true);
      left -= slice.give.amount;
      slices -= 1;
      sent += 1;
    }
    expect(sent).toBe(4);
    expect(left).toBe(0n);
    expect(world.tokenOf(usdc, agent.evm) > usdcBefore).toBe(true);
    // Exactly what the exit paid out was sold; the rest of the account's HBAR only paid fees.
    expect(hbarBeforeSale - world.hbarOf(agent.evm) - paidOut < ONE_HBAR / 10n).toBe(true);
    expect(world.hbarOf(agent.evm) >= RESERVE).toBe(true);
    expect(world.tokenOf(t.whbar, agent.evm)).toBe(0n);
    expect(world.openAllowances()).toEqual([]);

    // ----- RE-ENTER again: the closed position's NFT is still in the wallet and is simply passed over -----
    expect(world.positionCount()).toBe(1);
    expect(await pool.readPositions(agent.id)).toEqual([]);
    const back = t.call('RE-ENTER', pool.ref.id);
    const again = planEntry({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give: [usdcAmount('testnet', 2)], feeReserveTinybar: RESERVE });
    const swapAgain = await t.run(back, again.swap!);
    const enterAgain = planEnter({
      venue: pool.ref,
      state: await pool.readVenue(),
      wallet: await t.walletNow(),
      give: [{ token: usdc, amount: 2_000_000n - again.swap!.give.amount }, { token: HBAR, amount: t.got(swapAgain, HBAR) }],
      feeReserveTinybar: RESERVE,
      range: again.range,
    });
    await t.run(back, enterAgain.enter);
    const reopened = await pool.readPosition(agent.id);
    expect(world.positionCount()).toBe(2); // a new NFT; the old one was neither reused nor burned
    expect(reopened.open).toBe(true);
    expect(reopened.range!.tokenSerial).not.toBe(position.range!.tokenSerial);
    expect(reopened.range).toMatchObject({ ...again.range, inRange: true });
  });

  it('holds the entry to the leash: asked about the enter first, the check refuses an entry over the cap before anything is sent', async () => {
    const t = await setup();
    const { pool } = t;
    // Twice what a grade A venue may hold. The swap of about half would still fit under the cap; the enter does not.
    const over = planEntry({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give: [usdcAmount('testnet', DOLLARS * 2)], feeReserveTinybar: RESERVE });
    expect(t.guard(over.swap!, await t.context())).toEqual({ ok: true });
    expect(t.guard(over.enter, await t.context())).toMatchObject({ ok: false });
    const err = await t.run(t.call('RE-ENTER', pool.ref.id), over.enter).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ActionRefused);
    expect((err as ActionRefused).code).toBe('guard');
    expect(t.world.sent).toEqual([]);
    // At exactly the cap the whole plan passes.
    const fits = planEntry({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give: [usdcAmount('testnet', DOLLARS)], feeReserveTinybar: RESERVE });
    for (const action of fits.actions) expect(t.guard(action, await t.context())).toEqual({ ok: true });
  });

  it('refuses the entry swap on an exit-only leash, and lets nothing in', async () => {
    const t = await setup();
    t.leash.exitOnly = true;
    const plan = planEntry({ venue: t.pool.ref, state: await t.pool.readVenue(), wallet: await t.walletNow(), give: [usdcAmount('testnet', DOLLARS)], feeReserveTinybar: RESERVE });
    await expect(t.run(t.call('RE-ENTER', t.pool.ref.id), plan.swap!)).rejects.toMatchObject({ code: 'guard' });
    expect(t.world.sent).toEqual([]);
  });

  it('plans an enter the venue takes even when the swap paid only its minimum', async () => {
    const t = await setup();
    const { pool } = t;
    const plan = planEntry({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give: [usdcAmount('testnet', DOLLARS)], feeReserveTinybar: RESERVE });
    const reenter = t.call('RE-ENTER', pool.ref.id);
    await t.run(reenter, plan.swap!);
    // Sent as first planned, without planning again: it is sized on the swap's minimum, which is in hand.
    await t.run(reenter, plan.enter);
    const position = await pool.readPosition(t.agent.id);
    expect(position.open).toBe(true);
    expect(position.valueUsd).toBeGreaterThan(DOLLARS * 0.98);
  });

  it('fails safe when the price moves between the plan and the send: the venue refuses, nothing moves, the call is kept', async () => {
    const t = await setup();
    const { pool, world } = t;
    const reenter = t.call('RE-ENTER', pool.ref.id);
    const plan = planEntry({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give: [usdcAmount('testnet', DOLLARS)], feeReserveTinybar: RESERVE });
    world.setTick(t.poolId, 37_400); // HBAR is dearer now: the swap can no longer pay its minimum
    const sentBefore = world.sent.filter((r) => r.kind === 'call').length;
    await expect(t.run(reenter, plan.swap!)).rejects.toBeInstanceOf(VenueRefused);
    expect(world.sent.filter((r) => r.kind === 'call')).toHaveLength(sentBefore);
    expect(world.openAllowances()).toEqual([]);
    // A fresh plan under the same call goes through.
    const again = planEntry({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give: [usdcAmount('testnet', DOLLARS)], feeReserveTinybar: RESERVE });
    await t.run(reenter, again.swap!);
  });
});

describe('adding to the open pool position, from dollars to the same position NFT', () => {
  it('puts a second RE-ENTER\'s money into the open position: one swap inside the pool, then the addition into the same serial, and nothing more under that call', async () => {
    const t = await setup();
    const { world, agent, usdc, pool } = t;
    t.leash.maxUsdByGrade.A = 2 * DOLLARS; // room beside the open position
    const opened = await openPosition(t, 3);
    const { range, into } = target(opened);
    const nfts = world.positionCount();

    // ----- RE-ENTER: $2 of USDC into the position already open -----
    const reenter = t.call('RE-ENTER', pool.ref.id);
    const plan = planEntry({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give: [usdcAmount('testnet', 2)], feeReserveTinybar: RESERVE, range, into });
    expect(plan.actions.map((a) => a.kind)).toEqual(['swap', 'enter']);
    expect(plan.enter).toMatchObject({ range, into });
    // The venue's own check, asked before anything is sent: it reads the position and the price afresh, returns
    // its fee and sends nothing.
    const sentBeforeCheck = world.sent.length;
    const checked = await pool.check(plan.enter);
    expect(checked.venueFee!.amount > 0n).toBe(true);
    expect(world.sent).toHaveLength(sentBeforeCheck);

    const swapReceipt = await t.run(reenter, plan.swap!);
    const bought = t.got(swapReceipt, HBAR);
    expect(bought >= plan.swap!.min.amount).toBe(true);
    // Planned again from what the swap paid and a fresh read: the same position, the same range.
    const give = [{ token: usdc, amount: 2_000_000n - plan.swap!.give.amount }, { token: HBAR, amount: bought }];
    const addition = planEnter({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give, feeReserveTinybar: RESERVE, range, into }).enter;
    expect(addition).toMatchObject({ range, into });
    const receipt = (await t.run(reenter, addition)) as PoolActionReceipt;
    expect(receipt.action).toBe('enter');
    expect(receipt.venueFee!.amount > 0n).toBe(true);
    expect(receipt.position).toMatchObject({ tokenSerial: into.tokenSerial, ...range });
    const added = receipt.position!.liquidity - into.liquidity;
    expect(added > 0n).toBe(true);

    // From the stand-in's own record: no second NFT, one open position, its liquidity raised once.
    expect(world.positionCount()).toBe(nfts);
    expect(world.positionsOf(agent.evm)).toEqual([expect.objectContaining({ ...range, liquidity: into.liquidity + added })]);
    expect(world.openAllowances()).toEqual([]);
    expect(world.tokenOf(t.whbar, agent.evm)).toBe(0n);
    expect(world.hbarOf(agent.evm) >= RESERVE).toBe(true);
    const read = await pool.readPosition(agent.id);
    expect(read.range).toMatchObject({ tokenSerial: into.tokenSerial, ...range, liquidity: into.liquidity + added, inRange: true });
    // The position now holds both entries: the two dollars less the swap's fee and a few units of rounding.
    expect(read.valueUsd - opened.valueUsd).toBeGreaterThan(2 * 0.99);

    // ----- the call is spent: no second swap, no second addition, however freshly planned -----
    const now = target((await pool.readPositions(agent.id))[0]!);
    expect(now.into.liquidity).toBe(into.liquidity + added);
    const more = planEntry({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give: [usdcAmount('testnet', 1)], feeReserveTinybar: RESERVE, ...now });
    const sentAfter = world.sent.length;
    await expect(t.run(reenter, more.swap!)).rejects.toMatchObject({ code: 'already-done' });
    await expect(t.run(reenter, more.enter)).rejects.toMatchObject({ code: 'already-done' });
    await expect(t.run(reenter, addition)).rejects.toMatchObject({ code: 'already-done' });
    expect(world.sent).toHaveLength(sentAfter);
    expect(world.positionsOf(agent.evm)).toEqual([expect.objectContaining({ liquidity: into.liquidity + added })]);

    // The same addition is one the venue takes: under the next call it goes into the same NFT.
    const next = (await t.run(t.call('RE-ENTER', pool.ref.id), more.enter)) as PoolActionReceipt;
    expect(next.position?.tokenSerial).toBe(into.tokenSerial);
    expect(world.positionCount()).toBe(nfts);
    expect(world.positionsOf(agent.evm)).toHaveLength(1);
  });

  it('fails safe when the price moves between the plan and the send of an addition: the venue refuses, nothing moves, the call is kept', async () => {
    const t = await setup();
    const { world, agent, usdc, pool } = t;
    t.leash.maxUsdByGrade.A = 2 * DOLLARS;
    const opened = await openPosition(t, 3);
    const { range, into } = target(opened);
    const nfts = world.positionCount();
    const reenter = t.call('RE-ENTER', pool.ref.id);
    const plan = planEntry({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give: [usdcAmount('testnet', 2)], feeReserveTinybar: RESERVE, range, into });
    const bought = t.got(await t.run(reenter, plan.swap!), HBAR);
    const give = [{ token: usdc, amount: 2_000_000n - plan.swap!.give.amount }, { token: HBAR, amount: bought }];
    const addition = planEnter({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give, feeReserveTinybar: RESERVE, range, into }).enter;

    const tick = (await pool.readVenue()).pool!.tick;
    // Past the upper edge, and inside the range but within the allowed move of its lower edge.
    for (const moved of [range.tickUpper + 60, range.tickLower + 10]) {
      world.setTick(t.poolId, moved);
      const sent = world.sent.length;
      await expect(pool.check(addition)).rejects.toMatchObject({ code: 'position-out-of-range' });
      const err = await t.run(reenter, addition).then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(VenueRefused);
      expect((err as VenueRefused).code).toBe('position-out-of-range');
      // Refused on the fresh read, before any allowance or call was sent.
      expect(world.sent).toHaveLength(sent);
      expect(world.openAllowances()).toEqual([]);
      expect(world.positionsOf(agent.evm)).toEqual([expect.objectContaining({ ...range, liquidity: into.liquidity })]);
      // Planned again at that price, the planner refuses it as well.
      const state = await pool.readVenue();
      const wallet = await t.walletNow();
      expect(planRefusalOf(() => planEnter({ venue: pool.ref, state, wallet, give, feeReserveTinybar: RESERVE, range, into }))).toBe('out-of-range');
    }

    // The price comes back: a fresh plan under the same call goes through, once, into the same NFT.
    world.setTick(t.poolId, tick);
    const fresh = planEnter({ venue: pool.ref, state: await pool.readVenue(), wallet: await t.walletNow(), give, feeReserveTinybar: RESERVE, range, into }).enter;
    const receipt = (await t.run(reenter, fresh)) as PoolActionReceipt;
    expect(receipt.position?.tokenSerial).toBe(into.tokenSerial);
    expect(world.positionCount()).toBe(nfts);
    expect(world.positionsOf(agent.evm)).toEqual([expect.objectContaining({ liquidity: receipt.position!.liquidity })]);
    expect(receipt.position!.liquidity > into.liquidity).toBe(true);
    await expect(t.run(reenter, fresh)).rejects.toMatchObject({ code: 'already-done' });
  });
});

describe('a token holding, planned and moved', () => {
  it('buys with its enter alone, cannot be reached from USDC, and sells back with a planned exit', async () => {
    const t = await setup();
    const { world, agent, holding, other } = t;
    const reenter = t.call('RE-ENTER', holding.ref.id);
    const inputs = async () => ({ venue: holding.ref, state: await holding.readVenue(), wallet: await t.walletNow(), feeReserveTinybar: RESERVE, tradedThrough: await holding.poolQuote() });

    // This token trades against HBAR, so USDC cannot be put into it without a swap in another venue.
    let refusedWith: unknown;
    try {
      planEntry({ ...(await inputs()), give: [usdcAmount('testnet', 1)] });
    } catch (err) {
      refusedWith = err;
    }
    expect(refusedWith).toBeInstanceOf(PlanRefused);
    expect((refusedWith as PlanRefused).code).toBe('outside-the-venue');
    // And the action module would not carry such a swap either.
    const stray: Action = { kind: 'swap', venueId: holding.ref.id, give: { token: HBAR, amount: 30_000_000n }, min: { token: other, amount: 1n } };
    await expect(t.run(reenter, stray)).rejects.toMatchObject({ code: 'word-does-not-allow' });

    const plan = planEntry({ ...(await inputs()), give: [{ token: HBAR, amount: 30_000_000n }] });
    expect(plan.actions.map((a) => a.kind)).toEqual(['enter']);
    const bought = await t.run(reenter, plan.enter);
    expect(t.got(bought, other) >= plan.enter.min[0]!.amount).toBe(true);
    const position = await holding.readPosition(agent.id);
    expect(position.open).toBe(true);

    const sell = planFullExit({ venue: holding.ref, position, tradedThrough: await holding.poolQuote() });
    const sold = await t.run(t.call('LEAVE', holding.ref.id), sell);
    expect(t.got(sold, HBAR) >= sell.min[0]!.amount).toBe(true);
    expect(world.tokenOf(other, agent.evm)).toBe(0n);
    expect(world.openAllowances()).toEqual([]);
  });
});
