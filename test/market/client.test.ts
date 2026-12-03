import { beforeEach, describe, expect, it } from 'vitest';
import type { Evidence, Question } from '../../src/types.js';
import {
  createMarketClient,
  marketVerdict,
  questionKey,
  type MarketClient,
  type MarketPort,
  type MarketTerms,
} from '../../src/market/client.js';
import { FakeMarket } from './fake-market.js';

const AGENT = '0x00000000000000000000000000000000000a6e17';
const ARBITRATOR = '0x000000000000000000000000000000000000a4b1';
const OWNER = '0x0000000000000000000000000000000000000b0b';
const ALICE = '0x00000000000000000000000000000000000a11ce';
const BOB = '0x0000000000000000000000000000000000000b0c';

const HBAR = 100_000_000n; // tinybars
const WEI_PER_TINYBAR = 10_000_000_000n;
const T0 = 1_800_000_000n;
const iso = (s: bigint): string => new Date(Number(s) * 1000).toISOString();

const question = (over: Partial<Question> = {}): Question => ({
  id: 'q-1',
  venueId: 'hedera:saucerswap-v2:USDC-HBAR-1500',
  text: 'Will withdrawals from this venue be halted before the close?',
  opensAt: iso(T0),
  closesAt: iso(T0 + 3600n),
  settlesBy: 'the venue contract on HashScan',
  holdingCall: 'PARTIAL',
  rule: { yesMeans: 'danger', leaveIfYesPctAtLeast: 60 },
  answerValueUsd: 40,
  valueNote: '$2,000 at risk x 5% chance - $60 of fees given up',
  rewardUsd: 5,
  ...over,
});

const terms = (over: Partial<MarketTerms> = {}): MarketTerms => ({
  rewardTinybar: 50n * HBAR,
  minBetTinybar: HBAR / 10n,
  maxBetTinybar: 100n * HBAR,
  challengePeriodSec: 4 * 3600,
  hbarUsd: 0.1,
  ...over,
});

const evidence: Evidence[] = [{ what: 'Withdrawals ran normally at the close.', url: 'https://hashscan.io/mainnet/contract/0.0.1' }];

describe('market client', () => {
  let market: FakeMarket;
  let client: MarketClient;

  beforeEach(() => {
    market = new FakeMarket({ agent: AGENT, arbitrator: ARBITRATOR, owner: OWNER });
    market.now = T0;
    client = createMarketClient(market.as(AGENT), { contractId: '0.0.777' });
  });

  describe('the question id', () => {
    it('is a 32-byte fingerprint that stays the same for the same question', () => {
      expect(questionKey(question())).toMatch(/^0x[0-9a-f]{64}$/);
      expect(questionKey(question())).toBe(questionKey(question()));
    });

    it('changes when the wording, the close, the settling record or the rule changes', () => {
      const base = questionKey(question());
      expect(questionKey(question({ text: 'Another question?' }))).not.toBe(base);
      expect(questionKey(question({ closesAt: iso(T0 + 7200n) }))).not.toBe(base);
      expect(questionKey(question({ settlesBy: 'a status page' }))).not.toBe(base);
      expect(questionKey(question({ rule: { yesMeans: 'danger', leaveIfYesPctAtLeast: 61 } }))).not.toBe(base);
      expect(questionKey(question({ id: 'q-2' }))).not.toBe(base);
    });

    it('ignores fields that are not part of what bettors are asked', () => {
      expect(questionKey(question({ valueNote: 'different working', holdingCall: 'STAY' }))).toBe(questionKey(question()));
    });
  });

  describe('open', () => {
    it('sends the reward as weibars on the wire and the bet limits as tinybars', async () => {
      const { question: opened, tx } = await client.open(question(), terms());

      expect(tx.hash).toMatch(/^0x/);
      const call = market.sent.at(-1)!;
      expect(call.fn).toBe('open');
      expect(call.from).toBe(AGENT);
      expect(call.valueWei).toBe(50n * HBAR * WEI_PER_TINYBAR);
      expect(call.args).toEqual([questionKey(question()), T0 + 3600n, 14_400n, HBAR / 10n, 100n * HBAR]);

      const state = await client.state(opened);
      expect(state.reward).toBe(50n * HBAR); // the contract holds tinybars
      expect(state.minBet).toBe(HBAR / 10n);
      expect(state.maxBet).toBe(100n * HBAR);
      expect(state.phase).toBe('open');
    });

    it('returns the question with its market filled in', async () => {
      const { question: opened } = await client.open(question(), terms());
      expect(opened.market).toEqual({ chain: 'hedera', contract: '0.0.777', marketId: questionKey(question()) });
      expect(opened.text).toBe(question().text);
    });

    it('refuses a reward worth as much as the answer, or more', async () => {
      // 400 HBAR at $0.10 = $40, the answer's whole value.
      await expect(client.open(question(), terms({ rewardTinybar: 400n * HBAR }))).rejects.toThrow(/worth less than the answer/);
      await expect(client.open(question(), terms({ rewardTinybar: 401n * HBAR }))).rejects.toThrow(/worth less than the answer/);
      await expect(client.open(question({ rewardUsd: 40 }), terms())).rejects.toThrow(/must be less than the answer/);
      expect(market.sent).toHaveLength(0);
    });

    it('refuses an answer value or a reward that is not a finite number', async () => {
      // An unbounded value would let any reward through the "less than the answer" check.
      await expect(
        client.open(question({ answerValueUsd: Number.POSITIVE_INFINITY }), terms({ rewardTinybar: 1_000_000n * HBAR })),
      ).rejects.toThrow(/finite dollar amounts/);
      await expect(client.open(question({ answerValueUsd: Number.NaN }), terms())).rejects.toThrow(/finite dollar amounts/);
      await expect(client.open(question({ rewardUsd: Number.NEGATIVE_INFINITY }), terms())).rejects.toThrow(/finite dollar amounts/);
      expect(market.sent).toHaveLength(0);
    });

    it('needs a real HBAR price to check the reward', async () => {
      await expect(client.open(question(), terms({ hbarUsd: 0 }))).rejects.toThrow(/HBAR price/);
      await expect(client.open(question(), terms({ hbarUsd: Number.NaN }))).rejects.toThrow(/HBAR price/);
    });

    it('refuses a close time that is past, not on a whole second, or not a time', async () => {
      await expect(client.open(question({ closesAt: iso(T0) }), terms())).rejects.toThrow(/not after the chain's time/);
      await expect(client.open(question({ closesAt: '2027-01-15T12:00:00.500Z' }), terms())).rejects.toThrow(/whole second/);
      await expect(client.open(question({ closesAt: 'soon' }), terms())).rejects.toThrow(/whole second/);
      expect(market.sent).toHaveLength(0);
    });

    it('refuses bad terms before sending anything', async () => {
      await expect(client.open(question(), terms({ maxBetTinybar: 0n }))).rejects.toThrow(/largest bet/);
      await expect(client.open(question(), terms({ minBetTinybar: 0n }))).rejects.toThrow(/smallest bet must be above zero/);
      await expect(client.open(question(), terms({ minBetTinybar: -1n }))).rejects.toThrow(/smallest bet must be above zero/);
      await expect(client.open(question(), terms({ minBetTinybar: 100n * HBAR + 1n }))).rejects.toThrow(/cannot be above the largest/);
      await expect(client.open(question(), terms({ challengePeriodSec: 0 }))).rejects.toThrow(/challenge period/);
      await expect(client.open(question(), terms({ challengePeriodSec: 1.5 }))).rejects.toThrow(/challenge period/);
      await expect(client.open(question(), terms({ rewardTinybar: -1n }))).rejects.toThrow(/negative/);
      expect(market.sent).toHaveLength(0);
    });

    it('refuses a question whose rule is malformed', async () => {
      for (const pct of [0, -5, 101, Number.NaN]) {
        await expect(
          client.open(question({ rule: { yesMeans: 'danger', leaveIfYesPctAtLeast: pct } }), terms()),
        ).rejects.toThrow(/leaveIfYesPctAtLeast/);
      }
    });

    it('refuses when the signing account is not the agent', async () => {
      const outsider = createMarketClient(market.as(ALICE), { contractId: '0.0.777' });
      await expect(outsider.open(question(), terms())).rejects.toThrow(/not the market's agent/);
      expect(market.sent).toHaveLength(0);
    });

    it('refuses to open the same question twice', async () => {
      await client.open(question(), terms());
      await expect(client.open(question(), terms())).rejects.toThrow(/already exists/);
      expect(market.sent).toHaveLength(1);
    });

    it('refuses a question that already names another market', async () => {
      const elsewhere = question({ market: { chain: 'hedera', contract: '0.0.999', marketId: '0x00' } });
      await expect(client.open(elsewhere, terms())).rejects.toThrow(/different market/);
      // The right contract with a key that is not this question's own is another market too.
      const otherKey = question({ market: { chain: 'hedera', contract: '0.0.777', marketId: '0x' + '22'.repeat(32) } });
      await expect(client.open(otherKey, terms())).rejects.toThrow(/different market/);
      expect(market.sent).toHaveLength(0);
    });

    it('refuses a threshold it could not apply exactly', async () => {
      const fine = question({ rule: { yesMeans: 'danger', leaveIfYesPctAtLeast: 0.00001 } });
      await expect(client.open(fine, terms())).rejects.toThrow(/four decimal places/);
      expect(market.sent).toHaveLength(0);
    });
  });

  describe('pots', () => {
    it('reads both pots in tinybars and says when betting has closed', async () => {
      const { question: q } = await client.open(question(), terms());
      market.bet(ALICE, client.key(q), true, 30n * HBAR * WEI_PER_TINYBAR);
      market.bet(BOB, client.key(q), false, 20n * HBAR * WEI_PER_TINYBAR);

      expect(await client.pots(q)).toEqual({ yes: 30n * HBAR, no: 20n * HBAR, reward: 50n * HBAR, bettingClosed: false });
      market.now = T0 + 3599n;
      expect((await client.pots(q)).bettingClosed).toBe(false);
      market.now = T0 + 3600n;
      expect((await client.pots(q)).bettingClosed).toBe(true);
    });

    it('refuses a question with no market', async () => {
      await expect(client.pots(question())).rejects.toThrow(/no market is open/);
    });

    it('reads, proposes, settles and claims only on the market the question names', async () => {
      const { question: q } = await client.open(question(), terms());
      market.now = T0 + 3600n;

      // A client connected to another contract, where the same key could exist with other pots.
      const elsewhere = createMarketClient(market.as(AGENT), { contractId: '0.0.888' });
      const sentBefore = market.sent.length;
      await expect(elsewhere.pots(q)).rejects.toThrow(/different market/);
      await expect(elsewhere.state(q)).rejects.toThrow(/different market/);
      await expect(elsewhere.propose(q, 'no', evidence)).rejects.toThrow(/different market/);
      await expect(elsewhere.finalize(q)).rejects.toThrow(/different market/);
      await expect(elsewhere.claim(q)).rejects.toThrow(/different market/);

      // The right contract, but a market id that is not this question's key.
      const otherKey: Question = { ...q, market: { ...q.market!, marketId: '0x' + '22'.repeat(32) } };
      await expect(client.pots(otherKey)).rejects.toThrow(/different market/);
      const otherChain: Question = { ...q, market: { ...q.market!, chain: 'base' } };
      await expect(client.pots(otherChain)).rejects.toThrow(/different market/);
      expect(market.sent).toHaveLength(sentBefore);

      // The question as opened still works, in either letter case of its id.
      expect((await client.pots(q)).bettingClosed).toBe(true);
      const upper: Question = { ...q, market: { ...q.market!, marketId: '0x' + q.market!.marketId.slice(2).toUpperCase() } };
      expect((await client.pots(upper)).bettingClosed).toBe(true);
    });

    it('takes the pots from the block the clock came from, not from a node that lags behind', async () => {
      const { question: q } = await client.open(question(), terms());
      market.bet(BOB, client.key(q), false, 40n * HBAR * WEI_PER_TINYBAR);
      const port = market.as(AGENT);
      const stale = await port.question(client.key(q)); // the pots before the last bet
      market.bet(ALICE, client.key(q), true, 60n * HBAR * WEI_PER_TINYBAR);
      market.now = T0 + 3600n;

      // A node whose "latest" state trails its latest block: a read that names no block shows old pots.
      const lagging: MarketPort = {
        ...port,
        question: async (id, atBlock) => (atBlock === undefined ? stale : port.question(id, atBlock)),
      };
      const closing = await createMarketClient(lagging, { contractId: '0.0.777' }).pots(q);

      expect(closing).toEqual({ yes: 60n * HBAR, no: 40n * HBAR, reward: 50n * HBAR, bettingClosed: true });
      expect(marketVerdict(q, closing).verdict).toBe('leave');
    });

    it('never calls pots final when a last bet landed between its two reads', async () => {
      const { question: q } = await client.open(question(), terms());
      market.bet(BOB, client.key(q), false, 40n * HBAR * WEI_PER_TINYBAR);
      market.now = T0 + 3599n;

      // A port on which the last second's YES bet and the close both land right after the pots are read.
      const port = market.as(AGENT);
      let raced = false;
      const racing: MarketPort = {
        ...port,
        question: async (id) => {
          const snapshot = await port.question(id);
          if (!raced) {
            raced = true;
            market.bet(ALICE, id, true, 60n * HBAR * WEI_PER_TINYBAR);
            market.now = T0 + 3600n;
          }
          return snapshot;
        },
      };
      const racingClient = createMarketClient(racing, { contractId: '0.0.777' });

      const during = await racingClient.pots(q);
      expect(during).toEqual({ yes: 0n, no: 40n * HBAR, reward: 50n * HBAR, bettingClosed: false });
      expect(marketVerdict(q, during).verdict).toBe('no-force'); // not final, so nothing is decided on it

      const after = await racingClient.pots(q);
      expect(after).toEqual({ yes: 60n * HBAR, no: 40n * HBAR, reward: 50n * HBAR, bettingClosed: true });
      expect(marketVerdict(q, after).verdict).toBe('leave');
    });
  });

  describe('propose, finalize, claim', () => {
    let q: Question;

    beforeEach(async () => {
      q = (await client.open(question(), terms())).question;
      market.bet(ALICE, client.key(q), true, 30n * HBAR * WEI_PER_TINYBAR);
      market.bet(BOB, client.key(q), false, 20n * HBAR * WEI_PER_TINYBAR);
    });

    it('will not propose while betting is open, and sends nothing', async () => {
      market.now = T0 + 3599n;
      await expect(client.propose(q, 'no', evidence)).rejects.toThrow(/betting on question q-1 is open/);
      expect(market.sent.filter((c) => c.fn === 'proposeAnswer')).toHaveLength(0);
    });

    it('will not propose without evidence', async () => {
      market.now = T0 + 3600n;
      await expect(client.propose(q, 'no', [])).rejects.toThrow(/evidence/);
    });

    it('proposes the answer and returns the proposal for the public log', async () => {
      market.now = T0 + 3605n;
      const { proposal, tx } = await client.propose(q, 'no', evidence);

      expect(tx.hash).toMatch(/^0x/);
      expect(market.sent.at(-1)).toMatchObject({ fn: 'proposeAnswer', args: [client.key(q), 2], valueWei: 0n });
      expect(proposal).toEqual({
        id: 'market-answer:q-1',
        kind: 'market-answer',
        at: iso(T0 + 3605n),
        challengeEndsAt: iso(T0 + 3605n + 14_400n),
        body: { kind: 'market-answer', questionId: 'q-1', answer: 'no', evidence },
      });
      expect((await client.state(q)).phase).toBe('proposed');
    });

    it('will not propose twice', async () => {
      market.now = T0 + 3600n;
      await client.propose(q, 'no', evidence);
      await expect(client.propose(q, 'yes', evidence)).rejects.toThrow(/already has an answer proposed/);
    });

    it('will not finalize before the challenge period ends', async () => {
      await expect(client.finalize(q)).rejects.toThrow(/cannot be finalized while it is open/);
      market.now = T0 + 3600n;
      await client.propose(q, 'no', evidence);
      market.now = T0 + 3600n + 14_399n;
      await expect(client.finalize(q)).rejects.toThrow(/challenge period .* runs until/);
      market.now = T0 + 3600n + 14_400n;
      await client.finalize(q);
      expect((await client.state(q)).phase).toBe('final');
    });

    it('will not finalize a challenged question', async () => {
      market.now = T0 + 3600n;
      await client.propose(q, 'no', evidence);
      market.challenge(ALICE, client.key(q));
      market.now = T0 + 3600n + 14_400n;
      await expect(client.finalize(q)).rejects.toThrow(/while it is challenged/);
    });

    it('sends no claim when the agent is owed nothing', async () => {
      market.now = T0 + 3600n;
      await client.propose(q, 'no', evidence);
      market.now += 14_400n;
      await client.finalize(q);

      const before = market.sent.length;
      expect(await client.claim(q)).toEqual({ amount: 0n });
      expect(market.sent).toHaveLength(before);
      // The winner collects the losing pot and the reward: 20 + 30 + 50.
      expect(market.claim(BOB, client.key(q))).toBe(100n * HBAR);
    });

    it('is owed nothing when only the winning side was bet on: the reward is the winners\'', async () => {
      const lone = (await client.open(question({ id: 'q-lone' }), terms())).question;
      market.bet(ALICE, client.key(lone), true, 30n * HBAR * WEI_PER_TINYBAR);
      market.bet(BOB, client.key(lone), true, 10n * HBAR * WEI_PER_TINYBAR);
      market.now = T0 + 3600n;
      await client.propose(lone, 'yes', evidence);
      market.now += 14_400n;
      await client.finalize(lone);

      const state = await client.state(lone);
      expect(state).toMatchObject({ phase: 'final', answer: 'yes', refunded: false });
      const before = market.sent.length;
      expect(await client.claim(lone)).toEqual({ amount: 0n });
      expect(market.sent).toHaveLength(before); // no claim was sent for nothing
      // Bets back, and the 50 HBAR reward shared 3 to 1.
      expect(market.claim(ALICE, client.key(lone))).toBe(30n * HBAR + (50n * HBAR * 3n) / 4n);
      expect(market.claim(BOB, client.key(lone))).toBe(10n * HBAR + (50n * HBAR) / 4n);
    });

    it('collects the returned reward when nobody bet on the winning side', async () => {
      const missed = (await client.open(question({ id: 'q-missed' }), terms())).question;
      market.bet(ALICE, client.key(missed), true, 30n * HBAR * WEI_PER_TINYBAR);
      market.now = T0 + 3600n;
      await client.propose(missed, 'no', evidence);
      market.now += 14_400n;
      await client.finalize(missed);

      expect(await client.state(missed)).toMatchObject({ phase: 'final', answer: 'no', refunded: true });
      const claimed = await client.claim(missed);
      expect(claimed.amount).toBe(50n * HBAR);
      expect(claimed.tx?.hash).toMatch(/^0x/);
      expect(market.claim(ALICE, client.key(missed))).toBe(30n * HBAR); // the wrong bet comes back whole
    });

    it('collects the returned reward when nobody bet at all', async () => {
      const empty = (await client.open(question({ id: 'q-empty' }), terms())).question;
      market.now = T0 + 3600n;
      await client.propose(empty, 'yes', evidence);
      market.now += 14_400n;
      await client.finalize(empty);

      expect((await client.state(empty)).refunded).toBe(true);
      expect((await client.claim(empty)).amount).toBe(50n * HBAR);
    });

    it('collects the returned reward when the question is void', async () => {
      market.now = T0 + 3600n;
      await client.propose(q, 'void', evidence);
      market.now += 14_400n;
      await client.finalize(q);

      const claimed = await client.claim(q);
      expect(claimed.amount).toBe(50n * HBAR);
      expect(claimed.tx?.hash).toMatch(/^0x/);
      expect(await client.claim(q)).toEqual({ amount: 0n }); // nothing is owed twice
    });

    it('will not claim before the question is settled', async () => {
      await expect(client.claim(q)).rejects.toThrow(/not settled yet/);
    });

    it('collects the returned reward when the question expired with no answer', async () => {
      market.now = T0 + 3600n + 7n * 86_400n;
      market.expire(ALICE, client.key(q));

      const state = await client.state(q);
      expect(state.phase).toBe('expired');
      expect(state.answer).toBeNull(); // silence made no answer final
      expect(state.refunded).toBe(true);
      expect((await client.claim(q)).amount).toBe(50n * HBAR);
      expect(market.claim(ALICE, client.key(q))).toBe(30n * HBAR);
      expect(market.claim(BOB, client.key(q))).toBe(20n * HBAR);
    });
  });

  it('has no way to bet', () => {
    expect(Object.keys(client).sort()).toEqual(['claim', 'finalize', 'key', 'open', 'pots', 'propose', 'state']);
  });
});

describe('the fake refuses what the contract refuses', () => {
  const id = '0x' + '11'.repeat(32);
  let market: FakeMarket;

  beforeEach(() => {
    market = new FakeMarket({ agent: AGENT, arbitrator: ARBITRATOR, owner: OWNER });
    market.now = T0;
  });

  const MIN = HBAR / 10n;
  const open = (): void => market.open(AGENT, id, T0 + 100n, 50n, MIN, 10n * HBAR, 5n * HBAR * WEI_PER_TINYBAR);

  it('a value finer than one tinybar', () => {
    expect(() => market.open(AGENT, id, T0 + 100n, 50n, MIN, 10n * HBAR, 1n)).toThrow(/1 tinybar/);
  });

  it('a smallest bet of zero or above the largest, and a bet below the smallest', () => {
    expect(() => market.open(AGENT, id, T0 + 100n, 50n, 0n, 10n * HBAR, 0n)).toThrow('BadMinBet');
    expect(() => market.open(AGENT, id, T0 + 100n, 50n, 10n * HBAR + 1n, 10n * HBAR, 0n)).toThrow('BadMinBet');
    expect(() => market.open(AGENT, id, T0 + 100n, 50n, MIN, 0n, 0n)).toThrow('BadMaxBet');
    open();
    expect(() => market.bet(ALICE, id, true, 1n * WEI_PER_TINYBAR)).toThrow('BadAmount');
    expect(() => market.bet(ALICE, id, true, (MIN - 1n) * WEI_PER_TINYBAR)).toThrow('BadAmount');
    market.bet(ALICE, id, true, MIN * WEI_PER_TINYBAR); // the smallest bet itself is allowed
  });

  it('a bet cap passed in weibars lets no realistic bet through the wrong way round', () => {
    open();
    // A bet's value is seen in tinybars, so a 1 HBAR bet against a 10 HBAR cap passes...
    market.bet(ALICE, id, true, HBAR * WEI_PER_TINYBAR);
    // ...and an 11 HBAR bet does not.
    expect(() => market.bet(ALICE, id, true, 11n * HBAR * WEI_PER_TINYBAR)).toThrow('BadAmount');
  });

  it('anyone but the agent opening or proposing', () => {
    expect(() => market.open(ALICE, id, T0 + 100n, 50n, MIN, HBAR, 0n)).toThrow('NotAgent');
    open();
    market.now = T0 + 100n;
    expect(() => market.proposeAnswer(OWNER, id, 1)).toThrow('NotAgent');
  });

  it('the agent betting, late bets, and bets of zero', () => {
    open();
    expect(() => market.bet(AGENT, id, true, HBAR * WEI_PER_TINYBAR)).toThrow('AgentCannotBet');
    expect(() => market.bet(ALICE, id, true, 0n)).toThrow('BadAmount');
    market.now = T0 + 100n;
    expect(() => market.bet(ALICE, id, true, HBAR * WEI_PER_TINYBAR)).toThrow('BettingClosed');
  });

  it('proposing early, challenging late, ruling or bypassing without the role', () => {
    open();
    expect(() => market.proposeAnswer(AGENT, id, 1)).toThrow('BettingStillOpen');
    market.now = T0 + 100n;
    expect(() => market.proposeAnswer(AGENT, id, 0)).toThrow('BadAnswer');
    market.proposeAnswer(AGENT, id, 1);
    expect(() => market.finalize(ALICE, id)).toThrow('ChallengePeriodRunning');
    expect(() => market.bypass(AGENT, id)).toThrow('NotOwner');
    expect(() => market.rule(ARBITRATOR, id, 2)).toThrow('WrongPhase(proposed)');
    market.challenge(ALICE, id);
    expect(() => market.bypass(OWNER, id)).toThrow('WrongPhase(challenged)');
    expect(() => market.rule(OWNER, id, 2)).toThrow('NotArbitrator');
    market.rule(ARBITRATOR, id, 2);
    expect(() => market.claim(ALICE, id)).toThrow('NothingToClaim');
  });

  it('keeping the reward from a winning side that bet alone', () => {
    open();
    market.bet(ALICE, id, true, 3n * HBAR * WEI_PER_TINYBAR);
    market.bet(BOB, id, true, HBAR * WEI_PER_TINYBAR);
    market.now = T0 + 100n;
    market.proposeAnswer(AGENT, id, 1);
    market.now = T0 + 150n;
    market.finalize(ALICE, id);
    // Everyone bet YES and YES won: bets go back and the 5 HBAR reward is shared 3 to 1.
    expect(market.claimable(id, AGENT)).toBe(0n);
    expect(market.claim(ALICE, id)).toBe(3n * HBAR + (5n * HBAR * 3n) / 4n);
    expect(market.claim(BOB, id)).toBe(HBAR + (5n * HBAR) / 4n);
    expect(() => market.claim(AGENT, id)).toThrow('NothingToClaim');
  });

  it('paying anyone but the agent the reward when nobody bet on the winning side', () => {
    open();
    market.bet(ALICE, id, true, 3n * HBAR * WEI_PER_TINYBAR);
    market.bet(BOB, id, true, HBAR * WEI_PER_TINYBAR);
    market.now = T0 + 100n;
    market.proposeAnswer(AGENT, id, 2);
    market.now = T0 + 150n;
    market.finalize(ALICE, id);
    // Everyone bet YES and NO won: every bet goes back whole, and the reward returns to the agent.
    expect(market.claim(ALICE, id)).toBe(3n * HBAR);
    expect(market.claim(BOB, id)).toBe(HBAR);
    expect(market.claim(AGENT, id)).toBe(5n * HBAR);
  });

  it('paying out more than was paid in when a share does not divide', () => {
    market.open(AGENT, id, T0 + 100n, 50n, MIN, 10n * HBAR, 10n * WEI_PER_TINYBAR); // a reward of 10 tinybars
    for (const who of [ALICE, BOB, OWNER]) market.bet(who, id, false, HBAR * WEI_PER_TINYBAR);
    market.now = T0 + 100n;
    market.proposeAnswer(AGENT, id, 2);
    market.now = T0 + 150n;
    market.finalize(ALICE, id);
    // 10 tinybars among three: 3 each. The last tinybar stays in the contract and nobody is owed it.
    for (const who of [ALICE, BOB, OWNER]) expect(market.claim(who, id)).toBe(HBAR + 3n);
    expect(market.claimable(id, AGENT)).toBe(0n);
  });

  it('an answer for a question that expired, and a second expiry', () => {
    open();
    market.bet(ALICE, id, true, HBAR * WEI_PER_TINYBAR);
    market.now = T0 + 100n;
    market.proposeAnswer(AGENT, id, 1);
    market.challenge(BOB, id);
    market.now += 30n * 86_400n;
    market.expire(BOB, id);
    expect(() => market.rule(ARBITRATOR, id, 1)).toThrow('WrongPhase(expired)');
    expect(() => market.expire(BOB, id)).toThrow('NotStalled');
    expect(market.claimable(id, ALICE)).toBe(HBAR);
    expect(market.claim(AGENT, id)).toBe(5n * HBAR);
  });

  it('a challenge once the period is over, and expiry before a question has stalled', () => {
    open();
    market.now = T0 + 100n;
    expect(() => market.expire(ALICE, id)).toThrow('NotStalled');
    market.proposeAnswer(AGENT, id, 3);
    market.now = T0 + 150n;
    expect(() => market.challenge(ALICE, id)).toThrow('ChallengePeriodOver');
    expect(() => market.bypass(OWNER, id)).toThrow('ChallengePeriodOver');
    market.finalize(ALICE, id);
    expect(market.claim(AGENT, id)).toBe(5n * HBAR);
    expect(() => market.claim(AGENT, id)).toThrow('AlreadyClaimed');
  });
});
