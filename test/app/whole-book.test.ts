// The book must be whole before it is measured or added to: a venue that could not be read stops
// the loss stop and every entry for that round, idle dollar tokens count as the book's money, and a
// venue the leash no longer lists is left even when it could not be graded.
import { describe, expect, it } from 'vitest';
import { idleDollarsUsd } from '../../src/app/venues.js';
import { ENTER, makeHarness, type Harness } from './harness.js';

const MISSING = 'hedera:saucerswap-v2:0.0.424242';

/** Stands in for a mirror node that does not answer for one venue: the read lists it as unreadable. */
function oneVenueUnread(h: Harness): () => void {
  const venues = h.agent.venues;
  const real = venues.read.bind(venues);
  venues.read = async (...args) => {
    const out = await real(...args);
    out.unreadable.push({ venueId: MISSING, why: 'the mirror node did not answer', unsupported: false });
    return out;
  };
  return () => {
    venues.read = real;
  };
}

async function entered(leash: Parameters<Harness['signLeash']>[0] = {}): Promise<Harness> {
  const h = makeHarness({ usdc: 40_000_000n });
  await h.signLeash(leash);
  h.drill('B');
  h.model(ENTER);
  await h.round();
  expect(h.position().open).toBe(true);
  return h;
}

describe('a venue that could not be read', () => {
  it('stops every entry for the round, and the entry goes ahead once the read is whole', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    const whole = oneVenueUnread(h);
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('the book is not whole this round');
    expect(report.moved).toEqual([]);
    expect(h.world.sent).toEqual([]);
    expect((await h.calls()).some((c) => c.word === 'RE-ENTER')).toBe(false);

    // Once the read is whole, code lets an entry through again: that is news, and the model is asked.
    whole();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);
  });

  it('does not let the loss stop fire on a book with a venue missing from it', async () => {
    const h = await entered({ lossStopPct: 1 });
    h.world.setTick(h.poolId, 37524 + 600); // HBAR falls about 6%: inside the position's range, under the stop
    h.drill('B');
    h.model({}, {});
    const whole = oneVenueUnread(h);
    await h.round();
    expect((await h.calls()).some((c) => c.decidedBy.by === 'rule' && c.decidedBy.rule === 'loss-stop')).toBe(false);
    expect((await h.messages()).some((m) => m.type === 'leash' && m.leash.exitOnly)).toBe(false);

    whole();
    h.drill('B');
    await h.round();
    expect((await h.calls()).at(-1)!.decidedBy).toEqual({ by: 'rule', rule: 'loss-stop' });
  });
});

describe('a venue the leash no longer lists', () => {
  it('is left even in a round where it could not be graded', async () => {
    const h = await entered();
    await h.signLeash({ version: 2, allowedVenues: [] });
    // The grading has nothing to read with; the position itself is still readable on the chain.
    h.parts.readers = {} as Harness['parts']['readers'];
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('could not be graded');
    expect(report.profiles).toEqual([]);
    const leave = (await h.calls()).at(-1)!;
    expect(leave.word).toBe('LEAVE');
    expect(leave.decidedBy).toEqual({ by: 'rule', rule: 'leash' });
    expect(h.position().open).toBe(false);
  });

  it('is still read after a restart, from the list of venues a position was seen open in', async () => {
    const h = await entered();
    await h.round(); // a quiet round: the position is read as open
    expect(h.agent.state.heldVenues).toEqual([h.venueId]);
    h.restart();
    expect(h.agent.state.heldVenues).toEqual([h.venueId]);
  });
});

describe('the decimals of an idle token', () => {
  it('are found by the same token id the wallet read uses', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model({});
    await h.round();
    const adapter = h.agent.venues.adapter(h.venueId)!;
    expect(adapter.pool.tokens.map((t) => t.id)).toEqual([h.usdc, h.whbar]);
    expect(adapter.pool.tokens.map((t) => t.id)).toEqual(adapter.ref.tokens);
  });
});

describe('idle dollar tokens', () => {
  const USDC = '0.0.456858';
  const USDT0 = '0.0.10282787';
  const SAUCE = '0.0.731861';
  it('count as the book\'s money, at their price, and nothing else in the account does', () => {
    const wallet = [
      { token: 'HBAR', amount: 900_000_000n },
      { token: USDC, amount: 50_000_000n },
      { token: USDT0, amount: 100_000_000n },
      { token: SAUCE, amount: 5_000_000n },
    ];
    const decimalsOf = (t: string): number | undefined => ({ [USDT0]: 6, [SAUCE]: 6 })[t];
    expect(idleDollarsUsd('mainnet', wallet, decimalsOf, [])).toBe(100);
    const states = [{ venueId: 'v', at: '2026-12-04T00:00:00.000Z', priceUsd: { [USDT0]: 0.99 }, tvlUsd: 1 }];
    expect(idleDollarsUsd('mainnet', wallet, decimalsOf, states)).toBeCloseTo(99, 6);
    expect(idleDollarsUsd('mainnet', wallet, () => undefined, [])).toBe(0);
  });
});
