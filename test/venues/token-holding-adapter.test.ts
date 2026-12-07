import { describe, expect, it } from 'vitest';
import { swapRouterAbi } from '../../src/venues/abis.js';
import { HBAR, TokenHoldingAdapter } from '../../src/venues/index.js';
import { standardWorld } from './fakes.js';

const noPause = async (): Promise<void> => {};

async function setup() {
  const s = standardWorld();
  const holding = await TokenHoldingAdapter.open({
    chain: s.world,
    tokenId: s.other,
    poolId: s.otherPoolId,
    sender: s.world.sender(s.agent),
    pause: noPause,
    now: () => s.world.nowSeconds * 1000,
  });
  return { ...s, holding };
}
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

describe('a token held in the wallet', () => {
  it('describes itself as a token holding and prices the token through HBAR', async () => {
    const { holding, other, otherPoolId } = await setup();
    expect(holding.ref).toMatchObject({ id: 'hedera:token:OTHER', kind: 'token-holding', network: 'testnet', contract: other, tokens: [other], exposure: 'moving' });
    // The pool it is bought and sold through goes with it, so the watchers follow that pool too.
    expect(holding.ref.tradingPool?.contract).toBe(otherPoolId);
    expect(holding.ref.tradingPool?.tokens).toHaveLength(2);
    expect(holding.ref.tradingPool?.tokens).toContain(other);
    const state = await holding.readVenue();
    // HBAR is about 2.346 USDC on the reference pool, and one HBAR buys about 48.4 OTHER.
    const hbarUsd = 100 / 1.0001 ** 37524;
    expect(state.priceUsd[HBAR]).toBeCloseTo(hbarUsd, 4);
    expect(state.priceUsd[other]).toBeCloseTo(hbarUsd / (1.0001 ** -7262 * 100), 5);
    expect(state.tvlUsd).toBeGreaterThan(0);
    expect('pool' in state).toBe(false); // a holding has no range; only liquidity venues carry pool fields
  });

  it('buys with HBAR, shows the balance as the position, and sells it all back', async () => {
    const { world, holding, agent, other, whbar } = await setup();
    expect((await holding.readPosition(agent.id)).open).toBe(false);

    const buy = await holding.planEnter(30_000_000n, 100);
    expect(buy.give).toEqual([{ token: HBAR, amount: 30_000_000n }]);
    expect(buy.min[0]!.token).toBe(other);
    const bought = await holding.execute(buy, 1);
    expect(bought.spent).toEqual([{ token: HBAR, amount: 30_000_000n }]);
    expect(bought.received[0]!.token).toBe(other);
    expect(bought.received[0]!.amount >= buy.min[0]!.amount).toBe(true);
    expect(world.sent.filter((r) => r.kind === 'approve')).toHaveLength(0);

    const position = await holding.readPosition(agent.id);
    expect(position.open).toBe(true);
    expect(position.holdings).toEqual([{ token: other, amount: world.tokenOf(other, agent.evm) }]);
    expect(position.unclaimed).toEqual([]);
    expect(position.range).toBeUndefined();
    expect(position.valueUsd).toBeCloseTo(0.3 * (100 / 1.0001 ** 37524) * 0.997, 2);

    const mark = world.sent.length;
    const sell = await holding.planExit(agent.id, 10_000, 100);
    expect(sell.min[0]!.token).toBe(HBAR);
    const sold = await holding.execute(sell, 2);
    const approvals = world.sent.slice(mark).filter((r) => r.kind === 'approve');
    expect(approvals).toEqual([expect.objectContaining({ tokenId: other, spenderId: world.cfg.saucer.swapRouter, amount: position.holdings[0]!.amount })]);
    const calls = (swapRouterAbi.decodeFunctionData('multicall', world.sent.at(-1)!.data!)[0] as string[]).map((d) => swapRouterAbi.parseTransaction({ data: d })!);
    expect(calls.map((c) => c.name)).toEqual(['exactInput', 'unwrapWHBAR']);
    expect(same(calls[1]!.args[1], agent.evm)).toBe(true);
    expect(sold.spent).toEqual([{ token: other, amount: position.holdings[0]!.amount }]);
    expect(sold.received[0]!.token).toBe(HBAR);
    expect((await holding.readPosition(agent.id)).open).toBe(false);
    expect(world.openAllowances()).toEqual([]);
    expect(world.tokenOf(whbar, agent.evm)).toBe(0n);
  });

  it('sells exactly the fraction asked', async () => {
    const { world, holding, agent, other } = await setup();
    await holding.execute(await holding.planEnter(30_000_000n, 100), 1);
    const before = world.tokenOf(other, agent.evm);
    await holding.execute(await holding.planExit(agent.id, 2_500, 100), 2);
    expect(world.tokenOf(other, agent.evm)).toBe(before - before / 4n);
  });

  it('buys with USDC when the pool pairs the token with USDC', async () => {
    const s = standardWorld();
    const dai = '0.0.5529';
    s.world.addToken(dai, 'DAI', 8);
    s.world.addPool(
      { id: '0.0.2661063', address: '0x2222222222222222222222222222222222222222', token0: s.usdc, token1: dai, fee: 500, spacing: 10, tick: 46031, liquidity: 10n ** 16n },
      [5_000_000_000_000n, 500_000_000_000_000n],
    );
    const holding = await TokenHoldingAdapter.open({ chain: s.world, tokenId: dai, poolId: '0.0.2661063', sender: s.world.sender(s.agent), pause: noPause, now: () => s.world.nowSeconds * 1000 });
    expect(holding.money.id).toBe(s.usdc);
    const buy = await holding.planEnter(300_000n, 100);
    const receipt = await holding.execute(buy, 1);
    expect(s.world.sent[0]).toMatchObject({ kind: 'approve', tokenId: s.usdc, spenderId: s.world.cfg.saucer.swapRouter, amount: 300_000n });
    expect(receipt.spent).toEqual([{ token: s.usdc, amount: 300_000n }]);
    expect(receipt.received[0]!.token).toBe(dai);
    const position = await holding.readPosition(s.agent.id);
    expect(position.valueUsd).toBeCloseTo(0.3, 2); // a dollar-like test token, bought with 0.30 USDC
    expect(s.world.openAllowances()).toEqual([]);
  });

  it.each([
    ['collect', { kind: 'collect' as const }, 'not-supported'],
    ['an enter that gives the wrong token', { kind: 'enter' as const, give: [{ token: '0.0.1183558', amount: 5n }], min: [{ token: '0.0.1183558', amount: 1n }] }, 'bad-amounts'],
    ['an enter with no minimum', { kind: 'enter' as const, give: [{ token: HBAR, amount: 5n }], min: [] }, 'missing-minimum'],
    ['an enter with a zero minimum', { kind: 'enter' as const, give: [{ token: HBAR, amount: 5n }], min: [{ token: '0.0.1183558', amount: 0n }] }, 'missing-minimum'],
    ['an exit with a minimum in the wrong token', { kind: 'exit' as const, fractionBps: 10_000, min: [{ token: '0.0.1183558', amount: 1n }] }, 'missing-minimum'],
    ['an exit when nothing is held', { kind: 'exit' as const, fractionBps: 10_000, min: [{ token: HBAR, amount: 1n }] }, 'bad-amounts'],
  ])('refuses %s', async (_what, parts, code) => {
    const { world, holding } = await setup();
    await expect(holding.execute({ venueId: holding.ref.id, ...parts }, 1)).rejects.toMatchObject({ name: 'VenueRefused', code });
    expect(world.sent).toHaveLength(0);
  });

  it('refuses an enter that names a position to add to, and still buys on a plain enter', async () => {
    const { world, holding, agent, other } = await setup();
    const buy = await holding.planEnter(1_000_000n, 100);
    const into = { ...buy, into: { tokenSerial: 1, liquidity: 1_000n } };
    await expect(holding.execute(into, 1)).rejects.toMatchObject({ name: 'VenueRefused', code: 'not-supported' });
    expect(world.sent).toHaveLength(0);
    await holding.execute(buy, 2);
    expect(world.tokenOf(other, agent.evm) > 0n).toBe(true);
  });

  it('refuses an action meant for another venue, and any action when opened read-only', async () => {
    const { world, holding, other, otherPoolId } = await setup();
    await expect(holding.execute({ kind: 'collect', venueId: 'hedera:token:ELSE' }, 1)).rejects.toMatchObject({ code: 'wrong-venue' });
    const readOnly = await TokenHoldingAdapter.open({ chain: world, tokenId: other, poolId: otherPoolId });
    await expect(readOnly.execute(await holding.planEnter(1_000_000n), 1)).rejects.toMatchObject({ code: 'no-signer' });
  });

  it('will not be opened on HBAR or USDC, or on a pool that does not hold the token', async () => {
    const { world, usdc, whbar, poolId, otherPoolId } = await setup();
    await expect(TokenHoldingAdapter.open({ chain: world, tokenId: whbar, poolId: otherPoolId })).rejects.toThrow(/money here/);
    await expect(TokenHoldingAdapter.open({ chain: world, tokenId: usdc, poolId })).rejects.toThrow(/money here/);
    await expect(TokenHoldingAdapter.open({ chain: world, tokenId: '0.0.777', poolId })).rejects.toThrow(/does not hold/);
  });
});
