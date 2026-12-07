// Money added to the pool position the agent already holds. It goes in only on the model's word, into the
// same position and range, while the price is inside that range and not at its edge, inside every cap at the
// prices when it moves, and never with the HBAR kept for fees and for leaving. The venue is asked first, so
// no swap is paid for an addition it would refuse.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callSteps, hbarNeeded, hbarSpent, leaveSteps } from '../../src/actions/fees.js';
import type { RoundReport } from '../../src/app/agent.js';
import type { AnswerRecord } from '../../src/app/answers.js';
import { positionManagerAbi } from '../../src/venues/abis.js';
import { amountsForLiquidity, sqrtRatioAtTick } from '../../src/venues/v3-math.js';
import type { PoolActionReceipt } from '../../src/venues/exec.js';
import type { TokenAmount } from '../../src/types.js';
import { tokenRecord, when } from '../watch/fake.js';
import { ENTER, POLICY_HASH, longZero, makeHarness, type Harness, type ModelAnswer } from './harness.js';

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
  const TOKEN = '0.0.1183558';
  const TOKEN_POOL = '0.0.2661057';
  const HOLDING = `hedera:token:${TOKEN}`;
  const SCORES = { security: 85, price: 70, profit: 70, sentiment: 80 };
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.STAKEOUT_TOKEN_POOLS;
    process.env.STAKEOUT_TOKEN_POOLS = `${TOKEN}=${TOKEN_POOL}`;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.STAKEOUT_TOKEN_POOLS;
    else process.env.STAKEOUT_TOKEN_POOLS = saved;
  });
  const drillBoth = (h: Harness): void =>
    writeFileSync(
      h.parts.drillFile!,
      JSON.stringify({
        drill: true,
        note: 'a test rehearsal',
        profiles: [
          { venueId: h.venueId, grade: 'B', scores: SCORES, summary: 'the pool is graded B for this rehearsal' },
          { venueId: HOLDING, grade: 'B', scores: SCORES, summary: 'the token is graded B for this rehearsal' },
        ],
        signals: [],
      }),
    );
  const both = (pool: ModelAnswer, token: ModelAnswer): ModelAnswer => ({ venues: [pool, { venueId: HOLDING, ...token }] });
  const BUY: ModelAnswer = { word: 'RE-ENTER', kind: 'allocation', reason: 'The token is graded B and the book holds HBAR it can be bought with.', evidence: [`https://hashscan.io/testnet/token/${TOKEN}`] };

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
