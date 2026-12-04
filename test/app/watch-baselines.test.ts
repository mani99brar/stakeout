// The watchers that compare two looks keep their last look on disk, so a change that happens while the agent
// is stopped is seen at the first look after it starts again.
import { describe, expect, it } from 'vitest';
import { KEYS, tokenRecord, when } from '../watch/fake.js';
import { makeHarness } from './harness.js';

describe('the supply watcher across a restart', () => {
  it('compares the first look after a start with the last look before it', async () => {
    const h = makeHarness({ leash: null });
    h.drill('B');
    const first = await h.round();
    expect(first.signals.filter((s) => s.watcher === 'token-supply')).toEqual([]); // the first look ever only sets the baseline

    // USDC is minted while the agent is stopped: 30% more of it than at the last look.
    h.extraRoutes.push(when([`/api/v1/tokens/${h.usdc}`], tokenRecord(h.usdc, 'USDC', { admin_key: KEYS.twoOfFour, freeze_key: KEYS.twoOfFour, supply_key: KEYS.twoOfFour, total_supply: '1300000000000' })));
    h.restart();
    const after = await h.round();
    const supply = after.signals.filter((s) => s.watcher === 'token-supply');
    expect(supply.map((s) => [s.severity, s.venueId])).toEqual([['alarm', h.venueId]]);
    expect(supply[0]!.summary).toContain('1000000000000 -> 1300000000000');
  });
});
