// One SaucerSwap V2 pool, read as the product's src/venues/pool.ts reads it: which tokens, what fee, what price now,
// what it holds, and dollar prices (USDC is one dollar; HBAR is priced in the network's USDC/HBAR pool).
import { decodeSlot0, longZero, SEL, idOfAddress, words, uint } from './abi.js';
import { tokenInfo } from './chain.js';
import { MirrorError } from './mirror.js';
import { KNOWN_POOLS, NETWORKS } from './networks.js';
import { priceAtTick, priceToken1PerToken0 } from './v3math.js';

const SHORT = 20 * 1000;
const FOREVER = Infinity;

const store = (() => {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.getItem('stakeout-data:probe');
      return localStorage;
    }
  } catch {}
  return null;
})();

/** A pool's fixed parts: token0, token1, fee and tick spacing. Known pools cost nothing; others are read once. */
export async function poolFixed(mirror, network, poolId) {
  const known = KNOWN_POOLS[network]?.[poolId];
  if (known) return { poolId, ...known };
  const key = `stakeout-data:pool:${network}:${poolId}`;
  try {
    const raw = store && store.getItem(key);
    if (raw) {
      const p = JSON.parse(raw);
      if (p && typeof p.token0 === 'string' && typeof p.token1 === 'string' && Number.isInteger(p.feePips)) return { poolId, ...p };
    }
  } catch {}
  const to = longZero(poolId);
  const [t0, t1, fee, spacing] = await Promise.all([SEL.token0, SEL.token1, SEL.fee, SEL.tickSpacing].map((sel) => mirror.call(to, sel, { ttlMs: FOREVER })));
  const token0 = idOfAddress(words(t0)[0]);
  const token1 = idOfAddress(words(t1)[0]);
  if (!token0 || !token1) throw new MirrorError(`pool ${poolId} names a token that is not a Hedera token`);
  const p = { token0, token1, feePips: Number(uint(words(fee)[0])), tickSpacing: Number(BigInt.asIntN(24, uint(words(spacing)[0]))) };
  try {
    if (store) store.setItem(key, JSON.stringify(p));
  } catch {}
  return { poolId, ...p };
}

/** A pool's token as the pages name it: the wrapped-HBAR side is called HBAR, as the agent's own code calls it. */
export async function poolToken(mirror, network, id) {
  const net = NETWORKS[network];
  const t = await tokenInfo(mirror, network, id);
  const isHbar = id === net.whbar;
  return { id, symbol: isHbar ? 'HBAR' : t.symbol, name: isHbar ? 'HBAR (wrapped by SaucerSwap)' : t.name, decimals: t.decimals, isHbar, isDollar: id === net.usdc };
}

/** The pool's price now. */
export async function poolSlot(mirror, poolId) {
  return decodeSlot0(await mirror.call(longZero(poolId), SEL.slot0, { ttlMs: SHORT }));
}

/** What the pool's account holds of its two tokens now, from the mirror node's balance record. */
export async function poolReserves(mirror, poolId, token0, token1) {
  const body = await mirror.get(`/api/v1/accounts/${poolId}/tokens?limit=100`, { ttlMs: SHORT });
  const list = Array.isArray(body?.tokens) ? body.tokens : null;
  if (!list) throw new MirrorError(`the mirror node gave no token balances for pool ${poolId}`);
  const find = (id) => {
    const row = list.find((t) => t && t.token_id === id);
    return row && /^\d+$/.test(String(row.balance)) ? BigInt(row.balance) : null;
  };
  const r0 = find(token0);
  const r1 = find(token1);
  if (r0 === null || r1 === null) throw new MirrorError(`the balance record of pool ${poolId} does not list both its tokens`);
  return [r0, r1];
}

/** True when people quote this pool's price as token0 per token1 (token0 is the money side), as pool.ts decides. */
export function pricedInToken0(t0, t1) {
  if (t0.isDollar) return true;
  if (t1.isDollar) return false;
  return t0.isHbar;
}

/**
 * Everything one pool says now. `hbarUsd` is HBAR's dollar price (or null when it could not be read). Dollar prices
 * follow pool.ts: USDC is one dollar; a pool with USDC prices its other token against it; a pool with HBAR and no
 * USDC prices its other token through HBAR; anything else has no dollar price here.
 */
export async function readPool(mirror, network, poolId, { hbarUsd = null, reserves = true } = {}) {
  const fixed = await poolFixed(mirror, network, poolId);
  const [t0, t1] = await Promise.all([poolToken(mirror, network, fixed.token0), poolToken(mirror, network, fixed.token1)]);
  const [slot, held] = await Promise.all([poolSlot(mirror, poolId), reserves ? poolReserves(mirror, poolId, fixed.token0, fixed.token1) : Promise.resolve(null)]);
  const oneForZero = priceToken1PerToken0(slot.sqrtPriceX96, t0.decimals, t1.decimals);
  let prices = [null, null];
  let priceSource = null;
  if (oneForZero > 0 && Number.isFinite(oneForZero)) {
    if (t0.isDollar) prices = [1, 1 / oneForZero];
    else if (t1.isDollar) prices = [oneForZero, 1];
    else if ((t0.isHbar || t1.isHbar) && typeof hbarUsd === 'number') prices = t0.isHbar ? [hbarUsd, hbarUsd / oneForZero] : [hbarUsd * oneForZero, hbarUsd];
    priceSource = `the price in SaucerSwap pool ${poolId} at the time of reading`;
  }
  const inToken0 = pricedInToken0(t0, t1);
  // The price as people quote it: one unit of the token that is not the money side, in the money side.
  const quote = inToken0 ? { base: t1, quote: t0, value: oneForZero > 0 ? 1 / oneForZero : null } : { base: t0, quote: t1, value: oneForZero };
  return {
    poolId,
    feePips: fixed.feePips,
    tickSpacing: fixed.tickSpacing,
    tokens: [t0, t1],
    tick: slot.tick,
    sqrtPriceX96: slot.sqrtPriceX96,
    oneForZero,
    prices,
    priceSource,
    pricedInToken0: inToken0,
    quote,
    reserves: held,
    name: `${t0.symbol} / ${t1.symbol}`,
    longName: `SaucerSwap V2 ${t0.symbol}/${t1.symbol} ${(fixed.feePips / 10000).toFixed(2)}% pool`,
    /** One edge of a range as people quote the price (quote per base). */
    edge(tick) {
      const p = priceAtTick(tick, t0.decimals, t1.decimals);
      return inToken0 ? 1 / p : p;
    },
  };
}

/** HBAR's dollar price, from the network's USDC/HBAR pool, as the product reads it. */
export async function readHbarUsd(mirror, network) {
  const net = NETWORKS[network];
  const pool = await readPool(mirror, network, net.referencePool, { reserves: false });
  const i = pool.tokens[0].isHbar ? 0 : pool.tokens[1].isHbar ? 1 : -1;
  if (i === -1 || !(pool.tokens[0].isDollar || pool.tokens[1].isDollar)) throw new MirrorError('the reference pool is not USDC/HBAR');
  const usd = pool.prices[i];
  if (!(usd > 0)) throw new MirrorError('the reference pool gave no usable price');
  return { usd, source: `HBAR at the price in SaucerSwap's USDC/HBAR pool ${net.referencePool} at the time of reading`, poolId: net.referencePool };
}

/** The pool of a position whose pool is not known, from the factory (getPool(token0, token1, fee)). */
export async function poolOfPosition(mirror, network, token0, token1, feePips) {
  const net = NETWORKS[network];
  const pad = (a) => a.replace(/^0x/, '').padStart(64, '0');
  const data = `0x1698ee82${pad(longZero(token0))}${pad(longZero(token1))}${BigInt(feePips).toString(16).padStart(64, '0')}`;
  const out = await mirror.call(longZero(net.factory), data, { ttlMs: FOREVER });
  const address = `0x${words(out)[0].slice(24)}`;
  if (/^0x0{40}$/.test(address)) return null;
  const asId = idOfAddress(address);
  if (asId) return asId;
  // The factory answers with the pool's own EVM address, which is not a long-zero one: the mirror node knows its id.
  const contract = await mirror.get(`/api/v1/contracts/${address}`, { ttlMs: FOREVER });
  return typeof contract?.contract_id === 'string' ? contract.contract_id : null;
}
