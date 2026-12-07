// Money added to the pool position the agent already holds. It goes in only on the model's word, into the
// same position and range, while the price is inside that range and not at its edge, inside every cap at the
// prices when it moves, and never with the HBAR kept for fees and for leaving. The venue is asked first, so
// no swap is paid for an addition it would refuse.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doneLedgerKey } from '../../src/actions/action-module.js';
import { additionCostUsd, callSteps, hbarNeeded, hbarSpent, leaveSteps } from '../../src/actions/fees.js';
import type { RoundReport } from '../../src/app/agent.js';
import type { AnswerRecord } from '../../src/app/answers.js';
import { factoryAbi, poolAbi, positionManagerAbi } from '../../src/venues/abis.js';
import { amountsForLiquidity, priceToken1PerToken0, Q96, sqrtRatioAtTick } from '../../src/venues/v3-math.js';
import type { PoolActionReceipt } from '../../src/venues/exec.js';
import { TxFailed, VenueRefused, type TxOutcome } from '../../src/venues/ports.js';
import { SaucerV2Adapter } from '../../src/venues/saucer-v2-adapter.js';
import type { TokenAmount } from '../../src/types.js';
import { tokenRecord, when } from '../watch/fake.js';
import { ENTER, POLICY_HASH, TOPICS, longZero, makeHarness, type Harness, type ModelAnswer } from './harness.js';

const HBAR = 100_000_000n;
const TICK = 37524; // the pool's price when the harness starts
// What the fee checks count HBAR at: the fake network's rate of 5 cents.
const RATE = { networkHbarUsd: 0.05, hbarUsd: 0.05 };
// What leaving the pool position needs held, at the most the network may ask.
const LEAVE = hbarNeeded(leaveSteps('pool', false), RATE);
const FREEZE = 'https://hashscan.io/testnet/transaction/0.0.1234-1796083200-000000000';
const POOL_PAGE = 'https://hashscan.io/testnet/contract/0.0.9283328';
const STAY: ModelAnswer = { word: 'STAY', kind: 'allocation', reason: 'The fees would not pay for the move this week.' };

interface Opened {
  h: Harness;
  serial: number;
  liquidity: bigint;
  tickLower: number;
  tickUpper: number;
}

/** The first entry, on the model's word, then the round after it, which is quiet: the agent's own move is no news. */
async function opened(opts: Parameters<typeof makeHarness>[0] = {}, leash: Parameters<Harness['signLeash']>[0] = {}, before?: (h: Harness) => void): Promise<Opened> {
  const h = makeHarness({ usdc: 40_000_000n, ...opts });
  before?.(h);
  await h.signLeash(leash);
  h.drill('B');
  h.model(ENTER);
  await h.round();
  const first = await h.openPositions();
  expect(first.count).toBe(1);
  const quiet = await h.round();
  expect(quiet.modelCalls).toBe(0);
  const { serial, liquidity, tickLower, tickUpper } = first.positions[0]!;
  return { h, serial, liquidity, tickLower, tickUpper };
}

/** Dollars reach the agent's account: the leash has room for them, and that is news the model is asked about. */
function paidIn(h: Harness, usdc = 20_000_000n): void {
  h.world.give(h.account, h.usdc, usdc);
}

/** Runs `then` while the model is asked, before its first answer comes back. */
function whileAsked(h: Harness, then: () => void | Promise<void>): void {
  const inner = h.parts.brain.runner!;
  let done = false;
  h.parts.brain.runner = async (req) => {
    if (!done) {
      done = true;
      await then();
    }
    return inner(req);
  };
}

/** Runs `after` once the agent's `nth` contract call (counted from now) has gone through. */
function afterCall(h: Harness, nth: number, after: () => void | Promise<void>): void {
  const sender = h.parts.sender!;
  const real = sender.contractCall.bind(sender);
  let calls = 0;
  sender.contractCall = async (req) => {
    const out = await real(req);
    calls += 1;
    if (calls === nth) await after();
    return out;
  };
}

const text = (r: RoundReport): string => r.notes.join('\n');
const hbarIn = (amounts: TokenAmount[]): bigint => amounts.filter((t) => t.token === 'HBAR').reduce((sum, t) => sum + t.amount, 0n);
const reEnters = async (h: Harness): Promise<number> => (await h.calls()).filter((c) => c.word === 'RE-ENTER').length;
const placementsAsked = (h: Harness, i: number): Record<string, unknown>[] => {
  const stdin = (JSON.parse(h.asked[i]!) as { stdin: string }).stdin;
  return (JSON.parse(/<<<DATA [0-9a-f]+>>>\n(.*)\n<<<END DATA/s.exec(stdin)![1]!) as { placements: Record<string, unknown>[] }).placements;
};

/** What `liquidity` in the position's range holds at the pool's price now, in dollars: USDC at a dollar, HBAR at the pool's price. */
function liquidityUsd(h: Harness, o: Opened, liquidity: bigint): number {
  const price = h.world.poolOf(h.poolId).sqrtPriceX96;
  const { amount0, amount1 } = amountsForLiquidity(price, sqrtRatioAtTick(o.tickLower), sqrtRatioAtTick(o.tickUpper), liquidity, false);
  return Number(amount0) / 1e6 + Number(amount1) / 1e8 / priceToken1PerToken0(price, 6, 8);
}

/** Nothing went to the chain since `mark`: no swap, no allowance, no addition, and no allowance stands. */
async function nothingSent(o: Opened, mark: number): Promise<void> {
  expect(o.h.world.sent.slice(mark)).toEqual([]);
  expect(o.h.world.openAllowances()).toEqual([]);
  const now = await o.h.openPositions();
  expect(now.serials).toEqual([o.serial]);
  expect(now.positions[0]!.liquidity).toBe(o.liquidity);
  expect(o.h.world.positionCount()).toBe(1);
}

/** The addition went into the agent's one position: the same serial and range, with more liquidity. */
async function addedInto(o: Opened): Promise<bigint> {
  const now = await o.h.openPositions();
  expect(now.count).toBe(1);
  expect(now.serials).toEqual([o.serial]);
  expect(now.positions[0]).toMatchObject({ tickLower: o.tickLower, tickUpper: o.tickUpper });
  expect(now.positions[0]!.liquidity).toBeGreaterThan(o.liquidity);
  expect(o.h.world.positionCount()).toBe(1);
  return now.positions[0]!.liquidity;
}

/** A second position of the agent's own, minted straight through the position manager, below the price. */
async function secondOwn(h: Harness): Promise<void> {
  const mint = positionManagerAbi.encodeFunctionData('mint', [
    {
      token0: longZero(h.usdc),
      token1: longZero(h.whbar),
      fee: 3000,
      tickLower: 36_000,
      tickUpper: 37_200,
      amount0Desired: 0n,
      amount1Desired: HBAR,
      amount0Min: 0n,
      amount1Min: 0n,
      recipient: h.account.evm,
      deadline: BigInt(h.world.nowSeconds + 180),
    },
  ]);
  const data = positionManagerAbi.encodeFunctionData('multicall', [[mint, positionManagerAbi.encodeFunctionData('refundETH')]]);
  await h.world.sender(h.account).contractCall({ contractId: h.world.cfg.saucer.positionManager, data, gas: 2_200_000, payableTinybar: 3n * HBAR });
}

/**
 * Another account adds to the agent's position, straight through the position manager, which takes an addition
 * to any serial from anyone: a dollar of USDC and its HBAR side. Returns the liquidity the position holds after it.
 */
async function othersAddition(o: Opened): Promise<bigint> {
  const { h } = o;
  const other = h.world.accounts.get('0.0.5002')!;
  const { positionManager } = h.world.cfg.saucer;
  await h.world.sender(other).approveToken({ tokenId: h.usdc, spenderId: positionManager, amount: 1_000_000n });
  const increase = positionManagerAbi.encodeFunctionData('increaseLiquidity', [
    { tokenSN: o.serial, amount0Desired: 1_000_000n, amount1Desired: 45_000_000n, amount0Min: 0n, amount1Min: 0n, deadline: BigInt(h.world.nowSeconds + 180) },
  ]);
  const data = positionManagerAbi.encodeFunctionData('multicall', [[increase, positionManagerAbi.encodeFunctionData('refundETH')]]);
  await h.world.sender(other).contractCall({ contractId: positionManager, data, gas: 2_200_000, payableTinybar: 2n * HBAR });
  return (await h.openPositions()).positions[0]!.liquidity;
}

/** The steps the agent counts for an addition of `give` with the HBAR side `hbar`, in the shape of its own stand-in. */
function additionSteps(o: Opened, give: TokenAmount[]): ReturnType<typeof callSteps> {
  const into = { tokenSerial: o.serial, liquidity: o.liquidity };
  const range = { tickLower: o.tickLower, tickUpper: o.tickUpper };
  const hbar = hbarIn(give);
  const swapGive = give.find((g) => g.token !== 'HBAR') ?? { token: 'HBAR', amount: 0n };
  return callSteps([
    { action: { kind: 'swap', venueId: o.h.venueId, give: swapGive, min: { token: swapGive.token === 'HBAR' ? o.h.usdc : 'HBAR', amount: 1n } }, kind: 'pool' },
    { action: { kind: 'enter', venueId: o.h.venueId, give: [{ token: o.h.usdc, amount: 1n }, ...(hbar > 0n ? [{ token: 'HBAR', amount: hbar }] : [])], min: [], into, range }, kind: 'pool' },
  ]);
}

/** The steps of the addition's own send, with the HBAR side `hbar`. */
function sendSteps(o: Opened, hbar: bigint): ReturnType<typeof callSteps> {
  const into = { tokenSerial: o.serial, liquidity: o.liquidity };
  const range = { tickLower: o.tickLower, tickUpper: o.tickUpper };
  return callSteps([{ action: { kind: 'enter', venueId: o.h.venueId, give: [{ token: o.h.usdc, amount: 1n }, ...(hbar > 0n ? [{ token: 'HBAR', amount: hbar }] : [])], min: [], into, range }, kind: 'pool' }]);
}

// A held token beside the pool: a second venue the leash may list, bought with the book's own HBAR through its
// one trading pool.
const TOKEN = '0.0.1183558';
const TOKEN_POOL = '0.0.2661057';
const HOLDING = `hedera:token:${TOKEN}`;
const SCORES = { security: 85, price: 70, profit: 70, sentiment: 80 };
const BUY: ModelAnswer = { word: 'RE-ENTER', kind: 'allocation', reason: 'The token is graded B and the book holds HBAR it can be bought with.', evidence: [`https://hashscan.io/testnet/token/${TOKEN}`] };
const both = (pool: ModelAnswer, token: ModelAnswer): ModelAnswer => ({ venues: [pool, { venueId: HOLDING, ...token }] });

/** The held token's trading pool is named to the agent for the tests of a describe, as the environment names it. */
function withTokenPool(): void {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.STAKEOUT_TOKEN_POOLS;
    process.env.STAKEOUT_TOKEN_POOLS = `${TOKEN}=${TOKEN_POOL}`;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.STAKEOUT_TOKEN_POOLS;
    else process.env.STAKEOUT_TOKEN_POOLS = saved;
  });
}

/** A labelled drill for the next rounds that grades the pool and the held token. */
function drillBoth(h: Harness, poolGrade: 'A' | 'B' | 'C' = 'B', tokenGrade: 'A' | 'B' | 'C' = 'B'): void {
  writeFileSync(
    h.parts.drillFile!,
    JSON.stringify({
      drill: true,
      note: 'a test rehearsal',
      profiles: [
        { venueId: h.venueId, grade: poolGrade, scores: SCORES, summary: `the pool is graded ${poolGrade} for this rehearsal` },
        { venueId: HOLDING, grade: tokenGrade, scores: SCORES, summary: `the token is graded ${tokenGrade} for this rehearsal` },
      ],
      signals: [],
    }),
  );
}

describe("an addition on the model's word", () => {
  it('goes into the same position: one NFT, the same serial and range, more liquidity, a swap and an enter under the call', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model(ENTER);
    const bookBefore = BigInt(h.agent.state.bookHbarTinybar);
    const report = await h.round();
    const liquidity = await addedInto(o);

    const call = (await h.calls()).at(-1)!;
    expect(call.word).toBe('RE-ENTER');
    expect(call.decidedBy.by).toBe('model');
    expect(report.moved.map((r) => `${r.action} #${r.callSeq}`)).toEqual([`swap #${call.seq}`, `enter #${call.seq}`]);
    const [swap, enter] = report.moved as [PoolActionReceipt, PoolActionReceipt];
    expect(enter.position).toEqual({ tokenSerial: o.serial, tickLower: o.tickLower, tickUpper: o.tickUpper, liquidity });
    // Both receipts are on the log under the call.
    const receipts = (await h.messages()).flatMap((m) => (m.type === 'receipt' && m.callSeq === call.seq ? [m.action] : []));
    expect(receipts).toEqual(['swap', 'enter']);
    // The addition's network fee and the venue's charge are lines in the books.
    const lines = h.parts.books!.all().filter((l) => l.txId === enter.txId);
    expect(lines.map((l) => `${l.side} ${l.source}`).sort()).toEqual(['cost network-fee', 'cost venue-fee']);
    // The book's HBAR: what the swap bought, less the HBAR side the addition took (its venue fee is a cost, not the book's).
    const hbarSide = hbarIn(enter.spent) - (enter.venueFee?.token === 'HBAR' ? enter.venueFee.amount : 0n);
    expect(hbarSide).toBeGreaterThan(0n);
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(bookBefore + hbarIn(swap.received) - hbarSide);
    // No allowance is left standing, and the HBAR kept for leaving is there.
    expect(h.world.openAllowances()).toEqual([]);
    expect(h.world.hbarOf(h.account.evm)).toBeGreaterThanOrEqual(LEAVE);
  });

  it('needs no swap when the money free is already in the range\'s own ratio: the one send is the addition', async () => {
    const o = await opened();
    const { h } = o;
    // HBAR rises about 5%: the price sits in the lower part of the range, where the position is mostly USDC.
    const tick = TICK - 500;
    h.world.setTick(h.poolId, tick);
    // The money free is a quarter of the position again, in the two tokens as the range holds them at this price.
    const { amount0: usdcFree, amount1: hbarFree } = amountsForLiquidity(sqrtRatioAtTick(tick), sqrtRatioAtTick(o.tickLower), sqrtRatioAtTick(o.tickUpper), o.liquidity / 4n, false);
    h.world.give(h.account, h.usdc, usdcFree - h.world.tokenOf(h.usdc, h.account.evm));
    h.agent.state.bookHbarTinybar = String(hbarFree);
    h.model(ENTER);
    const mark = h.world.sent.length;
    const report = await h.round();
    expect(report.moved.map((r) => r.action)).toEqual(['enter']);
    // One allowance for the USDC side, and the addition.
    expect(h.world.sent.slice(mark).map((s) => s.kind)).toEqual(['approve', 'call']);
    const liquidity = await addedInto(o);
    expect(liquidity - o.liquidity).toBeGreaterThan((o.liquidity / 4n) * 9n / 10n);
    expect(h.world.openAllowances()).toEqual([]);
  });

  it('is said once, as one RE-ENTER, and counts the position once in the book; a later LEAVE empties that serial', async () => {
    const o = await opened();
    const { h } = o;
    const base = h.agent.state.armed!.startUsd;
    paidIn(h);
    h.model(ENTER);
    await h.round();
    await addedInto(o);
    const next = await h.round();
    // One position, valued once at its whole liquidity: the $40 placed first and the $20 added, less the swaps' fees.
    expect(next.positions.filter((p) => p.open)).toHaveLength(1);
    const value = next.positions.find((p) => p.venueId === h.venueId)!.valueUsd;
    expect(value).toBeGreaterThan(59);
    expect(value).toBeLessThanOrEqual(60);
    expect(next.capitalUsd).toBeLessThanOrEqual(60.01);
    // The loss stop's measure is the book when the leash was armed; money added does not move it.
    expect(h.agent.state.armed!.startUsd).toBe(base);

    h.drill('B', [{ id: 'freeze', severity: 'alarm', summary: 'USDC was frozen in the pool account', evidence: [{ what: 'The freeze transaction', url: FREEZE }] }]);
    h.model({ word: 'LEAVE', kind: 'security', reason: 'A record shows USDC frozen in the pool account, so the money there can be locked.', evidence: [FREEZE] });
    const out = await h.round();
    expect(out.moved.map((r) => r.action)).toEqual(['exit']);
    expect((await h.openPositions()).count).toBe(0);
    const raw = await h.world.call({ to: longZero(h.world.cfg.saucer.positionManager), data: positionManagerAbi.encodeFunctionData('positions', [o.serial]) });
    expect(BigInt(positionManagerAbi.decodeFunctionResult('positions', raw).liquidity)).toBe(0n);
  });
});

describe('nothing is added without the deep review agreeing', () => {
  it('on a STAY', async () => {
    const o = await opened();
    paidIn(o.h);
    o.h.model(STAY);
    const mark = o.h.world.sent.length;
    const report = await o.h.round();
    expect(report.modelCalls).toBe(1);
    expect(await reEnters(o.h)).toBe(1);
    await nothingSent(o, mark);
  });

  it('while the model cannot answer', async () => {
    const o = await opened();
    paidIn(o.h);
    o.h.model({ unavailable: true });
    const mark = o.h.world.sent.length;
    const report = await o.h.round();
    expect(text(report)).toContain('nothing is entered');
    expect(await reEnters(o.h)).toBe(1);
    await nothingSent(o, mark);
  });

  it('on a quick RE-ENTER the deep review does not repeat', async () => {
    const o = await opened();
    paidIn(o.h);
    o.h.checks(ENTER, STAY);
    const mark = o.h.world.sent.length;
    const report = await o.h.round();
    expect(report.modelCalls).toBe(2);
    expect(await reEnters(o.h)).toBe(1);
    await nothingSent(o, mark);
  });

  it('with no usable word: a RE-ENTER that cites no record', async () => {
    const o = await opened();
    paidIn(o.h);
    o.h.model({ word: 'RE-ENTER', kind: 'allocation', reason: 'Room is there.', evidence: [] });
    const mark = o.h.world.sent.length;
    await o.h.round();
    expect(await reEnters(o.h)).toBe(1);
    await nothingSent(o, mark);
  });
});

describe('the caps, on the position and the addition together', () => {
  for (const [cap, leash] of [
    ['grade', { maxUsdByGrade: { A: 500, B: 50, C: 100, D: 0 } }],
    ['total', { maxTotalUsd: 50 }],
    ['moving', { maxMovingUsd: 50 }],
  ] as const) {
    it(`hold the ${cap} cap: only the room the cap leaves goes in`, async () => {
      const o = await opened({}, leash);
      const { h } = o;
      paidIn(h);
      h.model(ENTER);
      await h.round();
      await addedInto(o);
      const next = await h.round();
      const value = next.positions.find((p) => p.venueId === h.venueId)!.valueUsd;
      expect(value).toBeGreaterThan(49);
      expect(value).toBeLessThanOrEqual(50);
      // What the cap kept out waits in the account.
      expect(h.world.tokenOf(h.usdc, h.account.evm)).toBeGreaterThan(9_000_000n);
    });
  }

  for (const [cap, leash] of [
    ['grade', { maxUsdByGrade: { A: 500, B: 50, C: 100, D: 0 } }],
    ['moving', { maxMovingUsd: 50 }],
  ] as const) {
    it(`cut an addition to the room the ${cap} cap leaves when the price moved while the swap landed`, async () => {
      const o = await opened({}, leash);
      const { h } = o;
      paidIn(h);
      h.model(ENTER);
      // HBAR rises about 9% while the swap lands: the position is worth more, and leaves less room.
      afterCall(h, 1, () => h.world.setTick(h.poolId, TICK - 850));
      const report = await h.round();
      expect(text(report)).toMatch(/the addition under call #\d+ is cut from \$\d+\.\d\d to \$\d+\.\d\d, the most the leash lets .* take with its position valued at the prices read now/);
      await addedInto(o);
      const next = await h.round();
      expect(next.positions.find((p) => p.venueId === h.venueId)!.valueUsd).toBeLessThanOrEqual(50);
    });
  }

  it('cut an addition whose HBAR side was trimmed to what is held above the fee reserve: the cut is of the amounts valued, and the leash lets it in', async () => {
    // A fee reserve above the addition's fees and leaving, as on mainnet, and the book's HBAR all of what is held
    // above it: the swap's own network fee leaves the account holding less HBAR than the addition is offered,
    // and the plan after the swap trims the HBAR side to what is held above the reserve.
    const o = await opened({ tune: { feeReserveTinybar: 30n * HBAR } }, { maxUsdByGrade: { A: 500, B: 50, C: 100, D: 0 } });
    const { h } = o;
    paidIn(h);
    h.agent.state.bookHbarTinybar = String(1000n * HBAR);
    h.world.setHbar(h.account, 30n * HBAR + (3n * HBAR) / 2n);
    // The network prices HBAR as the pool does, about $2.35, as on mainnet. At the stand-in's own rate of 5 cents
    // the swap's steps, as the agent counts them before the swap, would take all the HBAR held above the reserve.
    h.world.rate = { cent_equivalent: 7_050_000, hbar_equivalent: 30_000 };
    h.model(ENTER);
    // HBAR rises about 9% while the swap lands: the position is worth more, and leaves less room.
    afterCall(h, 1, () => h.world.setTick(h.poolId, TICK - 850));
    const report = await h.round();
    expect(text(report)).toMatch(/the addition under call #\d+ is cut from \$\d+\.\d\d to \$\d+\.\d\d, the most the leash lets .* take with its position valued at the prices read now/);
    expect(text(report)).not.toContain('the leash check refused');
    expect(report.moved.map((r) => r.action)).toEqual(['swap', 'enter']);
    await addedInto(o);
    const next = await h.round();
    expect(next.positions.find((p) => p.venueId === h.venueId)!.valueUsd).toBeLessThanOrEqual(50);
  });

  it('add nothing when the price rose during the review so that the position alone fills the cap: no swap is sent', async () => {
    const o = await opened({}, { maxUsdByGrade: { A: 500, B: 41.5, C: 100, D: 0 } });
    const { h } = o;
    paidIn(h);
    h.model(ENTER);
    whileAsked(h, () => h.world.setTick(h.poolId, TICK - 850));
    const mark = h.world.sent.length;
    const report = await h.round();
    expect(text(report)).toMatch(/nothing is added to .* on a read made now, the leash leaves less room there than the smallest move/);
    await nothingSent(o, mark);
  });

  it('let the addition in when the price fell during the review: the leash weighs it on the prices read when it moves', async () => {
    const o = await opened({}, { maxUsdByGrade: { A: 500, B: 60, C: 100, D: 0 } });
    const { h } = o;
    paidIn(h);
    h.model(ENTER);
    whileAsked(h, () => h.world.setTick(h.poolId, TICK + 600));
    const report = await h.round();
    expect(text(report)).not.toContain('the leash check refuses');
    expect(report.moved.map((r) => r.action)).toEqual(['swap', 'enter']);
    await addedInto(o);
  });

  it('place no more than the room the model was shown, though the price fell while it was asked and the leash leaves more', async () => {
    const o = await opened({}, { maxUsdByGrade: { A: 500, B: 60, C: 100, D: 0 } });
    const { h } = o;
    paidIn(h, 40_000_000n);
    h.model(ENTER);
    // HBAR falls about 7% while the model is asked: the position is worth less, and the leash leaves more room
    // than it was shown. The tick sits between two multiples of the spacing, with room for the swap's own move.
    whileAsked(h, () => h.world.setTick(h.poolId, TICK + 720));
    const report = await h.round();
    expect(report.moved.map((r) => r.action)).toEqual(['swap', 'enter']);
    const shown = placementsAsked(h, h.asked.length - 1)[0]!.roomUsd as number;
    expect(shown).toBeGreaterThan(19);
    // It is sized on that room before the swap, so nothing needs cutting after it.
    expect(text(report)).not.toContain('is cut from');
    const added = (await addedInto(o)) - o.liquidity;
    expect(liquidityUsd(h, o, added)).toBeLessThanOrEqual(shown);
  });

  it('cut an addition to the room the model was shown when HBAR rose a little while the swap landed, the leash still leaving more', async () => {
    const o = await opened({}, { maxUsdByGrade: { A: 500, B: 60, C: 100, D: 0 } });
    const { h } = o;
    paidIn(h, 40_000_000n);
    h.model(ENTER);
    // HBAR falls about 7% while the model is asked, then rises about 2.5% while the swap lands: the HBAR the swap
    // bought is worth more than it cost, and the position still leaves more room than the model was shown.
    whileAsked(h, () => h.world.setTick(h.poolId, TICK + 720));
    afterCall(h, 1, () => h.world.setTick(h.poolId, TICK + 470));
    const report = await h.round();
    expect(report.moved.map((r) => r.action)).toEqual(['swap', 'enter']);
    const shown = placementsAsked(h, h.asked.length - 1)[0]!.roomUsd as number;
    expect(text(report)).toContain(`to $${shown.toFixed(2)}, the room the model was shown for ${h.venueId}; the rest waits in the agent's own account`);
    const added = (await addedInto(o)) - o.liquidity;
    expect(liquidityUsd(h, o, added)).toBeLessThanOrEqual(shown);
  });

  it('a filled room asks no model', async () => {
    const o = await opened({}, { maxUsdByGrade: { A: 500, B: 50, C: 100, D: 0 } });
    const { h } = o;
    paidIn(h);
    h.model(ENTER);
    await h.round();
    await addedInto(o);
    // The room is filled and the door shut: the change is the agent's own move, which is no news. (The hourly
    // check still comes once an hour, as for any position.)
    const asked = h.asked.length;
    for (let i = 0; i < 3; i++) {
      h.advance(10 * 60_000);
      const r = await h.round();
      expect(r.modelCalls).toBe(0);
    }
    expect(h.asked.length).toBe(asked);
  });
});

describe('the caps, with another entry made earlier in the same round', () => {
  withTokenPool();

  it("cut an addition to the agent's own room, which counts the held token bought first, and place no more than that", async () => {
    // $200 is placed in the pool. The pool may hold $210, the held token $12, and $218 may be placed in all. The
    // token is bought first in the round (its room is the larger) and that leaves the pool about $6 of the agent's
    // own room. The leash check counts the positions read at the start of the round, not the token bought since,
    // so it would let the pool take about $10: here the agent's own room is the only bound.
    const h = makeHarness({ usdc: 200_000_000n, tune: { feeReserveTinybar: 30n * HBAR } });
    h.world.setHbar(h.account, 80n * HBAR);
    h.extraRoutes.push(when([`/api/v1/tokens/${TOKEN}`], tokenRecord(TOKEN, 'OTHER')));
    const total = 218;
    await h.signLeash({ allowedVenues: [h.venueId, HOLDING], maxUsdByGrade: { A: 500, B: 210, C: 12, D: 0 }, maxTotalUsd: total, maxMovingUsd: 1000 });
    drillBoth(h, 'B', 'C');
    h.model(both(ENTER, STAY));
    await h.round();
    const first = await h.openPositions();
    expect(first.count).toBe(1);
    const o: Opened = { h, ...first.positions[0]!, serial: first.serials[0]! };
    expect((await h.round()).modelCalls).toBe(0);
    // The first entry's own swap moved the price; it is put back where the harness starts.
    h.world.setTick(h.poolId, TICK);

    paidIn(h);
    // The book's own HBAR is spent on the held token, all of it: the pool's addition is paid from USDC.
    h.agent.state.bookHbarTinybar = String(4n * HBAR);
    h.model(both(ENTER, BUY));
    // The held token's buy is the first contract call, the pool's swap the second. While that swap lands, HBAR
    // rises about 3% (the position is worth more and leaves less room), and the account keeps less than half of
    // the HBAR the swap paid out, so the addition's HBAR side is trimmed to what is held above the fee reserve.
    afterCall(h, 2, () => {
      const swap = h.world.sent.at(-1)!.effect!;
      h.world.setTick(h.poolId, TICK - 300);
      h.world.setHbar(h.account, 30n * HBAR + ((swap.hbarDelta + swap.feeTinybar) * 45n) / 100n);
    });
    const report = await h.round();
    expect(report.moved.map((r) => `${r.action} ${r.venueId}`)).toEqual([`enter ${HOLDING}`, `swap ${h.venueId}`, `enter ${h.venueId}`]);
    const cut = /the addition under call #\d+ is cut from \$\d+\.\d\d to \$(\d+\.\d\d), the room the book leaves for /.exec(text(report));
    expect(cut).not.toBeNull();
    const ownRoom = Number(cut![1]);
    // That room is the cap on all placed, less the position valued now and the room the held token was given.
    const tokenRoom = placementsAsked(h, h.asked.length - 1).find((p) => p.venueId === HOLDING)!.roomUsd as number;
    const positionNow = liquidityUsd(h, o, o.liquidity);
    expect(ownRoom).toBeCloseTo(total - positionNow - tokenRoom, 1);
    // The leash's own lines leave more than that.
    expect(Math.min(210 - positionNow, total - positionNow)).toBeGreaterThan(ownRoom + 3);
    // What the addition placed, from the chain stand-in's record of the position, is no more than the agent's own room.
    const added = (await addedInto(o)) - o.liquidity;
    expect(liquidityUsd(h, o, added)).toBeLessThanOrEqual(ownRoom);
  });

});

describe('the leash check on the planned addition, before any swap', () => {
  withTokenPool();

  it("refuses an addition that, valued at the pool's price read now, is over the cap: no swap is sent", async () => {
    // The held token is listed first. The agent's own price for HBAR is the first a venue state carries; on the
    // read made just before the addition that is the token's state, read at the start of the round. The leash
    // check values the addition at the pool's own price, read now.
    const h = makeHarness({ usdc: 40_000_000n });
    h.extraRoutes.push(when([`/api/v1/tokens/${TOKEN}`], tokenRecord(TOKEN, 'OTHER')));
    await h.signLeash({ allowedVenues: [HOLDING, h.venueId] });
    drillBoth(h);
    h.model(both(ENTER, STAY));
    await h.round();
    const first = await h.openPositions();
    expect(first.count).toBe(1);
    const o: Opened = { h, ...first.positions[0]!, serial: first.serials[0]! };
    expect((await h.round()).modelCalls).toBe(0);
    // The owner cuts the pool's grade cap to $5 above the position, and the book's own HBAR is the money free.
    const cap = Math.round((liquidityUsd(h, o, o.liquidity) + 5) * 100) / 100;
    await h.signLeash({ version: 2, allowedVenues: [HOLDING, h.venueId], maxUsdByGrade: { A: 500, B: cap, C: 100, D: 0 } });
    h.agent.state.bookHbarTinybar = String(10n * HBAR);
    h.world.setHbar(h.account, 40n * HBAR);
    h.model(both(ENTER, STAY));
    // HBAR rises about 6% while the model is asked: the HBAR offered, sized on the price read at the start of the
    // round, is worth more than the room the cap leaves.
    whileAsked(h, () => h.world.setTick(h.poolId, TICK - 600));
    const mark = h.world.sent.length;
    const report = await h.round();
    expect(text(report)).toMatch(new RegExp(`nothing is added to .* under call #\\d+: the leash check refuses its enter \\(${h.venueId} would hold \\$\\d+\\.\\d\\d, over the \\$${cap.toFixed(2)} a grade B venue may hold\\); nothing is sent`));
    await nothingSent(o, mark);
  });
});

describe('an addition too small to make', () => {
  it('is not made when the leash leaves less room than the smallest move', async () => {
    const o = await opened({}, { maxUsdByGrade: { A: 500, B: 40.5, C: 100, D: 0 } });
    paidIn(o.h);
    o.h.model(ENTER);
    const mark = o.h.world.sent.length;
    const report = await o.h.round();
    expect(placementsAsked(o.h, o.h.asked.length - 1)[0]!.entryBlockedBy).toBe('the leash leaves less room there than the smallest move ($1)');
    expect(text(report)).toContain('the leash leaves less room there than the smallest move ($1); nothing moves');
    expect(await reEnters(o.h)).toBe(1);
    await nothingSent(o, mark);
  });

  it('is not sent when, at the price read after the swap, the position would take less than the smallest move of what is offered', async () => {
    // About $1.65 of room: the addition offers about half in USDC and half in HBAR, the range's own ratio at the price.
    const o = await opened({}, { maxUsdByGrade: { A: 500, B: 41.6, C: 100, D: 0 } });
    const { h } = o;
    paidIn(h);
    h.model(ENTER);
    // HBAR falls about 9% while the swap lands, to near the top of the range but clear of its edge: there the range
    // takes mostly HBAR, and most of the USDC offered would stay in the account.
    afterCall(h, 1, () => h.world.setTick(h.poolId, o.tickUpper - 120));
    const report = await h.round();
    expect(report.moved.map((r) => r.action)).toEqual(['swap']);
    expect(text(report)).toMatch(/the addition under call #\d+ is not sent: what it would place at the price read now is worth \$0\.\d\d, less than the smallest move \(\$1\); what the swap bought waits in the agent's own account/);
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(o.liquidity);
    expect(h.world.openAllowances()).toEqual([]);
  });

  it('is not started when, within the room the model was shown, what the agent holds to pay for it is less than the smallest move: no swap is sent', async () => {
    const o = await opened();
    const { h } = o;
    // HBAR rises about 5%: the price sits in the lower part of the range, where the position takes mostly USDC.
    const tick = TICK - 524;
    h.world.setTick(h.poolId, tick);
    const hbarUsd = 1 / priceToken1PerToken0(sqrtRatioAtTick(tick), 6, 8);
    const hbarOf = (usd: number): bigint => BigInt(Math.round((usd / hbarUsd) * 1e8));
    // The money free is $0.55 of USDC and $0.55 of the book's own HBAR: the room the model is shown is that $1.10.
    h.world.give(h.account, h.usdc, 550_000n - h.world.tokenOf(h.usdc, h.account.evm));
    h.agent.state.bookHbarTinybar = String(hbarOf(0.55));
    // The wallet pays for the addition's steps and for leaving, and holds the book's HBAR above that.
    const fees = hbarSpent(additionSteps(o, [{ token: h.usdc, amount: 1n }]), RATE);
    h.world.setHbar(h.account, fees + LEAVE + hbarOf(0.6));
    // The venue asks less than its usual charge, so the HBAR side is not cut again for its fee.
    h.world.mintFeeTinycents = 400_000_000n;
    h.model(ENTER);
    // While the model is asked, $2 of USDC comes in, so the room on a read made now is larger than the one shown,
    // and HBAR leaves the account: above the steps' fees and leaving, it holds about $0.20 of HBAR. Within the room
    // shown, half is USDC and the HBAR half is cut to that: about $0.75 in all. With the room on the read made now,
    // more USDC goes in and the whole is over the smallest move.
    whileAsked(h, () => {
      paidIn(h, 2_000_000n);
      h.world.setHbar(h.account, fees + LEAVE + hbarOf(0.2));
    });
    const mark = h.world.sent.length;
    const report = await h.round();
    const shown = placementsAsked(h, h.asked.length - 1)[0]!;
    expect(shown.entryBlockedBy).toBeUndefined();
    expect(shown.roomUsd).toBeGreaterThan(1);
    expect(shown.roomUsd).toBeLessThan(1.2);
    expect(text(report)).toMatch(
      /nothing is added to .* under call #\d+: within the room it was shown \(\$1\.\d\d\), what the agent holds to pay for it \(\$0\.\d\d\) is less than the smallest move \(\$1\); nothing is sent/,
    );
    await nothingSent(o, mark);
  });

  // The swap that balances an addition is paid for out of what goes in: its pool fee, and up to the allowed move on
  // what it pays out. Where the room is the smallest move or a little more, what is left can be under it. That is
  // known before the swap, so no swap is sent for it; a little more room and the addition goes in.
  for (const [room, moves] of [
    [1, []],
    [1.01, ['swap', 'enter']],
  ] as const) {
    it(`with the leash leaving $${room.toFixed(2)} of room and the swap selling USDC: ${moves.length === 0 ? 'no swap is sent, as what the addition would place after it is under the smallest move' : 'the swap and the addition go in'}`, async () => {
      const h = makeHarness({ usdc: 40_000_000n });
      await h.signLeash();
      h.drill('B');
      h.model(ENTER);
      await h.round();
      const first = (await h.openPositions()).positions[0]!;
      const o: Opened = { h, serial: first.serial, liquidity: first.liquidity, tickLower: first.tickLower, tickUpper: first.tickUpper };
      const quiet = await h.round();
      expect(quiet.modelCalls).toBe(0);
      // The leash's room is floored to the cent: a grade B cap of the position's value, rounded up to the cent, and
      // `room` more leaves exactly `room`.
      const value = quiet.positions.find((p) => p.venueId === h.venueId)!.valueUsd;
      const cap = Math.round((Math.ceil(value * 100) / 100 + room) * 100) / 100;
      await h.signLeash({ version: 2, maxUsdByGrade: { A: 500, B: cap, C: 100, D: 0 } });
      // Plenty of USDC is free, and the book holds no HBAR: the swap sells USDC. No price moves anywhere.
      paidIn(h);
      h.agent.state.bookHbarTinybar = '0';
      h.model(ENTER);
      const mark = h.world.sent.length;
      const report = await h.round();
      const shown = placementsAsked(h, h.asked.length - 1)[0]!;
      expect(shown.entryBlockedBy).toBeUndefined();
      expect(shown.roomUsd).toBe(room);
      expect(report.moved.map((r) => r.action)).toEqual(moves);
      if (moves.length === 0) {
        expect(text(report)).toMatch(
          /nothing is added to .* under call #\d+: with the swap that balances it paying out its minimum, what it would place at the price read now is worth \$0\.\d\d, less than the smallest move \(\$1\); nothing is sent/,
        );
        await nothingSent(o, mark);
      } else {
        await addedInto(o);
        expect(h.world.openAllowances()).toEqual([]);
      }
    });
  }

  // The agent's own room is the money free, floored to the cent. When that binds, the swap's pool fee comes out of
  // it, so the room on the read after the swap is less than the room before it.
  for (const [free, moves] of [
    [1_000_000n, []],
    [1_010_000n, ['swap', 'enter']],
  ] as const) {
    it(`with ${Number(free) / 1e6} USDC the only money free and the swap selling part of it: ${moves.length === 0 ? 'no swap is sent, as what the addition would place after it is under the smallest move' : 'the swap and the addition go in'}`, async () => {
      const h = makeHarness({ usdc: 40_000_000n });
      await h.signLeash();
      h.drill('B');
      h.model(ENTER);
      await h.round();
      const first = (await h.openPositions()).positions[0]!;
      const o: Opened = { h, serial: first.serial, liquidity: first.liquidity, tickLower: first.tickLower, tickUpper: first.tickUpper };
      h.world.give(h.account, h.usdc, -h.world.tokenOf(h.usdc, h.account.evm));
      await h.round();
      h.agent.state.bookHbarTinybar = '0';
      // The money comes in: news the model is asked about.
      h.world.give(h.account, h.usdc, free);
      h.model(ENTER);
      const mark = h.world.sent.length;
      const report = await h.round();
      const shown = placementsAsked(h, h.asked.length - 1)[0]!;
      expect(shown.entryBlockedBy).toBeUndefined();
      expect(shown.roomUsd).toBe(Number(free) / 1e6);
      expect(report.moved.map((r) => r.action)).toEqual(moves);
      if (moves.length === 0) {
        expect(text(report)).toMatch(
          /nothing is added to .* under call #\d+: with the swap that balances it paying out its minimum, what it would place at the price read now is worth \$0\.\d\d, less than the smallest move \(\$1\); nothing is sent/,
        );
        await nothingSent(o, mark);
      } else {
        await addedInto(o);
        expect(h.world.openAllowances()).toEqual([]);
      }
    });
  }

  it("is not sent when HBAR fell while the swap landed so that the book's own room is under the smallest move: the note names the book, not the leash", async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    const first = (await h.openPositions()).positions[0]!;
    h.world.give(h.account, h.usdc, -h.world.tokenOf(h.usdc, h.account.evm));
    await h.round();
    h.agent.state.bookHbarTinybar = '0';
    h.world.give(h.account, h.usdc, 1_020_000n);
    h.model(ENTER);
    // HBAR falls about 7% once the swap that bought it lands, well inside the range: the money free is then worth
    // less than a dollar, while the leash still leaves far more.
    afterCall(h, 1, () => h.world.setTick(h.poolId, TICK + 720));
    const report = await h.round();
    expect(placementsAsked(h, h.asked.length - 1)[0]!.roomUsd).toBe(1.02);
    expect(report.moved.map((r) => r.action)).toEqual(['swap']);
    expect(text(report)).toMatch(
      /the addition under call #\d+ is not sent: with the position valued at the prices read now, the book leaves \$0\.9\d of room there, less than the smallest move \(\$1\); what the swap bought waits in the agent's own account/,
    );
    expect(text(report)).not.toContain('the leash leaves $0.9');
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(first.liquidity);
    expect(h.world.openAllowances()).toEqual([]);
  });

  it('is not made when what the agent holds to pay for it is less than the smallest move', async () => {
    const o = await opened();
    const { h } = o;
    // The book's own HBAR is the only money free: half an HBAR, more than a dollar in this pool. All but 0.3 HBAR
    // of it must stay to pay for the addition's steps and for leaving afterwards.
    const book = HBAR / 2n;
    h.agent.state.bookHbarTinybar = String(book);
    const fees = hbarSpent(additionSteps(o, [{ token: 'HBAR', amount: book }]), RATE) - book;
    h.world.setHbar(h.account, fees + LEAVE + (3n * HBAR) / 10n);
    h.model(ENTER);
    const mark = h.world.sent.length;
    const report = await h.round();
    expect(placementsAsked(h, h.asked.length - 1)[0]!.roomUsd).toBeGreaterThan(1);
    expect(text(report)).toMatch(/what the agent holds to pay for it \(\$0\.\d\d\) is less than the smallest move \(\$1\); nothing moves/);
    await nothingSent(o, mark);
  });
});

describe('what the swap that balances an addition would leave to add, weighed before the swap', () => {
  /** A first entry, a quiet round, then a leash that leaves exactly `room` dollars of room in the pool. */
  async function withRoom(room: number, opts: Parameters<typeof makeHarness>[0] = {}): Promise<Opened> {
    const h = makeHarness({ usdc: 40_000_000n, ...opts });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    const first = (await h.openPositions()).positions[0]!;
    const quiet = await h.round();
    expect(quiet.modelCalls).toBe(0);
    const value = quiet.positions.find((p) => p.venueId === h.venueId)!.valueUsd;
    const cap = Math.round((Math.ceil(value * 100) / 100 + room) * 100) / 100;
    await h.signLeash({ version: 2, maxUsdByGrade: { A: 500, B: cap, C: 100, D: 0 } });
    return { h, serial: first.serial, liquidity: first.liquidity, tickLower: first.tickLower, tickUpper: first.tickUpper };
  }

  // The book holds no HBAR of its own and the account a little less than the fee reserve, yet enough for the
  // addition's steps and for leaving afterwards: the addition is paid in USDC and its swap buys HBAR. After the
  // swap, only the HBAR held above the reserve goes in, so what the swap bought under it stays out. Where that
  // leaves less than the smallest move, or nothing, no swap is sent.
  const BOUGHT = 27_000_000n; // about what the swap pays out here, in tinybars
  for (const [what, opts, rate, hbar, room, moves] of [
    ['a smallest move of $5 and the network pricing HBAR as the pool does, as on mainnet', { tune: { minMoveUsd: 5 } }, { cent_equivalent: 7_050_000, hbar_equivalent: 30_000 }, 4n * HBAR + HBAR / 2n, 5.3, []],
    ['the network pricing HBAR at 20 cents', {}, { cent_equivalent: 600_000, hbar_equivalent: 30_000 }, 4n * HBAR + (9n * HBAR) / 10n, 1.3, []],
    ['a fee reserve of 30 HBAR and about half the HBAR bought under it', { tune: { feeReserveTinybar: 30n * HBAR } }, undefined, 30n * HBAR + 1_000_000n - BOUGHT / 2n, 1.3, []],
    ['a fee reserve of 30 HBAR and all the HBAR bought under it', { tune: { feeReserveTinybar: 30n * HBAR } }, undefined, 30n * HBAR + 1_000_000n - BOUGHT, 1.3, []],
    ['the network pricing HBAR at 20 cents, and HBAR held well above the reserve', {}, { cent_equivalent: 600_000, hbar_equivalent: 30_000 }, 10n * HBAR, 1.3, ['swap', 'enter']],
    ['a fee reserve of 30 HBAR, and HBAR held well above it', { tune: { feeReserveTinybar: 30n * HBAR } }, undefined, 40n * HBAR, 1.3, ['swap', 'enter']],
  ] as const) {
    it(`with ${what}: ${moves.length === 0 ? 'no swap is sent' : 'the swap and the addition go in'}`, async () => {
      const o = await withRoom(room, opts);
      const { h } = o;
      paidIn(h);
      h.agent.state.bookHbarTinybar = '0';
      if (rate) h.world.rate = rate;
      h.world.setHbar(h.account, hbar);
      h.model(ENTER);
      const mark = h.world.sent.length;
      const report = await h.round();
      const shown = placementsAsked(h, h.asked.length - 1)[0]!;
      expect(shown.entryBlockedBy).toBeUndefined();
      expect(shown.roomUsd).toBe(room);
      expect(report.moved.map((r) => r.action)).toEqual(moves);
      if (moves.length === 0) {
        expect(text(report)).toMatch(
          /nothing is added to .* under call #\d+: with the swap that balances it paying out its minimum at the price it is estimated to leave, and only the HBAR held above the fee reserve after it going in, (what it would place within the room left there with the position valued at that price is worth \$\d+\.\d\d, less than the smallest move \(\$\d\)|it could not be planned \(.*\)); nothing is sent/,
        );
        expect(text(report)).not.toContain('what the swap bought waits');
        await nothingSent(o, mark);
      } else {
        await addedInto(o);
        expect(h.world.openAllowances()).toEqual([]);
      }
    });
  }

  it("with the swap's own steps charged as the agent counts them, leaving all the HBAR it buys under the fee reserve: no swap is sent", async () => {
    const o = await withRoom(1.3, { tune: { feeReserveTinybar: 30n * HBAR } });
    const { h } = o;
    paidIn(h);
    h.agent.state.bookHbarTinybar = '0';
    // Two HBAR above the reserve: the swap's allowance and its own send take most of it, so after the swap all the
    // HBAR it buys sits under the reserve.
    const held = 30n * HBAR + 1_000_000n + 2n * HBAR;
    h.world.setHbar(h.account, held);
    h.model(ENTER);
    const swapSteps = callSteps([{ action: { kind: 'swap', venueId: h.venueId, give: { token: h.usdc, amount: 1n }, min: { token: 'HBAR', amount: 0n } }, kind: 'pool' }]);
    const swapFees = hbarSpent(swapSteps.filter((st) => !st.onLog), RATE);
    // Were the swap sent, it would cost what the agent counts for its steps.
    afterCall(h, 1, () => {
      const swap = h.world.sent.at(-1)!.effect!;
      h.world.setHbar(h.account, held - swapFees + swap.hbarDelta + swap.feeTinybar);
    });
    const mark = h.world.sent.length;
    const report = await h.round();
    const shown = placementsAsked(h, h.asked.length - 1)[0]!;
    expect(shown.entryBlockedBy).toBeUndefined();
    expect(shown.roomUsd).toBe(1.3);
    expect(report.moved.map((r) => r.action)).toEqual([]);
    expect(text(report)).toMatch(
      /nothing is added to .* under call #\d+: with the swap that balances it paying out its minimum at the price it is estimated to leave, and only the HBAR held above the fee reserve after it going in, it could not be planned \(.*\); nothing is sent/,
    );
    await nothingSent(o, mark);
  });

  // A thin pool: the only liquidity in range is the agent's own position and a little of others'. The swap that
  // balances the addition moves the price, there toward the range's lower end, where the range takes more USDC for
  // each HBAR, so less of the HBAR the swap bought can go in. The planner estimates that move and lets the swap
  // through, as it stays between two multiples of the tick spacing.
  const weighed = 'with the swap that balances it paying out its minimum at the price it is estimated to leave, and only the HBAR held above the fee reserve after it going in';
  const places = new RegExp(`nothing is added to .* under call #\\d+: ${weighed}, what it would place within the room left there with the position valued at that price is worth \\$0\\.\\d\\d, less than the smallest move \\(\\$1\\); nothing is sent`);
  const roomLeft = new RegExp(`nothing is added to .* under call #\\d+: ${weighed}, the room left there with the position valued at that price is \\$0\\.\\d\\d, less than the smallest move \\(\\$1\\); nothing is sent`);
  for (const [what, others, room, moves, says] of [
    ['on a thin pool, what it would place at the price the swap is estimated to leave is under the smallest move: no swap is sent', 1_100_000_000n, 1.3, [], places],
    [
      'on a thin pool, with the position worth more at that price, the leash leaves less room, and what it would place cut to that room is under the smallest move: no swap is sent',
      2_500_000_000n,
      1.8,
      [],
      places,
    ],
    ['on the same thin pool with little room, the room the leash leaves with the position worth more at that price is under the smallest move: no swap is sent', 2_500_000_000n, 1.1, [], roomLeft],
    ['on the same thin pool with more room, what it would place cut to that room is above the smallest move: the swap and the addition go in', 2_500_000_000n, 2.2, ['swap', 'enter'], undefined],
    ['on a deep pool, the swap hardly moves the price: the swap and the addition go in', undefined, 1.3, ['swap', 'enter'], undefined],
  ] as const) {
    it(`with the swap's own move of the price weighed: ${what}`, async () => {
      const h = makeHarness({ usdc: 40_000_000n });
      await h.signLeash();
      h.drill('B');
      h.model(ENTER);
      await h.round();
      const first = (await h.openPositions()).positions[0]!;
      const o: Opened = { h, serial: first.serial, liquidity: first.liquidity, tickLower: first.tickLower, tickUpper: first.tickUpper };
      expect((await h.round()).modelCalls).toBe(0);
      // The fake replaces its pool objects on every dry run: the live one is taken each time.
      const pool = (): ReturnType<typeof h.world.poolOf> => h.world.poolOf(h.poolId);
      // The price near the top of the range, clear of its edge, just under a multiple of the spacing, so that the
      // swap's estimated move down stays between two multiples.
      h.world.setTick(h.poolId, first.tickUpper - 61);
      h.model(STAY);
      const settled = await h.round();
      const value = settled.positions.find((p) => p.venueId === h.venueId)!.valueUsd;
      const cap = Math.round((Math.ceil(value * 100) / 100 + room) * 100) / 100;
      await h.signLeash({ version: 2, maxUsdByGrade: { A: 500, B: cap, C: 100, D: 0 } });
      paidIn(h);
      h.agent.state.bookHbarTinybar = '0';
      if (others !== undefined) pool().liquidity = others;
      h.model(ENTER);
      // The chain stand-in moves no price for a swap. Once the swap lands, the price is put where a pool with that
      // liquidity in range would leave it.
      afterCall(h, 1, () => {
        const swap = h.world.sent.at(-1)!.effect!;
        const sold = -(swap.tokenDeltas[h.usdc] ?? 0n);
        const liquidity = pool().liquidity + first.liquidity;
        const price = pool().sqrtPriceX96;
        const amount = (sold * 997n) / 1000n;
        pool().sqrtPriceX96 = (liquidity * Q96 * price) / (liquidity * Q96 + amount * price);
      });
      const mark = h.world.sent.length;
      const report = await h.round();
      const shown = placementsAsked(h, h.asked.length - 1)[0]!;
      expect(shown.entryBlockedBy).toBeUndefined();
      expect(shown.roomUsd).toBe(room);
      // The planner made the plan: the swap's estimated move stays where the liquidity read holds.
      expect(text(report)).not.toContain("where the pool's liquidity can change");
      expect(report.moved.map((r) => r.action)).toEqual(moves);
      if (says) {
        expect(text(report)).toMatch(says);
        await nothingSent(o, mark);
      } else {
        await addedInto(o);
        expect(h.world.openAllowances()).toEqual([]);
      }
    });
  }

  // The same thin pool, with the money free the only bound: the agent's own room after the swap holds the USDC left
  // and the HBAR the swap buys, valued at the price the swap is estimated to leave, as the read after it values them.
  for (const [free, moves] of [
    [1.72, []],
    [1.74, ['swap', 'enter']],
  ] as const) {
    it(`with the swap's own move of the price weighed, on a thin pool with ${free} USDC the only money free: ${moves.length === 0 ? 'no swap is sent' : 'the swap and the addition go in'}`, async () => {
      const h = makeHarness({ usdc: 40_000_000n });
      await h.signLeash();
      h.drill('B');
      h.model(ENTER);
      await h.round();
      const first = (await h.openPositions()).positions[0]!;
      const o: Opened = { h, serial: first.serial, liquidity: first.liquidity, tickLower: first.tickLower, tickUpper: first.tickUpper };
      expect((await h.round()).modelCalls).toBe(0);
      const pool = (): ReturnType<typeof h.world.poolOf> => h.world.poolOf(h.poolId);
      h.world.setTick(h.poolId, first.tickUpper - 61);
      h.model(STAY);
      await h.round();
      h.world.give(h.account, h.usdc, BigInt(Math.round(free * 1e6)) - h.world.tokenOf(h.usdc, h.account.evm));
      h.agent.state.bookHbarTinybar = '0';
      pool().liquidity = 2_500_000_000n;
      h.model(ENTER);
      afterCall(h, 1, () => {
        const swap = h.world.sent.at(-1)!.effect!;
        const sold = -(swap.tokenDeltas[h.usdc] ?? 0n);
        const liquidity = pool().liquidity + first.liquidity;
        const price = pool().sqrtPriceX96;
        const amount = (sold * 997n) / 1000n;
        pool().sqrtPriceX96 = (liquidity * Q96 * price) / (liquidity * Q96 + amount * price);
      });
      const mark = h.world.sent.length;
      const report = await h.round();
      const shown = placementsAsked(h, h.asked.length - 1)[0]!;
      expect(shown.entryBlockedBy).toBeUndefined();
      expect(shown.roomUsd).toBe(free);
      expect(report.moved.map((r) => r.action)).toEqual(moves);
      if (moves.length === 0) {
        expect(text(report)).toMatch(places);
        await nothingSent(o, mark);
      } else {
        await addedInto(o);
        expect(h.world.openAllowances()).toEqual([]);
      }
    });
  }

  // The weighing itself, asked again at the moment a real round asks it, on its own arguments changed: the round's
  // addition needs a swap that sells USDC, with a 30 HBAR reserve and HBAR held well above it.
  type Weighed = number | { roomUsd: number } | string;
  type First = { s: { wallet: TokenAmount[] } & Record<string, unknown> } & Record<string, unknown>;
  type Plan = { swap?: { give: TokenAmount; min: TokenAmount; venueId: string } } & Record<string, unknown>;
  type Weighing = { afterSwapWorthUsd(first: First, plan: Plan, adapter: unknown, shownRoom: number): Weighed };
  async function weighing(asks: (first: First, plan: Plan) => { first: First; shownRoom: number }[]): Promise<Weighed[]> {
    const o = await withRoom(3, { tune: { feeReserveTinybar: 30n * HBAR } });
    const { h } = o;
    paidIn(h);
    h.agent.state.bookHbarTinybar = '0';
    h.world.setHbar(h.account, 40n * HBAR);
    h.model(ENTER);
    const agent = h.agent as unknown as Weighing;
    const weigh = agent.afterSwapWorthUsd.bind(agent);
    const found: Weighed[] = [];
    const spy = vi.spyOn(agent, 'afterSwapWorthUsd').mockImplementation((first, plan, adapter, shownRoom) => {
      expect(plan.swap).toMatchObject({ give: { token: h.usdc }, min: { token: 'HBAR' } });
      for (const ask of asks(first, plan)) found.push(weigh(ask.first, plan, adapter, ask.shownRoom));
      return weigh(first, plan, adapter, shownRoom);
    });
    const report = await h.round();
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect(report.moved.map((r) => r.action)).toEqual(['swap', 'enter']);
    return found;
  }

  it('finds no more placed than the room the model was shown, where the leash and the money free leave more', async () => {
    const shown = 1.5;
    const [whole, placed] = await weighing((first) => [
      { first, shownRoom: Infinity },
      { first, shownRoom: shown },
    ]);
    expect(typeof whole).toBe('number');
    expect(whole as number).toBeGreaterThan(2);
    expect(typeof placed).toBe('number');
    expect(placed as number).toBeGreaterThan(1);
    expect(placed as number).toBeLessThanOrEqual(shown);
  });

  it('cuts the amounts it valued, with the HBAR side trimmed to what is held above the fee reserve after the swap', async () => {
    const room = 1.95;
    const [full, trimmed, placed] = await weighing((first, plan) => {
      const swap = plan.swap!;
      const bought = swap.min.amount;
      // What the swap's own steps are charged, without what it pays out.
      const fees = hbarSpent(callSteps([{ action: { kind: 'swap', venueId: swap.venueId, give: swap.give, min: { token: 'HBAR', amount: 0n } }, kind: 'pool' }]).filter((st) => !st.onLog), RATE);
      // After the swap the account would hold 85% of the HBAR it bought above the reserve.
      const held = 30n * HBAR + (bought * 85n) / 100n + fees - bought;
      const short = { ...first, s: { ...first.s, wallet: first.s.wallet.map((w) => (w.token === 'HBAR' ? { token: 'HBAR', amount: held } : w)) } };
      // A room of 65% of the room shown then binds, and the cut is of the trimmed amounts.
      return [
        { first, shownRoom: Infinity },
        { first: short, shownRoom: Infinity },
        { first: short, shownRoom: room },
      ];
    });
    expect(typeof trimmed).toBe('number');
    expect(trimmed as number).toBeLessThan((full as number) - 0.1);
    expect(typeof placed).toBe('number');
    expect(placed as number).toBeGreaterThan(1);
    expect(placed as number).toBeLessThanOrEqual(room);
  });
});

describe('HBAR for fees and for leaving', () => {
  it('is not spent on an addition: one that would leave too little to leave the pool is not made', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    // Enough for the addition's own steps, not for leaving afterwards as well.
    const steps = additionSteps(o, [{ token: h.usdc, amount: 20_000_000n }]);
    h.world.setHbar(h.account, hbarSpent(steps, RATE) + LEAVE - HBAR);
    h.model(ENTER);
    const mark = h.world.sent.length;
    const report = await h.round();
    expect(text(report)).toMatch(/after the entry the account would be \d+\.\d\d HBAR short of what leaving every placement and selling every holding costs; nothing moves/);
    await nothingSent(o, mark);
  });

  it("counts the venue's fee as it asks now, just under its ceiling: nothing is sent when that leaves leaving unpaid", async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    // With the venue's usual charge the addition and leaving afterwards are paid for, with 4 HBAR to spare.
    const steps = additionSteps(o, [{ token: h.usdc, amount: 20_000_000n }]);
    h.world.setHbar(h.account, hbarSpent(steps, RATE) + LEAVE + 4n * HBAR);
    // The venue's charge rises to just under the ceiling the adapter accepts: about 10 HBAR.
    h.world.mintFeeTinycents = 4_999_999_999n;
    h.model(ENTER);
    const mark = h.world.sent.length;
    const report = await h.round();
    expect(placementsAsked(h, h.asked.length - 1)[0]!.entryBlockedBy).toBeUndefined();
    expect(text(report)).toMatch(/the addition under call #\d+ is not started: .*; nothing is sent/);
    await nothingSent(o, mark);
  });

  for (const [what, fee, why] of [
    [
      'a few HBAR above its usual charge: its steps are paid for, leaving afterwards is not',
      2_000_000_000n,
      /the addition under call #\d+ is not started: after it the account would be \d+\.\d\d HBAR short of what leaving every placement and selling every holding costs; nothing is sent/,
    ],
    [
      'just under its ceiling: its steps themselves are not paid for',
      4_999_999_999n,
      /the addition under call #\d+ is not started: its \d+ transactions need about \d+\.\d\d HBAR held before the first .*, and the account holds \d+\.\d\d HBAR; nothing is sent/,
    ],
  ] as const) {
    it(`says which HBAR is short when the venue asks ${what}, and sends no swap`, async () => {
      const o = await opened();
      const { h } = o;
      paidIn(h);
      // With the venue's usual charge the addition and leaving afterwards are paid for, with 2 HBAR to spare.
      const steps = additionSteps(o, [{ token: h.usdc, amount: 20_000_000n }]);
      h.world.setHbar(h.account, hbarSpent(steps, RATE) + LEAVE + 2n * HBAR);
      h.world.mintFeeTinycents = fee;
      h.model(ENTER);
      const mark = h.world.sent.length;
      const report = await h.round();
      expect(placementsAsked(h, h.asked.length - 1)[0]!.entryBlockedBy).toBeUndefined();
      expect(text(report)).toMatch(why);
      await nothingSent(o, mark);
    });
  }

  it("is kept when the book's own HBAR pays for the addition and the venue asks a little more than its usual charge", async () => {
    const o = await opened();
    const { h } = o;
    // The book's own HBAR is the money free, and the wallet is tight: the round cuts what it places so that
    // leaving stays paid for at the venue's usual charge. The venue asks 2% more than that, as it does.
    h.agent.state.bookHbarTinybar = String(30n * HBAR);
    h.world.setHbar(h.account, 26n * HBAR);
    h.model(ENTER);
    const report = await h.round();
    expect(text(report)).not.toContain('is not started');
    expect(report.moved.map((r) => r.action)).toEqual(['swap', 'enter']);
    // The swap sold HBAR for the pool's other side.
    expect(hbarIn((report.moved[0] as PoolActionReceipt).spent)).toBeGreaterThan(0n);
    await addedInto(o);
    expect(h.world.hbarOf(h.account.evm)).toBeGreaterThanOrEqual(LEAVE);
    expect(h.world.openAllowances()).toEqual([]);
  });

  it('cuts the HBAR side when the swap cost more HBAR than planned, so that leaving stays paid for', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model(ENTER);
    // The swap goes through, and the account then holds 1 HBAR less than the planned addition and leaving need.
    afterCall(h, 1, () => {
      const bought = h.world.sent.at(-1)!.effect!.hbarDelta + h.world.sent.at(-1)!.effect!.feeTinybar;
      h.world.setHbar(h.account, bought + hbarSpent(sendSteps(o, 0n), RATE) + HBAR / 10n + LEAVE - HBAR);
    });
    const report = await h.round();
    expect(text(report)).toMatch(/the HBAR in the addition under call #\d+ is cut by \d+\.\d\d HBAR, so that leaving every placement afterwards stays paid for/);
    await addedInto(o);
    expect(h.world.hbarOf(h.account.evm)).toBeGreaterThanOrEqual(LEAVE);
    expect(h.world.openAllowances()).toEqual([]);
  });

  for (const [what, riseTo] of [
    ['as it was before the swap: the addition goes in', null],
    ['risen while the swap landed, to just under its ceiling: the addition is not sent and what the swap bought waits', 4_999_999_999n],
  ] as const) {
    it(`counts the venue's fee as the venue gives it after the swap, ${what}`, async () => {
      const o = await opened();
      const { h } = o;
      paidIn(h);
      h.model(ENTER);
      // After the swap the account holds what the addition needs at the venue's usual charge, and leaving
      // afterwards, with 2 HBAR to spare: less than the rise to about 10 HBAR, which is more than the HBAR side.
      let mark = 0;
      afterCall(h, 1, () => {
        const bought = h.world.sent.at(-1)!.effect!.hbarDelta + h.world.sent.at(-1)!.effect!.feeTinybar;
        h.world.setHbar(h.account, bought + hbarSpent(sendSteps(o, 0n), RATE) + LEAVE + 2n * HBAR);
        if (riseTo !== null) h.world.mintFeeTinycents = riseTo;
        mark = h.world.sent.length;
      });
      const report = await h.round();
      if (riseTo === null) {
        expect(report.moved.map((r) => r.action)).toEqual(['swap', 'enter']);
        await addedInto(o);
        return;
      }
      expect(report.moved.map((r) => r.action)).toEqual(['swap']);
      const unpaid = /the addition under call #\d+ is not sent: the HBAR held does not pay for it: its \d+ transactions need about (\d+\.\d\d) HBAR held before the first .*, and the account holds (\d+\.\d\d) HBAR; what the swap bought waits in the agent's own account/.exec(text(report));
      expect(unpaid).not.toBeNull();
      // What it needs counts the fee as the venue gives it now: about 9 HBAR above its usual charge, without which
      // the account would hold enough.
      const [need, holds] = [Number(unpaid![1]), Number(unpaid![2])];
      expect(need).toBeGreaterThan(holds);
      expect(need - 8.99).toBeLessThan(holds);
      // Nothing went out after the swap.
      expect(h.world.sent.slice(mark)).toEqual([]);
      expect(h.world.openAllowances()).toEqual([]);
      expect((await h.openPositions()).positions[0]!.liquidity).toBe(o.liquidity);
      expect(h.world.hbarOf(h.account.evm)).toBeGreaterThanOrEqual(LEAVE);
    });
  }

  it("holds the addition with the venue's reason when, asked again after the swap, the venue refuses it", async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model(ENTER);
    let mark = 0;
    afterCall(h, 1, () => {
      // The venue's fee rises above the ceiling the adapter accepts while the swap lands.
      h.world.mintFeeTinycents = 5_000_000_001n;
      mark = h.world.sent.length;
    });
    const report = await h.round();
    expect(report.moved.map((r) => r.action)).toEqual(['swap']);
    expect(text(report)).toMatch(/the addition under call #\d+ is not sent: the venue refuses it on a read made now \(the venue asks 5000000001 tinycents to mint; .*\); what the swap bought waits in the agent's own account/);
    expect(h.world.sent.slice(mark)).toEqual([]);
    expect(h.world.openAllowances()).toEqual([]);
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(o.liquidity);
  });

  it('sends no addition when the swap cost so much HBAR that leaving would be unpaid: what it bought waits', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model(ENTER);
    let after = 0n;
    afterCall(h, 1, () => {
      after = hbarSpent(sendSteps(o, 0n), RATE) + LEAVE - HBAR;
      h.world.setHbar(h.account, after);
    });
    const mark = h.world.sent.length;
    const report = await h.round();
    expect(report.moved.map((r) => r.action)).toEqual(['swap']);
    expect(text(report)).toMatch(/the addition under call #\d+ is not sent: .*; what the swap bought waits in the agent's own account/);
    // Only the swap went out: its allowance and the swap itself.
    expect(h.world.sent.slice(mark).map((s) => s.kind)).toEqual(['approve', 'call']);
    expect(h.world.hbarOf(h.account.evm)).toBe(after);
    const now = await h.openPositions();
    expect(now.positions[0]!.liquidity).toBe(o.liquidity);
  });
});

describe('HBAR for fees and for leaving, with a held token beside the pool', () => {
  withTokenPool();

  // Leaving the pool and selling the token needs more HBAR held than the node holds back for the gas of an
  // addition, so an addition that counted the venue's fee too low would go through and spend what leaving needs.
  const leaveBoth = hbarNeeded([...leaveSteps('pool', false), ...leaveSteps('token', true)], RATE);

  for (const [asked, before] of [
    ['as it asks before the swap', true],
    ['risen while the swap landed', false],
  ] as const) {
    it(`counts the venue's fee ${asked} in the checks after the swap: leaving both placements stays paid for`, async () => {
      const h = makeHarness({ usdc: 40_000_000n });
      h.extraRoutes.push(when([`/api/v1/tokens/${TOKEN}`], tokenRecord(TOKEN, 'OTHER')));
      await h.signLeash({ allowedVenues: [h.venueId, HOLDING] });
      drillBoth(h);
      h.model(both(ENTER, STAY));
      await h.round();
      const first = await h.openPositions();
      expect(first.count).toBe(1);
      const o: Opened = { h, ...first.positions[0]!, serial: first.serials[0]! };
      await h.round(); // the agent's own move is no news
      // HBAR of the book's own comes free, and the token is bought with it.
      h.agent.state.bookHbarTinybar = String(BigInt(h.agent.state.bookHbarTinybar) + 20n * HBAR);
      h.model(both(STAY, BUY));
      expect((await h.round()).moved.map((m) => `${m.action} ${m.venueId}`)).toEqual([`enter ${HOLDING}`]);
      const token = h.world.tokenOf(TOKEN, h.account.evm);
      expect(token).toBeGreaterThan(0n);
      await h.round();
      expect(leaveBoth).toBeGreaterThan(2_200_000n * h.world.gasPriceTinybar);

      paidIn(h);
      h.world.setHbar(h.account, 40n * HBAR);
      // The venue's charge is about 5 HBAR, 4 above its usual one.
      const fee = 2_500_000_000n;
      if (before) h.world.mintFeeTinycents = fee;
      h.model(both(ENTER, STAY));
      // After the swap the account holds what the addition's steps are counted at with the venue's usual charge,
      // and what leaving both placements needs, with a fifth of an HBAR to spare: far less than the 4 HBAR more the
      // venue asks. The steps are counted above what the stand-in charges for them, so the spare is kept small
      // enough that an addition sent whole, paying the venue what it asks, would leave less than leaving needs.
      afterCall(h, 1, () => {
        const swap = h.world.sent.at(-1)!.effect!;
        h.world.setHbar(h.account, swap.hbarDelta + swap.feeTinybar + hbarSpent(sendSteps(o, 0n), RATE) + leaveBoth + HBAR / 5n);
        if (!before) h.world.mintFeeTinycents = fee;
      });
      const report = await h.round();
      // The HBAR side is cut by what the venue asks above its usual charge, less the HBAR spare, and goes in.
      expect(report.moved.map((r) => `${r.action} ${r.venueId}`)).toEqual([`swap ${h.venueId}`, `enter ${h.venueId}`]);
      expect(text(report)).toMatch(/the HBAR in the addition under call #\d+ is cut by 3\.\d\d HBAR, so that leaving every placement afterwards stays paid for/);
      await addedInto(o);
      // What the chain stand-in holds after it: enough to leave the pool and sell the token.
      expect(h.world.hbarOf(h.account.evm)).toBeGreaterThanOrEqual(leaveBoth);
      expect(h.world.tokenOf(TOKEN, h.account.evm)).toBe(token);
      expect(h.world.openAllowances()).toEqual([]);
    });
  }
});

describe("the day's limit", () => {
  it('counts each addition as an entry: the first entry, two additions, and the third is refused', async () => {
    const o = await opened();
    const { h } = o;
    for (let i = 0; i < 2; i++) {
      paidIn(h, 10_000_000n);
      h.model(ENTER);
      const r = await h.round();
      expect(r.moved.map((m) => m.action)).toContain('enter');
      await h.round(); // the agent's own move is no news
    }
    expect(await reEnters(h)).toBe(3);
    const liquidity = (await h.openPositions()).positions[0]!.liquidity;
    paidIn(h, 10_000_000n);
    h.model(ENTER);
    const mark = h.world.sent.length;
    const third = await h.round();
    expect(text(third)).toContain('it was re-entered 2 times in the last 24 hours, the most a day allows; nothing moves');
    expect(await reEnters(h)).toBe(3);
    expect(h.world.sent.slice(mark)).toEqual([]);
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(liquidity);
  });
});

describe('the price and the range', () => {
  it('out of range: the range rule leaves, and the model is not asked', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.world.setTick(h.poolId, o.tickUpper + 120);
    const report = await h.round();
    expect(report.modelCalls).toBe(0);
    expect((await h.calls()).at(-1)!.decidedBy).toEqual({ by: 'rule', rule: 'range' });
    expect(report.moved.map((r) => r.action)).toContain('exit');
    expect(await reEnters(h)).toBe(1);
    expect((await h.openPositions()).count).toBe(0);
    expect(h.world.positionCount()).toBe(1);
  });

  for (const edge of ['lower', 'upper'] as const) {
    it(`at the ${edge} edge, inside the range but within the allowed move of it: no call is said`, async () => {
      const o = await opened();
      const { h } = o;
      h.world.setTick(h.poolId, edge === 'lower' ? o.tickLower + 20 : o.tickUpper - 20);
      paidIn(h);
      h.model(ENTER);
      const mark = h.world.sent.length;
      const report = await h.round();
      expect(report.modelCalls).toBeGreaterThan(0);
      const blocked = placementsAsked(h, h.asked.length - 1)[0]!.entryBlockedBy as string;
      expect(blocked).toContain('at the edge of its pool position');
      expect(text(report)).toContain(`but ${blocked}; nothing moves`);
      expect(await reEnters(h)).toBe(1);
      await nothingSent(o, mark);
    });
  }

  for (const [where, tick] of [
    ['out of its range', (o: Opened) => o.tickUpper + 120],
    ['into the margin at its edge', (o: Opened) => o.tickUpper - 20],
  ] as const) {
    it(`moved ${where} while the model was asked: no swap and no allowance is sent, and no second NFT`, async () => {
      const o = await opened();
      const { h } = o;
      paidIn(h);
      h.model(ENTER);
      whileAsked(h, () => h.world.setTick(h.poolId, tick(o)));
      const mark = h.world.sent.length;
      const report = await h.round();
      expect(text(report)).toMatch(/nothing is added to .* under call #\d+: on a read made now, .*; nothing is sent/);
      await nothingSent(o, mark);
    });
  }

  it('moved out of its range while the swap landed: the addition is not sent and what the swap bought waits', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model(ENTER);
    afterCall(h, 1, () => h.world.setTick(h.poolId, o.tickLower - 120));
    const report = await h.round();
    expect(report.moved.map((r) => r.action)).toEqual(['swap']);
    expect(text(report)).toMatch(/the addition under call #\d+ is not sent: on a read made now, its pool position is out of its range.*; what the swap bought waits in the agent's own account/);
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(o.liquidity);
    expect(h.world.positionCount()).toBe(1);
    expect(h.world.openAllowances()).toEqual([]);
  });
});

describe('the position the plan named', () => {
  for (const [what, change, why] of [
    [
      'left the account',
      (h: Harness, o: Opened): void => h.world.transferPosition(o.serial, h.world.accounts.get('0.0.5002')!, h.account),
      /no position of the agent's own is open in /,
    ],
    ['was joined by a second position of its own', (h: Harness): Promise<void> => secondOwn(h), /2 positions of the agent's own are open in /],
  ] as const) {
    it(`${what} while the swap landed: the addition is not sent and what the swap bought waits`, async () => {
      const o = await opened();
      const { h } = o;
      paidIn(h);
      h.model(ENTER);
      let mark = 0;
      afterCall(h, 1, async () => {
        await change(h, o);
        mark = h.world.sent.length;
      });
      const report = await h.round();
      expect(report.moved.map((r) => r.action)).toEqual(['swap']);
      expect(text(report)).toMatch(new RegExp(`the addition under call #\\d+ is not sent: ${why.source}.*; what the swap bought waits in the agent's own account`));
      expect(h.world.sent.slice(mark)).toEqual([]);
      expect(h.world.openAllowances()).toEqual([]);
      const raw = await h.world.call({ to: longZero(h.world.cfg.saucer.positionManager), data: positionManagerAbi.encodeFunctionData('positions', [o.serial]) });
      expect(BigInt(positionManagerAbi.decodeFunctionResult('positions', raw).liquidity)).toBe(o.liquidity);
    });
  }

  it("grew by another account's addition while the swap landed: the addition is held quietly, with no incident, and what the swap bought waits", async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model(ENTER);
    // The position manager takes an addition to any serial from anyone. Another account adds to the agent's
    // position while the swap lands: the plan named the liquidity it held before.
    let mark = 0;
    let grown = 0n;
    afterCall(h, 1, async () => {
      grown = await othersAddition(o);
      mark = h.world.sent.length;
    });
    const report = await h.round();
    expect(grown).toBeGreaterThan(o.liquidity);
    expect(report.moved.map((r) => r.action)).toEqual(['swap']);
    expect(text(report)).toMatch(
      new RegExp(`the addition under call #\\d+ is not sent: the position open in .* is ${o.serial} holding ${grown} between ticks .*; the plan was for ${o.serial} holding ${o.liquidity} between ticks .*; what the swap bought waits in the agent's own account`),
    );
    // A position that changed under the plan is caught by the agent's own read, not by a failed send: nothing goes on
    // the log as an incident.
    expect((await h.messages()).filter((m) => m.type === 'incident')).toEqual([]);
    expect(h.world.sent.slice(mark)).toEqual([]);
    expect(h.world.openAllowances()).toEqual([]);
    const now = await h.openPositions();
    expect(now.serials).toEqual([o.serial]);
    expect(now.positions[0]!.liquidity).toBe(grown);
  });

  it("grew by another account's addition after the venue checked it, with no swap needed: the addition is held quietly, with no incident", async () => {
    const o = await opened();
    const { h } = o;
    // As in the addition that needs no swap: the money free is in the range's own ratio at the price.
    const tick = TICK - 500;
    h.world.setTick(h.poolId, tick);
    const { amount0: usdcFree, amount1: hbarFree } = amountsForLiquidity(sqrtRatioAtTick(tick), sqrtRatioAtTick(o.tickLower), sqrtRatioAtTick(o.tickUpper), o.liquidity / 4n, false);
    h.world.give(h.account, h.usdc, usdcFree - h.world.tokenOf(h.usdc, h.account.evm));
    h.agent.state.bookHbarTinybar = String(hbarFree);
    h.model(ENTER);
    // The venue's check reads its fee last. The pool read that follows it is the agent's own read just before the
    // addition: another account adds to the position before that read is answered.
    const feeRead = factoryAbi.encodeFunctionData('mintFee');
    const slotRead = poolAbi.encodeFunctionData('slot0');
    const call = h.world.call.bind(h.world);
    let checked = false;
    let grown = 0n;
    let mark = 0;
    h.world.call = async (req) => {
      if (req.data === feeRead) checked = true;
      else if (checked && grown === 0n && req.data === slotRead) {
        grown = await othersAddition(o);
        mark = h.world.sent.length;
      }
      return call(req);
    };
    const report = await h.round();
    expect(grown).toBeGreaterThan(o.liquidity);
    expect(report.moved).toEqual([]);
    expect(text(report)).toMatch(
      new RegExp(`the addition under call #\\d+ is not sent: the position open in .* is ${o.serial} holding ${grown} between ticks .*; the plan was for ${o.serial} holding ${o.liquidity} between ticks`),
    );
    // Had the addition been sent, the venue would have refused it at the send, and that failed send is an incident.
    expect((await h.messages()).filter((m) => m.type === 'incident')).toEqual([]);
    expect(h.world.sent.slice(mark)).toEqual([]);
    expect(h.world.openAllowances()).toEqual([]);
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(grown);
  });
});

describe('the venue is asked before any swap', () => {
  it('two positions of its own open: no swap is sent', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model(ENTER);
    let mark = 0;
    whileAsked(h, async () => {
      await secondOwn(h);
      mark = h.world.sent.length;
    });
    const report = await h.round();
    expect(text(report)).toMatch(/nothing is added to .* under call #\d+: 2 positions of the agent's own are open in .*; nothing is sent/);
    expect(h.world.sent.slice(mark)).toEqual([]);
    expect(h.world.openAllowances()).toEqual([]);
    expect((await h.openPositions()).count).toBe(2);
  });

  it("the venue's fee above its ceiling: no swap is sent", async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.world.mintFeeTinycents = 5_000_000_001n;
    h.model(ENTER);
    const mark = h.world.sent.length;
    const report = await h.round();
    expect(text(report)).toMatch(/nothing is added to .* under call #\d+: the venue refuses it \(.*\); nothing is sent/);
    await nothingSent(o, mark);
  });
});

describe('the wait after money left for a reason other than price', () => {
  const alarm = [{ id: 'freeze', severity: 'alarm' as const, summary: 'USDC was frozen in the pool account', evidence: [{ what: 'The freeze transaction', url: FREEZE }] }];
  // The block where only the record of sent actions holds the call's exit: it does not say that money left.
  const notKnown = (seq: number): string => `call #${seq} sent or tried an exit on a allocation reason less than 6 hours ago, and the agent's record does not show that nothing left`;
  // What the tier gate keeps under a call.
  const keptFor = (h: Harness, seq: number) => (h.agent.state.tierExits ?? []).filter((e) => e.seq === seq);
  // Whether the done ledger on disk still holds the call's exit, as the action module keys it.
  const ledgerHolds = (h: Harness, seq: number): boolean => {
    const key = doneLedgerKey('testnet', TOPICS.calls, seq, 'exit');
    const lines = readFileSync(join(h.dir, 'data', 'done.testnet.jsonl'), 'utf8')
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as { op: string; key: string })
      .filter((l) => l.key === key);
    return lines.at(-1)?.op === 'add';
  };

  it('runs after a security PARTIAL, with a position still open, and the addition goes in once it is over', async () => {
    const o = await opened();
    const { h } = o;
    h.drill('B', alarm);
    h.model({ word: 'PARTIAL', fractionBps: 5000, kind: 'security', reason: 'A record shows USDC frozen in the pool account; less should sit there.', evidence: [FREEZE] });
    const out = await h.round();
    expect(out.moved.map((r) => r.action)).toEqual(['exit']);
    const half = (await h.openPositions()).positions[0]!;
    expect(half.serial).toBe(o.serial);

    h.advance(3_600_000);
    h.drill('B');
    paidIn(h);
    h.model(ENTER);
    const early = await h.round();
    expect(text(early)).toContain('took money out on a security reason less than 6 hours ago');
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(half.liquidity);

    h.advance(6 * 3_600_000);
    paidIn(h, 1_000_000n);
    h.model(ENTER);
    await h.round();
    await addedInto({ ...o, liquidity: half.liquidity });
  });

  it('runs after an allocation PARTIAL too', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model({ word: 'PARTIAL', fractionBps: 5000, kind: 'allocation', reason: 'Less should sit in this pool while its fees are this low.', evidence: [POOL_PAGE] });
    const out = await h.round();
    expect(out.moved.map((r) => r.action)).toEqual(['exit']);
    const half = (await h.openPositions()).positions[0]!;

    h.advance(3_600_000);
    paidIn(h);
    h.model(ENTER);
    const early = await h.round();
    expect(text(early)).toContain('took money out on a allocation reason less than 6 hours ago');
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(half.liquidity);
  });

  it('runs after an allocation PARTIAL that a price LEAVE followed: the price exit does not end it', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model({ word: 'PARTIAL', fractionBps: 5000, kind: 'allocation', reason: 'Less should sit in this pool while its fees are this low.', evidence: [POOL_PAGE] });
    await h.round();
    // The price leaves the range: the range rule takes the rest out, on a price reason.
    h.world.setTick(h.poolId, o.tickUpper + 120);
    const leave = await h.round();
    expect(leave.moved.map((r) => r.action)).toContain('exit');
    expect((await h.calls()).at(-1)!).toMatchObject({ word: 'LEAVE', kind: 'price' });
    expect((await h.openPositions()).count).toBe(0);

    h.world.setTick(h.poolId, TICK);
    h.advance(3_600_000);
    paidIn(h);
    h.model(ENTER);
    const early = await h.round();
    expect(text(early)).toContain('took money out on a allocation reason less than 6 hours ago');
    expect((await h.openPositions()).count).toBe(0);
  });

  it("runs after a PARTIAL a rule decided: the leash is cut, its caps rule takes the part above the cap out, and an addition inside the wait sends nothing", async () => {
    const o = await opened();
    const { h } = o;
    // The owner cuts the leash under what is placed: the caps rule takes the part above it out, with no model asked.
    await h.signLeash({ version: 2, maxTotalUsd: 30 });
    const cut = await h.round();
    expect(cut.moved.map((r) => r.action)).toEqual(['exit']);
    const partial = (await h.calls()).at(-1)!;
    expect(partial).toMatchObject({ word: 'PARTIAL', kind: 'allocation', decidedBy: { by: 'rule', rule: 'leash' } });
    const left = (await h.openPositions()).positions[0]!.liquidity;
    expect(left).toBeLessThan(o.liquidity);

    // An hour on, HBAR has fallen about 9%, well inside the range: what is left is worth less than the cut leash
    // allows, and dollars come in. Only a proposal of the agent's own raises a leash, so this is the room there is.
    h.world.setTick(h.poolId, TICK + 900);
    h.advance(3_600_000);
    paidIn(h);
    h.model(ENTER);
    const mark = h.world.sent.length;
    const early = await h.round();
    expect(early.modelCalls).toBeGreaterThan(0);
    // The leash in force leaves room there: the wait is what refuses the entry.
    const shown = placementsAsked(h, h.asked.length - 1)[0]!;
    expect(shown.roomUsd).toBeGreaterThan(1);
    expect(shown.entryBlockedBy).toBe(`call #${partial.seq} took money out on a allocation reason less than 6 hours ago`);
    expect(text(early)).toContain(`call #${partial.seq} took money out on a allocation reason less than 6 hours ago`);
    expect(h.world.sent.slice(mark)).toEqual([]);
    expect(h.world.openAllowances()).toEqual([]);
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(left);
  });

  it('does not run after an allocation PARTIAL said for a venue with nothing placed: no money left, and a first entry goes in', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model({ word: 'PARTIAL', fractionBps: 5000, kind: 'allocation', reason: 'Less should go to this pool while its fees are this low.', evidence: [POOL_PAGE] });
    const said = await h.round();
    expect(said.moved).toEqual([]);
    expect((await h.calls()).map((c) => `${c.word} ${c.kind}`)).toEqual(['PARTIAL allocation']);
    expect((await h.openPositions()).count).toBe(0);

    h.advance(3_600_000);
    h.drill('B');
    paidIn(h);
    h.model(ENTER);
    const entry = await h.round();
    expect(entry.modelCalls).toBeGreaterThan(0);
    expect(text(entry)).not.toContain('took money out');
    expect((await h.openPositions()).count).toBe(1);
  });

  it('does not run after an allocation PARTIAL whose exit did not go through: the addition goes in', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model({ word: 'PARTIAL', fractionBps: 5000, kind: 'allocation', reason: 'Less should sit in this pool while its fees are this low.', evidence: [POOL_PAGE] });
    // The node refuses the exit before it runs: the call is on the log, and nothing moved under it.
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    sender.contractCall = async () => {
      throw new TxFailed('INSUFFICIENT_PAYER_BALANCE', 'refused by the node before it ran', null, true);
    };
    const refused = await h.round();
    sender.contractCall = real;
    expect(refused.moved).toEqual([]);
    expect((await h.calls()).at(-1)!).toMatchObject({ word: 'PARTIAL', kind: 'allocation' });
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(o.liquidity);

    h.advance(3_600_000);
    h.model(ENTER);
    const entry = await h.round();
    expect(text(entry)).not.toContain('took money out');
    await addedInto(o);
  });

  it('does not run after an allocation PARTIAL whose exit the venue refused before anything was sent: the addition goes in', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model({ word: 'PARTIAL', fractionBps: 5000, kind: 'allocation', reason: 'Less should sit in this pool while its fees are this low.', evidence: [POOL_PAGE] });
    // The venue turns the exit away before it sends anything, as it does when it finds no open position.
    const execute = SaucerV2Adapter.prototype.execute;
    const spy = vi.spyOn(SaucerV2Adapter.prototype, 'execute').mockImplementation(async function (this: SaucerV2Adapter, action, callSeq) {
      if (action.kind === 'exit') throw new VenueRefused('no-position', `no open position in ${this.ref.id}`);
      return execute.call(this, action, callSeq);
    });
    const mark = h.world.sent.length;
    let refused: Awaited<ReturnType<typeof h.round>>;
    try {
      refused = await h.round();
    } finally {
      spy.mockRestore();
    }
    expect(refused.moved).toEqual([]);
    expect(h.world.sent.slice(mark)).toEqual([]);
    const partial = (await h.calls()).at(-1)!;
    expect(partial).toMatchObject({ word: 'PARTIAL', kind: 'allocation' });
    // The module wrote the call's exit down before the send and took it back on the venue's refusal.
    expect(ledgerHolds(h, partial.seq)).toBe(false);
    expect(readFileSync(join(h.dir, 'data', 'done.testnet.jsonl'), 'utf8')).toContain(doneLedgerKey('testnet', TOPICS.calls, partial.seq, 'exit'));

    h.advance(3_600_000);
    h.model(ENTER);
    const entry = await h.round();
    expect(text(entry)).not.toContain(`call #${partial.seq}`);
    await addedInto(o);
  });

  it('runs after an allocation PARTIAL whose exit went through while its receipt did not reach the log', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model({ word: 'PARTIAL', fractionBps: 5000, kind: 'allocation', reason: 'Less should sit in this pool while its fees are this low.', evidence: [POOL_PAGE] });
    const log = h.parts.log!;
    const publish = log.publish.bind(log);
    log.publish = async (msg, opts) => {
      if (msg.type === 'receipt') throw new Error('the consensus service refused the message');
      return publish(msg, opts);
    };
    const out = await h.round();
    log.publish = publish;
    expect(out.moved.map((r) => r.action)).toEqual(['exit']);
    const partial = (await h.calls()).at(-1)!;
    expect(partial).toMatchObject({ word: 'PARTIAL', kind: 'allocation' });
    expect((await h.messages()).some((m) => m.type === 'receipt' && m.callSeq === partial.seq)).toBe(false);
    const half = (await h.openPositions()).positions[0]!;

    h.advance(3_600_000);
    paidIn(h);
    h.model(ENTER);
    const early = await h.round();
    expect(text(early)).toContain(`call #${partial.seq} took money out on a allocation reason less than 6 hours ago`);
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(half.liquidity);
  });

  it('runs after a PARTIAL whose exit landed with no receipt and was booked from the chain', async () => {
    const o = await opened({}, { maxUsdByGrade: { A: 500, B: 300, C: 10, D: 0 } });
    const { h } = o;
    // The grade slips to C: the leash's rule takes out the part above C's cap, the exit lands, and its receipt is lost.
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    let landed: TxOutcome | undefined;
    sender.contractCall = async (req) => {
      sender.contractCall = real;
      landed = await real(req);
      throw new TxFailed('TimeoutError', 'no receipt', landed.txId);
    };
    h.drill('C');
    const sending = await h.round();
    expect(sending.moved).toEqual([]);
    const partial = (await h.calls()).at(-1)!;
    expect(partial).toMatchObject({ word: 'PARTIAL', kind: 'allocation', decidedBy: { by: 'rule', rule: 'leash' } });
    const left = (await h.openPositions()).positions[0]!.liquidity;
    expect(left).toBeLessThan(o.liquidity);
    // The next round learns from the mirror node that the exit went through: it is booked from the chain, with no
    // receipt on the log, and money is held until the owner looks.
    h.drill('C');
    const learned = await h.round();
    expect(text(learned)).toContain(`booked from the chain's record of ${landed!.txId}`);
    expect((await h.messages()).some((m) => m.type === 'receipt' && m.callSeq === partial.seq)).toBe(false);
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'resolved', note: 'looked at it; the book is as the chain shows', at: h.now().toISOString() });
    h.advance(1000);

    h.drill('B');
    paidIn(h);
    h.model(ENTER);
    const early = await h.round();
    expect(text(early)).toContain(`call #${partial.seq} took money out on a allocation reason less than 6 hours ago`);
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(left);
  });

  it("runs after a PARTIAL whose exit landed with no receipt and whose record the mirror node did not give, so it could not be booked", async () => {
    const o = await opened({}, { maxUsdByGrade: { A: 500, B: 300, C: 36, D: 0 } });
    const { h } = o;
    // The grade slips to C: the leash's rule takes out the part above C's cap, the exit lands, and its receipt is lost.
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    let landed: TxOutcome | undefined;
    sender.contractCall = async (req) => {
      sender.contractCall = real;
      landed = await real(req);
      throw new TxFailed('TimeoutError', 'no receipt', landed.txId);
    };
    h.drill('C');
    const sending = await h.round();
    expect(sending.moved).toEqual([]);
    const partial = (await h.calls()).at(-1)!;
    expect(partial).toMatchObject({ word: 'PARTIAL', kind: 'allocation', decidedBy: { by: 'rule', rule: 'leash' } });
    const left = (await h.openPositions()).positions[0]!.liquidity;
    expect(left).toBeLessThan(o.liquidity);
    // The next round sees the exit's own transaction among those that moved money, but the mirror node does not give
    // that transaction's record: what it moved is not booked, and money is held until the owner looks.
    const chain = h.parts.chain;
    const get = chain.get.bind(chain);
    chain.get = (async (path: string) => {
      if (/^\/api\/v1\/transactions\/[^?]/.test(path)) throw new Error('mirror node: 503');
      return get(path);
    }) as typeof chain.get;
    h.drill('C');
    const learned = await h.round();
    chain.get = get;
    expect(text(learned)).toContain(`under call #${partial.seq} went through with no receipt and could not be booked from the chain`);
    expect(text(learned)).toContain('money is held');
    expect(text(learned)).not.toContain(`booked from the chain's record of ${landed!.txId}`);
    expect((await h.messages()).some((m) => m.type === 'receipt' && m.callSeq === partial.seq)).toBe(false);
    // Nothing is kept for the tier gate under the call: only an exit booked from the chain is.
    expect(keptFor(h, partial.seq)).toEqual([]);
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'resolved', note: 'looked at it on the chain', at: h.now().toISOString() });
    h.advance(1000);

    paidIn(h);
    h.model(ENTER);
    const mark = h.world.sent.length;
    const early = await h.round();
    expect(text(early)).toContain('the owner marked the unknown send resolved');
    // The done ledger still holds the call's exit: it was sent, and nothing on record shows that nothing left.
    expect(text(early)).toContain(notKnown(partial.seq));
    expect(text(early)).not.toContain('took money out');
    expect(h.world.sent.slice(mark)).toEqual([]);
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(left);
    expect(keptFor(h, partial.seq)).toEqual([]);
  });

  // The grade slips to C: the leash's rule takes out the part above C's cap, and the exit lands. Its send then fails
  // in a way that says nothing of whether it ran, so money is held the next round until the owner looks.
  for (const [what, txId, listing] of [
    ['whose exit landed while the network gave no answer and no transaction id', false, true],
    ["whose exit landed with its transaction's id, while the mirror node could not list the agent's transactions", true, false],
  ] as const) {
    it(`runs after a PARTIAL ${what}, once the owner marks the hold resolved`, async () => {
      const o = await opened({}, { maxUsdByGrade: { A: 500, B: 300, C: 36, D: 0 } });
      const { h } = o;
      const sender = h.parts.sender!;
      const real = sender.contractCall.bind(sender);
      sender.contractCall = async (req) => {
        sender.contractCall = real;
        const landed = await real(req);
        // As the real sender reports it: a submit that timed out gives no answer and no transaction id; a receipt
        // that never came gives the transaction's id.
        throw txId ? new TxFailed('TIMEOUT', 'no receipt', landed.txId) : new TxFailed('TIMEOUT', 'no answer from the network on whether it ran', null);
      };
      h.drill('C');
      const sending = await h.round();
      expect(sending.moved).toEqual([]);
      const partial = (await h.calls()).at(-1)!;
      expect(partial).toMatchObject({ word: 'PARTIAL', kind: 'allocation', decidedBy: { by: 'rule', rule: 'leash' } });
      const left = (await h.openPositions()).positions[0]!.liquidity;
      expect(left).toBeLessThan(o.liquidity);
      expect(h.agent.state.unsettled?.txId === undefined).toBe(!txId);

      const chain = h.parts.chain;
      const get = chain.get.bind(chain);
      if (!listing) {
        chain.get = (async (path: string) => {
          if (path.startsWith('/api/v1/transactions?account.id=')) throw new Error('mirror node: 503');
          return get(path);
        }) as typeof chain.get;
      }
      h.drill('C');
      const learned = await h.round();
      chain.get = get;
      expect(text(learned)).toContain('money is held');
      if (!listing) expect(text(learned)).toContain('the mirror node could not say what became of it');
      await h.ownerLog.publish({ v: 1, type: 'approval', what: 'resolved', note: 'looked at it on the chain', at: h.now().toISOString() });
      h.advance(1000);

      h.drill('B');
      paidIn(h);
      h.model(ENTER);
      const mark = h.world.sent.length;
      const early = await h.round();
      expect(text(early)).toContain('the owner marked the unknown send resolved');
      expect(text(early)).toContain(notKnown(partial.seq));
      expect(text(early)).not.toContain('took money out');
      expect(h.world.sent.slice(mark)).toEqual([]);
      expect((await h.openPositions()).positions[0]!.liquidity).toBe(left);
      // The resolve keeps nothing for the tier gate under the call.
      expect(keptFor(h, partial.seq)).toEqual([]);
    });
  }

  // The grade slips to C and the leash's rule says PARTIAL. Its send times out naming the id the network was to
  // take, and the network never took it: nothing moved. Another transaction of the agent's account moved money
  // meanwhile with no receipt on the log, so money is held until the owner looks.
  for (const restart of [false, true]) {
    it(`runs after a PARTIAL whose exit never landed, once the owner resolves a hold another transaction raised${restart ? ', in a process started again on the same disk' : ''}: the call sent an exit, and no exit is kept for the tier gate`, async () => {
      const o = await opened({}, { maxUsdByGrade: { A: 500, B: 300, C: 36, D: 0 } });
      const { h } = o;
      const sender = h.parts.sender!;
      const real = sender.contractCall.bind(sender);
      sender.contractCall = async () => {
        sender.contractCall = real;
        throw new TxFailed('TIMEOUT', 'no receipt', `${h.account.id}@${Math.floor(h.now().getTime() / 1000)}.999999999`);
      };
      h.drill('C');
      const sending = await h.round();
      expect(sending.moved).toEqual([]);
      const partial = (await h.calls()).find((c) => c.word === 'PARTIAL')!;
      expect(partial).toMatchObject({ kind: 'allocation', decidedBy: { by: 'rule', rule: 'leash' } });
      expect((await h.openPositions()).positions[0]!.liquidity).toBe(o.liquidity);
      expect(ledgerHolds(h, partial.seq)).toBe(true);

      const sec = Math.floor(h.now().getTime() / 1000);
      h.world.extraTransactions.push({
        transaction_id: `${h.account.id}-${sec}-000000777`,
        consensus_timestamp: `${sec}.000000777`,
        parent_consensus_timestamp: null,
        nonce: 0,
        scheduled: false,
        name: 'CONTRACTCALL',
        result: 'SUCCESS',
        charged_tx_fee: 500_000,
        transfers: [
          { account: h.account.id, amount: 1_000_000_000 - 500_000 },
          { account: '0.0.802', amount: 500_000 },
          { account: '0.0.1234', amount: -1_000_000_000 },
        ],
        token_transfers: [],
        nft_transfers: [],
      });
      h.drill('C');
      const learned = await h.round();
      expect(text(learned)).toContain('money is held');
      expect(keptFor(h, partial.seq)).toEqual([]);
      await h.ownerLog.publish({ v: 1, type: 'approval', what: 'resolved', note: 'looked at it on the chain', at: h.now().toISOString() });
      h.advance(1000);
      if (restart) h.restart();

      h.drill('B');
      paidIn(h);
      h.model(ENTER);
      const mark = h.world.sent.length;
      const early = await h.round();
      expect(text(early)).toContain('the owner marked the unknown send resolved');
      expect(text(early)).toContain(notKnown(partial.seq));
      expect(text(early)).not.toContain('took money out');
      expect(placementsAsked(h, h.asked.length - 1)[0]!.entryBlockedBy).toBe(notKnown(partial.seq));
      expect(h.world.sent.slice(mark)).toEqual([]);
      expect((await h.openPositions()).positions[0]!.liquidity).toBe(o.liquidity);
      expect(keptFor(h, partial.seq)).toEqual([]);
    });
  }

  it('runs after a security PARTIAL said for a venue with nothing placed, as before', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B', alarm);
    h.model({ word: 'PARTIAL', fractionBps: 5000, kind: 'security', reason: 'A record shows USDC frozen in the pool account; less should go there.', evidence: [FREEZE] });
    const said = await h.round();
    expect(said.moved).toEqual([]);
    expect((await h.calls()).map((c) => `${c.word} ${c.kind}`)).toEqual(['PARTIAL security']);

    h.advance(3_600_000);
    h.drill('B');
    paidIn(h);
    h.model(ENTER);
    const early = await h.round();
    expect(text(early)).toContain('took money out on a security reason less than 6 hours ago');
    expect((await h.openPositions()).count).toBe(0);
  });
});

describe('a round that changes under the addition', () => {
  it('adds nothing when the owner orders exit-only while the model is asked', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model(ENTER);
    whileAsked(h, async () => {
      await h.ownerLog.publish({ v: 1, type: 'approval', what: 'exit-only', note: 'stop', at: h.now().toISOString() });
      h.advance(1000);
    });
    const mark = h.world.sent.length;
    const report = await h.round();
    expect(text(report)).toContain('the leash is exit-only');
    expect(await reEnters(h)).toBe(1);
    await nothingSent(o, mark);
  });

  for (const [what, change, why] of [
    [
      'the owner orders exit-only',
      async (h: Harness): Promise<void> => {
        await h.ownerLog.publish({ v: 1, type: 'approval', what: 'exit-only', note: 'stop', at: h.now().toISOString() });
        h.advance(1000);
      },
      'the leash is exit-only',
    ],
    ['the owner cuts the leash', (h: Harness): Promise<void> => h.signLeash({ version: 2, maxTotalUsd: 450 }), 'the leash in force is version 2, and the round planned under version 1'],
  ] as const) {
    it(`sends no addition when ${what} while the swap lands: only the swap moves, and what it bought waits`, async () => {
      const o = await opened();
      const { h } = o;
      paidIn(h);
      h.model(ENTER);
      // The leash is read again only after the swap: every check on the reads made now lets the addition in.
      let mark = 0;
      afterCall(h, 1, async () => {
        await change(h);
        mark = h.world.sent.length;
      });
      const report = await h.round();
      expect(report.moved.map((r) => r.action)).toEqual(['swap']);
      expect(text(report)).toMatch(new RegExp(`${why}: the addition under call #\\d+ is not sent; what the swap bought waits in the agent's own account`));
      expect(h.world.sent.slice(mark)).toEqual([]);
      expect(h.world.openAllowances()).toEqual([]);
      const now = await h.openPositions();
      expect(now.serials).toEqual([o.serial]);
      expect(now.positions[0]!.liquidity).toBe(o.liquidity);
    });
  }

  it('adds nothing under a policy fingerprint that differs', async () => {
    const o = await opened();
    const { h } = o;
    await h.ownerLog.publish({ v: 1, type: 'policy', hash: `sha256:${'cd'.repeat(32)}`, at: h.now().toISOString() });
    h.advance(1000);
    paidIn(h);
    h.model(ENTER);
    const mark = h.world.sent.length;
    const report = await h.round();
    expect(text(report)).toContain('the policy fingerprint on the log is missing or differs');
    expect(await reEnters(h)).toBe(1);
    await nothingSent(o, mark);

    await h.ownerLog.publish({ v: 1, type: 'policy', hash: POLICY_HASH, at: h.now().toISOString() });
    h.advance(1000);
    paidIn(h, 1_000_000n);
    h.model(ENTER);
    await h.round();
    await addedInto(o);
  });

  it('adds nothing under a hold', async () => {
    const o = await opened();
    const { h } = o;
    // A process that died while sending: the mark on disk, and on the chain a send with no receipt.
    const sec = Math.floor(h.now().getTime() / 1000);
    h.agent.state.unsettled = { callSeq: 900, venueId: h.venueId, action: 'swap', since: h.now().toISOString(), before: 0 };
    h.agent.save();
    h.world.extraTransactions.push({ transaction_id: `${h.account.id}-${sec}-000000001`, name: 'CONTRACTCALL', result: 'SUCCESS', consensus_timestamp: `${sec}.000000002` });
    h.restart();
    paidIn(h);
    h.model(ENTER);
    const mark = h.world.sent.length;
    const report = await h.round();
    expect(h.agent.state.held).toBeDefined();
    expect(text(report)).toContain('nothing goes in until that is known');
    expect(await reEnters(h)).toBe(1);
    await nothingSent(o, mark);
  });

  it('a process that died after the swap: nothing more under that call, then one addition under a new call', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model(ENTER);
    // The swap goes through; the process dies as the addition is being sent, before it reaches the network.
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    let calls = 0;
    sender.contractCall = async (req) => {
      calls += 1;
      if (calls === 2) throw new Error('the process was killed here');
      return real(req);
    };
    await h.round().catch(() => undefined);
    sender.contractCall = real;
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(o.liquidity);

    h.restart();
    const waiting = await h.round();
    expect(waiting.moved).toEqual([]);
    expect(text(waiting)).toContain('may still land');
    h.advance(5 * 60_000);
    h.model(ENTER);
    const report = await h.round();
    expect(text(report)).toContain('so it did not go through');
    const entries = (await h.calls()).filter((c) => c.word === 'RE-ENTER');
    expect(entries).toHaveLength(3);
    expect(report.moved.map((r) => r.action)).toContain('enter');
    expect(report.moved.every((r) => r.callSeq === entries[2]!.seq)).toBe(true);
    await addedInto(o);
  });

  it('an addition that landed with its reply lost: a hold, no second addition, and the liquidity raised once', async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model(ENTER);
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    let calls = 0;
    sender.contractCall = async (req) => {
      calls += 1;
      const out = await real(req);
      if (calls === 2) throw new Error('the process was killed here');
      return out;
    };
    await h.round().catch(() => undefined);
    sender.contractCall = real;
    const landed = await addedInto(o);

    // The next process finds the addition on the chain with no receipt: it holds, and the model's RE-ENTER
    // puts nothing in.
    h.restart();
    h.advance(5 * 60_000);
    h.model(ENTER);
    const held = await h.round();
    expect(text(held)).toContain('money is held');
    expect(text(held)).toContain('nothing goes in until that is known');
    expect(h.answers).toEqual([]);
    expect(held.moved).toEqual([]);
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(landed);

    // Once the owner marks it resolved, the call that made it is not run again; the model keeps the venue as it is.
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'resolved', note: 'the addition went through; the position is as the chain shows', at: h.now().toISOString() });
    h.advance(1000);
    h.model(STAY);
    const freed = await h.round();
    expect(h.agent.state.held).toBeUndefined();
    expect(freed.modelCalls).toBe(1);
    expect(h.answers).toEqual([]);
    expect(freed.moved.filter((r) => r.action === 'enter')).toEqual([]);
    expect(await reEnters(h)).toBe(2);
    const now = await h.openPositions();
    expect(now.serials).toEqual([o.serial]);
    expect(now.positions[0]!.liquidity).toBe(landed);
    expect(h.world.positionCount()).toBe(1);
  });

  it('adds nothing while a market about the venue is open', async () => {
    const o = await opened({ features: ['market'] });
    const { h } = o;
    h.drill('B', [{ id: 'talk', severity: 'unusual', summary: 'A post claims the pool will be paused within the hour', evidence: [{ what: 'The post', url: FREEZE }] }]);
    h.model({
      word: 'PARTIAL',
      fractionBps: 2000,
      kind: 'security',
      reason: 'A claim of a pause is on record, with nothing yet to confirm it.',
      evidence: [FREEZE],
      unsure: { question: 'Will the pool be paused within the hour?', settlesBy: 'the pool contract record on the mirror node', chancePct: 40 },
    });
    await h.round();
    expect(h.fakeMarket.sent.map((s) => s.fn)).toEqual(['open']);
    const half = (await h.openPositions()).positions[0]!;
    h.drill('B');
    await h.round(); // the agent's own move is no news
    paidIn(h);
    h.model(ENTER);
    const mark = h.world.sent.length;
    const report = await h.round();
    expect(placementsAsked(h, h.asked.length - 1)[0]!.entryBlockedBy).toBe('a market about it is open');
    // The answer check itself refuses a RE-ENTER while the question is open.
    expect(text(report)).toContain('RE-ENTER while a question about that venue is still open');
    expect(await reEnters(h)).toBe(1);
    expect(h.world.sent.slice(mark)).toEqual([]);
    expect((await h.openPositions()).positions[0]!.liquidity).toBe(half.liquidity);
  });
});

describe('a dry run', () => {
  it('plans the addition into the open position, naming its serial, liquidity and range, and sends nothing', async () => {
    const o = await opened();
    const { h } = o;
    (h.parts as { dryRun: boolean }).dryRun = true;
    paidIn(h);
    h.model(ENTER);
    const mark = h.world.sent.length;
    const report = await h.round();
    const entry = report.wouldDo.find((w) => w.call.word === 'RE-ENTER')!;
    expect(entry.actions.map((a) => a.kind)).toEqual(['swap', 'enter']);
    expect(entry.actions[1]).toMatchObject({
      kind: 'enter',
      into: { tokenSerial: o.serial, liquidity: o.liquidity },
      range: { tickLower: o.tickLower, tickUpper: o.tickUpper },
    });
    await nothingSent(o, mark);
  });
});

describe('what the model is shown', () => {
  it("for an open pool in its range with room: no block, the room, and the addition's own fees and cost", async () => {
    const o = await opened();
    const { h } = o;
    paidIn(h);
    h.model(STAY);
    const report = await h.round();
    const [shown] = placementsAsked(h, h.asked.length - 1);
    expect(shown).not.toHaveProperty('entryBlockedBy');
    expect(shown!.roomUsd).toBe(20);
    expect(shown!.addFeesPerDayUsd).toBe(0); // no fee income is on record for the drill's pool
    const cost = shown!.addCostUsd as number;
    // The addition alone: its swap of part of the $20 at the pool's 0.3%, its steps and the venue's charge; no leaving.
    expect(cost).toBeGreaterThan(0);
    expect(cost).toBeLessThan(shown!.moveCostUsd as number);
    expect(text(report)).toContain(`an addition's fees $0/day and cost $${cost}`);
    // The record of the answer keeps what the model was shown, the addition's figures with it.
    const records = readFileSync(join(h.parts.dataDir, 'model-answers.testnet.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as AnswerRecord);
    expect(records.at(-1)!.shown).toEqual({ grade: 'B', placedUsd: shown!.placedUsd, roomUsd: 20, feesPerDayUsd: 0, moveCostUsd: shown!.moveCostUsd, addFeesPerDayUsd: 0, addCostUsd: cost });
  });

  for (const [pays, setUp] of [
    ['USDC: the swap sells USDC for HBAR, under an allowance', (h: Harness) => paidIn(h)],
    [
      "HBAR: the swap sells the book's own HBAR for USDC, sent with the call and under no allowance",
      (h: Harness) => {
        h.agent.state.bookHbarTinybar = String(30n * HBAR);
        h.world.setHbar(h.account, 26n * HBAR);
      },
    ],
  ] as const) {
    it(`costs an addition whose swap pays ${pays} as the steps its own plan sends`, async () => {
      const o = await opened();
      const { h } = o;
      // A dry run plans the addition from the same read the figures are made on, and shows the plan.
      (h.parts as { dryRun: boolean }).dryRun = true;
      setUp(h);
      h.model(ENTER);
      const report = await h.round();
      const actions = report.wouldDo.find((w) => w.call.word === 'RE-ENTER')!.actions;
      expect(actions.map((a) => a.kind)).toEqual(['swap', 'enter']);
      const swap = actions[0]!;
      if (swap.kind !== 'swap') throw new Error('the plan has no swap');
      expect(swap.give.token).toBe(pays.startsWith('USDC') ? h.usdc : 'HBAR');
      // The steps the addition sends when it goes through, each with what it is charged and the venue's charge on
      // the call that adds; the messages on the log and the take-backs are left out, as the cost of a whole move
      // leaves them out. Then the pool's 0.3% on what the swap sells, at the round's prices.
      const sent = callSteps(actions.map((action) => ({ action, kind: 'pool' as const }))).filter((st) => !st.onLog && !st.onlyIfFails);
      expect(sent.map((st) => st.what)).toEqual([
        ...(swap.give.token === 'HBAR' ? [] : ['the allowance for the swap']),
        'the swap',
        'an allowance for the position',
        'adding to the position',
      ]);
      const hbarUsd = 1 / priceToken1PerToken0(h.world.poolOf(h.poolId).sqrtPriceX96, 6, 8);
      const swappedUsd = swap.give.token === 'HBAR' ? (Number(swap.give.amount) / 1e8) * hbarUsd : Number(swap.give.amount) / 1e6;
      const expected = sent.reduce((sum, st) => sum + st.chargeUsd + (st.venueUsd ?? 0), 0) + swappedUsd * 0.003;
      const shown = placementsAsked(h, h.asked.length - 1)[0]!.addCostUsd as number;
      // The figure is shown to four places.
      expect(Math.abs(shown - expected)).toBeLessThanOrEqual(0.00005 + 1e-9);
    });
  }

  it("with fee income on record: the addition's fees are the position's, scaled by what it adds over what is placed", async () => {
    // Thirty finished days of trading on record for the pool.
    const o = await opened({}, {}, (h) => {
      const day = 86_400;
      const today = Math.floor(h.now().getTime() / 1000 / day) * day;
      const bars = Array.from({ length: 30 }, (_, i) => ({ startTimestampSeconds: today - (30 - i) * day, timestampSeconds: 0, close: 20, closeUsd: 0.05, volumeUsd: '500000', tvlUsd: '70000', liquidityUsd: '70000' }));
      h.extraRoutes.push(when(['api.saucerswap.finance/v2/pools/conversionRates/'], bars));
    });
    const { h } = o;
    paidIn(h);
    h.model(STAY);
    await h.round();
    const [shown] = placementsAsked(h, h.asked.length - 1);
    const fees = shown!.feesPerDayUsd as number;
    expect(fees).toBeGreaterThan(0);
    // The shown figures are rounded, so the check is to the cent.
    expect(shown!.addFeesPerDayUsd).toBeCloseTo((fees * 20) / (shown!.placedUsd as number), 2);
  });

  it("sizes the addition's fee income on what code would place, which the HBAR kept for leaving holds below the room", async () => {
    // Thirty finished days of trading on record for the pool.
    const o = await opened({}, {}, (h) => {
      const day = 86_400;
      const today = Math.floor(h.now().getTime() / 1000 / day) * day;
      const bars = Array.from({ length: 30 }, (_, i) => ({ startTimestampSeconds: today - (30 - i) * day, timestampSeconds: 0, close: 20, closeUsd: 0.05, volumeUsd: '500000', tvlUsd: '70000', liquidityUsd: '70000' }));
      h.extraRoutes.push(when(['api.saucerswap.finance/v2/pools/conversionRates/'], bars));
    });
    const { h } = o;
    // A dry run plans the addition from the same read the figures are made on, and shows the plan.
    (h.parts as { dryRun: boolean }).dryRun = true;
    // The book's own HBAR is the money free, and the wallet is tight: what goes in is cut so that leaving stays
    // paid for, to less than the room the leash leaves.
    h.agent.state.bookHbarTinybar = String(30n * HBAR);
    h.world.setHbar(h.account, 26n * HBAR);
    h.model(ENTER);
    const report = await h.round();
    const actions = report.wouldDo.find((w) => w.call.word === 'RE-ENTER')!.actions;
    const [swap, enter] = actions;
    if (swap?.kind !== 'swap' || enter?.kind !== 'enter') throw new Error('the plan is not a swap and an addition');
    expect(swap.give.token).toBe('HBAR');
    // What the plan gives: the HBAR the swap sells and the HBAR the addition takes, and any USDC beyond what the
    // swap buys, at the round's prices.
    const hbarUsd = 1 / priceToken1PerToken0(h.world.poolOf(h.poolId).sqrtPriceX96, 6, 8);
    const usdcGiven = (enter.give.find((g) => g.token === h.usdc)?.amount ?? 0n) - swap.min.amount;
    const giveUsd = (Number(swap.give.amount + hbarIn(enter.give)) / 1e8) * hbarUsd + Number(usdcGiven) / 1e6;
    const [shown] = placementsAsked(h, h.asked.length - 1);
    const [fees, placed, room] = [shown!.feesPerDayUsd as number, shown!.placedUsd as number, shown!.roomUsd as number];
    expect(fees).toBeGreaterThan(0);
    expect(giveUsd).toBeLessThan(room - 5);
    // The position's fees scaled by what would go in, not by the room: the two differ here by dollars a day. The
    // shown figures are rounded, so the check is to the cent.
    const added = shown!.addFeesPerDayUsd as number;
    expect(Math.abs(added - (fees * giveUsd) / placed)).toBeLessThan(0.01);
    expect((fees * room) / placed - added).toBeGreaterThan(1);
    // The cost is that of the same plan: its steps, and the pool's 0.3% on what its swap sells. A swap sized on the
    // room would sell dollars more, and cost more by cents.
    const sent = callSteps(actions.map((action) => ({ action, kind: 'pool' as const }))).filter((st) => !st.onLog && !st.onlyIfFails);
    const swappedUsd = (Number(swap.give.amount) / 1e8) * hbarUsd;
    const expected = sent.reduce((sum, st) => sum + st.chargeUsd + (st.venueUsd ?? 0), 0) + swappedUsd * 0.003;
    // The figure is shown to four places.
    expect(Math.abs((shown!.addCostUsd as number) - expected)).toBeLessThanOrEqual(0.00005 + 1e-9);
  });

  it("costs an addition that needs no swap as its allowance, the call that adds and the venue's charge", async () => {
    const o = await opened();
    const { h } = o;
    // HBAR rises about 5%: the price sits in the lower part of the range, where the position is mostly USDC.
    const tick = TICK - 500;
    h.world.setTick(h.poolId, tick);
    // The money free is a quarter of the position again, in the two tokens as the range holds them at this price.
    const { amount0: usdcFree, amount1: hbarFree } = amountsForLiquidity(sqrtRatioAtTick(tick), sqrtRatioAtTick(o.tickLower), sqrtRatioAtTick(o.tickUpper), o.liquidity / 4n, false);
    h.world.give(h.account, h.usdc, usdcFree - h.world.tokenOf(h.usdc, h.account.evm));
    h.agent.state.bookHbarTinybar = String(hbarFree);
    h.model(ENTER);
    const report = await h.round();
    expect(report.moved.map((r) => r.action)).toEqual(['enter']);
    const shown = placementsAsked(h, h.asked.length - 1)[0]!.addCostUsd as number;
    // No swap, so no swap steps and no pool fee: what fees.ts counts for an addition with nothing swapped. The figure
    // is shown to four places.
    expect(Math.abs(shown - additionCostUsd(0))).toBeLessThanOrEqual(0.00005 + 1e-9);
  });

  it("shows the planner's refusal as the block, with none of the addition's figures, and says no call when the model asks for it all the same", async () => {
    const o = await opened();
    const { h } = o;
    // The book's own HBAR is the money free: the swap that balances the addition sells about 15.5 HBAR, which the
    // planner estimates would carry the pool's price past the next multiple of the tick spacing.
    h.agent.state.bookHbarTinybar = String(30n * HBAR);
    h.world.setHbar(h.account, 60n * HBAR);
    h.model(ENTER);
    const mark = h.world.sent.length;
    const report = await h.round();
    const [shown] = placementsAsked(h, h.asked.length - 1);
    expect(shown!.entryBlockedBy).toMatch(/^an addition could not be planned on this read \(the swap of \d+ of HBAR that balances the addition would move the price of .* to or past a tick where the pool's liquidity can change/);
    expect(shown).not.toHaveProperty('addFeesPerDayUsd');
    expect(shown).not.toHaveProperty('addCostUsd');
    expect(text(report)).toContain(`the model said RE-ENTER for ${h.venueId}, but an addition could not be planned on this read (`);
    // The first entry's call is the only RE-ENTER on the log.
    expect(await reEnters(h)).toBe(1);
    await nothingSent(o, mark);
  });

  it('shows none of the new figures for a venue with nothing placed, nor where an entry is refused', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(STAY);
    await h.round();
    const [empty] = placementsAsked(h, 0);
    expect(empty).not.toHaveProperty('addFeesPerDayUsd');
    expect(empty).not.toHaveProperty('addCostUsd');

    const o = await opened();
    o.h.world.setTick(o.h.poolId, o.tickUpper - 20);
    paidIn(o.h);
    o.h.model(STAY);
    await o.h.round();
    const [atEdge] = placementsAsked(o.h, o.h.asked.length - 1);
    expect(atEdge!.entryBlockedBy).toContain('at the edge');
    expect(atEdge).not.toHaveProperty('addFeesPerDayUsd');
    expect(atEdge).not.toHaveProperty('addCostUsd');
  });
});

describe('other venues behave as before', () => {
  withTokenPool();

  it('a held token is bought again on its RE-ENTER, naming no position, while the pool position beside it is left as it is', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    h.extraRoutes.push(when([`/api/v1/tokens/${TOKEN}`], tokenRecord(TOKEN, 'OTHER')));
    await h.signLeash({ allowedVenues: [h.venueId, HOLDING] });
    drillBoth(h);
    h.model(both(ENTER, STAY));
    await h.round();
    const [pool] = (await h.openPositions()).positions;
    expect(pool).toBeDefined();
    await h.round(); // the agent's own move is no news

    const buys: bigint[] = [];
    for (const hbar of [20n, 10n]) {
      // HBAR of the book's own comes free: news the model is asked about.
      h.agent.state.bookHbarTinybar = String(BigInt(h.agent.state.bookHbarTinybar) + hbar * HBAR);
      h.model(both(STAY, BUY));
      const r = await h.round();
      const enters = r.moved.filter((m) => m.action === 'enter');
      expect(enters.map((m) => m.venueId)).toEqual([HOLDING]);
      expect((enters[0] as PoolActionReceipt).position).toBeUndefined();
      buys.push(h.world.tokenOf(TOKEN, h.account.evm));
      await h.round();
    }
    expect(buys[1]!).toBeGreaterThan(buys[0]!);
    expect(buys[0]!).toBeGreaterThan(0n);
    // The pool's position is as it was: the same NFT, nothing added.
    expect((await h.openPositions()).positions).toEqual([pool]);
    expect(h.world.positionCount()).toBe(1);
  });
});
