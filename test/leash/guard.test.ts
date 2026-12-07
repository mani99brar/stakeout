import { describe, expect, it } from 'vitest';
import { checkAction, enterRoom, makeGuard } from '../../src/leash/guard.js';
import type { Action, GuardContext } from '../../src/types.js';
import { context, hbar, leash, POOL, position, profile, STABLE, TOKEN, usdc, USDC, venueState, WHBAR } from './fixtures.js';

const enter = (venueId: string, dollars: number): Action => ({ kind: 'enter', venueId, give: [{ token: USDC, amount: usdc(dollars) }], min: [] });
const swapInto = (venueId: string, dollars: number): Action => ({
  kind: 'swap',
  venueId,
  give: { token: USDC, amount: usdc(dollars) },
  min: { token: WHBAR, amount: 1n },
});
const swapToCash = (venueId: string, coins: number): Action => ({
  kind: 'swap',
  venueId,
  give: { token: WHBAR, amount: hbar(coins) },
  min: { token: USDC, amount: 1n },
});
const exit: Action = { kind: 'exit', venueId: POOL, fractionBps: 10_000, min: [] };
const collect: Action = { kind: 'collect', venueId: POOL };

// A leash and records under which nothing may enter: exit-only, venue unlisted, no profile, no state.
const hostile = (): GuardContext => ({ leash: leash({ exitOnly: true, allowedVenues: [] }), profiles: [], positions: [], venues: [] });

describe('leaving is always allowed', () => {
  it('allows an exit under a healthy leash', () => {
    expect(checkAction(exit, context())).toEqual({ ok: true });
  });
  it('allows a collect under a healthy leash', () => {
    expect(checkAction(collect, context())).toEqual({ ok: true });
  });
  it('allows an exit in exit-only mode, from a venue the leash no longer lists', () => {
    expect(checkAction(exit, hostile())).toEqual({ ok: true });
  });
  it('allows a collect in exit-only mode, from a venue the leash no longer lists', () => {
    expect(checkAction(collect, hostile())).toEqual({ ok: true });
  });
  it('allows an exit even when the records it is given cannot be read', () => {
    expect(checkAction(exit, {} as GuardContext)).toEqual({ ok: true });
  });
  it('gives each caller its own verdict: changing one does not block the next exit', () => {
    const first = checkAction(exit, context());
    first.ok = false;
    first.why = 'changed by the caller';
    expect(checkAction(exit, context())).toEqual({ ok: true });
    expect(checkAction(collect, hostile())).toEqual({ ok: true });
  });
  it('allows the loss stop to sell HBAR for the dollar token in exit-only mode', () => {
    expect(checkAction(swapToCash(POOL, 500), hostile())).toEqual({ ok: true });
  });
});

describe('an enter is refused when', () => {
  it('passes when every line of the leash holds', () => {
    expect(checkAction(enter(POOL, 150), context())).toEqual({ ok: true });
  });
  it('the venue is not in the leash', () => {
    const v = checkAction(enter(TOKEN, 10), context({ profiles: [profile(TOKEN, 'A', 'moving')], venues: [venueState(TOKEN)] }));
    expect(v.ok).toBe(false);
    expect(v.why).toMatch(/does not list/);
  });
  it('the leash is exit-only', () => {
    const v = checkAction(enter(POOL, 10), context({ leash: leash({ exitOnly: true }) }));
    expect(v.ok).toBe(false);
    expect(v.why).toMatch(/exit-only/);
  });
  it('the venue has no profile', () => {
    const v = checkAction(enter(POOL, 10), context({ profiles: [] }));
    expect(v.ok).toBe(false);
    expect(v.why).toMatch(/no risk profile/);
  });
  it("its security score is under the leash's floor", () => {
    const v = checkAction(enter(POOL, 10), context({ profiles: [profile(POOL, 'A', 'moving', { security: 59 })] }));
    expect(v.ok).toBe(false);
    expect(v.why).toMatch(/under the leash's floor/);
  });
  it('its grade is D', () => {
    // The D cap is set above zero here so that only the grade itself can be what refuses.
    const ctx = context({ leash: leash({ maxUsdByGrade: { A: 300, B: 200, C: 50, D: 100 } }), profiles: [profile(POOL, 'D', 'moving')] });
    const v = checkAction(enter(POOL, 10), ctx);
    expect(v.ok).toBe(false);
    expect(v.why).toMatch(/graded D/);
  });
  it('the venue would hold more than the cap for its grade', () => {
    const ctx = context({ positions: [position(POOL, 150)] });
    expect(checkAction(enter(POOL, 50), ctx)).toEqual({ ok: true }); // exactly at the grade B cap of 200
    const v = checkAction(enter(POOL, 50.01), ctx);
    expect(v.ok).toBe(false);
    expect(v.why).toMatch(/grade B venue may hold/);
  });
  it('all positions together would pass the total cap', () => {
    // STABLE (grade A, cap 300) holds 300; POOL holds 150. Total 450 of 500.
    const ctx = context({ positions: [position(STABLE, 300), position(POOL, 150)] });
    expect(checkAction(enter(POOL, 50), ctx)).toEqual({ ok: true });
    const tight = context({ leash: leash({ maxTotalUsd: 480 }), positions: [position(STABLE, 300), position(POOL, 150)] });
    const v = checkAction(enter(POOL, 50), tight);
    expect(v.ok).toBe(false);
    expect(v.why).toMatch(/leash's total/);
  });
  it('moving placements together would pass maxMovingUsd', () => {
    // A second moving venue already holds 150 of the 250 that may move.
    const ctx = context({
      leash: leash({ allowedVenues: [POOL, STABLE, TOKEN] }),
      profiles: [profile(POOL, 'B', 'moving'), profile(STABLE, 'A', 'steady'), profile(TOKEN, 'B', 'moving')],
      positions: [position(TOKEN, 150)],
    });
    expect(checkAction(enter(POOL, 100), ctx)).toEqual({ ok: true });
    const v = checkAction(enter(POOL, 100.01), ctx);
    expect(v.ok).toBe(false);
    expect(v.why).toMatch(/moving placements/);
  });
});

describe('a swap into a venue is checked like an enter', () => {
  it('passes when every line of the leash holds', () => {
    expect(checkAction(swapInto(POOL, 100), context())).toEqual({ ok: true });
  });
  it('is refused when the venue is not in the leash', () => {
    expect(checkAction(swapInto(TOKEN, 10), context()).why).toMatch(/does not list/);
  });
  it('is refused when the leash is exit-only', () => {
    expect(checkAction(swapInto(POOL, 10), context({ leash: leash({ exitOnly: true }) })).why).toMatch(/exit-only/);
  });
  it('is refused when the venue has no profile', () => {
    expect(checkAction(swapInto(POOL, 10), context({ profiles: [] })).why).toMatch(/no risk profile/);
  });
  it('is refused under the security floor', () => {
    expect(checkAction(swapInto(POOL, 10), context({ profiles: [profile(POOL, 'B', 'moving', { security: 10 })] })).why).toMatch(/floor/);
  });
  it('is refused on grade D', () => {
    expect(checkAction(swapInto(POOL, 10), context({ profiles: [profile(POOL, 'D', 'moving')] })).ok).toBe(false);
  });
  it('is refused over the cap for the grade', () => {
    expect(checkAction(swapInto(POOL, 200.01), context()).why).toMatch(/grade B venue may hold/);
  });
  it('is refused over the total cap', () => {
    const ctx = context({ leash: leash({ maxTotalUsd: 100 }) });
    expect(checkAction(swapInto(POOL, 100.01), ctx).why).toMatch(/leash's total/);
  });
  it('is refused over maxMovingUsd', () => {
    const ctx = context({ leash: leash({ maxMovingUsd: 80 }) });
    expect(checkAction(swapInto(POOL, 80.01), ctx).why).toMatch(/moving placements/);
  });
  it('is refused when it would end in a token the venue does not hold', () => {
    // A dollar-only venue, and a leash that lets nothing sit in moving placements. Buying wrapped HBAR under
    // that venue's name would be checked as steady money and held as moving money.
    const USDT = '0.0.7777';
    const ctx = context({
      leash: leash({ maxMovingUsd: 0 }),
      profiles: [profile(POOL, 'B', 'moving'), profile(STABLE, 'A', 'steady', { tokens: [USDC, USDT] })],
    });
    const v = checkAction(swapInto(STABLE, 100), ctx);
    expect(v.ok).toBe(false);
    expect(v.why).toMatch(/not a token of/);
    const dollarToDollar: Action = { kind: 'swap', venueId: STABLE, give: { token: USDC, amount: usdc(100) }, min: { token: USDT, amount: 1n } };
    expect(checkAction(dollarToDollar, ctx)).toEqual({ ok: true });
  });
  it('may end in native HBAR where the venue holds wrapped HBAR', () => {
    const action: Action = { kind: 'swap', venueId: POOL, give: { token: USDC, amount: usdc(100) }, min: { token: 'HBAR', amount: 1n } };
    expect(checkAction(action, context())).toEqual({ ok: true });
  });
  it('is not taken for a sale when it gives the dollar token and asks for the dollar token', () => {
    const action: Action = { kind: 'swap', venueId: POOL, give: { token: USDC, amount: usdc(100) }, min: { token: USDC, amount: 1n } };
    expect(checkAction(action, hostile()).ok).toBe(false);
  });
});

describe('what cannot be checked is refused', () => {
  it('refuses when the venue is on another network than the leash', () => {
    expect(checkAction(enter(POOL, 10), context({ profiles: [profile(POOL, 'A', 'moving', { network: 'mainnet' })] })).why).toMatch(/mainnet/);
  });
  it('refuses when there is no venue state to value the action with', () => {
    expect(checkAction(enter(POOL, 10), context({ venues: [] })).why).toMatch(/no venue state/);
  });
  it('refuses when the venue state has no price for a token it gives', () => {
    expect(checkAction(enter(POOL, 10), context({ venues: [venueState(POOL, { priceUsd: {} })] })).why).toMatch(/no dollar price/);
  });
  it('refuses a token whose decimals are not known, and values it once they are', () => {
    const sauce = '0.0.1183558';
    const ctx = context({ venues: [venueState(POOL, { priceUsd: { [sauce]: 0.05 } })] });
    const action: Action = { kind: 'enter', venueId: POOL, give: [{ token: sauce, amount: 1_000_000_000n }], min: [] };
    expect(checkAction(action, ctx).why).toMatch(/decimals/);
    expect(makeGuard({ decimals: { [sauce]: 6 } })(action, ctx)).toEqual({ ok: true }); // 1000 tokens at $0.05 = $50
  });
  it('refuses a token whose decimals are reported two ways', () => {
    const sauce = '0.0.1183558';
    const state = { ...venueState(POOL, { priceUsd: { [sauce]: 0.05 } }), decimals: { [sauce]: 18 } };
    const action: Action = { kind: 'enter', venueId: POOL, give: [{ token: sauce, amount: 1_000_000_000_000n }], min: [] };
    // At 6 decimals this is $50,000; at 18 it would be a fraction of a cent and pass every cap.
    const v = makeGuard({ decimals: { [sauce]: 6 } })(action, context({ venues: [state] }));
    expect(v.ok).toBe(false);
    expect(v.why).toMatch(/two ways/);
  });
  it('refuses a cap or a security score that is infinite', () => {
    const caps = leash({ maxTotalUsd: Infinity, maxMovingUsd: Infinity, maxUsdByGrade: { A: Infinity, B: Infinity, C: Infinity, D: 0 } });
    expect(checkAction(enter(POOL, 10), context({ leash: caps })).why).toMatch(/cap in the leash/);
    expect(checkAction(enter(POOL, 10), context({ leash: leash({ maxTotalUsd: Infinity }) })).ok).toBe(false);
    expect(checkAction(enter(POOL, 10), context({ profiles: [profile(POOL, 'B', 'moving', { security: Infinity })] })).ok).toBe(false);
    expect(checkAction(enter(POOL, 10), context({ leash: leash({ securityFloor: -Infinity }) })).ok).toBe(false);
  });
  it('refuses an amount of zero or less', () => {
    const zero: Action = { kind: 'enter', venueId: POOL, give: [{ token: USDC, amount: 0n }], min: [] };
    expect(checkAction(zero, context()).why).toMatch(/not above zero/);
    const action: Action = { kind: 'enter', venueId: POOL, give: [{ token: USDC, amount: -5n }], min: [] };
    expect(checkAction(action, context()).why).toMatch(/not above zero/);
  });
  it('refuses an enter that gives nothing', () => {
    expect(checkAction({ kind: 'enter', venueId: POOL, give: [], min: [] }, context()).why).toMatch(/gives nothing/);
  });
  it('refuses when a cap in the leash is not a number', () => {
    const broken = leash({ maxTotalUsd: Number.NaN });
    expect(checkAction(enter(POOL, 10), context({ leash: broken })).ok).toBe(false);
  });
  it('refuses when the security floor is not a number', () => {
    expect(checkAction(enter(POOL, 10), context({ leash: leash({ securityFloor: Number.NaN }) })).ok).toBe(false);
  });
  it('refuses when a held position has a value that cannot be read', () => {
    expect(checkAction(enter(POOL, 10), context({ positions: [position(STABLE, Number.NaN)] })).why).toMatch(/cannot be read/);
  });
  it('refuses an enter when the records cannot be read at all', () => {
    expect(checkAction(enter(POOL, 10), {} as GuardContext).ok).toBe(false);
  });
  it('refuses an action kind it does not know', () => {
    expect(checkAction({ kind: 'bridge', venueId: POOL } as unknown as Action, context()).ok).toBe(false);
  });
});

describe('how money already placed is counted', () => {
  it('uses the newest profile of a venue', () => {
    const profiles = [profile(POOL, 'A', 'moving', { at: '2026-12-04T09:00:00.000Z' }), profile(POOL, 'D', 'moving', { at: '2026-12-04T11:00:00.000Z' })];
    expect(checkAction(enter(POOL, 10), context({ profiles })).why).toMatch(/graded D/);
  });
  it('tells the newest profile by time, not by how the time is written', () => {
    // "10:00:00Z" sorts after "10:00:00.500Z" as text, but it is the earlier moment.
    const profiles = [profile(POOL, 'A', 'moving', { at: '2026-12-04T10:00:00Z' }), profile(POOL, 'D', 'moving', { at: '2026-12-04T10:00:00.500Z' })];
    expect(checkAction(enter(POOL, 10), context({ profiles })).why).toMatch(/graded D/);
    expect(checkAction(enter(POOL, 10), context({ profiles: [...profiles].reverse() })).why).toMatch(/graded D/);
  });
  it('tells the newest position by time too, down to the nanosecond', () => {
    const positions = [
      position(POOL, 0, { at: '2026-12-04T10:00:00.1Z' }),
      position(POOL, 190, { at: '2026-12-04T10:00:00.100500Z' }),
    ];
    expect(checkAction(enter(POOL, 20), context({ positions })).why).toMatch(/grade B venue may hold/);
  });
  it('counts a held venue with no profile as moving', () => {
    const ctx = context({ positions: [position('hedera:unknown', 200)] });
    expect(checkAction(enter(POOL, 60), ctx).why).toMatch(/moving placements/);
  });
  it('does not count steady money against the moving cap', () => {
    const ctx = context({ positions: [position(STABLE, 250)] });
    expect(checkAction(enter(POOL, 200), ctx)).toEqual({ ok: true });
  });
  it('values native HBAR at the wrapped HBAR price', () => {
    const action: Action = { kind: 'enter', venueId: POOL, give: [{ token: 'HBAR', amount: hbar(500) }, { token: USDC, amount: usdc(100) }], min: [] };
    expect(checkAction(action, context())).toEqual({ ok: true }); // 500 x $0.20 + $100 = $200, the grade B cap
    const more: Action = { kind: 'enter', venueId: POOL, give: [{ token: 'HBAR', amount: hbar(501) }, { token: USDC, amount: usdc(100) }], min: [] };
    expect(checkAction(more, context()).ok).toBe(false);
  });
});

describe('the room an enter has, as the check counts it', () => {
  const giving = (dollars: number): { token: string; amount: bigint }[] => [{ token: USDC, amount: usdc(dollars) }];
  // For each cap: an enter worth exactly the room passes the check, and a cent more is refused.
  const agrees = (ctx: GuardContext, room: number): void => {
    const r = enterRoom(giving(room), ctx, POOL)!;
    expect(r.roomUsd).toBeCloseTo(room, 6);
    expect(r.worthUsd).toBeCloseTo(room, 6);
    expect(checkAction(enter(POOL, room), ctx)).toEqual({ ok: true });
    expect(checkAction(enter(POOL, room + 0.01), ctx).ok).toBe(false);
  };
  it("is what the grade's cap leaves", () => {
    agrees(context({ positions: [position(POOL, 150)] }), 50);
  });
  it("is what the leash's total leaves when that is less", () => {
    agrees(context({ leash: leash({ maxTotalUsd: 480 }), positions: [position(STABLE, 300), position(POOL, 150)] }), 30);
  });
  it('is what the moving cap leaves when that is less', () => {
    agrees(
      context({
        leash: leash({ allowedVenues: [POOL, STABLE, TOKEN] }),
        profiles: [profile(POOL, 'B', 'moving'), profile(STABLE, 'A', 'steady'), profile(TOKEN, 'B', 'moving')],
        positions: [position(TOKEN, 150)],
      }),
      100,
    );
  });
  describe('for an addition to the position already open in the same venue', () => {
    // The open position in POOL, as its adapter reads it, and an addition to it of both of the pool's tokens: half
    // the dollars in USDC, half in HBAR at the venue state's $0.20.
    const RANGE = { tickLower: 36_540, tickUpper: 38_520 };
    const open = (valueUsd: number) => position(POOL, valueUsd, { range: { tokenSerial: 505, ...RANGE, liquidity: 1_000_000_000n, inRange: true } });
    const giving = (dollars: number): { token: string; amount: bigint }[] => [
      { token: USDC, amount: usdc(dollars / 2) },
      { token: 'HBAR', amount: hbar(dollars / 2 / 0.2) },
    ];
    const addition = (dollars: number): Action => ({ kind: 'enter', venueId: POOL, give: giving(dollars), min: [], range: RANGE, into: { tokenSerial: 505, liquidity: 1_000_000_000n } });
    // An addition worth exactly the room passes, and a cent more is refused on the cap that binds.
    const agrees = (ctx: GuardContext, room: number, why: RegExp): void => {
      const r = enterRoom(giving(room), ctx, POOL)!;
      expect(r.roomUsd).toBeCloseTo(room, 6);
      expect(r.worthUsd).toBeCloseTo(room, 6);
      expect(checkAction(addition(room), ctx)).toEqual({ ok: true });
      const v = checkAction(addition(room + 0.01), ctx);
      expect(v.ok).toBe(false);
      expect(v.why).toMatch(why);
    };
    it("is what the grade's cap leaves beside it", () => {
      agrees(context({ positions: [open(150)] }), 50, /grade B venue may hold/);
    });
    it("is what the leash's total leaves beside it and every other placement", () => {
      agrees(context({ leash: leash({ maxTotalUsd: 480 }), positions: [position(STABLE, 300), open(150)] }), 30, /leash's total/);
    });
    it('is what the moving cap leaves beside it and the other moving placement', () => {
      agrees(
        context({
          leash: leash({ allowedVenues: [POOL, STABLE, TOKEN] }),
          profiles: [profile(POOL, 'B', 'moving'), profile(STABLE, 'A', 'steady'), profile(TOKEN, 'B', 'moving')],
          positions: [position(TOKEN, 100), open(50)],
        }),
        100,
        /moving placements/,
      );
    });
    it('is nothing once the position fills the cap, and an addition is refused like any enter on an exit-only leash', () => {
      const full = context({ positions: [open(200)] });
      expect(enterRoom(giving(1), full, POOL)!.roomUsd).toBeCloseTo(0, 6);
      expect(checkAction(addition(0.02), full).why).toMatch(/grade B venue may hold/);
      expect(checkAction(addition(10), context({ leash: leash({ exitOnly: true }), positions: [open(100)] })).why).toMatch(/exit-only/);
    });
  });
  it('values what is given at the venue state the check reads, HBAR included', () => {
    const ctx = context();
    const r = enterRoom([{ token: USDC, amount: usdc(10) }, { token: WHBAR, amount: hbar(100) }], ctx, POOL)!;
    const state = ctx.venues.filter((v) => v.venueId === POOL).at(-1)!;
    expect(r.worthUsd).toBeCloseTo(10 + 100 * state.priceUsd[WHBAR]!, 6);
  });
  it('says nothing when the sums cannot be made: no profile, no state, a position that cannot be read, nothing given', () => {
    expect(enterRoom(giving(10), context({ profiles: [] }), POOL)).toBeUndefined();
    expect(enterRoom(giving(10), context({ venues: [] }), POOL)).toBeUndefined();
    expect(enterRoom(giving(10), context({ positions: [position(POOL, Number.NaN)] }), POOL)).toBeUndefined();
    expect(enterRoom([], context(), POOL)).toBeUndefined();
    expect(enterRoom(giving(10), {} as GuardContext, POOL)).toBeUndefined();
  });
});
