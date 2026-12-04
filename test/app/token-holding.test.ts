// A token held as a placement: graded and capped like any venue, bought on the model's RE-ENTER with
// HBAR the book already holds, valued in the book, left through the action module, and sold by the loss stop.
import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tokenRecord, when } from '../watch/fake.js';
import { ENTER, makeHarness, type Harness, type ModelAnswer } from './harness.js';

const TOKEN = '0.0.1183558';
const TOKEN_POOL = '0.0.2661057';
const HOLDING = `hedera:token:${TOKEN}`;
const TOKEN_PAGE = `https://hashscan.io/testnet/token/${TOKEN}`;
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

/** A drill that grades the pool and the held token. */
function drillBoth(h: Harness, grade: 'A' | 'B' | 'C' | 'D' = 'B', tokenGrade: 'A' | 'B' | 'C' | 'D' = 'B'): void {
  writeFileSync(
    h.parts.drillFile!,
    JSON.stringify({
      drill: true,
      note: 'a test rehearsal',
      profiles: [
        { venueId: h.venueId, grade, scores: SCORES, summary: `the pool is graded ${grade} for this rehearsal` },
        { venueId: HOLDING, grade: tokenGrade, scores: SCORES, summary: `the token is graded ${tokenGrade} for this rehearsal` },
      ],
      signals: [],
    }),
  );
}

/** One model call that answers for the pool and the token. */
const both = (pool: ModelAnswer, token: ModelAnswer): ModelAnswer => ({ venues: [pool, { venueId: HOLDING, ...token }] });
const STAY: ModelAnswer = { word: 'STAY' };

const BUY: ModelAnswer = { word: 'RE-ENTER', kind: 'allocation', reason: 'The token is graded B and the book holds HBAR it can be bought with.', evidence: [TOKEN_PAGE] };

/** In the pool, out again on the model's word with HBAR left in the book, then the token bought with it. */
async function holdingToken(leash: Parameters<Harness['signLeash']>[0] = {}): Promise<Harness> {
  const h = makeHarness({ usdc: 40_000_000n });
  h.extraRoutes.push(when([`/api/v1/tokens/${TOKEN}`], tokenRecord(TOKEN, 'OTHER')));
  await h.signLeash({ allowedVenues: [h.venueId, HOLDING], ...leash });
  drillBoth(h);
  h.model(both(ENTER, STAY));
  await h.round();
  expect(h.position().open).toBe(true);

  h.advance(7 * 3_600_000);
  drillBoth(h);
  h.model(both({ word: 'LEAVE', kind: 'allocation', reason: 'The fees here do not pay for the risk this week.', evidence: [] }, STAY));
  await h.round();

  expect(h.position().open).toBe(false);
  expect(BigInt(h.agent.state.bookHbarTinybar)).toBeGreaterThan(0n);

  h.advance(7 * 3_600_000);
  drillBoth(h);
  h.model(both(STAY, BUY));
  await h.round();
  return h;
}

describe('a token held as a placement', () => {
  it('is bought on the model\'s RE-ENTER with the HBAR the book holds, and valued in the book', async () => {
    const h = await holdingToken();
    const held = h.world.tokenOf(TOKEN, h.account.evm);
    expect(held).toBeGreaterThan(0n);
    const buy = (await h.calls()).filter((c) => c.venueId === HOLDING && c.word === 'RE-ENTER');
    expect(buy).toHaveLength(1);
    expect(buy[0]!.decidedBy.by).toBe('model');

    drillBoth(h);
    const quiet = await h.round();
    const position = quiet.positions.find((p) => p.venueId === HOLDING)!;
    expect(position.open).toBe(true);
    expect(position.holdings).toEqual([{ token: TOKEN, amount: held }]);
    expect(position.valueUsd).toBeGreaterThan(0);
    // The token counts once in the book: as a placement, not again as idle money.
    expect(quiet.capitalUsd).toBeLessThan(41);
    expect(quiet.capitalUsd).toBeGreaterThan(35);
  });

  it('is capped as moving money: an entry never takes more than the leash leaves for moving tokens', async () => {
    const h = await holdingToken({ maxMovingUsd: 2 });
    drillBoth(h);
    const report = await h.round();
    const position = report.positions.find((p) => p.venueId === HOLDING)!;
    expect(position.valueUsd).toBeLessThanOrEqual(2.05);
  });

  it('is left on the model\'s LEAVE through the action module, and the HBAR comes back to the book', async () => {
    const h = await holdingToken();
    h.advance(7 * 3_600_000);
    drillBoth(h);
    h.model(both(STAY, { word: 'LEAVE', kind: 'allocation', reason: 'The token no longer pays for its risk.', evidence: [TOKEN_PAGE] }));
    const report = await h.round();
    expect(report.moved.some((r) => r.venueId === HOLDING && r.action === 'exit')).toBe(true);
    expect(h.world.tokenOf(TOKEN, h.account.evm)).toBe(0n);
  });

  it('is left as a plain rule when its grade falls to one the leash lets hold nothing', async () => {
    const h = await holdingToken();
    drillBoth(h, 'B', 'D');
    await h.round();
    const leave = (await h.calls()).at(-1)!;
    expect(leave.venueId).toBe(HOLDING);
    expect(leave.word).toBe('LEAVE');
    expect(leave.decidedBy).toEqual({ by: 'rule', rule: 'leash' });
    expect(h.world.tokenOf(TOKEN, h.account.evm)).toBe(0n);
  });

  it('is sold by the loss stop, and the HBAR that comes back is sold for USDC too', async () => {
    const h = await holdingToken({ lossStopPct: 1 });
    const usdcBefore = h.world.tokenOf(h.usdc, h.account.evm);
    h.world.setTick(h.poolId, 37524 + 6000); // HBAR falls by about 45%, and the token with it
    drillBoth(h);
    const report = await h.round();
    expect((await h.calls()).some((c) => c.venueId === HOLDING && c.decidedBy.by === 'rule' && c.decidedBy.rule === 'loss-stop')).toBe(true);
    expect(h.world.tokenOf(TOKEN, h.account.evm)).toBe(0n);
    expect(report.moved.some((r) => r.action === 'swap')).toBe(true);
    expect(h.world.tokenOf(h.usdc, h.account.evm)).toBeGreaterThan(usdcBefore);
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(0n);
    expect(h.agent.state.stopSale).toBeUndefined();
  });

  it('counts the first entry of a round against the caps of the second', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    h.extraRoutes.push(when([`/api/v1/tokens/${TOKEN}`], tokenRecord(TOKEN, 'OTHER')));
    // Room for $20 of moving money in all; the pool alone could take it.
    await h.signLeash({ allowedVenues: [h.venueId, HOLDING], maxMovingUsd: 20 });
    // HBAR in the book first, so the token could be bought in the same round as the pool.
    h.agent.state.bookHbarTinybar = String(5n * 100_000_000n);
    drillBoth(h);
    h.model(both(ENTER, BUY));
    const report = await h.round();
    drillBoth(h);
    const after = await h.round();
    const placed = after.positions.filter((p) => p.open).reduce((sum, p) => sum + p.valueUsd, 0);
    expect(report.moved.length).toBeGreaterThan(0);
    expect(placed).toBeLessThanOrEqual(20.5);
  });
});
