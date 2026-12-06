// The agent's SaucerSwap V2 positions, read as the product's adapter (src/venues/saucer-v2-adapter.ts) reads them:
// - its position tokens, from the mirror node;
// - each one's record in the position manager (pool tokens, fee, range, liquidity, fees owed), by a read-only
//   contract call;
// - only tokens the account brought in itself count (anyone can send a position to any account);
// - the amounts it holds now from the pool's price, by the pool maths of src/venues/v3-math.ts;
// - fees earned and not collected: first a dry run of the collect the owner would send, and when the node refuses
//   that, the same figure from the pool's fee counters.
import { decodeBytesList, decodePosition, decodeTick, encode, longZero, SEL, uint, words } from './abi.js';
import { broughtInBy, readNftSerials } from './chain.js';
import { MirrorError } from './mirror.js';
import { NETWORKS } from './networks.js';
import { amountsForLiquidity, feeGrowthInside, feesEarned, MAX_UINT128, sqrtRatioAtTick } from './v3math.js';

const SHORT = 20 * 1000;

/** positions(serial) from the position manager. */
export async function readRawPosition(mirror, network, serial, { atBlock = null } = {}) {
  const net = NETWORKS[network];
  const result = await mirror.call(longZero(net.positionManager), encode.positions(serial), { ttlMs: SHORT, atBlock });
  return { serial, ...decodePosition(result) };
}

/** The collect calls of the adapter's collectCalls, with both sides on and no HBAR minimum. */
function collectCalls(network, serial, recipient, pool) {
  const net = NETWORKS[network];
  const manager = longZero(net.positionManager);
  const [a] = pool.tokens;
  if (!pool.tokens[0].isHbar && !pool.tokens[1].isHbar) return { data: [encode.collect(serial, recipient, MAX_UINT128, MAX_UINT128)], at: [0] };
  const hbarSide = a.isHbar ? 0 : 1;
  const tokenSide = hbarSide === 0 ? 1 : 0;
  return {
    data: [
      encode.collect(serial, recipient, tokenSide === 0 ? MAX_UINT128 : 0n, tokenSide === 1 ? MAX_UINT128 : 0n),
      encode.collect(serial, manager, hbarSide === 0 ? MAX_UINT128 : 0n, hbarSide === 1 ? MAX_UINT128 : 0n),
      encode.unwrapWHBAR(0n, recipient),
    ],
    at: [0, 1],
  };
}

/** Fees earned and not yet collected, the adapter's way. Returns { amounts: [bigint, bigint], from }. */
export async function uncollectedFees(mirror, network, raw, pool, ownerEvm, { atBlock = null } = {}) {
  const net = NETWORKS[network];
  if (ownerEvm) {
    try {
      const calls = collectCalls(network, raw.serial, ownerEvm, pool);
      const result = await mirror.call(longZero(net.positionManager), encode.multicall(calls.data), { from: ownerEvm, ttlMs: SHORT, atBlock });
      const results = decodeBytesList(result);
      const total = [0n, 0n];
      for (const i of calls.at) {
        const w = words(results[i]);
        total[0] += uint(w[0]);
        total[1] += uint(w[1]);
      }
      return { amounts: total, from: 'static-collect' };
    } catch (err) {
      if (!(err instanceof MirrorError && err.reverted)) throw err;
    }
  }
  const to = longZero(pool.poolId);
  const [g0, g1, lower, upper] = await Promise.all([
    mirror.call(to, SEL.feeGrowthGlobal0X128, { ttlMs: SHORT, atBlock }),
    mirror.call(to, SEL.feeGrowthGlobal1X128, { ttlMs: SHORT, atBlock }),
    mirror.call(to, encode.ticks(raw.tickLower), { ttlMs: SHORT, atBlock }),
    mirror.call(to, encode.ticks(raw.tickUpper), { ttlMs: SHORT, atBlock }),
  ]);
  const lo = decodeTick(lower);
  const hi = decodeTick(upper);
  const inside0 = feeGrowthInside(pool.tick, raw.tickLower, raw.tickUpper, uint(words(g0)[0]), lo.feeGrowthOutside0X128, hi.feeGrowthOutside0X128);
  const inside1 = feeGrowthInside(pool.tick, raw.tickLower, raw.tickUpper, uint(words(g1)[0]), lo.feeGrowthOutside1X128, hi.feeGrowthOutside1X128);
  return {
    amounts: [raw.tokensOwed0 + feesEarned(inside0, raw.feeGrowthInside0LastX128, raw.liquidity), raw.tokensOwed1 + feesEarned(inside1, raw.feeGrowthInside1LastX128, raw.liquidity)],
    from: 'fee-counters',
  };
}

/**
 * One position worked out against its pool (a readPool result): the two amounts it holds now, the fees owed, its
 * dollar value (amounts and fees at the pool's prices, as the adapter values it) and whether the price is in range.
 */
export async function workOut(mirror, network, raw, pool, ownerEvm, opts = {}) {
  const held = amountsForLiquidity(pool.sqrtPriceX96, sqrtRatioAtTick(raw.tickLower), sqrtRatioAtTick(raw.tickUpper), raw.liquidity, false);
  let fees = null;
  let feesWhy = null;
  try {
    fees = await uncollectedFees(mirror, network, raw, pool, ownerEvm, opts);
  } catch (err) {
    feesWhy = `its uncollected fees could not be read just now (${err.message})`;
  }
  const amounts = [held.amount0, held.amount1];
  let valueUsd = null;
  if (pool.prices[0] !== null && pool.prices[1] !== null && fees) {
    valueUsd = 0;
    pool.tokens.forEach((t, i) => {
      valueUsd += (Number(amounts[i] + fees.amounts[i]) / 10 ** t.decimals) * pool.prices[i];
    });
  }
  return {
    serial: raw.serial,
    amounts,
    fees: fees ? fees.amounts : null,
    feesFrom: fees ? fees.from : null,
    feesWhy,
    valueUsd,
    inRange: raw.tickLower <= pool.tick && pool.tick < raw.tickUpper,
    tickLower: raw.tickLower,
    tickUpper: raw.tickUpper,
    liquidity: raw.liquidity,
  };
}

/**
 * The account's position tokens: { open: [raw], closed: [serial], gifts: [{ serial, payer }], unread: [{ serial, why }] }.
 * "open" = liquidity or fees owed and brought in by the account itself (the adapter's rule).
 */
export async function readPositionTokens(mirror, network, accountId) {
  const net = NETWORKS[network];
  const serials = await readNftSerials(mirror, accountId, net.positionNft);
  const out = { serials, open: [], closed: [], gifts: [], unread: [] };
  const raws = await Promise.all(
    serials.map((serial) =>
      readRawPosition(mirror, network, serial).then(
        (raw) => raw,
        (err) => ({ serial, error: err.message }),
      ),
    ),
  );
  for (const raw of raws) {
    if (raw.error) {
      out.unread.push({ serial: raw.serial, why: `its record in the position manager could not be read (${raw.error})` });
      continue;
    }
    if (!(raw.liquidity > 0n || raw.tokensOwed0 > 0n || raw.tokensOwed1 > 0n)) {
      out.closed.push(raw.serial);
      continue;
    }
    try {
      const who = await broughtInBy(mirror, net.positionNft, raw.serial, accountId);
      if (who.own) out.open.push({ ...raw, broughtInAt: who.ts });
      else out.gifts.push({ serial: raw.serial, payer: who.payer, ts: who.ts });
    } catch (err) {
      out.unread.push({ serial: raw.serial, why: `who brought it into the account could not be read (${err.message})` });
    }
  }
  return out;
}
