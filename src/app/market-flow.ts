// The market the agent opens when it cannot tell. In order: the question is published, the market
// is opened on the one configured contract, exactly half of the position comes out, and at the close
// the rule that was stated beforehand is applied. It binds toward caution only. After the close the
// agent proposes the answer from what its watchers recorded, and the usual challenge period runs.
import { NETWORKS } from '../config.js';
import type { BrainDecision } from '../brain/claude-brain.js';
import { marketRewardLine } from '../log/book-lines.js';
import { marketVerdict } from '../market/client.js';
import type { Decision, Evidence, Question } from '../types.js';
import type { Agent, Situation } from './agent.js';
import { questionTag, type QuestionOnLog } from './record.js';

const TINYBAR = 100_000_000;
const NATIVE = 'HBAR';

export class MarketFlow {
  constructor(private readonly agent: Agent) {}

  /** Questions whose stated rule has not been applied yet. While one runs, half of that venue's position stays out. */
  private running(): QuestionOnLog[] {
    return this.agent.record.openQuestions().filter((q) => !this.agent.record.closingCall(q.question.id));
  }

  holds(venueId: string): boolean {
    return this.running().some((q) => q.question.venueId === venueId);
  }

  openForBrain(): Question[] {
    return this.running().map((q) => q.question);
  }

  private contractLink(): Evidence {
    const { network, market } = this.agent.parts;
    return { what: 'The market contract on HashScan', url: `${NETWORKS[network].hashscan}/contract/${market?.contractId ?? ''}` };
  }

  /** The model is unsure and the answer is worth more than a market costs. */
  async ask(s: Situation, decision: BrainDecision): Promise<void> {
    const a = this.agent;
    const { parts } = a;
    const withoutMarket = (why: string): Promise<unknown> => {
      const { ask: _ask, askPlan: _plan, ...rest } = decision;
      return a.sayAndAct(s, { ...rest, reason: `${decision.reason} ${why}` });
    };
    if (a.isStopping) {
      // Nothing new is opened once a stop was asked for: a market with no half taken out must not be left behind.
      a.note('stopping: no question is published and no market is opened');
      return;
    }
    if (!a.has('market') || !parts.market) {
      await withoutMarket('No market is switched on here, so no question was opened; half comes out on the doubt alone.');
      return;
    }
    let question = a.questionFrom(s, decision, a.record.nextCallSeq);
    if (!question) {
      await withoutMarket('');
      return;
    }
    const rewardTinybar = BigInt(Math.floor((question.rewardUsd / s.hbarUsd) * TINYBAR));
    const held = s.wallet.find((w) => w.token === NATIVE)?.amount ?? 0n;
    if (rewardTinybar <= 0n || held - rewardTinybar < parts.tune.feeReserveTinybar) {
      await withoutMarket('The reward would cut into the HBAR kept for fees, so no question was opened; half comes out on the doubt alone.');
      return;
    }
    question = { ...question, market: { chain: 'hedera', contract: parts.market.contractId, marketId: parts.market.client.key(question) } };

    // 1. The question, with its rule, before anything else.
    await a.publish({ v: 1, type: 'question', question });
    if (parts.dryRun || !parts.sender) {
      a.note(`would open a market on ${parts.market.contractId} with a reward of ${rewardTinybar} tinybars`);
    } else {
      // 2. The market itself.
      try {
        const opened = await parts.market.client.open(question, {
          rewardTinybar,
          minBetTinybar: parts.tune.minBetTinybar,
          maxBetTinybar: parts.tune.maxBetTinybar,
          challengePeriodSec: parts.tune.marketChallengeSec,
          hbarUsd: s.hbarUsd,
        });
        a.state.markets[question.id] = { openTx: opened.tx.hash, rewardTinybar: rewardTinybar.toString(), alarms: [] };
        a.state.pendingFees.push({ txId: opened.tx.hash, what: `opening the market for ${question.id}` });
        a.save();
        a.note(`market opened for ${question.id}: ${opened.tx.hash}`);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        a.note(`the market for ${question.id} could not be opened: ${why}`);
        await a.publish({ v: 1, type: 'incident', what: `The market for question ${question.id} could not be opened: ${why}`.slice(0, 1500), at: s.at, evidence: [] }).catch(() => undefined);
        await a.publish({ v: 1, type: 'answer', questionId: question.id, answer: 'void', evidence: [], at: s.at }).catch(() => undefined);
      }
    }
    // 3. Exactly half out while it runs.
    const { ask: _ask, askPlan: _plan, ...rest } = decision;
    await a.sayAndAct(s, { ...rest, reason: `${decision.reason} ${questionTag(question.id)}`.trim() });
  }

  /** At the close: the rule stated beforehand, applied to the pots as they stood when betting ended. */
  async closeDue(s: Situation): Promise<boolean> {
    const a = this.agent;
    const { parts } = a;
    if (!parts.market || parts.dryRun) return false;
    let spoke = false;
    for (const q of this.running()) {
      const question = q.question;
      // While it runs, keep the public records an answer will rest on.
      const kept = (a.state.markets[question.id] ??= { alarms: [] });
      for (const sig of s.signals) {
        if (sig.severity === 'alarm' && (sig.venueId === undefined || sig.venueId === question.venueId)) kept.alarms.push(...sig.evidence);
      }
      if (Date.parse(s.at) < Date.parse(question.closesAt)) continue;
      let pots;
      try {
        pots = await parts.market.client.pots(question);
      } catch (err) {
        a.note(`the market for ${question.id} could not be read: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      if (!pots.bettingClosed) continue; // the chain's clock has not reached the close yet
      const verdict = marketVerdict(question, pots);
      const evidence: Evidence[] = [this.contractLink(), { what: 'The question and its rule on the public log', url: q.ref.url }];
      const said = `YES ${pots.yes} tinybars, NO ${pots.no} tinybars at the close`;
      const decision: Decision =
        verdict.verdict === 'leave'
          ? {
              venueId: question.venueId,
              word: 'LEAVE',
              reason: `Plain rule (market) ${questionTag(question.id)}: ${verdict.why} (${said}). The rule was stated before the market opened and it binds: leaving.`,
              kind: 'security',
              evidence,
              decidedBy: { by: 'rule', rule: 'market' },
            }
          : {
              venueId: question.venueId,
              word: 'STAY',
              reason: `Plain rule (market) ${questionTag(question.id)}: ${verdict.why} (${said}). The market does not force a leave. What is in stays in, and the half that came out waits for the next judgement.`,
              kind: 'security',
              evidence,
              decidedBy: { by: 'rule', rule: 'market' },
            };
      if (q.drill) a.report.drill = true;
      await a.sayAndAct(s, decision);
      // Only a result that forces a leave settles the round. One that does not is recorded, and the
      // round's own judgement still runs: a new alarm in the closing round must not go unread.
      if (verdict.verdict === 'leave') spoke = true;
    }
    return spoke;
  }

  /** After the close: propose the answer, settle once the challenge period is over, collect what is owed, publish the answer. */
  async settle(s: Situation): Promise<void> {
    const a = this.agent;
    const { parts } = a;
    if (!parts.market || parts.dryRun || !parts.sender || a.isStopping) return;
    const client = parts.market.client;
    for (const q of a.record.openQuestions()) {
      const question = q.question;
      if (!a.record.closingCall(question.id)) continue;
      if (q.drill) a.report.drill = true;
      let onChain;
      try {
        onChain = await client.state(question);
      } catch (err) {
        a.note(`the market for ${question.id} could not be read: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      try {
        if (onChain.phase === 'open') {
          const alarms = a.state.markets[question.id]?.alarms ?? [];
          const answer = alarms.length > 0 ? 'yes' : 'no';
          const evidence: Evidence[] =
            alarms.length > 0
              ? alarms.slice(0, 20)
              : [{ what: `No alarm was recorded for this venue between ${question.opensAt} and ${question.closesAt}. The venue on HashScan`, url: a.venueLink(s, question.venueId).url }];
          const { proposal, tx } = await client.propose(question, answer, evidence);
          a.state.pendingFees.push({ txId: tx.hash, what: `proposing the answer to ${question.id}` });
          await a.publish({ v: 1, type: 'proposal', proposal });
          a.note(`answer "${answer}" proposed for ${question.id}; it can be challenged until ${proposal.challengeEndsAt}`);
        } else if (onChain.phase === 'proposed') {
          if (Date.parse(s.at) / 1000 >= Number(onChain.challengeEndsAt) + 5) {
            const { tx } = await client.finalize(question);
            a.state.pendingFees.push({ txId: tx.hash, what: `settling ${question.id}` });
          }
        } else if (onChain.phase === 'final' || onChain.phase === 'expired') {
          const claimed = await client.claim(question);
          if (claimed.tx) a.state.pendingFees.push({ txId: claimed.tx.hash, what: `collecting the reward of ${question.id}` });
          const kept = a.state.markets[question.id];
          if (!onChain.refunded && onChain.reward > 0n && parts.books) {
            // The reward went to the winners: a cost, booked under the transaction that put it in the pot.
            await parts.books
              .add(marketRewardLine({ at: s.at, txId: kept?.openTx ?? `question:${question.id}`, tinybar: onChain.reward, usdPerHbar: s.networkHbarUsd, questionId: question.id, market: parts.market.contractId }))
              .catch((e: unknown) => a.note(`the reward line of ${question.id} was not booked: ${e instanceof Error ? e.message : String(e)}`));
          }
          const answer = onChain.phase === 'expired' ? 'void' : (onChain.answer ?? 'void');
          await a.publish({ v: 1, type: 'answer', questionId: question.id, answer, evidence: [this.contractLink()], at: s.at });
          a.note(`question ${question.id} is settled: ${answer}${onChain.refunded ? ', every bet refunded and the reward returned' : ''}${claimed.amount > 0n ? `; ${claimed.amount} tinybars collected` : ''}`);
        }
      } catch (err) {
        a.note(`market step for ${question.id} did not go through: ${err instanceof Error ? err.message : String(err)}`);
      }
      a.save();
    }
  }
}
