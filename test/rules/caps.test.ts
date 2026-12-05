// The plain rule for the leash's cap on moving money and its cap on the total: what comes out of money
// that a cut left above them.
import { describe, expect, it } from 'vitest';
import { capsRule } from '../../src/rules/plain.js';

const leash = { maxTotalUsd: 1000, maxMovingUsd: 600 };
const pool = (venueId: string, usd: number, grade: 'A' | 'B' | 'C', moving = true) => ({ venueId, usd, grade, moving });

describe('the caps rule', () => {
  it('takes nothing out of money that fits both caps', () => {
    expect(capsRule({ placements: [pool('a', 600, 'A'), pool('s', 400, 'A', false)], leash, minMoveUsd: 1 })).toEqual([]);
    expect(capsRule({ placements: [], leash, minMoveUsd: 1 })).toEqual([]);
  });

  it('brings two pools that each fit their grade down to the total: the lower grade first', () => {
    // Two grade A and B pools of $1,000 and $600 after a drop to $1,000 in all, none of it moving.
    const out = capsRule({ placements: [pool('a', 1000, 'A', false), pool('b', 600, 'B', false)], leash, minMoveUsd: 1 });
    expect(out).toEqual([{ venueId: 'b', outUsd: 600, over: 'total' }]);
    // Two of the same grade: the larger gives first.
    expect(capsRule({ placements: [pool('x', 700, 'A', false), pool('y', 800, 'A', false)], leash, minMoveUsd: 1 })).toEqual([{ venueId: 'y', outUsd: 500, over: 'total' }]);
  });

  it('meets the cap on moving money from moving placements only, then the total', () => {
    const out = capsRule({ placements: [pool('steady', 500, 'C', false), pool('m1', 500, 'A'), pool('m2', 300, 'B')], leash, minMoveUsd: 1 });
    // Moving: $800 against $600, so $200 out of the grade B pool. Then $1,100 is left against $1,000: the
    // steady grade C placement gives the last $100.
    expect(out).toEqual([
      { venueId: 'm2', outUsd: 200, over: 'moving' },
      { venueId: 'steady', outUsd: 100, over: 'total' },
    ]);
  });

  it('leaves alone a placement another rule spoke for, and counts it', () => {
    const out = capsRule({ placements: [{ ...pool('held', 700, 'C'), fixed: true }, pool('free', 500, 'A')], leash, minMoveUsd: 1 });
    expect(out).toEqual([{ venueId: 'free', outUsd: 500, over: 'moving' }]);
    // Nothing free to trim: the excess waits for the next round.
    expect(capsRule({ placements: [{ ...pool('held', 700, 'C'), fixed: true }], leash, minMoveUsd: 1 })).toEqual([]);
  });

  it('leaves an excess under the smallest move alone, and takes a placement with no grade first', () => {
    expect(capsRule({ placements: [pool('a', 600.5, 'A')], leash, minMoveUsd: 1 })).toEqual([]);
    const out = capsRule({ placements: [pool('a', 500, 'C'), { venueId: 'unknown', usd: 300, moving: true }], leash, minMoveUsd: 1 });
    expect(out).toEqual([{ venueId: 'unknown', outUsd: 200, over: 'moving' }]);
  });

  it('refuses figures that are not dollar amounts', () => {
    expect(() => capsRule({ placements: [pool('a', NaN, 'A')], leash, minMoveUsd: 1 })).toThrow(/not a dollar amount/);
    expect(() => capsRule({ placements: [], leash: { maxTotalUsd: -1, maxMovingUsd: 0 }, minMoveUsd: 1 })).toThrow(/maxTotalUsd/);
  });
});
