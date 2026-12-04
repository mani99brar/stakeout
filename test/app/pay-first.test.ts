// A move of several transactions is paid for before its first step, and an entry leaves enough HBAR to
// leave every placement afterwards. On testnet a token sale sent its allowance, had its swap refused for
// want of HBAR, and paid again to take the allowance back.
import { writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hbarNeeded, leaveSteps } from '../../src/actions/fees.js';
import { tokenRecord, when } from '../watch/fake.js';
import { ENTER, makeHarness, type Harness, type ModelAnswer } from './harness.js';

const TOKEN = '0.0.1183558';
const TOKEN_POOL = '0.0.2661057';
const HOLDING = `hedera:token:${TOKEN}`;
const TOKEN_PAGE = `https://hashscan.io/testnet/token/${TOKEN}`;
const SCORES = { security: 85, price: 70, profit: 70, sentiment: 80 };
const HBAR = 100_000_000n;

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.STAKEOUT_TOKEN_POOLS;
  process.env.STAKEOUT_TOKEN_POOLS = `${TOKEN}=${TOKEN_POOL}`;
});
afterEach(() => {
  if (saved === undefined) delete process.env.STAKEOUT_TOKEN_POOLS;
  else process.env.STAKEOUT_TOKEN_POOLS = saved;
});

function drillBoth(h: Harness): void {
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
}
const both = (pool: ModelAnswer, token: ModelAnswer): ModelAnswer => ({ venues: [pool, { venueId: HOLDING, ...token }] });
const STAY: ModelAnswer = { word: 'STAY' };
const BUY: ModelAnswer = { word: 'RE-ENTER', kind: 'allocation', reason: 'The token is graded B and the book holds HBAR it can be bought with.', evidence: [TOKEN_PAGE] };
const SELL: ModelAnswer = { word: 'LEAVE', kind: 'allocation', reason: 'The token no longer pays for its risk.', evidence: [TOKEN_PAGE] };

function withToken(): Harness {
  const h = makeHarness({ usdc: 40_000_000n });
  h.extraRoutes.push(when([`/api/v1/tokens/${TOKEN}`], tokenRecord(TOKEN, 'OTHER')));
  return h;
}

describe('paying for a move before it starts', () => {
  it('does not start a token sale whose swap the HBAR held could not pay for, so no allowance is sent', async () => {
    const h = withToken();
    await h.signLeash({ allowedVenues: [h.venueId, HOLDING] });
    h.agent.state.bookHbarTinybar = String(20n * HBAR);
    drillBoth(h);
    h.model(both(STAY, BUY));
    await h.round();
    expect(h.world.tokenOf(TOKEN, h.account.evm)).toBeGreaterThan(0n);

    // As on testnet: about 2.4 HBAR left, enough for the allowance and not for the swap after it.
    h.world.setHbar(h.account, 240_000_000n);
    const sentBefore = h.world.sent.length;
    h.advance(7 * 3_600_000);
    drillBoth(h);
    h.model(both(STAY, SELL));
    const report = await h.round();
    expect(report.notes.join('\n')).toMatch(/the exit under call #\d+ is not started: its 2 transactions need about [\d.]+ HBAR held before the first/);
    expect(h.world.sent.slice(sentBefore)).toEqual([]);
    expect(h.world.tokenOf(TOKEN, h.account.evm)).toBeGreaterThan(0n);
    expect(h.agent.state.unsettled).toBeUndefined();
  });

  it('does not enter a pool when the HBAR left afterwards could not pay to leave it, and tells the model so', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    // Enough for the entry's steps, not for leaving again afterwards.
    h.world.setHbar(h.account, 980_000_000n);
    h.drill('B');
    h.model(ENTER);
    const report = await h.round();
    expect(h.position().open).toBe(false);
    expect(h.world.sent).toEqual([]);
    expect(report.notes.join('\n')).toContain('short of what leaving every placement and selling every holding costs');
    expect(h.asked.at(-1)).toContain('short of what leaving every placement');
  });

  it('places less of the book\'s HBAR in a token so that selling it again stays paid for', async () => {
    const h = withToken();
    await h.signLeash({ allowedVenues: [h.venueId, HOLDING] });
    // Every HBAR above the fee reserve belongs to the book, so an entry would place all of it.
    h.parts.tune.feeReserveTinybar = 1n * HBAR;
    h.world.setHbar(h.account, 41n * HBAR);
    h.agent.state.bookHbarTinybar = String(40n * HBAR);
    drillBoth(h);
    h.model(both(STAY, BUY));
    await h.round();
    expect(h.world.tokenOf(TOKEN, h.account.evm)).toBeGreaterThan(0n);
    const rate = { networkHbarUsd: 0.05, hbarUsd: 0.05 };
    expect(h.world.hbarOf(h.account.evm)).toBeGreaterThanOrEqual(hbarNeeded(leaveSteps('token', true), rate));
  });

  it("does not start the loss stop's sale when the HBAR held cannot pay for every slice", async () => {
    const h = makeHarness({ usdc: 40_000_000n, tune: { feeReserveTinybar: 1n * HBAR } });
    await h.signLeash({ lossStopPct: 5 });
    h.world.setHbar(h.account, 21n * HBAR);
    h.agent.state.bookHbarTinybar = String(20n * HBAR);
    h.drill('B');
    h.model({ word: 'STAY' });
    await h.round();
    h.world.setTick(h.poolId, 37524 + 6000); // HBAR falls by about 45%
    h.drill('B');
    const sentBefore = h.world.sent.length;
    const report = await h.round();
    expect((await h.calls()).at(-1)!.decidedBy).toEqual({ by: 'rule', rule: 'loss-stop' });
    expect(report.notes.join('\n')).toMatch(/the loss stop's sale is not started: its \d+ transactions need about/);
    expect(h.world.sent.slice(sentBefore)).toEqual([]);
    expect(h.agent.state.stopSale).toBeDefined();
  });
});
