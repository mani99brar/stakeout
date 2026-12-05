// The model's LEAVE or PARTIAL for a venue with money in it that did not go through is asked for again the next
// round, not at the next hour. An exit that keeps failing is asked for again at most EXIT_REASKS_MAX times for
// one venue; the count starts again once an exit there goes through or the position is read closed.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXIT_REASKS_MAX } from '../../src/app/agent.js';
import { SaucerV2Adapter } from '../../src/venues/saucer-v2-adapter.js';
import { tickAtSqrtRatio } from '../../src/venues/v3-math.js';
import { ENTER, makeHarness, type Harness, type ModelAnswer } from './harness.js';

const FREEZE = 'https://hashscan.io/testnet/transaction/0.0.1234-1796083200-000000000';
const alarm = (id: string) => ({ id, severity: 'alarm' as const, summary: 'USDC was frozen in the pool account', evidence: [{ what: 'The freeze transaction', url: FREEZE }] });
const LEAVE: ModelAnswer = { word: 'LEAVE', kind: 'security', reason: 'A record shows USDC frozen in the pool account, so the money there can be locked.', evidence: [FREEZE] };
const PARTIAL: ModelAnswer = { word: 'PARTIAL', fractionBps: 5000, kind: 'security', reason: 'A record shows USDC frozen in the pool account; less should sit there until it is explained.', evidence: [FREEZE] };
const STAY: ModelAnswer = { word: 'STAY' };
/** The gas price at which the node refuses the exit at precheck: the account cannot cover its gas. */
const REFUSING_GAS_PRICE = 100_000n;
const GAS_PRICE = 173n;

async function entered(): Promise<Harness> {
  const h = makeHarness({ usdc: 40_000_000n });
  await h.signLeash();
  h.drill('B');
  h.model(ENTER);
  await h.round();
  expect(h.position().open).toBe(true);
  return h;
}

/** The pool's price moves by `ticks` while the model is asked: after the round read it, before any exit is planned. */
function movesWhileAsked(h: Harness, ticks: number): void {
  const brain = h.parts.brain;
  const runner = brain.runner!;
  const from = tickAtSqrtRatio(h.world.poolOf(h.poolId).sqrtPriceX96);
  brain.runner = async (req) => {
    h.world.setTick(h.poolId, from + ticks);
    return runner(req);
  };
}

/** What a process that died while sending an exit leaves behind: its mark on disk, and a transaction with no receipt. */
function diedWhileSendingExit(h: Harness): void {
  const sec = Math.floor(h.now().getTime() / 1000);
  h.agent.state.unsettled = { callSeq: 900, venueId: h.venueId, action: 'exit', since: h.now().toISOString(), before: 0 };
  h.agent.save();
  h.world.extraTransactions.push({ transaction_id: `${h.account.id}-${sec}-000000001`, name: 'CONTRACTCALL', result: 'SUCCESS', consensus_timestamp: `${sec}.000000002` });
  h.restart();
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the model's exit that did not go through is asked for again next round", () => {
  it('a LEAVE refused at the venue (missing-minimum): the model is asked again and its LEAVE then goes', async () => {
    const h = await entered();
    // The price moves about 1% while the model is asked, and cannot be read again before the exit: the exit is
    // planned from the round's read and the venue refuses its minimums.
    movesWhileAsked(h, 100);
    const quote = vi.spyOn(SaucerV2Adapter.prototype, 'poolQuote').mockRejectedValue(new Error('the mirror node timed out'));
    h.drill('B', [alarm('freeze')]);
    h.model(LEAVE);
    const refused = await h.round();
    expect(refused.notes.join('\n')).toContain('is above what the exit would return now');
    expect(refused.moved).toEqual([]);
    expect(h.position().open).toBe(true);

    // Nothing new happened: no signal, no change the model weighs. It is asked again all the same.
    quote.mockRestore();
    h.drill('B');
    h.model(LEAVE);
    const again = await h.round();
    expect(again.modelCalls).toBe(1);
    expect(h.answers).toEqual([]);
    expect(again.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
    expect(refused.notes.join('\n')).toContain(`the LEAVE for ${h.venueId} did not go through: the model is asked again next round (1 of ${EXIT_REASKS_MAX})`);
    expect(h.agent.state.exitReasks?.[h.venueId]).toBeUndefined();
  });

  it('a PARTIAL refused by the network at precheck: the model is asked again next round', async () => {
    const h = await entered();
    const before = h.position().liquidity;
    h.world.gasPriceTinybar = REFUSING_GAS_PRICE;
    h.drill('B', [alarm('freeze')]);
    h.model(PARTIAL);
    const refused = await h.round();
    expect(refused.notes.join('\n')).toContain('INSUFFICIENT_PAYER_BALANCE');
    expect(refused.moved).toEqual([]);
    expect(h.agent.state.unsettled).toBeUndefined();

    h.world.gasPriceTinybar = GAS_PRICE;
    h.drill('B');
    h.model(PARTIAL);
    const again = await h.round();
    expect(again.modelCalls).toBe(1);
    expect(again.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().liquidity).toBeLessThan(before);
    expect(h.position().open).toBe(true);
  });

  it("a LEAVE whose call could not be published: the model is asked again next round, and its LEAVE then goes", async () => {
    const h = await entered();
    const log = h.parts.log!;
    const publish = log.publish.bind(log);
    let refuse = true;
    log.publish = async (msg, opts) => {
      if (refuse && msg.type === 'call') {
        refuse = false;
        throw new Error('the submit was refused: INVALID_TOPIC_MESSAGE');
      }
      return publish(msg, opts);
    };
    h.drill('B', [alarm('freeze')]);
    h.model(LEAVE);
    const unsaid = await h.round();
    expect(unsaid.notes.join('\n')).toContain('could not be published');
    expect(unsaid.moved).toEqual([]);

    // The call never reached the log, so the model cites what it is shown now: the pool's own page.
    h.drill('B');
    h.model({ ...LEAVE, evidence: ENTER.evidence });
    const again = await h.round();
    expect(again.modelCalls).toBe(1);
    expect(again.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
  });

  it('a PARTIAL held back by a send in doubt on its venue: the model is asked again next round', async () => {
    const h = await entered();
    diedWhileSendingExit(h);
    h.drill('B', [alarm('freeze')]);
    h.model(PARTIAL);
    const held = await h.round();
    expect(held.notes.join('\n')).toContain(`the PARTIAL for ${h.venueId} is not said`);

    h.drill('B');
    h.model(STAY);
    const again = await h.round();
    expect(again.modelCalls).toBe(1);
    expect(h.answers).toEqual([]);
    expect(held.notes.join('\n')).toContain('the model is asked again next round (1 of');
  });

  it('a LEAVE held back by a send in doubt is asked for again as before, whatever the count says', async () => {
    const h = await entered();
    h.agent.state.exitReasks = { [h.venueId]: EXIT_REASKS_MAX };
    diedWhileSendingExit(h);
    h.drill('B', [alarm('freeze')]);
    h.model(LEAVE);
    const held = await h.round();
    expect(held.notes.join('\n')).toContain(`the LEAVE for ${h.venueId} is not said`);
    expect(h.agent.state.lastModelPrint).toBeUndefined();

    h.drill('B');
    h.model(STAY);
    const again = await h.round();
    expect(again.modelCalls).toBe(1);
  });
});

describe('the cap on asking again', () => {
  const CAP = 6;

  it(`asks again at most ${CAP} times for one venue, then on the usual rules; an exit that goes through starts the count again`, async () => {
    const h = await entered();
    h.world.gasPriceTinybar = REFUSING_GAS_PRICE;
    h.drill('B', [alarm('freeze')]);
    h.model(LEAVE);
    const first = await h.round();
    expect(first.moved).toEqual([]);

    // Each round the model is asked again, says LEAVE again, and the exit is refused again.
    for (let i = 1; i <= CAP; i++) {
      h.drill('B');
      h.model(LEAVE);
      const report = await h.round();
      expect(report.modelCalls).toBe(1);
      expect(report.moved).toEqual([]);
      expect(h.agent.state.exitReasks?.[h.venueId]).toBe(Math.min(i + 1, CAP));
    }

    // Past the cap: the next round is quiet, as the usual rules say.
    h.drill('B');
    const quiet = await h.round();
    expect(quiet.modelCalls).toBe(0);
    expect(quiet.notes.join('\n')).toContain('a quiet round');
    expect(h.agent.state.exitReasks?.[h.venueId]).toBe(CAP);
    expect(EXIT_REASKS_MAX).toBe(CAP);

    // A new alarm asks the model on the usual rules; this time the exit goes through, and the count is gone.
    h.world.gasPriceTinybar = GAS_PRICE;
    h.drill('B', [alarm('freeze-again')]);
    h.model(LEAVE);
    const out = await h.round();
    expect(out.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.agent.state.exitReasks?.[h.venueId]).toBeUndefined();
  });

  it('notes the cap when it is reached and does not ask again', async () => {
    const h = await entered();
    h.agent.state.exitReasks = { [h.venueId]: EXIT_REASKS_MAX };
    h.world.gasPriceTinybar = REFUSING_GAS_PRICE;
    h.drill('B', [alarm('freeze')]);
    h.model(LEAVE);
    const refused = await h.round();
    expect(refused.moved).toEqual([]);
    expect(refused.notes.join('\n')).toContain(`the model was already asked again ${EXIT_REASKS_MAX} times for it`);
    h.drill('B');
    const quiet = await h.round();
    expect(quiet.modelCalls).toBe(0);
  });

  it('a position read closed starts the count again', async () => {
    const h = await entered();
    h.world.gasPriceTinybar = REFUSING_GAS_PRICE;
    h.drill('B', [alarm('freeze')]);
    h.model(LEAVE);
    await h.round();
    expect(h.agent.state.exitReasks?.[h.venueId]).toBe(1);
    // The position is emptied from outside the agent: no exit receipt of its own.
    for (const p of h.world.positionsOf(h.account.evm)) p.liquidity = 0n;
    h.drill('B');
    h.model(STAY);
    await h.round();
    expect(h.agent.state.exitReasks?.[h.venueId]).toBeUndefined();
  });
});
