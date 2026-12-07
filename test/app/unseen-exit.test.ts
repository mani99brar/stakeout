// An exit or a collect of the agent's own lands on the chain and its receipt is lost. The agent learns from the
// mirror node that its very transaction went through, and counts what it moved from the chain's record of that
// transaction, once: the book reads true, so the loss stop does not fire with no real loss. The hold, its
// report and the owner's `resolved` stay as they were.
import { describe, expect, it } from 'vitest';
import { failedActionLine } from '../../src/log/book-lines.js';
import { TxFailed, type TxOutcome } from '../../src/venues/ports.js';
import { ENTER, makeHarness, type Harness } from './harness.js';

const STOP_TICK = 37524 + 6000; // HBAR falls by about 45%: far past the loss stop
// Grade C may hold $10: when the grade slips to C, the part of the position above that comes out.
const CAPS = { maxUsdByGrade: { A: 500, B: 300, C: 10, D: 0 } };
const LABEL = 'with no receipt';

/**
 * The next contract call goes through on the chain and its receipt never comes back, as the real sender says it:
 * a failure that carries the id of the transaction the network took. `lands: false`: the network took nothing
 * under that id.
 */
function receiptLost(h: Harness, opts: { lands?: boolean } = {}): { outcome: () => TxOutcome; txId: () => string } {
  const sender = h.parts.sender!;
  const real = sender.contractCall.bind(sender);
  let outcome: TxOutcome | undefined;
  let txId: string | undefined;
  let first = true;
  sender.contractCall = async (req) => {
    if (!first) return real(req);
    first = false;
    if (opts.lands === false) {
      txId = `${h.account.id}@${Math.floor(h.now().getTime() / 1000)}.999999999`;
      throw new TxFailed('TimeoutError', 'no receipt', txId);
    }
    outcome = await real(req);
    txId = outcome.txId;
    throw new TxFailed('TimeoutError', 'no receipt', outcome.txId);
  };
  return { outcome: () => outcome!, txId: () => txId! };
}

/** Entered, then the grade slips to C: the part above C's cap comes out, lands, and its receipt is lost. */
async function partialExitLandsUnseen(): Promise<{ h: Harness; sent: ReturnType<typeof receiptLost>; capitalBefore: number; bookBefore: bigint; liquidityBefore: bigint }> {
  const h = makeHarness({ usdc: 40_000_000n });
  await h.signLeash(CAPS);
  h.drill('B');
  h.model(ENTER);
  await h.round();
  expect(h.position().open).toBe(true);
  const liquidityBefore = h.position().liquidity;
  const bookBefore = BigInt(h.agent.state.bookHbarTinybar);
  const sent = receiptLost(h);
  h.drill('C');
  const sending = await h.round();
  expect(sending.moved).toEqual([]);
  expect(sent.outcome()).toBeDefined();
  expect(h.position().liquidity).toBeLessThan(liquidityBefore);
  expect(h.position().open).toBe(true);
  return { h, sent, capitalBefore: sending.capitalUsd, bookBefore, liquidityBefore };
}

const hbarOutOf = (o: TxOutcome): bigint => o.hbarDelta + o.feeTinybar; // what came back apart from the fee, as the receipt counts it
const linesOf = (h: Harness, txId: string) => h.parts.books!.all().filter((l) => l.txId === txId);
const heldIncidents = async (h: Harness) => (await h.messages()).flatMap((m) => (m.type === 'incident' && m.what.startsWith('Money moves are held') ? [m] : []));
const resolve = async (h: Harness): Promise<void> => {
  await h.ownerLog.publish({ v: 1, type: 'approval', what: 'resolved', note: 'looked at it; the book is as the chain shows', at: h.now().toISOString() });
  h.advance(1000);
};

describe('an exit that landed with no receipt is counted from the chain', () => {
  it('books what the chain shows: the book reads true, the loss stop does not fire, and the hold stands', async () => {
    const { h, sent, capitalBefore, bookBefore } = await partialExitLandsUnseen();
    // The mark on disk names the transaction the network took.
    expect(h.agent.state.unsettled).toMatchObject({ action: 'exit', venueId: h.venueId, txId: sent.txId() });

    h.drill('C');
    const report = await h.round();
    const o = sent.outcome();
    expect(hbarOutOf(o)).toBeGreaterThan(0n);
    // The HBAR that came out is the book's, as its receipt would have made it, and the book reads what it held.
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(bookBefore + hbarOutOf(o));
    expect(Math.abs(report.capitalUsd - capitalBefore)).toBeLessThan(0.05);
    // No loss, so no stop: no sale is under way and the leash is not cut.
    expect(h.agent.state.stopSale).toBeUndefined();
    expect(h.agent.state.snapBacks.some((c) => c.startsWith('loss-stop:'))).toBe(false);
    expect((await h.messages()).some((m) => m.type === 'leash' && m.leash.version > 1)).toBe(false);

    // The hold stands as before, and its report says what was booked and from where.
    expect(h.agent.state.held).toBeDefined();
    expect(h.agent.state.held!.txIds).toHaveLength(1);
    const incidents = await heldIncidents(h);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.what).toContain('booked from the chain');
    expect(incidents[0]!.evidence[0]!.what).toContain('booked from its record on the chain');
    expect(report.notes.join('\n')).toContain(`booked from the chain's record of ${o.txId}`);

    // The books: its fee once, labelled with where it came from; nothing of it waits to be booked as a failure.
    const lines = linesOf(h, o.txId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ side: 'cost', source: 'network-fee', amount: o.feeTinybar });
    expect(lines[0]!.note).toContain(`taken from the chain's record of ${o.txId}, ${LABEL}`);
    expect(h.agent.state.pendingFees.some((f) => f.txId === o.txId)).toBe(false);
    expect(h.agent.state.tierExits?.find((e) => e.seq === h.agent.state.unsettled!.callSeq)).toMatchObject({ savedUsd: null });
  });

  it('books it once: across rounds, a restart and the owner\'s `resolved`', async () => {
    const { h, sent } = await partialExitLandsUnseen();
    h.drill('C');
    await h.round();
    const o = sent.outcome();
    const booked = BigInt(h.agent.state.bookHbarTinybar);
    expect(linesOf(h, o.txId)).toHaveLength(1);

    for (let i = 0; i < 2; i++) {
      h.drill('C');
      await h.round();
    }
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(booked);

    // A process that stopped after the booking reached the disk and before its hold did: the next one learns
    // the same fate again, holds again, and books nothing a second time.
    h.agent.state.held = undefined;
    h.agent.save();
    h.restart();
    h.drill('C');
    const again = await h.round();
    expect(h.agent.state.held).toBeDefined();
    expect(h.agent.state.held!.why).toContain('booked from the chain');
    expect(again.notes.join('\n')).not.toContain(`booked from the chain's record of ${o.txId}:`);
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(booked);
    expect(linesOf(h, o.txId)).toHaveLength(1);

    // The owner looks: the hold ends, no mark is left, and later rounds book nothing more.
    await resolve(h);
    h.drill('C');
    await h.round();
    h.drill('C');
    await h.round();
    expect(h.agent.state.held).toBeUndefined();
    expect(h.agent.state.unsettled).toBeUndefined();
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(booked);
    expect(linesOf(h, o.txId)).toHaveLength(1);
    expect(h.agent.state.stopSale).toBeUndefined();
  });

  it('books a collect too: its fees as revenue and its fee as a cost, each labelled; the book\'s HBAR is left as a receipt leaves it', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    for (const p of h.world.positionsOf(h.account.evm)) p.owed = [5_000_000n, 5_000_000n];
    const bookBefore = BigInt(h.agent.state.bookHbarTinybar);
    const sent = receiptLost(h);
    h.advance(2 * 3_600_000); // the hourly check is due
    h.drill('B');
    h.model({ word: 'STAY' });
    await h.round();
    expect(h.agent.state.unsettled).toMatchObject({ action: 'collect', txId: sent.txId() });

    h.drill('B');
    h.model({ word: 'STAY' });
    await h.round();
    const o = sent.outcome();
    const lines = linesOf(h, o.txId);
    expect(lines.map((l) => `${l.side}/${l.source}/${l.token}`).sort()).toEqual(['cost/network-fee/HBAR', 'revenue/pool-fees/HBAR', 'revenue/pool-fees/USDC']);
    expect(lines.find((l) => l.source === 'pool-fees' && l.token === 'USDC')!.amount).toBe(5_000_000n);
    expect(lines.find((l) => l.source === 'pool-fees' && l.token === 'HBAR')!.amount).toBe(hbarOutOf(o));
    for (const line of lines) expect(line.note).toContain(`taken from the chain's record of ${o.txId}, ${LABEL}`);
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(bookBefore);
    expect(h.agent.state.held).toBeDefined();
  });

  it('its fee waits while the send is in doubt, then is booked once, with the label, beside what it moved', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash(CAPS);
    h.drill('B');
    h.model(ENTER);
    await h.round();
    // Fees are read from the chain itself, and the hourly step that books them is due in the round the exit goes out.
    const feesFromChain = (): void => {
      (h.parts as { feeMirror: unknown }).feeMirror = { get: (path: string) => h.world.get(path) };
    };
    feesFromChain();
    h.advance(2 * 3_600_000);
    const hourlyBefore = h.agent.state.lastHourlyAt;
    const sent = receiptLost(h);
    h.drill('C');
    await h.round();
    const o = sent.outcome();
    expect(h.agent.state.lastHourlyAt).not.toBe(hourlyBefore); // the hourly step ran after the send
    expect(linesOf(h, o.txId)).toEqual([]);
    expect(h.agent.state.pendingFees.some((f) => f.txId === o.txId)).toBe(true);

    h.drill('C');
    await h.round();
    const lines = linesOf(h, o.txId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ side: 'cost', source: 'network-fee', amount: o.feeTinybar });
    expect(lines[0]!.note).toContain(`taken from the chain's record of ${o.txId}, ${LABEL}`);
    expect(h.agent.state.pendingFees.some((f) => f.txId === o.txId)).toBe(false);

    // Later hourly steps book nothing more for it.
    h.advance(2 * 3_600_000);
    h.drill('C');
    await h.round();
    expect(linesOf(h, o.txId)).toHaveLength(1);
  });

  it('a fee the books already hold is not booked again; what the exit moved is still counted', async () => {
    const { h, sent, bookBefore } = await partialExitLandsUnseen();
    const o = sent.outcome();
    // A line for its fee reached the books before the chain was read (books kept before the fee was held back).
    await h.parts.books!.add(failedActionLine({ at: h.now().toISOString(), txId: o.txId, tinybar: o.feeTinybar, usdPerHbar: 0.2, what: 'exit under call #2' }));
    h.drill('C');
    await h.round();
    const lines = linesOf(h, o.txId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ side: 'cost', source: 'failed-action', amount: o.feeTinybar });
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(bookBefore + hbarOutOf(o));
    expect(h.agent.state.pendingFees.some((f) => f.txId === o.txId)).toBe(false);
    expect(h.agent.state.stopSale).toBeUndefined();
    expect(h.agent.state.held!.why).toContain('booked from the chain');
  });

  it('keeps the transaction id on the mark of an exit that went ahead of a slow log and lost its receipt', async () => {
    const delay = { ms: 0 };
    const h = makeHarness({ usdc: 40_000_000n, submitDelayMs: () => delay.ms, tune: { publishDeadlineMs: 60, lateWaitMs: 3_000 } });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    const sent = receiptLost(h);
    h.drill('D');
    delay.ms = 400;
    const report = await h.round();
    delay.ms = 0;
    expect(report.notes.join('\n')).toContain('the log is slow');
    expect(h.agent.state.unsettled).toMatchObject({ action: 'exit', venueId: h.venueId, txId: sent.txId() });
  });
});

describe('what is never booked from the chain', () => {
  it('a transaction that failed on the chain: nothing is booked, and its mark goes once it can no longer land', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash(CAPS);
    h.drill('B');
    h.model(ENTER);
    await h.round();
    const bookBefore = BigInt(h.agent.state.bookHbarTinybar);
    const liquidityBefore = h.position().liquidity;
    // The price jumps between the exit's dry run and its send: the exit reverts on the chain, and no receipt comes back.
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    let txId: string | undefined;
    let first = true;
    sender.contractCall = async (req) => {
      if (!first) return real(req);
      first = false;
      h.world.setTick(h.poolId, 37524 - 3000);
      try {
        return await real(req);
      } catch (err) {
        if (!(err instanceof TxFailed) || !err.txId) throw err;
        txId = err.txId;
        throw new TxFailed('TimeoutError', 'no receipt', err.txId);
      } finally {
        h.world.setTick(h.poolId, 37524);
      }
    };
    h.drill('C');
    await h.round();
    expect(txId).toBeDefined();
    expect(h.world.sent.find((r) => r.txId === txId)!.failed).toBeDefined();
    expect(h.position().liquidity).toBe(liquidityBefore);
    expect(h.agent.state.unsettled).toMatchObject({ action: 'exit', txId });

    h.advance(5 * 60_000);
    h.drill('C');
    const later = await h.round();
    expect(later.notes.join('\n')).toContain('so it did not go through');
    expect(h.agent.state.held).toBeUndefined();
    expect(h.agent.state.chainBooked ?? []).toEqual([]);
    expect(linesOf(h, txId!).some((l) => (l.note ?? '').includes(LABEL))).toBe(false);
    // The part above the cap then comes out under its own receipt, and only that is in the book.
    const exit = later.moved.find((r) => r.action === 'exit')!;
    expect(exit).toBeDefined();
    const inHbar = exit.received.filter((t) => t.token === 'HBAR').reduce((s, t) => s + t.amount, 0n);
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(bookBefore + inHbar);
  });

  it('a transaction its marks do not name: the hold names it and nothing is booked', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash(CAPS);
    h.drill('B');
    h.model(ENTER);
    await h.round();
    const bookBefore = BigInt(h.agent.state.bookHbarTinybar);
    // The exit's transaction never reached the network under the id it was given.
    const sent = receiptLost(h, { lands: false });
    // Meanwhile a transaction of the agent's account that it did not send pays it 10 HBAR.
    const sec = Math.floor(h.now().getTime() / 1000);
    const other = `${h.account.id}-${sec}-000000777`;
    h.world.extraTransactions.push({
      transaction_id: other,
      consensus_timestamp: `${sec}.000000777`,
      parent_consensus_timestamp: null,
      nonce: 0,
      scheduled: false,
      name: 'CONTRACTCALL',
      result: 'SUCCESS',
      charged_tx_fee: 500_000,
      transfers: [
        { account: h.account.id, amount: 1_000_000_000 - 500_000 },
        { account: '0.0.802', amount: 500_000 },
        { account: '0.0.1234', amount: -1_000_000_000 },
      ],
      token_transfers: [],
      nft_transfers: [],
    });
    h.drill('C');
    await h.round();
    expect(h.agent.state.unsettled).toMatchObject({ action: 'exit', txId: sent.txId() });

    h.drill('C');
    await h.round();
    expect(h.agent.state.held).toBeDefined();
    expect(h.agent.state.held!.txIds).toEqual([other]);
    expect(h.agent.state.held!.why).not.toContain('booked from the chain');
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(bookBefore);
    expect(h.agent.state.chainBooked ?? []).toEqual([]);
    expect(h.parts.books!.all().some((l) => (l.note ?? '').includes(LABEL))).toBe(false);
  });

  it('a record the mirror node cannot give: nothing is booked, and the old reading stands (the stop fires on the book that reads low)', async () => {
    const { h, sent, bookBefore } = await partialExitLandsUnseen();
    expect(h.agent.state.unsettled).toMatchObject({ action: 'exit', txId: sent.txId() });
    // The list of the agent's transactions still reads; the record of one transaction does not.
    const get = h.world.get.bind(h.world);
    h.world.get = (async (path: string) => {
      if (/^\/api\/v1\/transactions\/\d/.test(path)) throw new Error(`mirror node answered 503 for ${path}`);
      return get(path);
    }) as typeof h.world.get;
    h.drill('C');
    const report = await h.round();
    const o = sent.outcome();
    expect(report.notes.join('\n')).toContain('could not be booked from the chain');
    expect(h.agent.state.held).toBeDefined();
    expect(h.agent.state.held!.why).not.toContain('booked from the chain');
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(bookBefore);
    expect(linesOf(h, o.txId)).toEqual([]);
    expect(h.agent.state.pendingFees.some((f) => f.txId === o.txId)).toBe(true);
    // As before this change: the HBAR that came out is outside the book, which reads low, and the stop fires.
    expect(h.agent.state.stopSale).toBeDefined();
  });

  it('a collect whose record the mirror node cannot give: nothing is booked, and it is not kept as an exit', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    for (const p of h.world.positionsOf(h.account.evm)) p.owed = [5_000_000n, 5_000_000n];
    const sent = receiptLost(h);
    h.advance(2 * 3_600_000); // the hourly check is due
    h.drill('B');
    h.model({ word: 'STAY' });
    await h.round();
    expect(h.agent.state.unsettled).toMatchObject({ action: 'collect', txId: sent.txId() });
    const get = h.world.get.bind(h.world);
    h.world.get = (async (path: string) => {
      if (/^\/api\/v1\/transactions\/\d/.test(path)) throw new Error(`mirror node answered 503 for ${path}`);
      return get(path);
    }) as typeof h.world.get;
    h.drill('B');
    h.model({ word: 'STAY' });
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('could not be booked from the chain');
    expect(h.agent.state.held).toBeDefined();
    expect(linesOf(h, sent.outcome().txId)).toEqual([]);
    // No exit was made: the tier gate keeps none.
    expect(h.agent.state.tierExits ?? []).toEqual([]);
  });

  it('a full exit whose record the mirror node cannot give: nothing is booked, and the tier gate keeps nothing under its call', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    h.advance(7 * 3_600_000);
    const sent = receiptLost(h);
    h.drill('B');
    h.model({ word: 'LEAVE', kind: 'allocation', reason: 'The fees here do not pay for the risk this week.', evidence: [] });
    await h.round();
    expect(h.position().open).toBe(false);
    const leave = (await h.calls()).at(-1)!;
    expect(leave).toMatchObject({ word: 'LEAVE', kind: 'allocation' });
    expect(h.agent.state.unsettled).toMatchObject({ action: 'exit', txId: sent.txId() });

    const get = h.world.get.bind(h.world);
    h.world.get = (async (path: string) => {
      if (/^\/api\/v1\/transactions\/\d/.test(path)) throw new Error(`mirror node answered 503 for ${path}`);
      return get(path);
    }) as typeof h.world.get;
    h.drill('B');
    const report = await h.round();
    expect(report.notes.join('\n')).toContain('could not be booked from the chain');
    expect(h.agent.state.held).toBeDefined();
    expect(linesOf(h, sent.outcome().txId)).toEqual([]);
    expect((h.agent.state.tierExits ?? []).filter((e) => e.seq === leave.seq)).toEqual([]);
  });

  it('a full exit covered by a hold the owner resolves: the tier gate keeps nothing under its call, and the wait runs after it as it always did', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    h.advance(7 * 3_600_000);
    // The exit lands, and the network gives no answer and no transaction id.
    const sender = h.parts.sender!;
    const real = sender.contractCall.bind(sender);
    sender.contractCall = async (req) => {
      sender.contractCall = real;
      await real(req);
      throw new TxFailed('TIMEOUT', 'no answer from the network on whether it ran', null);
    };
    h.drill('B');
    h.model({ word: 'LEAVE', kind: 'allocation', reason: 'The fees here do not pay for the risk this week.', evidence: [] });
    await h.round();
    expect(h.position().open).toBe(false);
    const leave = (await h.calls()).at(-1)!;
    expect(leave).toMatchObject({ word: 'LEAVE', kind: 'allocation' });
    expect(h.agent.state.unsettled).toMatchObject({ action: 'exit' });
    expect(h.agent.state.unsettled!.txId).toBeUndefined();

    h.drill('B');
    await h.round();
    expect(h.agent.state.held).toBeDefined();
    await resolve(h);
    h.drill('B');
    h.model(ENTER);
    const after = await h.round();
    expect(after.notes.join('\n')).toContain('the owner marked the unknown send resolved');
    expect(after.notes.join('\n')).toContain(`call #${leave.seq} took money out on a allocation reason less than 6 hours ago`);
    expect(h.position().open).toBe(false);
    expect((h.agent.state.tierExits ?? []).filter((e) => e.seq === leave.seq)).toEqual([]);
  });
});

describe('a hold still blocks entries and swaps after the booking', () => {
  it("a real loss after the booking: the stop leaves the placement, its sale waits for the owner, then sells the booked HBAR too", async () => {
    const { h, sent, bookBefore } = await partialExitLandsUnseen();
    h.drill('C');
    await h.round();
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(bookBefore + hbarOutOf(sent.outcome()));
    expect(h.agent.state.held).toBeDefined();

    // Past the time the exit could still land, HBAR crashes: a real loss.
    h.advance(5 * 60_000);
    h.world.setTick(h.poolId, STOP_TICK);
    h.drill('B');
    const crash = await h.round();
    expect(crash.moved.map((r) => r.action)).toEqual(['exit']);
    expect(h.position().open).toBe(false);
    expect(crash.notes.join('\n')).toContain("the loss stop's sale waits");
    expect(h.agent.state.stopSale).toBeDefined();
    expect(h.agent.state.held).toBeDefined();

    // Rounds go by under the hold: nothing is swapped.
    h.drill('B');
    const waiting = await h.round();
    expect(waiting.moved).toEqual([]);

    await resolve(h);
    h.drill('B');
    const freed = await h.round();
    expect(freed.moved.length).toBeGreaterThan(0);
    expect(freed.moved.every((r) => r.action === 'swap')).toBe(true);
    expect(h.agent.state.stopSale).toBeUndefined();
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBe(0n);
  });

  it('a full exit booked from the chain: nothing goes in under the hold, and the same answer goes in once the owner resolves it', async () => {
    const h = makeHarness({ usdc: 40_000_000n });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    h.advance(7 * 3_600_000);
    const sent = receiptLost(h);
    h.drill('B');
    h.model({ word: 'LEAVE', kind: 'allocation', reason: 'The fees here do not pay for the risk this week.', evidence: [] });
    await h.round();
    expect(h.position().open).toBe(false);

    h.drill('B');
    h.model(ENTER);
    const sentBefore = h.world.sent.length;
    const callsBefore = (await h.calls()).length;
    const held = await h.round();
    expect(h.agent.state.held).toBeDefined();
    expect(BigInt(h.agent.state.bookHbarTinybar)).toBeGreaterThanOrEqual(hbarOutOf(sent.outcome()));
    expect(held.notes.join('\n')).toContain('nothing is placed and nothing may go in');
    expect((await h.calls()).slice(callsBefore).some((c) => c.word === 'RE-ENTER')).toBe(false);
    expect(h.world.sent.length).toBe(sentBefore);
    expect(h.position().open).toBe(false);

    await resolve(h);
    h.advance(7 * 3_600_000);
    h.drill('B');
    await h.round();
    expect(h.agent.state.held).toBeUndefined();
    expect(h.position().open).toBe(true);
  });
});
