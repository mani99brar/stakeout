// Self-check of the maths both scripts rely on; sends nothing and reads no key.  npx tsx sims/wash-volume/check.ts
import assert from 'node:assert/strict';
import { duration, evmAddressOf, sqrtPriceX96, traderKeyHex } from './lib.js';

// 10 tokens per HBAR: 10e6 units per 1e8 units, so sqrt(0.1) x 2^96.
const p = sqrtPriceX96(10);
assert.ok(Math.abs(Number(p) / 2 ** 96 - Math.sqrt(0.1)) < 1e-12, 'sqrtPriceX96(10)');
assert.ok(p * p <= (10_000_000n << 192n) / 100_000_000n && (p + 1n) * (p + 1n) > (10_000_000n << 192n) / 100_000_000n, 'floor sqrt');

// Trader keys: fixed for a deployer key, different per trader and from the deployer. A made-up key, not a real one.
const fake = '11'.repeat(32);
assert.equal(traderKeyHex(fake, 1), traderKeyHex(fake, 1));
const addrs = new Set([fake, traderKeyHex(fake, 1), traderKeyHex(fake, 2), traderKeyHex(fake, 3)].map(evmAddressOf));
assert.equal(addrs.size, 4);

assert.equal(duration('60s'), 60_000);
assert.equal(duration('1.5h'), 5_400_000);
assert.throws(() => duration('60'));
console.log('wash-volume self-check passed');
