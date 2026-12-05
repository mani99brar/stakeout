// What the replay's stand-in chain holds beside the pools' recorded prices: each pool account's tokens as
// mainnet's pool held them, and the fees the agent's own positions earn from other people's trades. The agent
// reads both from the chain (src/venues/pool.ts state(), src/venues/saucer-v2-adapter.ts readPositions()),
// so the stand-in has to hold them as mainnet would have.
import { accrueFees, type PoolPlacement, type SeriesPoint } from '../../src/score/index.js';
import type { TokenAmount } from '../../src/types.js';
import type { FakeWorld } from '../../test/venues/fakes.js';

export interface StandInPool {
  id: string;
  address: string;
  token0: string;
  token1: string;
}

/** The stand-in keeps token balances in a private table; this adds to (or takes from) one entry of it. */
function credit(world: FakeWorld, tokenId: string, address: string, amount: bigint): void {
  (world as unknown as { credit: (tokenId: string, address: string, amount: bigint) => void }).credit(tokenId, address, amount);
}

/**
 * Holds each pool account's two token balances at what mainnet's pool account held. The first setting is the
 * recorded balance itself; each later one moves the balance by what the record moved since, so whatever the
 * agent's own transactions put into the pool or took out of it stays in, as it would on mainnet.
 */
export class PoolBalances {
  private readonly last = new Map<string, [bigint, bigint]>();

  constructor(private readonly world: FakeWorld) {}

  follow(pool: StandInPool, recorded: [bigint, bigint]): void {
    const prev = this.last.get(pool.id);
    [pool.token0, pool.token1].forEach((token, i) => {
      const held = this.world.tokenOf(token, pool.address);
      const target = prev ? held + recorded[i]! - prev[i]! : recorded[i]!;
      if (target < 0n) throw new Error(`pool ${pool.id} would hold less than nothing of ${token}`);
      credit(this.world, token, pool.address, target - held);
    });
    this.last.set(pool.id, [recorded[0], recorded[1]]);
  }
}

/** A stand-in position as the stand-in chain keeps it; `owed` is what a collect would pay out. */
export interface StandInPosition {
  pool: string;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  owed: [bigint, bigint];
}

/**
 * Adds to each open position the fees it earned between two points from the pool's recorded fee counters
 * (src/score/book.ts accrueFees: the counters' rise, the position's liquidity, and its share of a pool that
 * never held it). Returns what was added, token by token.
 */
export function creditFees(
  positions: StandInPosition[],
  placementOf: (p: StandInPosition) => PoolPlacement,
  prev: SeriesPoint,
  cur: SeriesPoint,
): TokenAmount[] {
  const earned: TokenAmount[] = [];
  for (const p of positions) {
    if (p.liquidity === 0n) continue;
    const placement = placementOf(p);
    const a = accrueFees({ ...placement, fees0: 0n, fees1: 0n }, prev, cur);
    p.owed = [p.owed[0] + a.fees0, p.owed[1] + a.fees1];
    if (a.fees0 > 0n) earned.push({ token: placement.token0, amount: a.fees0 });
    if (a.fees1 > 0n) earned.push({ token: placement.token1, amount: a.fees1 });
  }
  return earned;
}
