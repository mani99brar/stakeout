// Liquidity in a pool of two dollar tokens, neither of them HBAR, like USDC/USDT0 on mainnet. The second
// token is one the network config does not name, so the leash check the agent builds can value it only with
// the decimals the pool's own read found. A RE-ENTER swaps part of the USDC into it, then enters, and every
// cap is applied to the dollar value that check works out.
import { writeFileSync } from 'node:fs';
import { id as keccak } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { usdOf } from '../../src/leash/value.js';
import type { Action, ActionGuard, GuardContext, Leash, Verdict } from '../../src/types.js';
import { contractKeyOf, tokenRecord, when } from '../watch/fake.js';
import { makeHarness, type Harness, type ModelAnswer } from './harness.js';

// The test network lists one dollar token. Here the pool's second token is listed as one too, as USDT0 is on
// mainnet, so the pool is a steady placement with the narrow range, like the real one.
vi.mock('../../src/watch/registry.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/watch/registry.js')>();
  const listed = (network: string, id: string): boolean => network === 'testnet' && id === '0.0.7300001';
  return {
    ...real,
    knownToken: (network: 'mainnet' | 'testnet', id: string) => (listed(network, id) ? { symbol: 'USDT0', dollar: true as const } : real.knownToken(network, id)),
    isDollarToken: (network: 'mainnet' | 'testnet', id: string) => listed(network, id) || real.isDollarToken(network, id),
  };
});

const STABLE = '0.0.7300001'; // six decimals, about one dollar
const STABLE_POOL = '0.0.7300002';
const VENUE = `hedera:saucerswap-v2:${STABLE_POOL}`;
const POOL_PAGE = `https://hashscan.io/testnet/contract/${STABLE_POOL}`;
const TICK = 2; // one raw unit of each token for the other, near enough

/** The harness, a USDC/STABLE pool at 0.05% beside its own, and a leash that lists only that pool. */
async function stableHarness(usdc: bigint, leash: Partial<Leash> = {}): Promise<Harness> {
  const h = makeHarness({ usdc });
  h.world.addToken(STABLE, 'USDT0', 6);
  h.world.addPool(
    { id: STABLE_POOL, address: '0x3333333333333333333333333333333333333333', token0: h.usdc, token1: STABLE, fee: 500, spacing: 10, tick: TICK, liquidity: 50_000_000_000_000n },
    [70_000_000_000n, 70_000_000_000n],
  );
  const pool = h.world.poolOf(STABLE_POOL);
  const usdcRow = { id: h.usdc, name: 'USDC', symbol: 'USDC', decimals: 6, priceUsd: 1 };
  h.extraRoutes.push(
    when([`/api/v1/tokens/${STABLE}`], tokenRecord(STABLE, 'USDT0', { decimals: '6' })),
    when([`/api/v1/contracts/${STABLE_POOL}/state`], { state: [], links: { next: null } }),
    when([`/api/v1/contracts/${STABLE_POOL}`], {
      contract_id: STABLE_POOL,
      evm_address: pool.address,
      deleted: false,
      admin_key: contractKeyOf(STABLE_POOL),
      created_timestamp: '1774000000.000000000',
      runtime_bytecode: '0x608063' + keccak('swap(address,bool,int256,uint160,bytes)').slice(2, 10),
    }),
    // The exchange's pool list, with this pool beside the harness's own.
    (url) =>
      url.hostname.endsWith('api.saucerswap.finance') && url.pathname === '/v2/pools/'
        ? [
            { id: 1, contractId: h.poolId, tokenA: usdcRow, tokenB: { id: h.whbar, name: 'WHBAR', symbol: 'HBAR', decimals: 8, priceUsd: 0.05 }, amountA: '30000000000', amountB: '800000000000', fee: 3000, sqrtRatioX96: String(h.world.poolOf(h.poolId).sqrtPriceX96), tickCurrent: 37524, liquidity: '120000000000' },
            { id: 2, contractId: STABLE_POOL, tokenA: usdcRow, tokenB: { id: STABLE, name: 'USDT0', symbol: 'USDT0', decimals: 6, priceUsd: 1 }, amountA: '70000000000', amountB: '70000000000', fee: 500, sqrtRatioX96: String(pool.sqrtPriceX96), tickCurrent: TICK, liquidity: '50000000000000' },
          ]
        : undefined,
  );
  await h.signLeash({ allowedVenues: [VENUE], ...leash });
  // A labelled drill that grades the pool B.
  writeFileSync(
    h.parts.drillFile!,
    JSON.stringify({
      drill: true,
      note: 'a test rehearsal',
      profiles: [{ venueId: VENUE, grade: 'B', scores: { security: 85, price: 70, profit: 70, sentiment: 80 }, summary: 'the pool is graded B for this rehearsal' }],
      signals: [],
    }),
  );
  return h;
}

const ENTER_STABLE: ModelAnswer = {
  venueId: VENUE,
  word: 'RE-ENTER',
  kind: 'allocation',
  reason: 'The pool is graded B with nothing unusual on record, and the leash leaves room there.',
  evidence: [POOL_PAGE],
};

interface Checked {
  action: Action;
  verdict: Verdict;
  usd: number; // what the action gives, valued the way the leash check values it
}

/** Watches the leash check the agent built: every action put to it, its verdict and its dollar value. */
function watchGuard(h: Harness): Checked[] {
  const seen: Checked[] = [];
  const holder = h.agent as unknown as { guard: ActionGuard };
  const real = holder.guard;
  holder.guard = (action: Action, ctx: GuardContext): Verdict => {
    const verdict = real(action, ctx);
    const state = ctx.venues.filter((v) => v.venueId === action.venueId).at(-1)!;
    const giving = action.kind === 'enter' ? action.give : action.kind === 'swap' ? [action.give] : [];
    const usd = giving.reduce((sum, amount) => {
      const v = usdOf(amount, state, ctx.leash.network);
      return sum + (v.ok ? v.usd : Number.NaN);
    }, 0);
    seen.push({ action, verdict, usd });
    return verdict;
  };
  return seen;
}

const usdcOf = (h: Harness): bigint => h.world.tokenOf(h.usdc, h.account.evm);
const stableOf = (h: Harness): bigint => h.world.tokenOf(STABLE, h.account.evm);

describe('liquidity in a pool of two dollar tokens, neither of them HBAR', () => {
  it("goes in on the model's RE-ENTER: the swap, then the enter, both valued by the leash check and under the grade's cap", async () => {
    // $40 idle; a grade B venue may hold $20, so the entry is $20.
    const h = await stableHarness(40_000_000n, { maxUsdByGrade: { A: 500, B: 20, C: 20, D: 0 } });
    // An account that must associate a token before it can receive it.
    h.account.unlimitedAuto = false;
    const checked = watchGuard(h);
    h.model(ENTER_STABLE);
    const report = await h.round();

    // No line says the leash check refused, or that a token's decimals were not known.
    expect(h.lines.filter((l) => /leash check refuse|decimals/.test(l))).toEqual([]);
    expect(report.moved.map((r) => `${r.action} ${r.venueId}`)).toEqual([`swap ${VENUE}`, `enter ${VENUE}`]);
    // A pool of two dollar tokens is a steady placement, entered with the narrow range.
    expect(h.agent.venues.adapter(VENUE)!.ref.exposure).toBe('steady');
    // The account was made able to hold the token the swap bought, then the position NFT the enter made.
    expect(h.world.sent.filter((r) => r.kind === 'associate').map((r) => r.tokenId)).toEqual([STABLE, h.world.cfg.saucer.positionNft]);

    // Every action was put to the check, and every one passed. The enter gives both tokens, and the check put
    // a dollar value on both: about the $20 the grade leaves, never more.
    expect(checked.length).toBeGreaterThan(0);
    expect(checked.every((c) => c.verdict.ok)).toBe(true);
    const swaps = checked.filter((c) => c.action.kind === 'swap');
    const enters = checked.filter((c) => c.action.kind === 'enter');
    expect(swaps.length).toBeGreaterThan(0);
    expect(enters.length).toBeGreaterThan(0);
    for (const c of [...swaps, ...enters]) {
      expect(c.usd).toBeGreaterThan(9);
      expect(c.usd).toBeLessThanOrEqual(20);
    }
    const sent = enters.at(-1)!.action as Extract<Action, { kind: 'enter' }>;
    expect(sent.give.map((g) => g.token).sort()).toEqual([h.usdc, STABLE].sort());
    expect(enters.at(-1)!.usd).toBeGreaterThan(19.9);

    // One position in the pool. What left the account is $20 at most; what the swap bought that the position
    // did not take waits in the account.
    const mine = h.world.positionsOf(h.account.evm).filter((p) => p.pool === STABLE_POOL);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.tickUpper - mine[0]!.tickLower).toBeLessThanOrEqual(220);
    expect(usdcOf(h)).toBeGreaterThanOrEqual(20_000_000n);
    expect(Number(40_000_000n - usdcOf(h) - stableOf(h)) / 1e6).toBeLessThanOrEqual(20);

    // The next round reads the position at what the check let in.
    const after = await h.round();
    const placed = after.positions.find((p) => p.venueId === VENUE)!;
    expect(placed.open).toBe(true);
    expect(placed.valueUsd).toBeGreaterThan(19.5);
    expect(placed.valueUsd).toBeLessThanOrEqual(20);
    // The model was shown the venue states without the decimals.
    expect(h.asked.some((a) => a.includes('decimals'))).toBe(false);
  });

  it("stays under the leash's total when the total is what binds", async () => {
    // The grade would let $300 in; the leash's total lets $15.
    const h = await stableHarness(40_000_000n, { maxTotalUsd: 15 });
    const checked = watchGuard(h);
    h.model(ENTER_STABLE);
    const report = await h.round();
    expect(h.lines.filter((l) => /leash check refuse|decimals/.test(l))).toEqual([]);
    expect(report.moved.map((r) => r.action)).toEqual(['swap', 'enter']);
    expect(checked.every((c) => c.verdict.ok)).toBe(true);
    for (const c of checked.filter((x) => x.action.kind === 'swap' || x.action.kind === 'enter')) expect(c.usd).toBeLessThanOrEqual(15);
    const after = await h.round();
    expect(after.positions.find((p) => p.venueId === VENUE)!.valueUsd).toBeLessThanOrEqual(15);
  });

  it("is cut to the grade's cap when the bought token, at the round's price, would take the pool over it", async () => {
    // The cap leaves $20 and the agent plans $20. Between the plan and the swap the token gets cheaper, so the
    // swap pays out more of it than planned. At the price the round read, the enter planned again from what came
    // back is worth more than $20. It is cut to the $20 the check lets in and sent; what is cut waits in the
    // agent's own account.
    const h = await stableHarness(40_000_000n, { maxUsdByGrade: { A: 500, B: 20, C: 20, D: 0 } });
    const checked = watchGuard(h);
    const sender = h.parts.sender!;
    const send = sender.contractCall.bind(sender);
    let moved = false;
    sender.contractCall = async (req) => {
      if (!moved && req.contractId === h.world.cfg.saucer.swapRouter) {
        moved = true;
        h.world.setTick(STABLE_POOL, TICK + 50);
      }
      return send(req);
    };
    h.model(ENTER_STABLE);
    const report = await h.round();
    expect(moved).toBe(true);
    expect(report.moved.map((r) => r.action)).toEqual(['swap', 'enter']);
    const said = h.lines.join('\n');
    expect(said).toMatch(new RegExp(`the enter under call #\\d+ is cut from \\$20\\.\\d\\d to \\$20\\.00, the most the leash lets ${VENUE} take`));
    expect(said).not.toMatch(/leash check refused|decimals/);
    // Every action put to the check passed. The enter that was sent is worth $20 at most, and nearly that.
    expect(checked.every((c) => c.verdict.ok)).toBe(true);
    const sent = checked.filter((c) => c.action.kind === 'enter').at(-1)!;
    expect(sent.usd).toBeLessThanOrEqual(20);
    expect(sent.usd).toBeGreaterThan(19.9);
    expect(h.world.positionsOf(h.account.evm).filter((p) => p.pool === STABLE_POOL)).toHaveLength(1);
    // What the swap bought beyond that waits in the agent's own account.
    expect(stableOf(h)).toBeGreaterThan(0n);
  });
});

describe('what the model is shown', () => {
  it('carries no decimals: the venue states it reads are as they were', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model({ word: 'STAY', kind: 'security', reason: 'Nothing unusual is on record.', evidence: [] });
    await h.round();
    expect(h.asked.length).toBeGreaterThan(0);
    // The prompt does show the venue states, with their prices.
    expect(h.asked.some((a) => a.includes('priceUsd'))).toBe(true);
    expect(h.asked.some((a) => a.includes('decimals'))).toBe(false);
  });
});
