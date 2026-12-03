import { describe, expect, it } from 'vitest';
import { isRefund, owedToAgent, owedToBettor, type PaidIn, type Stake } from '../../src/market/payout.js';
import type { MarketAnswer } from '../../src/market/abi.js';
import { FakeMarket } from './fake-market.js';

const HBAR = 100_000_000n;
const WEI_PER_TINYBAR = 10_000_000_000n;
const paid = (yes: bigint, no: bigint, reward = 10n * HBAR): PaidIn => ({ yes, no, reward });

describe('the payout rule', () => {
  it('both sides have bets: winners get their bets back and share the losing pot and the reward', () => {
    const paidIn = paid(40n * HBAR, 20n * HBAR);
    expect(isRefund(paidIn, 'yes')).toBe(false);
    // 30 of the 40 on YES: 30 back, and three quarters of 20 + 10.
    expect(owedToBettor({ yes: 30n * HBAR, no: 0n }, paidIn, 'yes')).toBe(30n * HBAR + (30n * HBAR * 3n) / 4n);
    expect(owedToBettor({ yes: 10n * HBAR, no: 0n }, paidIn, 'yes')).toBe(10n * HBAR + (30n * HBAR) / 4n);
    expect(owedToBettor({ yes: 0n, no: 20n * HBAR }, paidIn, 'yes')).toBe(0n);
    expect(owedToAgent(paidIn, 'yes')).toBe(0n);
  });

  it('only the winning side has bets: bets come back and the reward is shared', () => {
    for (const answer of ['yes', 'no'] as const) {
      const paidIn = answer === 'yes' ? paid(40n * HBAR, 0n) : paid(0n, 40n * HBAR);
      const stake = (amount: bigint): Stake => (answer === 'yes' ? { yes: amount, no: 0n } : { yes: 0n, no: amount });
      expect(isRefund(paidIn, answer)).toBe(false);
      expect(owedToBettor(stake(30n * HBAR), paidIn, answer)).toBe(30n * HBAR + (10n * HBAR * 3n) / 4n);
      expect(owedToBettor(stake(10n * HBAR), paidIn, answer)).toBe(10n * HBAR + (10n * HBAR) / 4n);
      expect(owedToAgent(paidIn, answer)).toBe(0n);
    }
  });

  it('nobody bet on the winning side: every bet is refunded and the reward returns to the agent', () => {
    const paidIn = paid(40n * HBAR, 0n);
    expect(isRefund(paidIn, 'no')).toBe(true);
    expect(owedToBettor({ yes: 30n * HBAR, no: 0n }, paidIn, 'no')).toBe(30n * HBAR);
    expect(owedToAgent(paidIn, 'no')).toBe(10n * HBAR);
    // No bets at all is the same case.
    expect(isRefund(paid(0n, 0n), 'yes')).toBe(true);
    expect(owedToAgent(paid(0n, 0n), 'yes')).toBe(10n * HBAR);
  });

  it('void, and a question that expired unanswered: every bet is refunded and the reward returns', () => {
    const paidIn = paid(40n * HBAR, 20n * HBAR);
    for (const answer of ['void', null] as const) {
      expect(isRefund(paidIn, answer)).toBe(true);
      expect(owedToBettor({ yes: 30n * HBAR, no: 5n * HBAR }, paidIn, answer)).toBe(35n * HBAR);
      expect(owedToAgent(paidIn, answer)).toBe(10n * HBAR);
    }
  });

  it('rounds shares down, so what is owed never exceeds what was paid in', () => {
    const paidIn = paid(3n, 0n, 10n); // 10 tinybars of reward among three bets of one tinybar
    const each = owedToBettor({ yes: 1n, no: 0n }, paidIn, 'yes');
    expect(each).toBe(1n + 3n);
    expect(3n * each).toBe(12n); // 13 were paid in; one tinybar is owed to nobody
  });

  it('refuses amounts that cannot be', () => {
    expect(() => isRefund({ yes: -1n, no: 0n }, 'yes')).toThrow(/negative/);
    expect(() => owedToBettor({ yes: 5n, no: 0n }, paid(4n, 0n), 'yes')).toThrow(/larger than its pot/);
  });

  it('agrees with the market for random bets, answers and rewards', () => {
    const AGENT = '0x00000000000000000000000000000000000a6e17';
    const account = (i: number): string => '0x' + (0xb0b0000 + i).toString(16).padStart(40, '0');
    // A small generator with a fixed seed, so a failure can be repeated.
    let seed = 0x5eed1234;
    const next = (below: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % below;
    };

    for (let round = 0; round < 300; round++) {
      const market = new FakeMarket({ agent: AGENT, arbitrator: account(900), owner: account(901) });
      const id = '0x' + round.toString(16).padStart(64, '0');
      const reward = BigInt(next(1000)) * BigInt(next(3) === 0 ? 1 : 1_000_003);
      market.open(AGENT, id, market.now + 100n, 50n, 1n, 1_000_000n * HBAR, reward * WEI_PER_TINYBAR);

      const n = next(6);
      const stakes: Stake[] = [];
      const paidIn: PaidIn = { yes: 0n, no: 0n, reward };
      for (let i = 0; i < n; i++) {
        const side = next(3); // 0: YES only, 1: NO only, 2: both
        const amount = (): bigint => (next(4) === 0 ? BigInt(1 + next(1000)) : BigInt(1 + next(1_000_000)) * 977n);
        const stake: Stake = { yes: side === 1 ? 0n : amount(), no: side === 0 ? 0n : amount() };
        if (stake.yes > 0n) market.bet(account(i), id, true, stake.yes * WEI_PER_TINYBAR);
        if (stake.no > 0n) market.bet(account(i), id, false, stake.no * WEI_PER_TINYBAR);
        stakes.push(stake);
        paidIn.yes += stake.yes;
        paidIn.no += stake.no;
      }

      const answer = (['yes', 'no', 'void'] as const)[next(3)] as MarketAnswer;
      market.now += 100n;
      market.proposeAnswer(AGENT, id, { yes: 1, no: 2, void: 3 }[answer]);
      market.now += 50n;
      market.finalize(account(0), id);

      let owedInAll = owedToAgent(paidIn, answer);
      expect(market.claimable(id, AGENT)).toBe(owedInAll);
      stakes.forEach((stake, i) => {
        const owed = owedToBettor(stake, paidIn, answer);
        expect(market.claimable(id, account(i))).toBe(owed);
        owedInAll += owed;
      });
      const total = paidIn.yes + paidIn.no + paidIn.reward;
      expect(owedInAll).toBeLessThanOrEqual(total);
      // A refund returns everything; otherwise rounding leaves less than one tinybar per bettor.
      if (isRefund(paidIn, answer)) expect(owedInAll).toBe(total);
      else expect(total - owedInAll).toBeLessThan(BigInt(Math.max(n, 1)));
    }
  });
});
