import { describe, expect, it } from 'vitest';
import { longZero } from '../../src/config.js';
import type { Action } from '../../src/types.js';
import { positionManagerAbi, swapRouterAbi } from '../../src/venues/abis.js';
import { CallReverted, HBAR, SaucerV2Adapter, TxFailed, VenueRefused, type ChainReader, type TxSender } from '../../src/venues/index.js';
import { standardWorld, type FakeAccount, type FakeWorld, type SentRecord } from './fakes.js';

const noPause = async (): Promise<void> => {};

async function setup(opts: { simulate?: boolean; log?: (line: string) => void } = {}) {
  const s = standardWorld();
  const now = (): number => s.world.nowSeconds * 1000;
  const adapter = await SaucerV2Adapter.open({ chain: s.world, poolId: s.poolId, sender: s.world.sender(s.agent), pause: noPause, now, ...opts });
  const testerAdapter = await SaucerV2Adapter.open({ chain: s.world, poolId: s.poolId, sender: s.world.sender(s.tester), pause: noPause, now });
  const enterPlan = (): Promise<Extract<Action, { kind: 'enter' }>> =>
    adapter.planEnter({ give: [{ token: s.usdc, amount: 1_000_000n }, { token: HBAR, amount: 45_000_000n }], rangePct: 10, slippageBps: 100 });
  return { ...s, adapter, testerAdapter, enterPlan };
}

/** Every inner call of every multicall the account sent to the position manager, decoded. */
function managerCalls(world: FakeWorld, records: SentRecord[]) {
  return records
    .filter((r) => r.kind === 'call' && r.contractId === world.cfg.saucer.positionManager)
    .flatMap((r) => (positionManagerAbi.decodeFunctionData('multicall', r.data!)[0] as string[]).map((d) => positionManagerAbi.parseTransaction({ data: d })!));
}
function routerCalls(world: FakeWorld, records: SentRecord[]) {
  return records
    .filter((r) => r.kind === 'call' && r.contractId === world.cfg.saucer.swapRouter)
    .flatMap((r) => (swapRouterAbi.decodeFunctionData('multicall', r.data!)[0] as string[]).map((d) => swapRouterAbi.parseTransaction({ data: d })!));
}
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** A sender whose first allowance lands on chain while its receipt is lost, so the caller cannot tell. */
function senderThatLosesAnApprovalReceipt(world: FakeWorld, account: FakeAccount): TxSender {
  const sender = world.sender(account);
  let lost = false;
  return {
    network: sender.network,
    accountId: sender.accountId,
    evmAddress: sender.evmAddress,
    contractCall: (req) => sender.contractCall(req),
    associateTokens: (ids) => sender.associateTokens(ids),
    approveToken: async (req) => {
      const outcome = await sender.approveToken(req);
      if (!lost && req.amount > 0n) {
        lost = true;
        throw new TxFailed('UNKNOWN', 'no receipt', outcome.txId);
      }
      return outcome;
    },
  };
}

describe('reading a pool', () => {
  it('takes tokens, fee and tick spacing from the pool itself', async () => {
    const { adapter, usdc, whbar, poolId } = await setup();
    expect(adapter.ref).toMatchObject({
      id: 'hedera:saucerswap-v2:USDC-HBAR-3000',
      chain: 'hedera',
      network: 'testnet',
      kind: 'saucerswap-v2-pool',
      name: 'SaucerSwap V2 USDC/HBAR 0.30%',
      contract: poolId,
      tokens: [usdc, whbar],
      exposure: 'moving',
    });
    expect(adapter.pool.feePips).toBe(3000);
    expect(adapter.pool.tickSpacing).toBe(60);
  });

  it('prices both tokens in dollars with USDC as the dollar, and totals the pool', async () => {
    const { adapter, usdc, whbar } = await setup();
    const state = await adapter.readVenue();
    expect(state.priceUsd[usdc]).toBe(1);
    // At tick 37524 one USDC buys 0.4262 HBAR, so HBAR is worth about 2.346 USDC on this test pool.
    expect(state.priceUsd[HBAR]).toBeCloseTo(100 / 1.0001 ** 37524, 4);
    expect(state.priceUsd[whbar]).toBe(state.priceUsd[HBAR]);
    expect(state.tvlUsd).toBeCloseTo(30_000 + 8_000 * state.priceUsd[HBAR]!, 2);
    expect(state.pool).toMatchObject({ tick: 37524, tickSpacing: 60, feePips: 3000, liquidity: 120_000_000_000n });
  });

  it('reports a closed, empty position for an owner with none', async () => {
    const { adapter, agent, usdc } = await setup();
    const position = await adapter.readPosition(agent.id);
    expect(position).toMatchObject({ open: false, valueUsd: 0, unclaimed: [] });
    expect(position.holdings).toEqual([{ token: usdc, amount: 0n }, { token: HBAR, amount: 0n }]);
    expect(position.range).toBeUndefined();
  });
});

describe('enter', () => {
  it('mints with an exact allowance to the position manager only, pays the mint fee, and leaves no allowance behind', async () => {
    const { world, adapter, agent, usdc, whbar, enterPlan } = await setup();
    const hbarBefore = world.hbarOf(agent.evm);
    const action = await enterPlan();
    const receipt = await adapter.execute(action, 7);

    const approvals = world.sent.filter((r) => r.kind === 'approve');
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ tokenId: usdc, spenderId: world.cfg.saucer.positionManager, amount: 1_000_000n });
    expect(world.openAllowances()).toEqual([]);

    const [mint, refund] = managerCalls(world, world.sent);
    expect(mint!.name).toBe('mint');
    expect(refund!.name).toBe('refundETH');
    const params = mint!.args[0];
    expect(same(params.recipient, agent.evm)).toBe(true);
    expect(params.amount0Desired).toBe(1_000_000n);
    expect(params.amount0Min).toBe(action.min[0]!.amount);
    expect(params.amount1Min).toBe(action.min[1]!.amount);
    expect(params.amount0Min > 0n && params.amount1Min > 0n).toBe(true);
    expect(same(params.token1, longZero(whbar))).toBe(true);

    // The books: USDC and HBAR left, nothing came back, and the venue's fee is one HBAR at five cents an HBAR.
    expect(receipt).toMatchObject({ callSeq: 7, action: 'enter', venueId: adapter.ref.id });
    expect(receipt.venueFee).toEqual({ token: HBAR, amount: 100_000_000n });
    expect(receipt.spent.find((t) => t.token === usdc)!.amount).toBe(1_000_000n);
    const hbarIntoPool = receipt.contractSays!.find((t) => t.token === HBAR)!.amount;
    expect(receipt.spent.find((t) => t.token === HBAR)!.amount).toBe(100_000_000n + hbarIntoPool);
    expect(receipt.received).toEqual([]);
    expect(receipt.networkFee).toEqual({ token: HBAR, amount: 1_000_000n }); // two transactions at the fake's flat fee
    expect(receipt.steps.map((step) => step.what)).toEqual([
      expect.stringContaining('allow'),
      expect.stringContaining('mint a position'),
    ]);
    expect(receipt.txId).toBe(receipt.steps[1]!.txId);
    expect(world.hbarOf(agent.evm)).toBe(hbarBefore - 100_000_000n - hbarIntoPool - 1_000_000n);

    // Unused HBAR came back: nothing is stranded in the manager, and the agent never holds wrapped HBAR.
    expect(world.hbarOf(world.manager)).toBe(0n);
    expect(world.tokenOf(whbar, agent.evm)).toBe(0n);

    const position = await adapter.readPosition(agent.id);
    expect(position.open).toBe(true);
    expect(position.range).toMatchObject({ tokenSerial: receipt.position!.tokenSerial, tickLower: 36540, tickUpper: 38580, inRange: true });
    expect(position.holdings[0]!.amount >= 999_998n).toBe(true);
    expect(position.valueUsd).toBeGreaterThan(1.8);
  });

  it('uses the default range of ten percent either side when the action names none', async () => {
    const { adapter, enterPlan } = await setup();
    const planned = await enterPlan();
    const receipt = await adapter.execute({ kind: 'enter', venueId: planned.venueId, give: planned.give, min: planned.min }, 1);
    expect(receipt.position).toMatchObject({ tickLower: 36540, tickUpper: 38580 });
  });

  it('dry-runs the mint before sending it', async () => {
    const { world, adapter, enterPlan } = await setup();
    await adapter.execute(await enterPlan(), 1);
    expect(world.dryRuns.some((d) => d.to.toLowerCase() === world.manager && (d.valueTinybar ?? 0n) > 100_000_000n)).toBe(true);
  });

  it('waits out a mirror node that has not caught up with the allowance yet', async () => {
    const { world, adapter, agent, enterPlan } = await setup();
    const action = await enterPlan();
    world.staleDryRuns = 2;
    await adapter.execute(action, 1);
    expect((await adapter.readPosition(agent.id)).open).toBe(true);
  });

  it('does not send a mint whose dry run fails, and says why', async () => {
    const { world, agent, poolId, usdc } = await setup();
    // The venue raises its mint fee right after the adapter read it, so the value offered no longer covers it.
    const chain: ChainReader = {
      network: world.network,
      get: (path) => world.get(path),
      call: async (req) => {
        const out = await world.call(req);
        if (req.to.toLowerCase() === longZero(world.cfg.saucer.factory).toLowerCase()) world.mintFeeTinycents *= 10n;
        return out;
      },
    };
    const adapter = await SaucerV2Adapter.open({ chain, poolId, sender: world.sender(agent), pause: noPause, now: () => world.nowSeconds * 1000 });
    const action = await adapter.planEnter({ give: [{ token: usdc, amount: 1_000_000n }, { token: HBAR, amount: 45_000_000n }], slippageBps: 100 });
    await expect(adapter.execute(action, 1)).rejects.toMatchObject({ name: 'VenueRefused', code: 'simulation-failed', message: expect.stringContaining('MF') });
    expect(world.sent.filter((r) => r.kind === 'call')).toHaveLength(0);
    expect((await adapter.readPosition(agent.id)).open).toBe(false);
    // The allowance set for the mint that never happened is taken back.
    expect(world.sent.map((r) => [r.kind, r.amount])).toEqual([['approve', 1_000_000n], ['approve', 0n]]);
    expect(world.openAllowances()).toEqual([]);
  });

  it('refuses before sending anything when the venue asks more than the ceiling for a mint', async () => {
    const { world, adapter, agent, enterPlan } = await setup();
    const action = await enterPlan();
    world.mintFeeTinycents = 200_000_000_000n; // twenty dollars: 400 HBAR at this test rate
    const hbarBefore = world.hbarOf(agent.evm);
    await expect(adapter.execute(action, 1)).rejects.toMatchObject({ name: 'VenueRefused', code: 'venue-fee-too-high' });
    expect(world.sent).toHaveLength(0);
    expect(world.hbarOf(agent.evm)).toBe(hbarBefore);
    // The ceiling is the adapter's to set.
    const s = standardWorld();
    s.world.mintFeeTinycents = 200_000_000_000n;
    const roomy = await SaucerV2Adapter.open({ chain: s.world, poolId: s.poolId, sender: s.world.sender(s.agent), maxMintFeeTinycents: 200_000_000_000n });
    expect(await roomy.mintFeeTinybar()).toBeGreaterThan(400n * 100_000_000n);
  });

  it('takes back an allowance that landed although its receipt was lost', async () => {
    const { world, agent, poolId, usdc } = await setup();
    const adapter = await SaucerV2Adapter.open({ chain: world, poolId, sender: senderThatLosesAnApprovalReceipt(world, agent), pause: noPause, now: () => world.nowSeconds * 1000 });
    const action = await adapter.planEnter({ give: [{ token: usdc, amount: 1_000_000n }, { token: HBAR, amount: 45_000_000n }], slippageBps: 100 });
    await expect(adapter.execute(action, 1)).rejects.toBeInstanceOf(TxFailed);
    expect(world.sent.map((r) => [r.kind, r.amount])).toEqual([['approve', 1_000_000n], ['approve', 0n]]);
    expect(world.openAllowances()).toEqual([]);
  });

  it('refuses when the price has moved past the minimums, without sending the mint', async () => {
    const { world, adapter, agent, poolId, enterPlan } = await setup();
    const action = await enterPlan();
    world.setTick(poolId, 37524 + 400); // about 4% away, far past the 1% the plan allowed
    await expect(adapter.execute(action, 1)).rejects.toMatchObject({ name: 'VenueRefused', code: 'missing-minimum' });
    expect(world.sent.filter((r) => r.kind === 'call')).toHaveLength(0);
    expect((await adapter.readPosition(agent.id)).open).toBe(false);
  });

  it('takes back an allowance the mint did not use in full', async () => {
    const { world, adapter, agent, usdc, poolId } = await setup({ simulate: false });
    // HBAR is the tight side here, so a small rise in the HBAR price of USDC makes the mint pull less USDC.
    const action = await adapter.planEnter({ give: [{ token: usdc, amount: 1_000_000n }, { token: HBAR, amount: 38_000_000n }], rangePct: 10, slippageBps: 300 });
    const sender = world.sender(agent);
    const racing = {
      ...sender,
      network: sender.network,
      accountId: sender.accountId,
      evmAddress: sender.evmAddress,
      approveToken: async (req: { tokenId: string; spenderId: string; amount: bigint }) => {
        const outcome = await sender.approveToken(req);
        if (req.amount > 0n) world.setTick(poolId, 37524 + 30); // the price moves right after the allowance is set
        return outcome;
      },
      contractCall: sender.contractCall.bind(sender),
      associateTokens: sender.associateTokens.bind(sender),
    };
    const racingAdapter = await SaucerV2Adapter.open({ chain: world, poolId, sender: racing, pause: noPause, now: () => world.nowSeconds * 1000, simulate: false });
    const receipt = await racingAdapter.execute({ ...action, venueId: racingAdapter.ref.id }, 1);
    const approvals = world.sent.filter((r) => r.kind === 'approve');
    expect(approvals).toHaveLength(2);
    expect(approvals[1]).toMatchObject({ tokenId: usdc, spenderId: world.cfg.saucer.positionManager, amount: 0n });
    expect(world.openAllowances()).toEqual([]);
    expect(receipt.steps.at(-1)!.what).toContain('take back the unused allowance');
    expect(receipt.txId).toBe(receipt.steps[1]!.txId); // the mint, not the clean-up
  });

  it('returns the receipt of a mint that went through even when taking back its unused allowance fails', async () => {
    const { world, agent, usdc, poolId } = await setup({ simulate: false });
    const action = await (await SaucerV2Adapter.open({ chain: world, poolId, sender: world.sender(agent), pause: noPause, now: () => world.nowSeconds * 1000 }))
      .planEnter({ give: [{ token: usdc, amount: 1_000_000n }, { token: HBAR, amount: 38_000_000n }], rangePct: 10, slippageBps: 300 });
    const sender = world.sender(agent);
    const failingCleanUp: TxSender = {
      network: sender.network,
      accountId: sender.accountId,
      evmAddress: sender.evmAddress,
      approveToken: async (req) => {
        // The price moves after the allowance, so the mint leaves some of it; the take-back is then refused.
        if (req.amount === 0n) throw new TxFailed('INSUFFICIENT_PAYER_BALANCE', 'refused by the node before it ran', null, true);
        const outcome = await sender.approveToken(req);
        world.setTick(poolId, 37524 + 30);
        return outcome;
      },
      contractCall: (req) => sender.contractCall(req),
      associateTokens: (ids) => sender.associateTokens(ids),
    };
    const adapter = await SaucerV2Adapter.open({ chain: world, poolId, sender: failingCleanUp, pause: noPause, now: () => world.nowSeconds * 1000, simulate: false });
    // Money moved: the caller gets the receipt, never an error it would read as nothing having happened.
    const receipt = await adapter.execute({ ...action, venueId: adapter.ref.id }, 1);
    expect(receipt.action).toBe('enter');
    expect((await adapter.readPosition(agent.id)).open).toBe(true);
  });

  it.each([
    ['a token that is not in the pool', (a: Extract<Action, { kind: 'enter' }>) => ({ ...a, give: [{ token: '0.0.999', amount: 1n }] }), 'bad-amounts'],
    ['nothing to put in', (a: Extract<Action, { kind: 'enter' }>) => ({ ...a, give: [] }), 'bad-amounts'],
    ['a token listed twice', (a: Extract<Action, { kind: 'enter' }>) => ({ ...a, give: [...a.give, a.give[0]!] }), 'bad-amounts'],
    ['a missing minimum', (a: Extract<Action, { kind: 'enter' }>) => ({ ...a, min: [a.min[0]!] }), 'missing-minimum'],
    ['a zero minimum', (a: Extract<Action, { kind: 'enter' }>) => ({ ...a, min: [a.min[0]!, { token: HBAR, amount: 0n }] }), 'missing-minimum'],
    ['a minimum above what the mint takes', (a: Extract<Action, { kind: 'enter' }>) => ({ ...a, min: [{ ...a.min[0]!, amount: 2_000_000n }, a.min[1]!] }), 'missing-minimum'],
    ['ticks off the spacing', (a: Extract<Action, { kind: 'enter' }>) => ({ ...a, range: { tickLower: 36541, tickUpper: 38580 } }), 'bad-range'],
    ['an upside-down range', (a: Extract<Action, { kind: 'enter' }>) => ({ ...a, range: { tickLower: 38580, tickUpper: 36540 } }), 'bad-range'],
  ])('refuses %s', async (_what, change, code) => {
    const { world, adapter, enterPlan } = await setup();
    await expect(adapter.execute(change(await enterPlan()), 1)).rejects.toMatchObject({ name: 'VenueRefused', code });
    expect(world.sent).toHaveLength(0);
  });

  it('refuses a second position while one is open', async () => {
    const { world, adapter, enterPlan } = await setup();
    await adapter.execute(await enterPlan(), 1);
    const sentBefore = world.sent.length;
    await expect(adapter.execute(await enterPlan(), 2)).rejects.toMatchObject({ code: 'position-open' });
    expect(world.sent).toHaveLength(sentBefore);
  });

  it('associates the position NFT first when the account cannot receive it automatically', async () => {
    const s = standardWorld();
    const strict = s.world.addAccount('0.0.5003', '0x' + 'c3'.repeat(20), 50n * 100_000_000n, false);
    s.world.give(strict, s.usdc, 5_000_000n);
    const adapter = await SaucerV2Adapter.open({ chain: s.world, poolId: s.poolId, sender: s.world.sender(strict), pause: noPause, now: () => s.world.nowSeconds * 1000 });
    const action = await adapter.planEnter({ give: [{ token: s.usdc, amount: 1_000_000n }, { token: HBAR, amount: 45_000_000n }], slippageBps: 100 });
    const receipt = await adapter.execute(action, 1);
    expect(s.world.sent[0]).toMatchObject({ kind: 'associate', tokenId: s.world.cfg.saucer.positionNft });
    expect(receipt.steps[0]!.what).toContain('associate');
    expect((await adapter.readPosition(strict.id)).open).toBe(true);
  });
});

describe('fees, collect and exit', () => {
  async function withPosition() {
    const s = await setup();
    await s.adapter.execute(await s.enterPlan(), 1);
    return s;
  }
  async function testerTradesBothWays(s: Awaited<ReturnType<typeof setup>>): Promise<void> {
    await s.testerAdapter.execute(await s.testerAdapter.planSwap({ token: HBAR, amount: 100_000_000n }, 100), 2);
    await s.testerAdapter.execute(await s.testerAdapter.planSwap({ token: s.usdc, amount: 2_000_000n }, 100), 3);
  }

  it('shows fees as they accrue and collects them to the signer, unwrapping the HBAR side', async () => {
    const s = await withPosition();
    const { world, adapter, agent, usdc, whbar } = s;
    expect((await adapter.readPosition(agent.id)).unclaimed.every((u) => u.amount === 0n)).toBe(true);
    await testerTradesBothWays(s);
    const before = await adapter.readPosition(agent.id);
    expect(before.unclaimed.map((u) => u.token)).toEqual([usdc, HBAR]);
    expect(before.unclaimed.every((u) => u.amount > 0n)).toBe(true);
    expect((before as { unclaimedFrom?: string }).unclaimedFrom).toBe('static-collect');

    const mark = world.sent.length;
    const receipt = await adapter.execute({ kind: 'collect', venueId: adapter.ref.id }, 4);
    expect(receipt.received).toEqual(expect.arrayContaining(before.unclaimed));
    expect(receipt.spent).toEqual([]);
    const calls = managerCalls(world, world.sent.slice(mark));
    expect(calls.map((c) => c.name)).toEqual(['collect', 'collect', 'unwrapWHBAR']);
    // The token side goes straight to the signer; only the wrapped-HBAR side passes through the manager.
    expect(same(calls[0]!.args[0].recipient, agent.evm)).toBe(true);
    expect(calls[0]!.args[0].amount1Max).toBe(0n);
    expect(same(calls[1]!.args[0].recipient, world.manager)).toBe(true);
    expect(calls[1]!.args[0].amount0Max).toBe(0n);
    expect(same(calls[2]!.args[1], agent.evm)).toBe(true);
    expect(calls[2]!.args[0]).toBe(before.unclaimed[1]!.amount); // the unwrap fails unless the fees seen come out
    expect(world.tokenOf(whbar, agent.evm)).toBe(0n);
    expect(world.tokenOf(whbar, world.manager)).toBe(0n);
    expect((await adapter.readPosition(agent.id)).unclaimed.every((u) => u.amount === 0n)).toBe(true);
  });

  it('refuses to collect when there is nothing to collect, or no position', async () => {
    const s = await withPosition();
    const sentBefore = s.world.sent.length;
    await expect(s.adapter.execute({ kind: 'collect', venueId: s.adapter.ref.id }, 2)).rejects.toMatchObject({ code: 'nothing-to-collect' });
    expect(s.world.sent).toHaveLength(sentBefore);
    const fresh = await setup();
    await expect(fresh.adapter.execute({ kind: 'collect', venueId: fresh.adapter.ref.id }, 1)).rejects.toMatchObject({ code: 'no-position' });
  });

  it('takes out exactly the fraction asked, with minimums, and pays everything to the signer', async () => {
    const s = await withPosition();
    const { world, adapter, agent, usdc, whbar } = s;
    const before = await adapter.readPosition(agent.id);
    const action = await adapter.planExit(agent.id, 5_000, 100);
    expect(action.min.every((m) => m.amount > 0n)).toBe(true);
    const mark = world.sent.length;
    const receipt = await adapter.execute(action, 2);
    const calls = managerCalls(world, world.sent.slice(mark));
    expect(calls.map((c) => c.name)).toEqual(['decreaseLiquidity', 'collect', 'collect', 'unwrapWHBAR']);
    const decrease = calls[0]!.args[0];
    expect(decrease.liquidity).toBe(before.range!.liquidity / 2n);
    expect(decrease.amount0Min).toBe(action.min[0]!.amount);
    expect(decrease.amount1Min).toBe(action.min[1]!.amount);
    expect(same(calls[1]!.args[0].recipient, agent.evm)).toBe(true);
    expect(same(calls[2]!.args[0].recipient, world.manager)).toBe(true);
    expect(calls[3]!.args[0]).toBe(action.min[1]!.amount);
    expect(same(calls[3]!.args[1], agent.evm)).toBe(true);
    expect(world.sent.slice(mark).filter((r) => r.kind === 'approve')).toHaveLength(0);

    const after = await adapter.readPosition(agent.id);
    expect(after.open).toBe(true);
    expect(after.range!.liquidity).toBe(before.range!.liquidity - before.range!.liquidity / 2n);
    expect(receipt.received.find((t) => t.token === usdc)!.amount >= action.min[0]!.amount).toBe(true);
    expect(receipt.received.find((t) => t.token === HBAR)!.amount >= action.min[1]!.amount).toBe(true);
    expect(receipt.position!.liquidity).toBe(after.range!.liquidity);
    expect(world.tokenOf(whbar, agent.evm)).toBe(0n);
  });

  it('closes the position on a full exit and returns what went in, to within rounding', async () => {
    const s = await withPosition();
    const { world, adapter, agent, usdc } = s;
    const usdcBefore = world.tokenOf(usdc, agent.evm);
    await adapter.execute(await adapter.planExit(agent.id, 10_000, 100), 2);
    const after = await adapter.readPosition(agent.id);
    expect(after.open).toBe(false);
    expect(after.valueUsd).toBe(0);
    expect(world.tokenOf(usdc, agent.evm) - usdcBefore >= 999_998n).toBe(true);
    // The closed position's NFT is still in the wallet; a new enter is allowed and finds the new one.
    const again = await adapter.execute(await s.enterPlan(), 3);
    expect((await adapter.readPosition(agent.id)).range!.tokenSerial).toBe(again.position!.tokenSerial);
    expect(world.positionCount()).toBe(2);
  });

  it('refuses an exit when the price has moved past its minimums', async () => {
    const s = await withPosition();
    const action = await s.adapter.planExit(s.agent.id, 10_000, 50);
    s.world.setTick(s.poolId, 37524 - 300);
    const sentBefore = s.world.sent.length;
    await expect(s.adapter.execute(action, 2)).rejects.toMatchObject({ code: 'missing-minimum' });
    expect(s.world.sent).toHaveLength(sentBefore);
    expect((await s.adapter.readPosition(s.agent.id)).open).toBe(true);
  });

  it.each([
    ['no position', 10_000, 'no-position', false],
    ['a fraction of zero', 0, 'bad-amounts', true],
    ['a fraction above everything', 10_001, 'bad-amounts', true],
    ['a fraction that is not whole', 2_500.5, 'bad-amounts', true],
  ])('refuses an exit with %s', async (_what, fractionBps, code, open) => {
    const s = open ? await withPosition() : await setup();
    const min = [{ token: s.usdc, amount: 1n }, { token: HBAR, amount: 1n }];
    await expect(s.adapter.execute({ kind: 'exit', venueId: s.adapter.ref.id, fractionBps, min }, 2)).rejects.toMatchObject({ code });
  });

  it('refuses an exit without a minimum for each token', async () => {
    const s = await withPosition();
    const plan = await s.adapter.planExit(s.agent.id, 10_000, 100);
    await expect(s.adapter.execute({ ...plan, min: [plan.min[1]!] }, 2)).rejects.toMatchObject({ code: 'missing-minimum' });
    await expect(s.adapter.execute({ ...plan, min: [{ token: s.usdc, amount: 0n }, { token: HBAR, amount: 0n }] }, 2)).rejects.toMatchObject({ code: 'missing-minimum' });
    expect((await s.adapter.readPosition(s.agent.id)).open).toBe(true);
  });

  it('lets a position out at the edge of its range, where the plan has a zero floor for the token that runs out', async () => {
    const s = await withPosition();
    const { tickUpper } = (await s.adapter.readPosition(s.agent.id)).range!;
    s.world.setTick(s.poolId, tickUpper - 20); // still in range; a 1% move would carry the price past the edge
    const action = await s.adapter.planExit(s.agent.id, 10_000, 100);
    // Past the upper edge the position holds none of token0, so that is the least the exit can return of it.
    expect(action.min[0]!.amount).toBe(0n);
    expect(action.min[1]!.amount > 0n).toBe(true);
    const receipt = await s.adapter.execute(action, 2);
    expect(receipt.received.find((t) => t.token === HBAR)!.amount >= action.min[1]!.amount).toBe(true);
    expect((await s.adapter.readPosition(s.agent.id)).open).toBe(false);
  });

  it('gets out even when the pool has no usable dollar price', async () => {
    const s = await withPosition();
    s.world.setTick(s.poolId, -500_000); // a pool pushed to a price too small to read in dollars
    await expect(s.adapter.readPosition(s.agent.id)).rejects.toThrow(/no usable price/);
    // That far below the range the position is all USDC.
    const min = [{ token: s.usdc, amount: 1_000_000n }, { token: HBAR, amount: 0n }];
    const receipt = await s.adapter.execute({ kind: 'exit', venueId: s.adapter.ref.id, fractionBps: 10_000, min }, 2);
    expect(receipt.received.find((t) => t.token === s.usdc)!.amount >= 1_000_000n).toBe(true);
    s.world.setTick(s.poolId, 37524);
    expect((await s.adapter.readPosition(s.agent.id)).open).toBe(false);
  });

  it('associates a token the exit pays out when the account cannot receive it automatically', async () => {
    const s = standardWorld();
    const strict = s.world.addAccount('0.0.5003', '0x' + 'c3'.repeat(20), 50n * 100_000_000n, false);
    const adapter = await SaucerV2Adapter.open({ chain: s.world, poolId: s.poolId, sender: s.world.sender(strict), pause: noPause, now: () => s.world.nowSeconds * 1000 });
    // A range wholly below the price takes HBAR only, so the account never needed to hold USDC.
    const range = { tickLower: 36_000, tickUpper: 37_200 };
    const enter = await adapter.planEnter({ give: [{ token: HBAR, amount: 100_000_000n }], range, slippageBps: 100 });
    await adapter.execute(enter, 1);
    s.world.setTick(s.poolId, 36_600); // the price falls into the range: the position now holds USDC too
    const action = await adapter.planExit(strict.id, 10_000, 100);
    expect(action.min[0]!.amount > 0n).toBe(true);
    const mark = s.world.sent.length;
    const receipt = await adapter.execute(action, 2);
    expect(s.world.sent[mark]).toMatchObject({ kind: 'associate', tokenId: s.usdc });
    expect(receipt.received.find((t) => t.token === s.usdc)!.amount >= action.min[0]!.amount).toBe(true);
    expect((await adapter.readPosition(strict.id)).open).toBe(false);
  });

  it("cannot touch another account's position", async () => {
    const s = await withPosition();
    // The tester has no position of its own, so its adapter finds none to act on.
    const min = [{ token: s.usdc, amount: 1n }, { token: HBAR, amount: 1n }];
    await expect(s.testerAdapter.execute({ kind: 'exit', venueId: s.adapter.ref.id, fractionBps: 10_000, min }, 2)).rejects.toMatchObject({ code: 'no-position' });
    expect((await s.adapter.readPosition(s.agent.id)).open).toBe(true);
  });
});

describe('swap', () => {
  it('sends HBAR as the value of the call and takes the tokens to the signer', async () => {
    const { world, adapter, agent, usdc, whbar } = await setup();
    const action = await adapter.planSwap({ token: HBAR, amount: 100_000_000n }, 100);
    expect(action.min).toMatchObject({ token: usdc });
    expect(action.min.amount > 0n).toBe(true);
    const usdcBefore = world.tokenOf(usdc, agent.evm);
    const receipt = await adapter.execute(action, 1);
    expect(world.sent.filter((r) => r.kind === 'approve')).toHaveLength(0);
    expect(world.sent[0]).toMatchObject({ kind: 'call', contractId: world.cfg.saucer.swapRouter, value: 100_000_000n });
    const calls = routerCalls(world, world.sent);
    expect(calls.map((c) => c.name)).toEqual(['exactInput', 'refundETH']);
    expect(same(calls[0]!.args[0].recipient, agent.evm)).toBe(true);
    expect(calls[0]!.args[0].amountOutMinimum).toBe(action.min.amount);
    expect(receipt.spent).toEqual([{ token: HBAR, amount: 100_000_000n }]);
    expect(receipt.received).toEqual([{ token: usdc, amount: world.tokenOf(usdc, agent.evm) - usdcBefore }]);
    expect(receipt.received[0]!.amount >= action.min.amount).toBe(true);
    expect(world.tokenOf(whbar, agent.evm)).toBe(0n);
  });

  it('sells a token for HBAR through the router with an exact allowance, unwrapped to the signer', async () => {
    const { world, adapter, agent, usdc, whbar } = await setup();
    const action = await adapter.planSwap({ token: usdc, amount: 2_000_000n }, 100);
    expect(action.min.token).toBe(HBAR);
    const receipt = await adapter.execute(action, 1);
    const approvals = world.sent.filter((r) => r.kind === 'approve');
    expect(approvals).toEqual([expect.objectContaining({ tokenId: usdc, spenderId: world.cfg.saucer.swapRouter, amount: 2_000_000n })]);
    expect(world.openAllowances()).toEqual([]);
    const calls = routerCalls(world, world.sent);
    expect(calls.map((c) => c.name)).toEqual(['exactInput', 'unwrapWHBAR']);
    expect(same(calls[0]!.args[0].recipient, world.router)).toBe(true); // the router unwraps, then pays the signer
    expect(calls[1]!.args[0]).toBe(action.min.amount);
    expect(same(calls[1]!.args[1], agent.evm)).toBe(true);
    expect(receipt.spent).toEqual([{ token: usdc, amount: 2_000_000n }]);
    expect(receipt.received[0]!.token).toBe(HBAR);
    expect(receipt.received[0]!.amount >= action.min.amount).toBe(true);
    expect(world.tokenOf(whbar, world.router)).toBe(0n);
    expect(world.tokenOf(whbar, agent.evm)).toBe(0n);
    expect(world.hbarOf(world.router)).toBe(0n);
  });

  it('sends nothing when the price moved and the minimum can no longer be met', async () => {
    const { world, adapter, agent, usdc, poolId } = await setup();
    const action = await adapter.planSwap({ token: HBAR, amount: 100_000_000n }, 50);
    world.setTick(poolId, 37524 + 300); // HBAR now buys about 3% less USDC
    const usdcBefore = world.tokenOf(usdc, agent.evm);
    await expect(adapter.execute(action, 1)).rejects.toMatchObject({ name: 'VenueRefused', code: 'simulation-failed' });
    expect(world.sent).toHaveLength(0);
    expect(world.tokenOf(usdc, agent.evm)).toBe(usdcBefore);
  });

  it('takes its allowance back when a sale is refused at the dry run', async () => {
    const { world, adapter, usdc, poolId } = await setup();
    const action = await adapter.planSwap({ token: usdc, amount: 2_000_000n }, 50);
    world.setTick(poolId, 37524 - 300); // USDC now buys about 3% less HBAR
    await expect(adapter.execute(action, 1)).rejects.toMatchObject({ code: 'simulation-failed', message: expect.stringContaining('Too little received') });
    expect(world.sent.map((r) => [r.kind, r.amount])).toEqual([['approve', 2_000_000n], ['approve', 0n]]);
    expect(world.openAllowances()).toEqual([]);
  });

  it('takes back a sale allowance that landed although its receipt was lost', async () => {
    const { world, agent, poolId, usdc } = await setup();
    const adapter = await SaucerV2Adapter.open({ chain: world, poolId, sender: senderThatLosesAnApprovalReceipt(world, agent), pause: noPause, now: () => world.nowSeconds * 1000 });
    const action = await adapter.planSwap({ token: usdc, amount: 2_000_000n }, 50);
    await expect(adapter.execute(action, 1)).rejects.toBeInstanceOf(TxFailed);
    expect(world.sent.map((r) => [r.kind, r.amount])).toEqual([['approve', 2_000_000n], ['approve', 0n]]);
    expect(world.openAllowances()).toEqual([]);
  });

  it.each([
    ['no minimum', { give: { token: HBAR, amount: 1_000n }, min: { token: '0.0.5449', amount: 0n } }, 'missing-minimum'],
    ['nothing to give', { give: { token: HBAR, amount: 0n }, min: { token: '0.0.5449', amount: 1n } }, 'bad-amounts'],
    ['the same token both ways', { give: { token: HBAR, amount: 1_000n }, min: { token: HBAR, amount: 1n } }, 'bad-amounts'],
    ['a token outside the pool', { give: { token: '0.0.999', amount: 1_000n }, min: { token: HBAR, amount: 1n } }, 'bad-amounts'],
  ])('refuses a swap with %s', async (_what, parts, code) => {
    const { world, adapter } = await setup();
    await expect(adapter.execute({ kind: 'swap', venueId: adapter.ref.id, ...parts }, 1)).rejects.toMatchObject({ code });
    expect(world.sent).toHaveLength(0);
  });
});

/** The fake mirror node with some of its answers replaced: `answer` returns undefined to let the fake answer. */
function mirrorWith(world: FakeWorld, answer: (path: string) => unknown): ChainReader & { gets: string[] } {
  const gets: string[] = [];
  return {
    network: world.network,
    gets,
    async get<T>(path: string): Promise<T> {
      gets.push(path);
      const replaced = answer(path);
      return (replaced === undefined ? await world.get<T>(path) : replaced) as T;
    },
    call: (req) => world.call(req),
  };
}
const isHistory = (path: string): boolean => /\/nfts\/\d+\/transactions/.test(path);

/**
 * Another account mints a position straight to `to`, as anyone may, paying the HBAR side as the call's value.
 * Ranges wholly on one side of the price take only that side, so `hbar` is all it puts in.
 */
async function mintTo(
  world: FakeWorld,
  from: FakeAccount,
  to: FakeAccount,
  pool: { token0: string; token1: string; hbarSide: 0 | 1; tickLower: number; tickUpper: number },
  hbar: bigint,
): Promise<number> {
  const mint = positionManagerAbi.encodeFunctionData('mint', [
    {
      token0: longZero(pool.token0),
      token1: longZero(pool.token1),
      fee: 3000,
      tickLower: pool.tickLower,
      tickUpper: pool.tickUpper,
      amount0Desired: pool.hbarSide === 0 ? hbar : 0n,
      amount1Desired: pool.hbarSide === 1 ? hbar : 0n,
      amount0Min: 0n,
      amount1Min: 0n,
      recipient: to.evm,
      deadline: BigInt(world.nowSeconds + 180),
    },
  ]);
  const data = positionManagerAbi.encodeFunctionData('multicall', [[mint, positionManagerAbi.encodeFunctionData('refundETH')]]);
  const outcome = await world.sender(from).contractCall({ contractId: world.cfg.saucer.positionManager, data, gas: 2_200_000, payableTinybar: 200_000_000n + hbar });
  const results = positionManagerAbi.decodeFunctionResult('multicall', outcome.callResult!)[0] as string[];
  return Number(positionManagerAbi.decodeFunctionResult('mint', results[0]!).tokenSN);
}
/** In the USDC/HBAR pool, wholly below its price of tick 37524: HBAR only. */
const belowUsdcHbar = (s: { usdc: string; whbar: string }) => ({ token0: s.usdc, token1: s.whbar, hbarSide: 1 as const, tickLower: 36_000, tickUpper: 37_200 });

async function liquidityOf(world: FakeWorld, serial: number): Promise<bigint> {
  const raw = await world.call({ to: world.manager, data: positionManagerAbi.encodeFunctionData('positions', [serial]) });
  return BigInt(positionManagerAbi.decodeFunctionResult('positions', raw).liquidity);
}

describe('position NFTs the owner did not bring in', () => {
  /** The agent's own position, and a bigger one the tester minted straight into the agent's account. */
  async function withGift() {
    const lines: string[] = [];
    const s = await setup({ log: (line) => lines.push(line) });
    const own = (await s.adapter.execute(await s.enterPlan(), 1)).position!.tokenSerial;
    const gift = await mintTo(s.world, s.tester, s.agent, belowUsdcHbar(s), 500_000_000n);
    // The gift holds more liquidity than the agent's own position, so it is the one picked if it counts.
    expect(await liquidityOf(s.world, gift)).toBeGreaterThan(await liquidityOf(s.world, own));
    return { s, own, gift, lines };
  }

  it('reads only the position it brought in, beside a bigger one another account minted to it, and says so once', async () => {
    const { s, own, gift, lines } = await withGift();
    expect((await s.adapter.readPosition(s.agent.id)).range!.tokenSerial).toBe(own);
    expect((await s.adapter.readPositions(s.agent.id)).map((p) => p.range.tokenSerial)).toEqual([own]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(`position NFT ${gift}\\b`));
    expect(lines[0]).toContain(s.tester.id);
  });

  it('exits only the position it brought in, and then reads none open of its own', async () => {
    const { s, own, gift } = await withGift();
    const action = await s.adapter.planExit(s.agent.id, 10_000, 100);
    const mark = s.world.sent.length;
    const receipt = await s.adapter.execute(action, 2);
    const calls = managerCalls(s.world, s.world.sent.slice(mark));
    expect(calls.map((c) => c.name)).toEqual(['decreaseLiquidity', 'collect', 'collect', 'unwrapWHBAR']);
    expect(calls.slice(0, 3).map((c) => Number(c.args[0].tokenSN))).toEqual([own, own, own]);
    expect(receipt.position!.tokenSerial).toBe(own);
    // The gift is still in the account with its liquidity, and it is not taken for the agent's own.
    expect(await liquidityOf(s.world, gift)).toBeGreaterThan(0n);
    expect((await s.adapter.readPosition(s.agent.id)).open).toBe(false);
  });

  it('collects the fees of the position it brought in', async () => {
    const { s, own } = await withGift();
    await s.testerAdapter.execute(await s.testerAdapter.planSwap({ token: HBAR, amount: 100_000_000n }, 100), 2);
    await s.testerAdapter.execute(await s.testerAdapter.planSwap({ token: s.usdc, amount: 2_000_000n }, 100), 3);
    const mark = s.world.sent.length;
    const receipt = await s.adapter.execute({ kind: 'collect', venueId: s.adapter.ref.id }, 4);
    const collects = managerCalls(s.world, s.world.sent.slice(mark)).filter((c) => c.name === 'collect');
    expect(collects.map((c) => Number(c.args[0].tokenSN))).toEqual([own, own]);
    expect(receipt.position!.tokenSerial).toBe(own);
  });

  it('enters when the only open position in the account is one another account minted to it', async () => {
    const s = await setup({ log: () => {} });
    const gift = await mintTo(s.world, s.tester, s.agent, belowUsdcHbar(s), 500_000_000n);
    expect((await s.adapter.readPosition(s.agent.id)).open).toBe(false);
    const receipt = await s.adapter.execute(await s.enterPlan(), 1);
    expect(receipt.position!.tokenSerial).not.toBe(gift);
    expect((await s.adapter.readPosition(s.agent.id)).range!.tokenSerial).toBe(receipt.position!.tokenSerial);
  });

  it("asks for the history of its own position NFT once, and never for another pool's NFT", async () => {
    const s = standardWorld();
    const chain = mirrorWith(s.world, () => undefined);
    const now = (): number => s.world.nowSeconds * 1000;
    const adapter = await SaucerV2Adapter.open({ chain, poolId: s.poolId, sender: s.world.sender(s.agent), pause: noPause, now, log: () => {} });
    const enter = await adapter.planEnter({ give: [{ token: s.usdc, amount: 1_000_000n }, { token: HBAR, amount: 45_000_000n }], rangePct: 10, slippageBps: 100 });
    const own = (await adapter.execute(enter, 1)).position!.tokenSerial;
    // A position in the HBAR/OTHER pool, wholly above its price of tick -7262: HBAR only.
    await mintTo(s.world, s.tester, s.agent, { token0: s.whbar, token1: s.other, hbarSide: 0, tickLower: -6_000, tickUpper: -4_800 }, 100_000_000n);
    for (let round = 0; round < 3; round++) expect((await adapter.readPosition(s.agent.id)).range!.tokenSerial).toBe(own);
    expect(chain.gets.filter(isHistory)).toEqual([`/api/v1/tokens/${s.world.cfg.saucer.positionNft}/nfts/${own}/transactions?order=desc&limit=100`]);
  });

  const agentId = '0.0.5001';
  it.each<[string, () => unknown]>([
    ['an error', () => { throw new Error('mirror node answered 503'); }],
    ['an answer without a list', () => ({ links: { next: null } })],
    ['an empty history', () => ({ transactions: [], links: { next: null } })],
    ['no transfer into the account', () => ({ transactions: [{ consensus_timestamp: '1800000000.000000011', is_approval: false, nonce: 1, receiver_account_id: '0.0.4444', sender_account_id: null, transaction_id: '0.0.4444-1800000000-000000001', type: 'TOKENMINT' }], links: { next: null } })],
    ['a transfer in whose transaction id cannot be read', () => ({ transactions: [{ consensus_timestamp: '1800000000.000000012', is_approval: false, nonce: 2, receiver_account_id: agentId, sender_account_id: '0.0.4444', transaction_id: 'unknown', type: 'CRYPTOTRANSFER' }], links: { next: null } })],
  ])('fails every read and moves nothing while the history of its position NFT gives %s, then reads it once it can', async (_what, answer) => {
    const s = await setup();
    expect(s.agent.id).toBe(agentId);
    const own = (await s.adapter.execute(await s.enterPlan(), 1)).position!.tokenSerial;
    let broken = true;
    const chain = mirrorWith(s.world, (path) => (broken && isHistory(path) ? answer() : undefined));
    const now = (): number => s.world.nowSeconds * 1000;
    const adapter = await SaucerV2Adapter.open({ chain, poolId: s.poolId, sender: s.world.sender(s.agent), pause: noPause, now, log: () => {} });

    const mark = s.world.sent.length;
    await expect(adapter.readPosition(s.agent.id)).rejects.toThrow();
    await expect(adapter.planExit(s.agent.id, 10_000, 100)).rejects.toThrow();
    const min = [{ token: s.usdc, amount: 1n }, { token: HBAR, amount: 1n }];
    for (const action of [
      { kind: 'exit', venueId: adapter.ref.id, fractionBps: 10_000, min },
      { kind: 'collect', venueId: adapter.ref.id },
      await adapter.planEnter({ give: [{ token: s.usdc, amount: 1_000_000n }, { token: HBAR, amount: 45_000_000n }], rangePct: 10, slippageBps: 100 }),
    ] as Action[]) {
      // Not a refusal: a refusal would say there is no position, or that nothing moved because none is open.
      const err = await adapter.execute(action, 2).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(VenueRefused);
    }
    expect(s.world.sent).toHaveLength(mark);
    expect(s.world.positionCount()).toBe(1);
    // A read that failed is not remembered: each of the five reads above asked again.
    const asked = chain.gets.filter(isHistory).length;
    expect(asked).toBe(5);

    broken = false;
    expect((await adapter.readPosition(s.agent.id)).range!.tokenSerial).toBe(own);
    expect((await adapter.readPosition(s.agent.id)).range!.tokenSerial).toBe(own);
    expect(chain.gets.filter(isHistory)).toHaveLength(asked + 1);
  });
});

describe('a position NFT list that is not whole', () => {
  it.each<[string, (path: string) => unknown]>([
    ['an answer without a list', () => ({ links: { next: null } })],
    ['a list still pointing to another page at the page limit', (path) => ({ nfts: [], links: { next: `${path.split('&page=')[0]}&page=${Number(path.split('&page=')[1] ?? 1) + 1}` } })],
  ])('fails every read and moves nothing when the list is %s, rather than reading no position', async (_what, answer) => {
    const s = await setup();
    await s.adapter.execute(await s.enterPlan(), 1);
    const chain = mirrorWith(s.world, (path) => (/\/accounts\/[^/]+\/nfts/.test(path) ? answer(path) : undefined));
    const now = (): number => s.world.nowSeconds * 1000;
    const adapter = await SaucerV2Adapter.open({ chain, poolId: s.poolId, sender: s.world.sender(s.agent), pause: noPause, now });

    const mark = s.world.sent.length;
    await expect(adapter.readPosition(s.agent.id)).rejects.toThrow(/without a list|more than 20 pages/);
    const min = [{ token: s.usdc, amount: 1n }, { token: HBAR, amount: 1n }];
    for (const action of [
      { kind: 'exit', venueId: adapter.ref.id, fractionBps: 10_000, min },
      { kind: 'collect', venueId: adapter.ref.id },
      // With the list read as empty, this would mint a second position beside the first.
      await adapter.planEnter({ give: [{ token: s.usdc, amount: 1_000_000n }, { token: HBAR, amount: 45_000_000n }], rangePct: 10, slippageBps: 100 }),
    ] as Action[]) {
      const err = await adapter.execute(action, 2).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(VenueRefused);
    }
    expect(s.world.sent).toHaveLength(mark);
    expect(s.world.positionCount()).toBe(1);
  });
});

describe('guards on every action', () => {
  it('refuses an action meant for another venue', async () => {
    const { world, adapter } = await setup();
    await expect(adapter.execute({ kind: 'collect', venueId: 'hedera:saucerswap-v2:OTHER' }, 1)).rejects.toMatchObject({ code: 'wrong-venue' });
    expect(world.sent).toHaveLength(0);
  });

  it('refuses to move money when opened read-only', async () => {
    const s = standardWorld();
    const readOnly = await SaucerV2Adapter.open({ chain: s.world, poolId: s.poolId });
    await expect(readOnly.execute({ kind: 'collect', venueId: readOnly.ref.id }, 1)).rejects.toBeInstanceOf(VenueRefused);
    expect((await readOnly.readVenue()).tvlUsd).toBeGreaterThan(0);
  });

  it('never approves anything to the wrapped-HBAR contract, and never approves the wrapped-HBAR token', async () => {
    const s = await setup();
    await s.adapter.execute(await s.enterPlan(), 1);
    await s.testerAdapter.execute(await s.testerAdapter.planSwap({ token: HBAR, amount: 100_000_000n }, 100), 2);
    await s.testerAdapter.execute(await s.testerAdapter.planSwap({ token: s.usdc, amount: 2_000_000n }, 100), 3);
    await s.adapter.execute({ kind: 'collect', venueId: s.adapter.ref.id }, 4);
    await s.adapter.execute(await s.adapter.planExit(s.agent.id, 10_000, 100), 5);
    const approvals = s.world.sent.filter((r) => r.kind === 'approve');
    expect(approvals.length).toBeGreaterThan(0);
    for (const approval of approvals) {
      expect(approval.spenderId).not.toBe(s.world.cfg.tokens.whbarContract);
      expect([s.world.cfg.saucer.positionManager, s.world.cfg.saucer.swapRouter]).toContain(approval.spenderId);
      expect(approval.tokenId).not.toBe(s.whbar);
    }
    // No call ever goes to the wrapped-HBAR contract itself.
    expect(s.world.sent.every((r) => r.contractId !== s.world.cfg.tokens.whbarContract)).toBe(true);
    expect(s.world.openAllowances()).toEqual([]);
  });
});

// ---------- adding to an open position ----------

type EnterAction = Extract<Action, { kind: 'enter' }>;
const addGive = (s: { usdc: string }) => [{ token: s.usdc, amount: 1_000_000n }, { token: HBAR, amount: 45_000_000n }];

/** A chain whose reads can be broken at will: `get` or `call` returning undefined lets the fake answer. */
function breakableChain(world: FakeWorld) {
  const broken: { get?: (path: string) => unknown; call?: (to: string, data: string) => unknown } = {};
  const chain: ChainReader = {
    network: world.network,
    async get<T>(path: string): Promise<T> {
      const replaced = broken.get?.(path);
      return (replaced === undefined ? await world.get<T>(path) : replaced) as T;
    },
    async call(req) {
      const replaced = broken.call?.(req.to.toLowerCase(), req.data);
      return replaced === undefined ? world.call(req) : (replaced as string);
    },
  };
  return { chain, broken };
}

/**
 * The agent with one open position of its own, on an adapter whose reads can be broken, and an addition to that
 * position planned on the same adapter, so the adapter already holds a verdict on the NFT's history.
 */
async function withOpen(opts: { log?: (line: string) => void } = {}) {
  const s = standardWorld();
  const { chain, broken } = breakableChain(s.world);
  const now = (): number => s.world.nowSeconds * 1000;
  const adapter = await SaucerV2Adapter.open({ chain, poolId: s.poolId, sender: s.world.sender(s.agent), pause: noPause, now, log: opts.log ?? (() => {}) });
  const testerAdapter = await SaucerV2Adapter.open({ chain: s.world, poolId: s.poolId, sender: s.world.sender(s.tester), pause: noPause, now });
  const opened = await adapter.execute(await adapter.planEnter({ give: addGive(s), rangePct: 10, slippageBps: 100 }), 1);
  const serial = opened.position!.tokenSerial;
  const range = { tickLower: opened.position!.tickLower, tickUpper: opened.position!.tickUpper };
  const addPlan = (): Promise<EnterAction> => adapter.planAddition(s.agent.id, { give: addGive(s), slippageBps: 100 });
  return { ...s, adapter, testerAdapter, broken, serial, range, addPlan };
}
type Open = Awaited<ReturnType<typeof withOpen>>;

/** Sends increaseLiquidity + refundETH straight to the manager, as anyone may, outside any adapter. */
async function rawAdd(world: FakeWorld, from: FakeAccount, serial: number, amounts: [bigint, bigint], value: bigint) {
  const increase = positionManagerAbi.encodeFunctionData('increaseLiquidity', [
    { tokenSN: serial, amount0Desired: amounts[0], amount1Desired: amounts[1], amount0Min: 0n, amount1Min: 0n, deadline: BigInt(world.nowSeconds + 180) },
  ]);
  const data = positionManagerAbi.encodeFunctionData('multicall', [[increase, positionManagerAbi.encodeFunctionData('refundETH')]]);
  return world.sender(from).contractCall({ contractId: world.cfg.saucer.positionManager, data, gas: 2_200_000, payableTinybar: value });
}

describe('adding to an open position', () => {
  it('adds to the same position with an exact allowance, pays the venue fee, gets the rest of the value back and opens no NFT', async () => {
    const s = await withOpen();
    const { world, adapter, agent, usdc, whbar, serial, range } = s;
    const before = await adapter.readPosition(agent.id);
    const action = await s.addPlan();
    expect(action).toMatchObject({ kind: 'enter', venueId: adapter.ref.id, range, into: { tokenSerial: serial, liquidity: before.range!.liquidity } });
    const count = world.positionCount();
    const hbarBefore = world.hbarOf(agent.evm);
    const usdcBefore = world.tokenOf(usdc, agent.evm);
    const mark = world.sent.length;
    const receipt = await adapter.execute(action, 2);
    const sent = world.sent.slice(mark);

    // One allowance, of exactly what the addition took, to the position manager; none is left.
    const usdcIn = receipt.contractSays!.find((t) => t.token === usdc)!.amount;
    const hbarIn = receipt.contractSays!.find((t) => t.token === HBAR)!.amount;
    expect(sent.filter((r) => r.kind === 'approve')).toEqual([expect.objectContaining({ tokenId: usdc, spenderId: world.cfg.saucer.positionManager, amount: usdcIn })]);
    expect(world.openAllowances()).toEqual([]);

    // One multicall, increaseLiquidity + refundETH, into the same serial, worth the venue's fee and the HBAR side.
    const calls = managerCalls(world, sent);
    expect(calls.map((c) => c.name)).toEqual(['increaseLiquidity', 'refundETH']);
    const params = calls[0]!.args[0];
    expect(Number(params.tokenSN)).toBe(serial);
    expect(params.amount0Min).toBe(action.min[0]!.amount);
    expect(params.amount1Min).toBe(action.min[1]!.amount);
    expect(params.amount0Min > 0n && params.amount1Min > 0n).toBe(true);
    const value = sent.find((r) => r.kind === 'call')!.value!;
    expect(value).toBe((await adapter.mintFeeTinybar()) + 45_000_000n);

    // The same position, larger; no NFT was made.
    expect(world.positionCount()).toBe(count);
    expect(world.positionsOf(agent.evm)).toHaveLength(1);
    const after = await adapter.readPosition(agent.id);
    expect(after.range).toMatchObject({ tokenSerial: serial, ...range, inRange: true });
    expect(after.range!.liquidity > before.range!.liquidity).toBe(true);

    // The receipt: an enter, the same serial and ticks with the total liquidity after, the venue's fee as for a
    // mint, what left net of the refund, and nothing received.
    expect(receipt).toMatchObject({ callSeq: 2, action: 'enter', venueId: adapter.ref.id });
    expect(receipt.position).toEqual({ tokenSerial: serial, ...range, liquidity: after.range!.liquidity });
    expect(receipt.venueFee).toEqual({ token: HBAR, amount: 100_000_000n });
    expect(receipt.spent).toEqual(expect.arrayContaining([{ token: usdc, amount: usdcIn }, { token: HBAR, amount: 100_000_000n + hbarIn }]));
    expect(receipt.spent).toHaveLength(2);
    expect(receipt.received).toEqual([]);
    expect(receipt.networkFee).toEqual({ token: HBAR, amount: 1_000_000n }); // the allowance and the call
    expect(receipt.txId).toBe(receipt.steps[1]!.txId);
    expect(receipt.steps[1]!.what).toContain(`add to position ${serial}`);
    expect(world.hbarOf(agent.evm)).toBe(hbarBefore - 100_000_000n - hbarIn - 1_000_000n);
    expect(world.tokenOf(usdc, agent.evm)).toBe(usdcBefore - usdcIn);

    // Nothing is stranded in the manager, and the agent never holds wrapped HBAR.
    expect(world.hbarOf(world.manager)).toBe(0n);
    expect(world.tokenOf(whbar, world.manager)).toBe(0n);
    expect(world.tokenOf(whbar, agent.evm)).toBe(0n);
  });

  it('dry-runs the addition before sending it, and takes no dry run that stops early as passing', async () => {
    const s = await withOpen();
    const action = await s.addPlan();
    // A dry run that stops where a mint's does, at the NFT step, has not shown that the addition goes through.
    s.broken.call = (to, data) => {
      if (to !== s.world.manager || !data.startsWith(positionManagerAbi.getFunction('multicall')!.selector)) return undefined;
      throw new CallReverted('CONTRACT_REVERT_EXECUTED; INVALID_NFT_ID', '');
    };
    const mark = s.world.sent.length;
    await expect(s.adapter.execute(action, 2)).rejects.toMatchObject({ name: 'VenueRefused', code: 'simulation-failed' });
    expect(s.world.sent.slice(mark).filter((r) => r.kind === 'call')).toEqual([]);
    expect(s.world.sent.slice(mark).map((r) => [r.kind, r.amount])).toEqual([['approve', 1_000_000n], ['approve', 0n]]);
    expect(s.world.openAllowances()).toEqual([]);
    expect(s.world.positionsOf(s.agent.evm)[0]!.liquidity).toBe(action.into!.liquidity);

    s.broken.call = undefined;
    await s.adapter.execute(action, 2);
    expect(s.world.dryRuns.some((d) => d.to.toLowerCase() === s.world.manager && managerCallsOf(d.data).includes('increaseLiquidity'))).toBe(true);
  });

  it('keeps the fees the position earned, exactly, and pays them out in full on a later collect; its value counts the old liquidity once', async () => {
    const s = await withOpen();
    const { world, adapter, testerAdapter, agent, usdc } = s;
    await testerAdapter.execute(await testerAdapter.planSwap({ token: HBAR, amount: 100_000_000n }, 100), 2);
    await testerAdapter.execute(await testerAdapter.planSwap({ token: usdc, amount: 2_000_000n }, 100), 3);
    const before = await adapter.readPosition(agent.id);
    expect(before.unclaimed.every((u) => u.amount > 0n)).toBe(true);

    const receipt = await adapter.execute(await s.addPlan(), 4);
    const after = await adapter.readPosition(agent.id);
    expect(after.unclaimed).toEqual(before.unclaimed);
    const prices = (await adapter.readVenue()).priceUsd;
    const addedUsd = receipt.contractSays!.reduce((sum, t) => sum + (Number(t.amount) / 10 ** (t.token === usdc ? 6 : 8)) * prices[t.token]!, 0);
    expect(after.valueUsd).toBeCloseTo(before.valueUsd + addedUsd, 4);

    const collected = await adapter.execute({ kind: 'collect', venueId: adapter.ref.id }, 5);
    expect(collected.received).toEqual(expect.arrayContaining(before.unclaimed));
    expect(collected.received).toHaveLength(2);
    expect((await adapter.readPosition(agent.id)).unclaimed.every((u) => u.amount === 0n)).toBe(true);
    expect(world.tokenOf(s.whbar, agent.evm)).toBe(0n);
  });

  it('tells the venue fee from check, sending nothing, and execute then adds as planned', async () => {
    const s = await withOpen();
    const action = await s.addPlan();
    const mark = s.world.sent.length;
    expect(await s.adapter.check(action)).toEqual({ venueFee: { token: HBAR, amount: await s.adapter.mintFeeTinybar() } });
    expect(s.world.sent).toHaveLength(mark);
    expect(s.world.dryRuns.filter((d) => d.to.toLowerCase() === s.world.manager && managerCallsOf(d.data).includes('increaseLiquidity'))).toEqual([]);
    await s.adapter.execute(action, 2);
    expect(s.world.positionsOf(s.agent.evm)).toHaveLength(1);
  });

  it('check reads nothing for any action but an addition', async () => {
    const s = await withOpen();
    const mint = await s.adapter.planEnter({ give: addGive(s), rangePct: 10, slippageBps: 100 });
    const reads: string[] = [];
    s.broken.get = (path) => void reads.push(path);
    s.broken.call = (to) => void reads.push(to);
    for (const action of [
      mint,
      { kind: 'exit', venueId: s.adapter.ref.id, fractionBps: 10_000, min: [] },
      { kind: 'collect', venueId: s.adapter.ref.id },
      { kind: 'swap', venueId: s.adapter.ref.id, give: { token: HBAR, amount: 1n }, min: { token: s.usdc, amount: 1n } },
    ] as Action[]) {
      expect(await s.adapter.check(action)).toEqual({});
    }
    expect(reads).toEqual([]);
  });

  it('still refuses a plain mint while the position is open', async () => {
    const s = await withOpen();
    const mark = s.world.sent.length;
    const plan = await s.addPlan();
    const { into: _into, ...mint } = plan;
    await expect(s.adapter.execute(mint, 2)).rejects.toMatchObject({ code: 'position-open' });
    expect(s.world.sent).toHaveLength(mark);
    expect(s.world.positionCount()).toBe(1);
  });

  // Each case changes the world, then returns the addition to send. Both check and execute must refuse it with
  // the code given, and neither may send anything: no allowance, no call, no NFT.
  const refusals: [string, (s: Open) => Promise<EnterAction>, VenueRefused['code']][] = [
    [
      'a serial another account holds',
      async (s) => {
        const theirs = await mintTo(s.world, s.tester, s.tester, belowUsdcHbar(s), 100_000_000n);
        return { ...(await s.addPlan()), into: { tokenSerial: theirs, liquidity: await liquidityOf(s.world, theirs) }, range: { tickLower: 36_000, tickUpper: 37_200 } };
      },
      'position-changed',
    ],
    [
      'its own closed position, with none open',
      async (s) => {
        const plan = await s.addPlan();
        await s.adapter.execute(await s.adapter.planExit(s.agent.id, 10_000, 100), 2);
        return plan;
      },
      'no-position',
    ],
    [
      'its own closed position, beside a new open one',
      async (s) => {
        const plan = await s.addPlan();
        await s.adapter.execute(await s.adapter.planExit(s.agent.id, 10_000, 100), 2);
        await s.adapter.execute(await s.adapter.planEnter({ give: addGive(s), rangePct: 10, slippageBps: 100 }), 3);
        return plan;
      },
      'position-changed',
    ],
    [
      'an NFT another account sent in that holds more than its own',
      async (s) => {
        const gift = await mintTo(s.world, s.tester, s.agent, belowUsdcHbar(s), 500_000_000n);
        expect(await liquidityOf(s.world, gift)).toBeGreaterThan(await liquidityOf(s.world, s.serial));
        return { ...(await s.addPlan()), into: { tokenSerial: gift, liquidity: await liquidityOf(s.world, gift) }, range: { tickLower: 36_000, tickUpper: 37_200 } };
      },
      'position-changed',
    ],
    [
      'an NFT another account sent in, with none open of its own',
      async (s) => {
        const plan = await s.addPlan();
        await s.adapter.execute(await s.adapter.planExit(s.agent.id, 10_000, 100), 2);
        const gift = await mintTo(s.world, s.tester, s.agent, belowUsdcHbar(s), 500_000_000n);
        return { ...plan, into: { tokenSerial: gift, liquidity: await liquidityOf(s.world, gift) }, range: { tickLower: 36_000, tickUpper: 37_200 } };
      },
      'no-position',
    ],
    [
      'its own NFT, sent away and sent back by another account',
      async (s) => {
        const plan = await s.addPlan(); // the adapter has read the NFT's history and keeps its verdict
        s.world.transferPosition(s.serial, s.tester, s.agent);
        s.world.transferPosition(s.serial, s.agent, s.tester);
        // A plain read still goes by the kept verdict; money going in reads the history again.
        expect((await s.adapter.readPosition(s.agent.id)).range!.tokenSerial).toBe(s.serial);
        return plan;
      },
      'no-position',
    ],
    [
      'two positions of its own open',
      async (s) => {
        const plan = await s.addPlan();
        await mintTo(s.world, s.agent, s.agent, belowUsdcHbar(s), 100_000_000n);
        return plan;
      },
      'position-changed',
    ],
    [
      'a liquidity the position no longer holds',
      async (s) => {
        const plan = await s.addPlan();
        await s.adapter.execute(await s.adapter.planExit(s.agent.id, 1_000, 100), 2);
        return plan;
      },
      'position-changed',
    ],
    ['a range other than the position\'s', async (s) => {
      const plan = await s.addPlan();
      return { ...plan, range: { tickLower: plan.range!.tickLower + 60, tickUpper: plan.range!.tickUpper + 60 } };
    }, 'position-changed'],
    ['no range', async (s) => ({ ...(await s.addPlan()), range: undefined }), 'bad-range'],
    ['a position it does not name', async (s) => ({ ...(await s.addPlan()), into: null as unknown as EnterAction['into'] }), 'bad-amounts'],
    ['the price just below the range', async (s) => withTick(s, s.range.tickLower - 1), 'position-out-of-range'],
    ['the price just above the range', async (s) => withTick(s, s.range.tickUpper + 1), 'position-out-of-range'],
    ['the price on the lower edge', async (s) => withTick(s, s.range.tickLower), 'position-out-of-range'],
    ['the price on the upper edge', async (s) => withTick(s, s.range.tickUpper), 'position-out-of-range'],
    ['the price within the allowed move of the lower edge', async (s) => withTick(s, s.range.tickLower + 30), 'position-out-of-range'],
    ['the price within the allowed move of the upper edge', async (s) => withTick(s, s.range.tickUpper - 30), 'position-out-of-range'],
    ['a zero minimum', async (s) => {
      const plan = await s.addPlan();
      return { ...plan, min: [plan.min[0]!, { token: HBAR, amount: 0n }] };
    }, 'missing-minimum'],
    ['a minimum above what the addition takes', async (s) => {
      const plan = await s.addPlan();
      return { ...plan, min: [{ ...plan.min[0]!, amount: 2_000_000n }, plan.min[1]!] };
    }, 'missing-minimum'],
    ['a price moved past the minimums, still well inside the range', async (s) => withTick(s, 37_524 + 300), 'missing-minimum'],
    ['a venue fee above its ceiling', async (s) => {
      const plan = await s.addPlan();
      s.world.mintFeeTinycents = 200_000_000_000n;
      return plan;
    }, 'venue-fee-too-high'],
    ['an NFT list that is not whole', async (s) => {
      const plan = await s.addPlan();
      s.broken.get = (path) => (/\/accounts\/[^/]+\/nfts/.test(path) ? { links: { next: null } } : undefined);
      return plan;
    }, 'read-failed'],
    ['an NFT list that cannot be read', async (s) => {
      const plan = await s.addPlan();
      s.broken.get = (path) => {
        if (/\/accounts\/[^/]+\/nfts/.test(path)) throw new Error('mirror node answered 503');
        return undefined;
      };
      return plan;
    }, 'read-failed'],
    ['a history of its NFT that cannot be read, although a verdict on it is kept', async (s) => {
      const plan = await s.addPlan();
      s.broken.get = (path) => {
        if (isHistory(path)) throw new Error('mirror node answered 503');
        return undefined;
      };
      return plan;
    }, 'read-failed'],
    ['an empty history of its NFT, although a verdict on it is kept', async (s) => {
      const plan = await s.addPlan();
      s.broken.get = (path) => (isHistory(path) ? { transactions: [], links: { next: null } } : undefined);
      return plan;
    }, 'read-failed'],
    ['a pool price that cannot be read', async (s) => {
      const plan = await s.addPlan();
      s.broken.call = (to) => {
        if (to === s.adapter.pool.address.toLowerCase()) throw new Error('mirror node unreachable');
        return undefined;
      };
      return plan;
    }, 'read-failed'],
    ['a venue fee that cannot be read', async (s) => {
      const plan = await s.addPlan();
      s.broken.get = (path) => (path.includes('/network/exchangerate') ? {} : undefined);
      return plan;
    }, 'read-failed'],
  ];

  it.each(refusals)('refuses %s, in check and in execute, and sends nothing', async (_what, arrange, code) => {
    const s = await withOpen();
    const action = await arrange(s);
    const mark = s.world.sent.length;
    const count = s.world.positionCount();
    const liquidity = s.world.positionsOf(s.agent.evm).map((p) => p.liquidity);
    await expect(s.adapter.check(action)).rejects.toMatchObject({ name: 'VenueRefused', code });
    await expect(s.adapter.execute(action, 9)).rejects.toMatchObject({ name: 'VenueRefused', code });
    expect(s.world.sent.slice(mark)).toEqual([]);
    expect(s.world.openAllowances()).toEqual([]);
    expect(s.world.positionCount()).toBe(count);
    expect(s.world.positionsOf(s.agent.evm).map((p) => p.liquidity)).toEqual(liquidity);
  });

  it('plans an addition only into its one open position, in range with room to spare', async () => {
    const fresh = await setup();
    await expect(fresh.adapter.planAddition(fresh.agent.id, { give: addGive(fresh) })).rejects.toMatchObject({ code: 'no-position' });
    const s = await withOpen();
    s.world.setTick(s.poolId, s.range.tickUpper - 30);
    await expect(s.addPlan()).rejects.toMatchObject({ code: 'position-out-of-range' });
    s.world.setTick(s.poolId, 37_524);
    await mintTo(s.world, s.agent, s.agent, belowUsdcHbar(s), 100_000_000n);
    await expect(s.addPlan()).rejects.toMatchObject({ code: 'position-changed' });
  });
});

describe('the fake position manager on an addition, as the live checks find the real one', () => {
  // These are the calls the adapter refuses; the manager takes them, so the refusals above are the adapter's own.
  it('takes an addition from an account that does not hold the NFT', async () => {
    const s = await withOpen();
    const before = await liquidityOf(s.world, s.serial);
    await s.world.sender(s.tester).approveToken({ tokenId: s.usdc, spenderId: s.world.cfg.saucer.positionManager, amount: 1_000_000n });
    await rawAdd(s.world, s.tester, s.serial, [1_000_000n, 45_000_000n], 200_000_000n);
    expect(await liquidityOf(s.world, s.serial)).toBeGreaterThan(before);
    expect(s.world.positionsOf(s.agent.evm)).toHaveLength(1); // the liquidity belongs to whoever holds the NFT
  });

  it('takes an addition to a closed position', async () => {
    const s = await withOpen();
    await s.adapter.execute(await s.adapter.planExit(s.agent.id, 10_000, 100), 2);
    expect(await liquidityOf(s.world, s.serial)).toBe(0n);
    await s.world.sender(s.agent).approveToken({ tokenId: s.usdc, spenderId: s.world.cfg.saucer.positionManager, amount: 1_000_000n });
    await rawAdd(s.world, s.agent, s.serial, [1_000_000n, 45_000_000n], 200_000_000n);
    expect(await liquidityOf(s.world, s.serial)).toBeGreaterThan(0n);
  });

  it('takes an addition to a position out of its range', async () => {
    const s = await withOpen();
    const theirs = await mintTo(s.world, s.tester, s.tester, belowUsdcHbar(s), 100_000_000n);
    const before = await liquidityOf(s.world, theirs);
    await rawAdd(s.world, s.agent, theirs, [0n, 50_000_000n], 200_000_000n);
    expect(await liquidityOf(s.world, theirs)).toBeGreaterThan(before);
  });

  const dryRun = (s: Open, serial: number, opts: { value: bigint; amount1?: bigint; amount1Min?: bigint; deadline?: bigint }) => {
    const increase = positionManagerAbi.encodeFunctionData('increaseLiquidity', [
      {
        tokenSN: serial,
        amount0Desired: 0n,
        amount1Desired: opts.amount1 ?? 50_000_000n,
        amount0Min: 0n,
        amount1Min: opts.amount1Min ?? 0n,
        deadline: opts.deadline ?? BigInt(s.world.nowSeconds + 180),
      },
    ]);
    const data = positionManagerAbi.encodeFunctionData('multicall', [[increase, positionManagerAbi.encodeFunctionData('refundETH')]]);
    return s.world.call({ to: s.world.manager, data, from: s.agent.evm, valueTinybar: opts.value });
  };

  it('dry-runs an addition to the end, from an account that does not hold the NFT, to a position out of its range', async () => {
    const s = await withOpen();
    const theirs = await mintTo(s.world, s.tester, s.tester, belowUsdcHbar(s), 100_000_000n);
    const results = positionManagerAbi.decodeFunctionResult('multicall', await dryRun(s, theirs, { value: 200_000_000n }))[0] as string[];
    const added = positionManagerAbi.decodeFunctionResult('increaseLiquidity', results[0]!);
    expect(BigInt(added.liquidity) > 0n && BigInt(added.amount0) === 0n && BigInt(added.amount1) > 0n).toBe(true);
  });

  it.each<[string, (s: Open, serial: number) => Promise<string>, string]>([
    ['refuses an addition sent with no value', (s, serial) => dryRun(s, serial, { value: 0n }), 'MF'],
    // The manager then pulls wrapped HBAR from the caller, who holds none.
    ['refuses a value that covers the fee but not the HBAR side', (s, serial) => dryRun(s, serial, { value: 100_000_000n }), 'INSUFFICIENT_TOKEN_BALANCE'],
    ['refuses a past deadline', (s, serial) => dryRun(s, serial, { value: 200_000_000n, deadline: BigInt(s.world.nowSeconds - 1) }), 'Transaction too old'],
    ['refuses minimums above what the addition takes', (s, serial) => dryRun(s, serial, { value: 200_000_000n, amount1Min: 100_000_000n }), 'Price slippage check'],
  ])('%s', async (_what, run, reason) => {
    const s = await withOpen();
    const theirs = await mintTo(s.world, s.tester, s.tester, belowUsdcHbar(s), 100_000_000n);
    await expect(run(s, theirs)).rejects.toMatchObject({ name: 'CallReverted', reason });
  });

  it('refuses a serial that does not exist, with no reason', async () => {
    const s = await withOpen();
    await expect(dryRun(s, 999_999, { value: 200_000_000n })).rejects.toMatchObject({ name: 'CallReverted', reason: '', data: '' });
  });
});

async function withTick(s: Open, tick: number): Promise<EnterAction> {
  const plan = await s.addPlan();
  s.world.setTick(s.poolId, tick);
  return plan;
}

/** The names of the inner calls of a multicall to the position manager. */
function managerCallsOf(data: string): string[] {
  const top = positionManagerAbi.parseTransaction({ data });
  if (top?.name !== 'multicall') return [];
  return (top.args[0] as string[]).map((d) => positionManagerAbi.parseTransaction({ data: d })?.name ?? '?');
}
