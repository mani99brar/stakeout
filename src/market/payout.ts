// The market's payout rule, restated outside the contract (contracts/src/market/UnsureMarket.sol).
// The contract decides what is paid; this file lets the agent, its books and the rehearsal script
// say beforehand what a settled question owes each account, and check the contract against it.
//
//   - Both sides have bets: winners get their bets back and share the losing pot and the reward,
//     in proportion to their bets.
//   - Only the winning side has bets: those bettors get their bets back and share the reward.
//   - Nobody bet on the winning side: every bet is refunded and the reward returns to the agent.
//   - The answer is void, or the question expired with no answer: the same refund.
//
// Amounts are bigint tinybars. Shares are rounded down, as in the contract; what rounding leaves
// (less than one tinybar per winning account) stays in the contract and is owed to nobody.
import type { MarketAnswer } from './abi.js';

/** What was paid into one question. */
export interface PaidIn {
  yes: bigint; // every bet on YES
  no: bigint; // every bet on NO
  reward: bigint; // what the agent added
}

/** One account's bets on one question. */
export interface Stake {
  yes: bigint;
  no: bigint;
}

function requireAmounts(...amounts: bigint[]): void {
  if (amounts.some((a) => a < 0n)) throw new Error('amounts cannot be negative');
}

/**
 * Whether a settled question refunds every bet and returns the reward to the agent.
 * `answer` is the final answer, or null for a question that expired with none.
 */
export function isRefund(paidIn: Pick<PaidIn, 'yes' | 'no'>, answer: MarketAnswer | null): boolean {
  requireAmounts(paidIn.yes, paidIn.no);
  if (answer === 'yes') return paidIn.yes === 0n;
  if (answer === 'no') return paidIn.no === 0n;
  return true; // void or expired
}

/** What a settled question owes a bettor with this stake. */
export function owedToBettor(stake: Stake, paidIn: PaidIn, answer: MarketAnswer | null): bigint {
  requireAmounts(stake.yes, stake.no, paidIn.yes, paidIn.no, paidIn.reward);
  if (stake.yes > paidIn.yes || stake.no > paidIn.no) throw new Error('a stake cannot be larger than its pot');
  if (isRefund(paidIn, answer)) return stake.yes + stake.no;
  const [own, winningPot, losingPot] = answer === 'yes' ? [stake.yes, paidIn.yes, paidIn.no] : [stake.no, paidIn.no, paidIn.yes];
  if (own === 0n) return 0n;
  return own + ((losingPot + paidIn.reward) * own) / winningPot;
}

/** What a settled question owes the agent: its reward on a refund, nothing otherwise. The agent never bets. */
export function owedToAgent(paidIn: PaidIn, answer: MarketAnswer | null): bigint {
  requireAmounts(paidIn.reward);
  return isRefund(paidIn, answer) ? paidIn.reward : 0n;
}
