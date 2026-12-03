// The agent's side of the market for unsure decisions: open a market from a Question, read the pots,
// propose the answer, settle, and collect what the contract owes the agent.
//
// There is no bet method here, on purpose: the agent never bets in its own markets, and the contract
// refuses the agent's address as well.
//
// Units. Every amount is a bigint in tinybars (1 HBAR = 100,000,000). The one exception is the value
// attached to a transaction on the JSON-RPC wire, which Hedera's relay expects in weibars (18 decimals).
// This file converts once, in `open`, and nowhere else: the `maxBet` argument and every pot read back
// are tinybars.
import { keccak256, toUtf8Bytes } from 'ethers';
import { tinybarToWei } from '../config.js';
import type { Evidence, Proposal, Question } from '../types.js';
import { ANSWER_CODE, type MarketAnswer, type MarketPhase } from './abi.js';

export type { MarketAnswer, MarketPhase } from './abi.js';

export interface TxRef {
  hash: string; // the EVM transaction hash
}

/** One question as the contract holds it. Times are unix seconds; amounts are tinybars. */
export interface OnChainQuestion {
  closesAt: bigint;
  challengePeriod: bigint;
  challengeEndsAt: bigint; // 0 until an answer is proposed
  challengedAt: bigint; // 0 unless challenged
  phase: MarketPhase;
  answer: MarketAnswer | null; // the proposed answer, then the final one
  refunded: boolean; // final only: every bet is refunded and the reward returns to the agent
  maxBet: bigint;
  reward: bigint;
  yesPot: bigint;
  noPot: bigint;
  paidOut: bigint;
}

/**
 * The calls this client needs from the contract. The real port (./evm.ts) sends them through Hedera's
 * JSON-RPC relay; tests use an in-memory one that refuses what the contract refuses.
 */
export interface MarketPort {
  readonly address: string; // the contract, 0x form
  readonly sender: string; // the account this port signs with, 0x form
  roles(): Promise<{ agent: string; arbitrator: string; owner: string }>;
  /** The latest consensus time the node reports, in unix seconds. */
  chainTime(): Promise<bigint>;
  question(questionId: string): Promise<OnChainQuestion>;
  claimable(questionId: string, account: string): Promise<bigint>;
  /** `valueWei` is the reward on the wire (weibars); `maxBet` is tinybars. */
  open(args: {
    questionId: string;
    closesAt: bigint;
    challengePeriod: bigint;
    maxBet: bigint;
    valueWei: bigint;
  }): Promise<TxRef>;
  proposeAnswer(questionId: string, answer: 1 | 2 | 3): Promise<TxRef & { challengeEndsAt: bigint }>;
  finalize(questionId: string): Promise<TxRef>;
  claim(questionId: string): Promise<TxRef & { amount: bigint }>;
}

/** What the agent sets when it opens a market, beyond the Question itself. */
export interface MarketTerms {
  rewardTinybar: bigint; // what the agent adds to the winners' pot
  maxBetTinybar: bigint; // the most one bet may be
  challengePeriodSec: number; // how long the proposed answer can be challenged
  hbarUsd: number; // the HBAR price, used only to check the reward against what the answer is worth
}

export interface MarketPots {
  yes: bigint;
  no: bigint;
  reward: bigint;
  /** True once betting has closed, so these pots can no longer change. */
  bettingClosed: boolean;
}

export type MarketVerdict =
  | { verdict: 'leave'; yesPct: number; why: string }
  | { verdict: 'no-force'; yesPct: number | null; why: string };

const TINYBAR_PER_HBAR = 100_000_000;
const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const iso = (unixSeconds: bigint): string => new Date(Number(unixSeconds) * 1000).toISOString();

/**
 * The id a question has on the contract. It is a fingerprint of the question's wording, its closing
 * time, the record that settles it and the binding rule, so anyone can check that the market on chain
 * is the question that was published, with the rule that was stated before it opened.
 */
export function questionKey(question: Question): string {
  return keccak256(
    toUtf8Bytes(
      JSON.stringify([
        question.id,
        question.venueId,
        question.text,
        question.closesAt,
        question.settlesBy,
        question.rule.yesMeans,
        question.rule.leaveIfYesPctAtLeast,
      ]),
    ),
  );
}

function ruleThreshold(question: Question): number {
  const pct = question.rule.leaveIfYesPctAtLeast;
  if (question.rule.yesMeans !== 'danger') throw new Error('the rule must read YES as danger');
  if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
    throw new Error(`leaveIfYesPctAtLeast must be above 0 and at most 100, got ${pct}`);
  }
  return pct;
}

/**
 * Applies the rule the agent stated before the market opened. It binds toward caution only: enough
 * YES when betting closes forces the agent out. Anything else forces nothing. It never tells the
 * agent to stay or to enter; with `no-force` the agent decides by its own judgement.
 *
 * `minTotal` (tinybars, default 0) is the smallest pot the rule binds on. With the default, a single
 * tinybar on YES in an otherwise empty market forces a leave.
 */
export function marketVerdict(question: Question, pots: MarketPots, opts: { minTotal?: bigint } = {}): MarketVerdict {
  const threshold = ruleThreshold(question);
  if (pots.yes < 0n || pots.no < 0n) throw new Error('pots cannot be negative');
  const total = pots.yes + pots.no;
  // Whole-number arithmetic throughout: shares are compared in millionths of the pot.
  const yesPct = total === 0n ? null : Number((pots.yes * 1_000_000n) / total) / 10_000;

  if (!pots.bettingClosed) {
    return { verdict: 'no-force', yesPct, why: 'betting is still open; the rule binds on the pots at the close' };
  }
  if (total === 0n) return { verdict: 'no-force', yesPct: null, why: 'nobody bet' };
  if (total < (opts.minTotal ?? 0n)) {
    return { verdict: 'no-force', yesPct, why: `the pot (${total} tinybars) is below the smallest pot the rule binds on` };
  }
  // Rounding the threshold down can only make a leave more likely.
  const thresholdMillionths = BigInt(Math.floor(threshold * 10_000));
  if (pots.yes * 1_000_000n >= thresholdMillionths * total) {
    return { verdict: 'leave', yesPct: yesPct ?? 0, why: `YES closed at ${yesPct}%, at or above the stated ${threshold}%` };
  }
  return { verdict: 'no-force', yesPct, why: `YES closed at ${yesPct}%, below the stated ${threshold}%` };
}

export interface MarketClient {
  /** The contract's id for this question. */
  key(question: Question): string;
  /** Opens the market and returns the question with its `market` field filled in. */
  open(question: Question, terms: MarketTerms): Promise<{ question: Question; tx: TxRef }>;
  pots(question: Question): Promise<MarketPots>;
  state(question: Question): Promise<OnChainQuestion>;
  /** Proposes the answer and returns the proposal to publish on the public log. */
  propose(question: Question, answer: MarketAnswer, evidence: Evidence[]): Promise<{ proposal: Proposal; tx: TxRef }>;
  /** Settles an unchallenged proposal once its challenge period has ended. Anyone may do this. */
  finalize(question: Question): Promise<{ tx: TxRef }>;
  /** Collects what the contract owes this account. Sends nothing when nothing is owed. */
  claim(question: Question): Promise<{ amount: bigint; tx?: TxRef }>;
}

/**
 * @param port     the contract, as seen by the account that signs
 * @param contract the contract's Hedera id (0.0.N), recorded in each opened question
 */
export function createMarketClient(port: MarketPort, contract: { contractId: string }): MarketClient {
  async function requireAgent(): Promise<void> {
    const { agent } = await port.roles();
    if (!sameAddress(agent, port.sender)) {
      throw new Error(`this account (${port.sender}) is not the market's agent (${agent})`);
    }
  }

  async function existing(question: Question): Promise<{ id: string; onChain: OnChainQuestion }> {
    const id = questionKey(question);
    const onChain = await port.question(id);
    if (onChain.phase === 'none') throw new Error(`no market is open for question ${question.id}`);
    return { id, onChain };
  }

  return {
    key: questionKey,

    async open(question, terms) {
      ruleThreshold(question);
      if (question.market && (question.market.chain !== 'hedera' || question.market.contract !== contract.contractId)) {
        throw new Error(`question ${question.id} already names a different market`);
      }
      // The policy's limit: what the agent adds to the pot is always less than the answer is worth.
      if (!(question.rewardUsd < question.answerValueUsd)) {
        throw new Error(`the reward ($${question.rewardUsd}) must be less than the answer's value ($${question.answerValueUsd})`);
      }
      if (terms.rewardTinybar < 0n) throw new Error('the reward cannot be negative');
      if (!Number.isFinite(terms.hbarUsd) || terms.hbarUsd <= 0) throw new Error('an HBAR price is needed to check the reward');
      const rewardUsd = (Number(terms.rewardTinybar) / TINYBAR_PER_HBAR) * terms.hbarUsd;
      if (!(rewardUsd < question.answerValueUsd)) {
        throw new Error(
          `the reward (${terms.rewardTinybar} tinybars, about $${rewardUsd.toFixed(4)}) must be worth less than the answer ($${question.answerValueUsd})`,
        );
      }
      if (terms.maxBetTinybar <= 0n) throw new Error('the largest bet must be above zero');
      if (!Number.isInteger(terms.challengePeriodSec) || terms.challengePeriodSec < 1) {
        throw new Error('the challenge period must be a whole number of seconds, at least 1');
      }
      const closesMs = Date.parse(question.closesAt);
      if (!Number.isFinite(closesMs) || closesMs % 1000 !== 0) {
        throw new Error(`closesAt must be a time on a whole second, got ${question.closesAt}`);
      }
      const closesAt = BigInt(closesMs / 1000);

      await requireAgent();
      const now = await port.chainTime();
      if (closesAt <= now) throw new Error(`closesAt (${question.closesAt}) is not after the chain's time (${iso(now)})`);
      const id = questionKey(question);
      if ((await port.question(id)).phase !== 'none') throw new Error(`a market for question ${question.id} already exists`);

      const tx = await port.open({
        questionId: id,
        closesAt,
        challengePeriod: BigInt(terms.challengePeriodSec),
        maxBet: terms.maxBetTinybar, // tinybars: compared with msg.value inside the EVM
        valueWei: tinybarToWei(terms.rewardTinybar), // weibars: the wire's unit for value
      });
      return {
        question: { ...question, market: { chain: 'hedera', contract: contract.contractId, marketId: id } },
        tx,
      };
    },

    async pots(question) {
      // The clock is read before the pots, never after. A bet can land between two reads; with this
      // order the pots are at least as new as the clock, so `bettingClosed` is only ever true for
      // pots that already hold every bet. The other order could call stale pots final.
      const now = await port.chainTime();
      const { onChain } = await existing(question);
      return { yes: onChain.yesPot, no: onChain.noPot, reward: onChain.reward, bettingClosed: now >= onChain.closesAt };
    },

    async state(question) {
      return (await existing(question)).onChain;
    },

    async propose(question, answer, evidence) {
      if (evidence.length === 0) throw new Error('an answer needs at least one public record as evidence');
      const { id, onChain } = await existing(question);
      if (onChain.phase !== 'open') throw new Error(`question ${question.id} already has an answer proposed (${onChain.phase})`);
      await requireAgent();
      const now = await port.chainTime();
      if (now < onChain.closesAt) throw new Error(`betting on question ${question.id} is open until ${iso(onChain.closesAt)}`);

      const tx = await port.proposeAnswer(id, ANSWER_CODE[answer]);
      const proposal: Proposal = {
        id: `market-answer:${question.id}`,
        kind: 'market-answer',
        at: iso(tx.challengeEndsAt - onChain.challengePeriod),
        challengeEndsAt: iso(tx.challengeEndsAt),
        body: { kind: 'market-answer', questionId: question.id, answer, evidence },
      };
      return { proposal, tx: { hash: tx.hash } };
    },

    async finalize(question) {
      const { id, onChain } = await existing(question);
      if (onChain.phase !== 'proposed') throw new Error(`question ${question.id} cannot be finalized while it is ${onChain.phase}`);
      const now = await port.chainTime();
      if (now < onChain.challengeEndsAt) {
        throw new Error(`the challenge period for question ${question.id} runs until ${iso(onChain.challengeEndsAt)}`);
      }
      return { tx: await port.finalize(id) };
    },

    async claim(question) {
      const { id, onChain } = await existing(question);
      if (onChain.phase !== 'final') throw new Error(`question ${question.id} is not settled yet (${onChain.phase})`);
      if ((await port.claimable(id, port.sender)) === 0n) return { amount: 0n };
      const tx = await port.claim(id);
      return { amount: tx.amount, tx: { hash: tx.hash } };
    },
  };
}
