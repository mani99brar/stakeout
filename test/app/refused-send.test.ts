// A send the network refused at precheck did not happen: it leaves no doubt behind, so nothing is held.
// A send with no answer still holds every money move until its fate is known.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tokenRecord, when } from '../watch/fake.js';
import { ENTER, makeHarness, type Harness, type ModelAnswer } from './harness.js';
import { writeFileSync } from 'node:fs';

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

/** The agent holds the token, bought with HBAR the book held. */
async function holding(): Promise<Harness> {
  const h = makeHarness({ usdc: 40_000_000n });
  h.extraRoutes.push(when([`/api/v1/tokens/${TOKEN}`], tokenRecord(TOKEN, 'OTHER')));
  await h.signLeash({ allowedVenues: [h.venueId, HOLDING] });
  h.agent.state.bookHbarTinybar = String(5n * HBAR);
  drillBoth(h);
  h.model(both(STAY, BUY));
  await h.round();
  expect(h.world.tokenOf(TOKEN, h.account.evm)).toBeGreaterThan(0n);
  h.advance(7 * 3_600_000);
  return h;
}

describe('a send the network refused before it ran', () => {
  it('leaves no unknown send behind: the sale was refused at precheck, so nothing is held', async () => {
    const h = await holding();
    // The node asks more of the payer than the agent planned for: the allowance goes through, and the swap
    // after it is refused at precheck for want of HBAR, as on testnet in December 2026.
    h.world.gasPriceTinybar = 100_000n;
    drillBoth(h);
    h.model(both(STAY, SELL));
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('INSUFFICIENT_PAYER_BALANCE');
    expect(h.world.tokenOf(TOKEN, h.account.evm)).toBeGreaterThan(0n);
    expect(h.agent.state.unsettled).toBeUndefined();
    expect(report.notes.join('\n')).not.toContain('may or may not have gone through');

    // The next process finds nothing in doubt and holds nothing.
    h.restart();
    h.world.gasPriceTinybar = 173n;
    h.advance(7 * 3_600_000);
    drillBoth(h);
    h.model(both(STAY, SELL));
    const next = await h.round();
    expect(h.agent.state.held).toBeUndefined();
    expect(next.notes.join('\n')).not.toContain('money is held');
    expect(next.moved.some((r) => r.venueId === HOLDING && r.action === 'exit')).toBe(true);
  });

  it('still holds when the send got no answer at all', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    sender.contractCall = async () => {
      throw new Error('the request timed out');
    };
    await h.round();
    sender.contractCall = real;
    expect(h.agent.state.unsettled).toBeDefined();
  });
});
