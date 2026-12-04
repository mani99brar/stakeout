// An in-memory stand-in for the UnsureMarket contract behind Hedera's relay. It refuses what the
// contract refuses, under the contract's own error names, and it treats units the way Hedera does:
// the value attached to a transaction arrives in weibars and the EVM sees tinybars.
import { TINYBAR_IN_WEI } from '../../src/config.js';
import { answerFromCode } from '../../src/market/abi.js';
import type { MarketPort, OnChainQuestion } from '../../src/market/client.js';

const MAX_WINDOW = 30n * 86_400n;
const ANSWER_WINDOW = 7n * 86_400n;
const RULING_WINDOW = 30n * 86_400n;

export interface SentCall {
  from: string;
  fn: string;
  valueWei: bigint;
  args: unknown[];
}

export class FakeMarket {
  readonly address = '0x00000000000000000000000000000000000fa4e1';
  now = 1_800_000_000n; // the chain's clock, in seconds; tests move it
  readonly sent: SentCall[] = [];
  private readonly questions = new Map<string, OnChainQuestion>();
  private readonly yesStake = new Map<string, bigint>();
  private readonly noStake = new Map<string, bigint>();
  private readonly claimedBy = new Set<string>();
  private readonly blocks = new Map<bigint, Map<string, OnChainQuestion>>();
  private blockNumber = 0n;
  private txCount = 0;

  constructor(readonly roleSet: { agent: string; arbitrator: string; owner: string }) {}

  /** The contract as one account sees it. */
  as(sender: string): MarketPort {
    return {
      address: this.address,
      sender,
      roles: async () => ({ ...this.roleSet }),
      chainTime: async () => this.now,
      chainHead: async () => this.head(),
      question: async (id, atBlock) => ({ ...(atBlock === undefined ? this.read(id) : this.readAt(id, atBlock)) }),
      claimable: async (id, account) => this.claimable(id, account),
      open: async (a) => {
        this.open(sender, a.questionId, a.closesAt, a.challengePeriod, a.minBet, a.maxBet, a.valueWei);
        return this.tx();
      },
      proposeAnswer: async (id, answer) => {
        this.proposeAnswer(sender, id, answer);
        return { ...this.tx(), challengeEndsAt: this.read(id).challengeEndsAt };
      },
      finalize: async (id) => {
        this.finalize(sender, id);
        return this.tx();
      },
      claim: async (id) => ({ amount: this.claim(sender, id), ...this.tx() }),
    };
  }

  // ---------- the contract's functions ----------

  open(from: string, id: string, closesAt: bigint, challengePeriod: bigint, minBet: bigint, maxBet: bigint, valueWei: bigint): void {
    const value = this.receive(from, 'open', valueWei, [id, closesAt, challengePeriod, minBet, maxBet]);
    if (!same(from, this.roleSet.agent)) throw new Error('NotAgent');
    if (this.questions.has(id)) throw new Error('QuestionExists');
    if (closesAt <= this.now || closesAt > this.now + MAX_WINDOW) throw new Error('BadCloseTime');
    if (challengePeriod === 0n || challengePeriod > MAX_WINDOW) throw new Error('BadChallengePeriod');
    if (maxBet === 0n) throw new Error('BadMaxBet');
    if (minBet === 0n || minBet > maxBet) throw new Error('BadMinBet');
    this.questions.set(id, {
      closesAt,
      challengePeriod,
      challengeEndsAt: 0n,
      challengedAt: 0n,
      phase: 'open',
      answer: null,
      refunded: false,
      minBet,
      maxBet,
      reward: value,
      yesPot: 0n,
      noPot: 0n,
      paidOut: 0n,
    });
  }

  bet(from: string, id: string, yes: boolean, valueWei: bigint): void {
    const value = this.receive(from, 'bet', valueWei, [id, yes]);
    const q = this.stored(id);
    if (q.phase !== 'open') throw new Error(`WrongPhase(${q.phase})`);
    if (this.now >= q.closesAt) throw new Error('BettingClosed');
    if (same(from, this.roleSet.agent)) throw new Error('AgentCannotBet');
    if (value < q.minBet || value > q.maxBet) throw new Error('BadAmount');
    const stakes = yes ? this.yesStake : this.noStake;
    stakes.set(key(id, from), (stakes.get(key(id, from)) ?? 0n) + value);
    if (yes) q.yesPot += value;
    else q.noPot += value;
  }

  proposeAnswer(from: string, id: string, answer: number): void {
    this.receive(from, 'proposeAnswer', 0n, [id, answer]);
    if (!same(from, this.roleSet.agent)) throw new Error('NotAgent');
    const q = this.stored(id);
    if (q.phase !== 'open') throw new Error(`WrongPhase(${q.phase})`);
    if (this.now < q.closesAt) throw new Error('BettingStillOpen');
    const word = answerFromCode(answer);
    if (word === null) throw new Error('BadAnswer');
    q.phase = 'proposed';
    q.answer = word;
    q.challengeEndsAt = this.now + q.challengePeriod;
  }

  challenge(from: string, id: string): void {
    this.receive(from, 'challenge', 0n, [id]);
    const q = this.stored(id);
    if (q.phase !== 'proposed') throw new Error(`WrongPhase(${q.phase})`);
    if (this.now >= q.challengeEndsAt) throw new Error('ChallengePeriodOver');
    q.phase = 'challenged';
    q.challengedAt = this.now;
  }

  rule(from: string, id: string, answer: number): void {
    this.receive(from, 'rule', 0n, [id, answer]);
    if (!same(from, this.roleSet.arbitrator)) throw new Error('NotArbitrator');
    const q = this.stored(id);
    if (q.phase !== 'challenged') throw new Error(`WrongPhase(${q.phase})`);
    const word = answerFromCode(answer);
    if (word === null) throw new Error('BadAnswer');
    this.settle(q, word);
  }

  finalize(from: string, id: string): void {
    this.receive(from, 'finalize', 0n, [id]);
    const q = this.stored(id);
    if (q.phase !== 'proposed') throw new Error(`WrongPhase(${q.phase})`);
    if (this.now < q.challengeEndsAt) throw new Error('ChallengePeriodRunning');
    this.settle(q, q.answer ?? 'void');
  }

  bypass(from: string, id: string): void {
    this.receive(from, 'bypass', 0n, [id]);
    if (!same(from, this.roleSet.owner)) throw new Error('NotOwner');
    const q = this.stored(id);
    if (q.phase !== 'proposed') throw new Error(`WrongPhase(${q.phase})`);
    if (this.now >= q.challengeEndsAt) throw new Error('ChallengePeriodOver');
    this.settle(q, q.answer ?? 'void');
  }

  expire(from: string, id: string): void {
    this.receive(from, 'expire', 0n, [id]);
    const q = this.stored(id);
    const noProposal = q.phase === 'open' && this.now >= q.closesAt + ANSWER_WINDOW;
    const noRuling = q.phase === 'challenged' && this.now >= q.challengedAt + RULING_WINDOW;
    if (!noProposal && !noRuling) throw new Error('NotStalled');
    // No answer becomes final by silence: the question ends with none, and every bet goes back.
    q.phase = 'expired';
    q.answer = null;
    q.refunded = true;
  }

  claim(from: string, id: string): bigint {
    this.receive(from, 'claim', 0n, [id]);
    const q = this.stored(id);
    if (q.phase !== 'final' && q.phase !== 'expired') throw new Error(`WrongPhase(${q.phase})`);
    if (this.claimedBy.has(key(id, from))) throw new Error('AlreadyClaimed');
    const amount = this.owed(id, q, from);
    if (amount === 0n) throw new Error('NothingToClaim');
    this.claimedBy.add(key(id, from));
    q.paidOut += amount;
    if (q.paidOut > q.yesPot + q.noPot + q.reward) throw new Error('OverPot');
    return amount;
  }

  claimable(id: string, account: string): bigint {
    const q = this.read(id);
    if ((q.phase !== 'final' && q.phase !== 'expired') || this.claimedBy.has(key(id, account))) return 0n;
    return this.owed(id, q, account);
  }

  // ---------- internals ----------

  /** Records the call and turns the wire's weibars into the tinybars the EVM sees, as Hedera's relay does. */
  private receive(from: string, fn: string, valueWei: bigint, args: unknown[]): bigint {
    if (valueWei < 0n) throw new Error('negative value');
    if (valueWei % TINYBAR_IN_WEI !== 0n) {
      throw new Error("Value can't be non-zero and less than 10_000_000_000 wei which is 1 tinybar");
    }
    if (fn !== 'open' && fn !== 'bet' && valueWei !== 0n) throw new Error(`${fn} is not payable`);
    this.sent.push({ from, fn, valueWei, args });
    return valueWei / TINYBAR_IN_WEI;
  }

  /** The latest block: a numbered copy of the state as it is now, with the clock's time. */
  private head(): { block: bigint; time: bigint } {
    this.blockNumber += 1n;
    this.blocks.set(this.blockNumber, new Map([...this.questions].map(([id, q]) => [id, { ...q }])));
    return { block: this.blockNumber, time: this.now };
  }

  /** The question as it stood in a block that `head` returned earlier. */
  private readAt(id: string, block: bigint): OnChainQuestion {
    const state = this.blocks.get(block);
    if (!state) throw new Error(`unknown block ${block}`);
    return state.get(id) ?? this.read('');
  }

  private read(id: string): OnChainQuestion {
    return (
      this.questions.get(id) ?? {
        closesAt: 0n,
        challengePeriod: 0n,
        challengeEndsAt: 0n,
        challengedAt: 0n,
        phase: 'none',
        answer: null,
        refunded: false,
        minBet: 0n,
        maxBet: 0n,
        reward: 0n,
        yesPot: 0n,
        noPot: 0n,
        paidOut: 0n,
      }
    );
  }

  private stored(id: string): OnChainQuestion {
    const q = this.questions.get(id);
    if (!q) throw new Error('WrongPhase(none)');
    return q;
  }

  private settle(q: OnChainQuestion, answer: 'yes' | 'no' | 'void'): void {
    q.phase = 'final';
    q.answer = answer;
    // Refund when the answer is void or nobody bet on the winning side. Bets on the winning side
    // alone are paid: those bettors get their bets back and share the reward.
    const winningPot = answer === 'yes' ? q.yesPot : answer === 'no' ? q.noPot : 0n;
    q.refunded = winningPot === 0n;
  }

  private owed(id: string, q: OnChainQuestion, account: string): bigint {
    const yes = this.yesStake.get(key(id, account)) ?? 0n;
    const no = this.noStake.get(key(id, account)) ?? 0n;
    if (q.refunded) return yes + no + (same(account, this.roleSet.agent) ? q.reward : 0n);
    const [stake, winning, losing] = q.answer === 'yes' ? [yes, q.yesPot, q.noPot] : [no, q.noPot, q.yesPot];
    if (stake === 0n) return 0n;
    return stake + ((losing + q.reward) * stake) / winning;
  }

  private tx(): { hash: string } {
    this.txCount += 1;
    return { hash: '0x' + this.txCount.toString(16).padStart(64, '0') };
  }
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const key = (id: string, account: string): string => `${id}:${account.toLowerCase()}`;
