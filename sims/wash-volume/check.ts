// Self-check of the maths and rules both scripts rely on; sends nothing and reads no key.  npx tsx sims/wash-volume/check.ts
import assert from 'node:assert/strict';
import {
  HBAR, buildSchedule, checkTokenName, checkTokenSymbol, creationValue, duration, evmAddressOf, sqrtPriceX96, tinycentsToTinybar, tokenNameProblem,
  tokenSymbolProblem, traderKeyHex, type ScheduleSettings,
} from './lib.js';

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

// The token's name and symbol: nothing that says what the token is for, in any letter case. The accepted
// examples are placeholders, not suggestions.
for (const bad of ['test', 'TEST', 'Contest', 'sim', 'Simple', 'wash', 'stake', 'Stakeout', 'fake', 'rug', 'drill', 'hack', 'demo', 'sample', 'my SaMpLe'])
  assert.throws(() => checkTokenName(bad), /contains/, `name ${bad}`);
assert.throws(() => checkTokenName('   '), /empty/);
assert.throws(() => checkTokenName('k'.repeat(101)), /100 bytes/);
assert.doesNotThrow(() => checkTokenName('Kkkk Kkkk'));
for (const bad of ['SIMX', 'WASH', 'RUGX', 'DEMO', 'HACK']) assert.throws(() => checkTokenSymbol(bad), /contains/, `symbol ${bad}`);
for (const bad of ['KK', 'KKKKKK', 'kkk', 'KK1', 'K-KK', '']) assert.throws(() => checkTokenSymbol(bad), /3 to 5 capital letters/, `symbol ${bad}`);
assert.doesNotThrow(() => checkTokenSymbol('KKK'));
assert.doesNotThrow(() => checkTokenSymbol('KKKKK'));
assert.equal(tokenNameProblem('Kkkk Kkkk'), undefined);
assert.match(tokenNameProblem('a DRILL coin')!, /contains "drill"/);
assert.equal(tokenSymbolProblem('KKK'), undefined);
assert.match(tokenSymbolProblem('KK')!, /3 to 5 capital letters/);

// The creation value: the fee, plus 5% rounded up, plus 1 HBAR.
assert.equal(creationValue(200n * HBAR), 211n * HBAR);
assert.equal(creationValue(101n), 101n + 6n + HBAR);
assert.equal(creationValue(0n), HBAR);
// $10 in tinycents at 4.4255 cents an HBAR, rounded up: 225.96... HBAR.
assert.equal(tinycentsToTinybar(100_000_000_000n, { cent_equivalent: 132_765, hbar_equivalent: 30_000 }), 22_596_316_801n);

// The schedule: quiet trades first, then buy-and-sell pairs that alternate, then the ending.
const base: ScheduleSettings = {
  quietMs: 60 * 60_000, quietTrades: 4, quietSizeHbar: 1, ordinaryTrader: 3, washMs: 60 * 60_000, everyMs: 60_000, sizeHbar: 3, washTraders: [1, 2],
  ending: 'none', endingAfterMs: 60 * 60_000, seed: '1',
};
function checkSchedule(s: ScheduleSettings): void {
  const out = buildSchedule(s);
  const quiet = out.steps.filter((x) => x.role === 'ordinary');
  const wash = out.steps.filter((x) => x.role === 'wash');
  const ends = out.steps.filter((x) => x.role === 'ending');
  assert.equal(out.washStartMs, s.quietMs);
  assert.equal(out.washStopMs, s.quietMs + s.washMs);
  assert.equal(quiet.length, s.quietTrades);
  for (const q of quiet) {
    assert.ok(q.atMs >= 0 && q.atMs < out.washStartMs, 'a quiet trade falls before the wash starts');
    assert.equal(q.trader, s.ordinaryTrader);
    assert.ok(q.hbar! >= s.quietSizeHbar * 0.5 && q.hbar! <= s.quietSizeHbar * 1.5, 'quiet size within +/-50%');
  }
  assert.equal(wash.length, 2 * out.pairs);
  assert.ok(out.pairs * 2 * s.everyMs <= s.washMs);
  for (const [k, w] of wash.entries()) {
    assert.equal(w.what, k % 2 === 0 ? 'buy' : 'sell', 'wash steps alternate buy and sell');
    assert.ok(w.atMs >= out.washStartMs && w.atMs < out.washStopMs);
    if (w.what === 'sell') {
      // The pair link points at the buy just before it, by the same account, in the order the run plays.
      const buy = out.steps[w.pairOf!]!;
      assert.equal(buy, wash[k - 1]);
      assert.equal(buy.what, 'buy');
      assert.equal(buy.trader, w.trader);
      assert.ok(w.pairOf! < out.steps.indexOf(w));
    }
  }
  const turns = s.washTraders.slice(0, Math.min(out.pairs, s.washTraders.length));
  assert.deepEqual([...new Set(wash.map((w) => w.trader))], turns, 'the accounts take turns');
  if (s.ending === 'none') assert.equal(ends.length, 0);
  else {
    assert.equal(ends.length, 1);
    assert.equal(ends[0]!.atMs, out.washStartMs + s.endingAfterMs, 'the ending is counted from the start of the wash');
    assert.equal(out.endingAtMs, ends[0]!.atMs);
  }
  for (let i = 1; i < out.steps.length; i++) assert.ok(out.steps[i - 1]!.atMs <= out.steps[i]!.atMs, 'in time order');
  assert.deepEqual(buildSchedule(s), out, 'the same settings give the same schedule');
}
checkSchedule(base);
checkSchedule({ ...base, ending: 'pull' });
checkSchedule({ ...base, ending: 'pull', endingAfterMs: 30 * 60_000 + 30_000 }); // mid-wash, between two swaps
checkSchedule({ ...base, ending: 'dump', endingAfterMs: 30 * 60_000 }); // mid-wash, at the same moment as a swap
checkSchedule({ ...base, quietTrades: 0, quietMs: 0 });
checkSchedule({ ...base, washMs: 330_000, washTraders: [1, 2, 3], seed: '7' }); // room for five swaps: two pairs, the odd one dropped
assert.equal(buildSchedule({ ...base, washMs: 330_000 }).pairs, 2);
assert.notDeepEqual(buildSchedule({ ...base, seed: '2' }).steps, buildSchedule(base).steps, 'the seed moves the quiet trades');
assert.throws(() => buildSchedule({ ...base, quietMs: 0 }), /quiet/);
assert.throws(() => buildSchedule({ ...base, washMs: 60_000 }), /pair/);
console.log('wash-volume self-check passed');
