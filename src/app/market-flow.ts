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
    // Opening a market puts the reward into the contract: it is money going in, and waits like an entry.
    const bar = a.entryBar();
    if (bar) {
      await withoutMarket(`No question was opened (${bar}); half comes out on the doubt alone.`);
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
    // The cap that applied, in the round's notes too: the question's value note states it on the public log.
    if (decision.askPlan) a.note(`question ${question.id}: a reward of $${question.rewardUsd.toFixed(2)}, under a cap of $${decision.askPlan.rewardCapUsd.toFixed(2)} for this leash`);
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

  private orphansChecked = false;

  /**
   * A question published by a process that stopped before it opened the market: no market will ever answer
   * it. Checked once after each start; such a question is closed void on the log, with an incident saying why.
   */
  private async closeOrphans(s: Situation): Promise<void> {
    const a = this.agent;
    const { parts } = a;
    if (this.orphansChecked || !parts.market || !parts.sender) return;
    this.orphansChecked = true;
    for (const q of this.running()) {
      if (a.state.markets[q.question.id]?.openTx) continue;
      let phase: string;
      try {
        phase = (await parts.market.client.state(q.question)).phase;
      } catch (err) {
        // The client says "none" by throwing for a market that does not exist; any other failure is not a verdict.
        const why = err instanceof Error ? err.message : String(err);
        if (!/no market is open/.test(why)) {
          a.note(`whether the market for ${q.question.id} was ever opened could not be read: ${why}`);
          this.orphansChecked = false;
          continue;
        }
        phase = 'none';
      }
      if (phase !== 'none') continue;
      const why = `The question ${q.question.id} was published, and the process stopped before its market was opened. No market will answer it, so it is closed void.`;
      a.note(why);
      await a.publish({ v: 1, type: 'incident', what: why, at: s.at, evidence: [{ what: 'The question on the public log', url: q.ref.url }] }).catch(() => undefined);
      await a.publish({ v: 1, type: 'answer', questionId: q.question.id, answer: 'void', evidence: [{ what: 'The question on the public log', url: q.ref.url }], at: s.at });
    }
  }

  /** True when a call under this number has an exit receipt on the log. */
  private exited(seq: number): boolean {
    return this.agent.record.receipts.some((r) => r.callSeq === seq && r.action === 'exit');
  }

  /**
   * While a market runs, half of the position must be out. A half-exit that did not go through (its call is
   * on the log, no exit receipt) is tried again each round under a new call, until one goes through or the
   * position is closed.
   */
  private async keepHalfOut(s: Situation, q: QuestionOnLog): Promise<void> {
    const a = this.agent;
    const tag = questionTag(q.question.id);
    const halves = a.record.calls.filter((c) => c.call.word === 'PARTIAL' && c.call.reason.includes(tag) && c.ref.consensusAt >= q.ref.consensusAt);
    if (halves.some((c) => this.exited(c.call.seq))) return;
    if (!s.positions.some((p) => p.venueId === q.question.venueId && p.open)) return;
    // No half-exit said at all: the process stopped between opening the market and saying it.
    const last = halves.at(-1);
    await a.sayAndAct(s, {
      venueId: q.question.venueId,
      word: 'PARTIAL',
      fractionBps: 5000,
      reason: last
        ? `Plain rule (market, half out) ${tag}: the half-exit under call #${last.call.seq} did not go through. A market runs on this venue, and half is out while it runs: trying again.`
        : `Plain rule (market, half out) ${tag}: a market runs on this venue and its half-exit was never said. Half is out while it runs: taking it out now.`,
      kind: 'security',
      evidence: [{ what: 'The question and its rule on the public log', url: q.ref.url }],
      decidedBy: { by: 'rule', rule: 'market' },
    });
  }

  /**
   * A market whose result forced a LEAVE is done with only when that exit went through. Until then the LEAVE
   * is said again each round under a new call. True when one was said.
   */
  private async finishBindingLeaves(s: Situation): Promise<boolean> {
    const a = this.agent;
    let spoke = false;
    for (const q of a.record.openQuestions()) {
      const closing = a.record.closingCall(q.question.id);
      if (!closing || closing.call.word !== 'LEAVE') continue;
      const tag = questionTag(q.question.id);
      const leaves = a.record.calls.filter((c) => c.call.word === 'LEAVE' && c.call.reason.includes(tag) && c.call.seq >= closing.call.seq);
      if (leaves.some((c) => this.exited(c.call.seq))) continue;
      if (!s.positions.some((p) => p.venueId === q.question.venueId && p.open)) continue;
      await a.sayAndAct(s, {
        venueId: q.question.venueId,
        word: 'LEAVE',
        reason: `Plain rule (market, leave) ${tag}: the market's result forced a LEAVE under call #${closing.call.seq}, and that exit did not go through. Leaving again.`,
        kind: 'security',
        evidence: [{ what: 'The question and its rule on the public log', url: q.ref.url }],
        decidedBy: { by: 'rule', rule: 'market' },
      });
      spoke = true;
    }
    return spoke;
  }

  /**
   * While a market runs, the public records its answer will rest on: every alarm of the round about its venue
   * or the whole network. Run every round, before any rule, so a round that a rule takes over misses none.
   */
  keepAlarms(s: Situation): void {
    const a = this.agent;
    if (!a.parts.market || a.parts.dryRun) return;
    for (const q of this.running()) {
      const question = q.question;
      const kept = (a.state.markets[question.id] ??= { alarms: [] });
      for (const sig of s.signals) {
        if (sig.severity === 'alarm' && (sig.venueId === undefined || sig.venueId === question.venueId)) kept.alarms.push(...sig.evidence);
      }
    }
  }

  /** At the close: the rule stated beforehand, applied to the pots as they stood when betting ended. */
  async closeDue(s: Situation): Promise<boolean> {
    const a = this.agent;
    const { parts } = a;
    if (!parts.market || parts.dryRun) return false;
    await this.closeOrphans(s);
    let spoke = await this.finishBindingLeaves(s);
    for (const q of this.running()) {
      const question = q.question;
      await this.keepHalfOut(s, q);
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
      const closing = a.record.closingCall(question.id);
      if (!closing) continue;
      // A result that forced a LEAVE: the question stays open (and its LEAVE is said again each round) until
      // that exit went through, so the answer waits for it.
      if (closing.call.word === 'LEAVE' && s.positions.some((p) => p.venueId === question.venueId && p.open)) {
        const tag = questionTag(question.id);
        const out = a.record.calls.some((c) => c.call.word === 'LEAVE' && c.call.reason.includes(tag) && c.call.seq >= closing.call.seq && this.exited(c.call.seq));
        if (!out) {
          a.note(`question ${question.id}: the LEAVE its result forced has not gone through yet; its answer waits`);
          continue;
        }
      }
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
          // The answer is published only when the contract and the log agree on it. A contract settled early
          // by the owner waits for the owner's bypass of the same proposal on the log, or for its challenge
          // period there to end.
          const final = onChain.phase === 'expired' ? 'void' : (onChain.answer ?? 'void');
          const onLog = s.gov?.answers.find((x) => x.questionId === question.id);
          if (!onLog && onChain.phase === 'final') {
            a.note(`question ${question.id} is settled on the contract, but its answer is not in force on the log yet: waiting for the challenge period there or the owner's bypass on the log`);
            continue;
          }
          if (onLog && onLog.answer !== final) {
            const kept = (a.state.markets[question.id] ??= { alarms: [] });
            if (!kept.mismatch) {
              kept.mismatch = true;
              a.save();
              await a.publish({
                v: 1,
                type: 'incident',
                what: `The market contract settled question ${question.id} as "${final}", and the answer in force on the log is "${onLog.answer}". No answer is published until the owner looks.`,
                at: s.at,
                evidence: [this.contractLink(), { what: 'The answer in force on the log', url: onLog.ref.url }],
              }).catch(() => undefined);
            }
            a.note(`question ${question.id}: the contract says "${final}" and the log says "${onLog.answer}"; no answer is published`);
            continue;
          }
          const claimed = await client.claim(question);
          if (claimed.tx) a.state.pendingFees.push({ txId: claimed.tx.hash, what: `collecting the reward of ${question.id}` });
          const kept = a.state.markets[question.id];
          if (!onChain.refunded && onChain.reward > 0n && parts.books) {
            // The reward went to the winners: a cost, booked under the transaction that put it in the pot.
            await parts.books
              .add(marketRewardLine({ at: s.at, txId: kept?.openTx ?? `question:${question.id}`, tinybar: onChain.reward, usdPerHbar: s.networkHbarUsd, questionId: question.id, market: parts.market.contractId }))
              .catch((e: unknown) => a.note(`the reward line of ${question.id} was not booked: ${e instanceof Error ? e.message : String(e)}`));
          }
          const answer = final;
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
