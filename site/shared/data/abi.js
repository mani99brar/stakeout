// The few contract calls this layer makes, written and read by hand (no library): every argument and result here is
// a 32-byte word, apart from multicall's list of byte strings. The selectors are the first four bytes of each
// function's keccak hash, as the product's src/venues/abis.ts names the functions.

export const SEL = {
  positions: '0x99fbab88', // positions(uint256 tokenSN)
  slot0: '0x3850c7bd',
  token0: '0x0dfe1681',
  token1: '0xd21220a7',
  fee: '0xddca3f43',
  tickSpacing: '0xd0c93a7c',
  liquidity: '0x1a686502',
  feeGrowthGlobal0X128: '0xf3058399',
  feeGrowthGlobal1X128: '0x46141319',
  ticks: '0xf30dba93', // ticks(int24)
  multicall: '0xac9650d8', // multicall(bytes[])
  collect: '0xfc6f7865', // collect((uint256 tokenSN,address recipient,uint128 amount0Max,uint128 amount1Max))
  unwrapWHBAR: '0x5fb043af', // unwrapWHBAR(uint256 amountMinimum,address recipient)
  decreaseLiquidity: '0x0c49ccbe',
  mint: '0x88316456',
};

const TWO256 = 1n << 256n;
export const word = (n) => (BigInt.asUintN(256, BigInt(n))).toString(16).padStart(64, '0');
const addrWord = (address) => address.toLowerCase().replace(/^0x/, '').padStart(64, '0');

/** 0.0.N as the 20-byte "long zero" address the EVM side uses. */
export function longZero(id) {
  const [shard, realm, num] = id.split('.').map((x) => BigInt(x));
  return `0x${shard.toString(16).padStart(8, '0')}${realm.toString(16).padStart(16, '0')}${num.toString(16).padStart(16, '0')}`;
}

/** A long-zero address back to 0.0.N (as the product's idFromLongZero reads it), or null for one that is not. */
export function idOfAddress(hexWord) {
  const value = BigInt(`0x${hexWord.replace(/^0x/, '').padStart(64, '0').slice(24)}`);
  return value >= 1n << 64n ? null : `0.0.${value}`;
}

/** The result's words: 64 hex characters each. */
export function words(result) {
  const hex = String(result || '').replace(/^0x/, '');
  if (hex.length % 64 !== 0) throw new Error('a contract result is not whole 32-byte words');
  const out = [];
  for (let i = 0; i < hex.length; i += 64) out.push(hex.slice(i, i + 64));
  return out;
}
export const uint = (w) => BigInt(`0x${w}`);
export const int = (w) => {
  const n = uint(w);
  return n >= 1n << 255n ? n - TWO256 : n;
};

export const encode = {
  positions: (serial) => SEL.positions + word(serial),
  ticks: (tick) => SEL.ticks + word(BigInt.asUintN(256, BigInt(tick))),
  collect: (serial, recipient, max0, max1) => SEL.collect + word(serial) + addrWord(recipient) + word(max0) + word(max1),
  unwrapWHBAR: (minimum, recipient) => SEL.unwrapWHBAR + word(minimum) + addrWord(recipient),
  /** multicall(bytes[]): an offset, the count, each item's offset, then each item as length and padded bytes. */
  multicall: (calls) => {
    const items = calls.map((c) => c.replace(/^0x/, ''));
    const head = [word(32), word(items.length)];
    const bodies = [];
    let offset = 32 * items.length;
    const offsets = [];
    for (const item of items) {
      offsets.push(word(offset));
      const len = item.length / 2;
      const padded = item.padEnd(Math.ceil(len / 32) * 64, '0');
      bodies.push(word(len) + padded);
      offset += 32 + Math.ceil(len / 32) * 32;
    }
    return SEL.multicall + head.join('') + offsets.join('') + bodies.join('');
  },
};

/** multicall's result: a list of byte strings, each returned as 0x hex. */
export function decodeBytesList(result) {
  const hex = String(result).replace(/^0x/, '');
  const at = (byte) => Number(BigInt(`0x${hex.slice(byte * 2, byte * 2 + 64)}`));
  const base = at(0);
  const count = at(base);
  const out = [];
  for (let i = 0; i < count; i++) {
    const start = base + 32 + at(base + 32 + i * 32);
    const len = at(start);
    out.push(`0x${hex.slice((start + 32) * 2, (start + 32 + len) * 2)}`);
  }
  return out;
}

/** positions(serial): the position manager's record of one position token. */
export function decodePosition(result) {
  const w = words(result);
  if (w.length < 10) throw new Error('the position manager gave no position');
  return {
    token0: idOfAddress(w[0]),
    token1: idOfAddress(w[1]),
    feePips: Number(uint(w[2])),
    tickLower: Number(int(w[3])),
    tickUpper: Number(int(w[4])),
    liquidity: uint(w[5]),
    feeGrowthInside0LastX128: uint(w[6]),
    feeGrowthInside1LastX128: uint(w[7]),
    tokensOwed0: uint(w[8]),
    tokensOwed1: uint(w[9]),
  };
}

/** slot0(): the pool's price now. */
export function decodeSlot0(result) {
  const w = words(result);
  if (w.length < 2) throw new Error('the pool gave no price');
  return { sqrtPriceX96: uint(w[0]), tick: Number(int(w[1])) };
}

/** ticks(t): only the two fee counters "outside" the tick are used here. */
export function decodeTick(result) {
  const w = words(result);
  if (w.length < 4) throw new Error('the pool gave no tick record');
  return { feeGrowthOutside0X128: uint(w[2]), feeGrowthOutside1X128: uint(w[3]) };
}
