import { describe, expect, it } from 'vitest';
import { ActionModule, ActionRefused } from '../../src/actions/index.js';
import { VenueRefused } from '../../src/venues/ports.js';
import type {
  Action,
  ActionGuard,
  ActionReceipt,
  Call,
  GuardContext,
  PositionState,
  PublishedCall,
  VenueAdapter,
  VenueRef,
  VenueState,
  Word,
} from '../../src/types.js';

const POOL = 'hedera:saucerswap-v2:USDC-HBAR-3000';
const OTHER = 'hedera:token:SAUCE';

/** An adapter that only records what it was asked to do. */
class FakeAdapter implements VenueAdapter {
  readonly ref: VenueRef;
  readonly executed: { action: Action; callSeq: number }[] = [];
  /** Throw this on the next execute, before anything is recorded: the venue turned the action away. */
  failNext: Error | undefined;
  /** Throw this on the next execute after recording it: the money moved, then something went wrong. */
  failAfterNext: Error | undefined;
  constructor(id: string) {
    this.ref = { id } as VenueRef;
  }
  async readVenue(): Promise<VenueState> {
    throw new Error('not used');
  }
  async readPosition(): Promise<PositionState> {
    throw new Error('not used');
  }
  async execute(action: Action, callSeq: number): Promise<ActionReceipt> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = undefined;
      throw err;
    }
    this.executed.push({ action, callSeq });
    if (this.failAfterNext) {
      const err = this.failAfterNext;
      this.failAfterNext = undefined;
      throw err;
    }
    return {
      callSeq,
      action: action.kind,
      venueId: action.venueId,
      txId: `0.0.5001@1800000000.00000000${this.executed.length}`,
      consensusAt: '2027-01-15T08:00:00.000Z',
      url: 'https://hashscan.io/testnet/transaction/x',
      received: [],
      spent: [],
      networkFee: { token: 'HBAR', amount: 1n },
    };
  }
}

const ctx = { leash: {}, profiles: [], positions: [], venues: [] } as unknown as GuardContext;
const yes: ActionGuard = () => ({ ok: true });

function published(word: Word, extra: Partial<Call> = {}, ref: Partial<PublishedCall['ref']> | null = {}): PublishedCall {
  const call: Call = {
    seq: 12,
    at: '2027-01-15T07:59:58.000Z',
    venueId: POOL,
    word,
    reason: 'test',
    kind: 'security',
    evidence: [],
    decidedBy: { by: 'model', model: 'test-model', promptHash: 'abc' },
    policyHash: 'def',
    leashVersion: 1,
    ...extra,
  };
  const full = { topicId: '0.0.7001', sequenceNumber: 40, consensusAt: '2027-01-15T08:00:00.000Z', url: 'https://hashscan.io/testnet/topic/0.0.7001', ...ref };
  return { call, ref: ref === null ? (undefined as unknown as PublishedCall['ref']) : full };
}

const collect: Action = { kind: 'collect', venueId: POOL };
const enter: Action = { kind: 'enter', venueId: POOL, give: [{ token: '0.0.5449', amount: 1_000_000n }], min: [{ token: '0.0.5449', amount: 990_000n }] };
const exit = (fractionBps: number): Action => ({ kind: 'exit', venueId: POOL, fractionBps, min: [{ token: '0.0.5449', amount: 1n }, { token: 'HBAR', amount: 1n }] });
const swap: Action = { kind: 'swap', venueId: POOL, give: { token: 'HBAR', amount: 10_000_000n }, min: { token: '0.0.5449', amount: 200_000n } };
const lossStop = { decidedBy: { by: 'rule', rule: 'loss-stop' } } as const;

function setup() {
  const pool = new FakeAdapter(POOL);
  const other = new FakeAdapter(OTHER);
  const module = new ActionModule([pool, other]);
  const guardCalls: Action[] = [];
  const guard: ActionGuard = (action) => {
    guardCalls.push(action);
    return { ok: true };
  };
  return { pool, other, module, guard, guardCalls };
}

async function refusal(run: Promise<unknown>): Promise<ActionRefused> {
  const err = await run.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ActionRefused);
  return err as ActionRefused;
}

describe('what each word allows', () => {
  it.each([
    ['STAY', {}, collect],
    ['PARTIAL', { fractionBps: 2_500 }, exit(2_500)],
    ['LEAVE', {}, exit(10_000)],
    ['LEAVE', lossStop, swap],
    ['RE-ENTER', {}, enter],
  ] as [Word, Partial<Call>, Action][])('%s runs its action and returns the adapter receipt', async (word, extra, action) => {
    const { pool, other, module, guard, guardCalls } = setup();
    const receipt = await module.execute(published(word, extra), action, guard, ctx);
    expect(pool.executed).toEqual([{ action, callSeq: 12 }]);
    expect(other.executed).toEqual([]);
    expect(guardCalls).toEqual([action]);
    expect(receipt).toMatchObject({ callSeq: 12, action: action.kind, venueId: POOL });
  });

  it('hands the guard the context it was given', async () => {
    const { module } = setup();
    let seen: GuardContext | undefined;
    await module.execute(published('STAY'), collect, (_action, context) => ((seen = context), { ok: true }), ctx);
    expect(seen).toBe(ctx);
  });
});

describe('refusals, each before the adapter is touched', () => {
  const wrongKind: [string, Word, Partial<Call>, Action][] = [
    ['STAY with an exit', 'STAY', {}, exit(10_000)],
    ['STAY with an enter', 'STAY', {}, enter],
    ['STAY with a swap', 'STAY', {}, swap],
    ['PARTIAL with a collect', 'PARTIAL', { fractionBps: 2_500 }, collect],
    ['PARTIAL with an enter', 'PARTIAL', { fractionBps: 2_500 }, enter],
    ['PARTIAL with a swap', 'PARTIAL', { fractionBps: 2_500 }, swap],
    ['LEAVE with a collect', 'LEAVE', {}, collect],
    ['LEAVE with an enter', 'LEAVE', {}, enter],
    ['LEAVE with a swap when the loss stop did not make the call', 'LEAVE', {}, swap],
    ['LEAVE with a swap under another rule', 'LEAVE', { decidedBy: { by: 'rule', rule: 'range' } }, swap],
    ['RE-ENTER with an exit', 'RE-ENTER', {}, exit(10_000)],
    ['RE-ENTER with a collect', 'RE-ENTER', {}, collect],
    ['RE-ENTER with a swap', 'RE-ENTER', lossStop, swap],
  ];
  it.each(wrongKind)('%s', async (_what, word, extra, action) => {
    const { pool, module, guard, guardCalls } = setup();
    const err = await refusal(module.execute(published(word, extra), action, guard, ctx));
    expect(err.code).toBe('word-does-not-allow');
    expect(pool.executed).toEqual([]);
    expect(guardCalls).toEqual([]); // refused before the leash is even asked
  });

  const wrongFraction: [string, Word, Partial<Call>, Action][] = [
    ['PARTIAL with a larger exit than the call said', 'PARTIAL', { fractionBps: 2_500 }, exit(2_501)],
    ['PARTIAL with a smaller exit than the call said', 'PARTIAL', { fractionBps: 2_500 }, exit(2_499)],
    ['PARTIAL with a full exit', 'PARTIAL', { fractionBps: 2_500 }, exit(10_000)],
    ['PARTIAL when the call names no fraction', 'PARTIAL', {}, exit(2_500)],
    ['PARTIAL when the call says everything', 'PARTIAL', { fractionBps: 10_000 }, exit(10_000)],
    ['PARTIAL when the call says nothing', 'PARTIAL', { fractionBps: 0 }, exit(0)],
    ['PARTIAL when the fraction is not a whole number', 'PARTIAL', { fractionBps: 2_500.5 }, exit(2_500.5)],
    ['LEAVE with a partial exit', 'LEAVE', {}, exit(9_999)],
    ['LEAVE with more than everything', 'LEAVE', {}, exit(10_001)],
    ['LEAVE with a partial exit even if the call carries a fraction', 'LEAVE', { fractionBps: 5_000 }, exit(5_000)],
  ];
  it.each(wrongFraction)('%s', async (_what, word, extra, action) => {
    const { pool, module, guard, guardCalls } = setup();
    const err = await refusal(module.execute(published(word, extra), action, guard, ctx));
    expect(err.code).toBe('fraction-mismatch');
    expect(pool.executed).toEqual([]);
    expect(guardCalls).toEqual([]);
  });

  it('an action for a venue other than the one the call names', async () => {
    const { pool, other, module, guard } = setup();
    const err = await refusal(module.execute(published('STAY'), { kind: 'collect', venueId: OTHER }, guard, ctx));
    expect(err.code).toBe('wrong-venue');
    expect(pool.executed).toEqual([]);
    expect(other.executed).toEqual([]); // a registered venue, but not the one the call was about
  });

  it.each([
    ['no reference at all', null],
    ['an empty topic id', { topicId: '' }],
    ['a topic id that is not one', { topicId: 'topic-1' }],
    ['sequence number zero', { sequenceNumber: 0 }],
    ['a sequence number that is not whole', { sequenceNumber: 1.5 }],
    ['no consensus time', { consensusAt: '' }],
    ['a consensus time that is not a time', { consensusAt: 'soon' }],
  ] as [string, Partial<PublishedCall['ref']> | null][])('a call with %s on the log', async (_what, ref) => {
    const { pool, module, guard, guardCalls } = setup();
    const err = await refusal(module.execute(published('STAY', {}, ref), collect, guard, ctx));
    expect(err.code).toBe('no-log-reference');
    expect(pool.executed).toEqual([]);
    expect(guardCalls).toEqual([]);
  });

  it('a guard that says no, with its reason', async () => {
    const { pool, module } = setup();
    const err = await refusal(module.execute(published('RE-ENTER'), enter, () => ({ ok: false, why: 'above the per-venue limit' }), ctx));
    expect(err.code).toBe('guard');
    expect(err.message).toContain('above the per-venue limit');
    expect(pool.executed).toEqual([]);
  });

  it.each([
    ['nothing', undefined],
    ['a verdict without ok', {}],
    ['a truthy value that is not true', { ok: 'yes' }],
  ])('a guard that returns %s', async (_what, verdict) => {
    const { pool, module } = setup();
    const err = await refusal(module.execute(published('STAY'), collect, (() => verdict) as unknown as ActionGuard, ctx));
    expect(err.code).toBe('guard');
    expect(pool.executed).toEqual([]);
  });

  it('a guard that throws: the error goes up and nothing is sent', async () => {
    const { pool, module } = setup();
    const broken: ActionGuard = () => {
      throw new Error('leash file unreadable');
    };
    await expect(module.execute(published('STAY'), collect, broken, ctx)).rejects.toThrow('leash file unreadable');
    expect(pool.executed).toEqual([]);
  });

  it('a venue no adapter is registered for', async () => {
    const { pool, module, guard } = setup();
    const unknown = 'hedera:saucerswap-v2:USDC-USDT0-100';
    const err = await refusal(module.execute(published('STAY', { venueId: unknown }), { kind: 'collect', venueId: unknown }, guard, ctx));
    expect(err.code).toBe('unknown-venue');
    expect(pool.executed).toEqual([]);
  });

  it('a second enter, exit or collect under a call that already had one', async () => {
    for (const [word, extra, action] of [
      ['STAY', {}, collect],
      ['PARTIAL', { fractionBps: 2_500 }, exit(2_500)],
      ['LEAVE', {}, exit(10_000)],
      ['RE-ENTER', {}, enter],
    ] as [Word, Partial<Call>, Action][]) {
      const { pool, module, guard } = setup();
      await module.execute(published(word, extra), action, guard, ctx);
      const err = await refusal(module.execute(published(word, extra), action, guard, ctx));
      expect(err.code).toBe('already-done');
      expect(pool.executed).toHaveLength(1);
    }
  });
});

describe('one call, one move', () => {
  it('lets the next call act again', async () => {
    const { pool, module, guard } = setup();
    await module.execute(published('STAY'), collect, guard, ctx);
    await module.execute(published('STAY', { seq: 13 }), collect, guard, ctx);
    expect(pool.executed.map((e) => e.callSeq)).toEqual([12, 13]);
  });

  it('lets a move the venue refused be tried again, whatever the word', async () => {
    for (const [word, extra, action] of [
      ['STAY', {}, collect],
      ['PARTIAL', { fractionBps: 2_500 }, exit(2_500)],
      ['LEAVE', {}, exit(10_000)],
      ['RE-ENTER', {}, enter],
    ] as [Word, Partial<Call>, Action][]) {
      const { pool, module, guard } = setup();
      pool.failNext = new VenueRefused('simulation-failed', 'would fail: Price slippage check');
      await expect(module.execute(published(word, extra), action, guard, ctx)).rejects.toBeInstanceOf(VenueRefused);
      await module.execute(published(word, extra), action, guard, ctx);
      expect(pool.executed).toHaveLength(1);
    }
  });

  it('does not repeat an enter or a partial exit whose outcome is unknown', async () => {
    for (const [word, extra, action] of [
      ['PARTIAL', { fractionBps: 2_500 }, exit(2_500)],
      ['RE-ENTER', {}, enter],
    ] as [Word, Partial<Call>, Action][]) {
      const { pool, module, guard } = setup();
      // The transaction went through; reading its record afterwards failed.
      pool.failAfterNext = new Error('fetch failed');
      await expect(module.execute(published(word, extra), action, guard, ctx)).rejects.toThrow('fetch failed');
      const err = await refusal(module.execute(published(word, extra), action, guard, ctx));
      expect(err.code).toBe('already-done');
      expect(err.message).toContain('not known');
      expect(pool.executed).toHaveLength(1); // a second slice or a second buy never went out
      // A new call is the way forward.
      await module.execute(published(word, { ...extra, seq: 13 }), action, guard, ctx);
      expect(pool.executed).toHaveLength(2);
    }
  });

  it('treats an error it cannot place as an unknown outcome, even when nothing was sent', async () => {
    const { pool, module, guard } = setup();
    pool.failNext = new Error('socket hang up');
    await expect(module.execute(published('RE-ENTER'), enter, guard, ctx)).rejects.toThrow('socket hang up');
    const err = await refusal(module.execute(published('RE-ENTER'), enter, guard, ctx));
    expect(err.code).toBe('already-done');
    expect(pool.executed).toEqual([]);
  });

  it('keeps a full exit and a collect open to another try after an unknown outcome', async () => {
    for (const [word, action] of [
      ['LEAVE', exit(10_000)],
      ['STAY', collect],
    ] as [Word, Action][]) {
      const { pool, module, guard } = setup();
      pool.failAfterNext = new Error('fetch failed');
      await expect(module.execute(published(word), action, guard, ctx)).rejects.toThrow('fetch failed');
      await module.execute(published(word), action, guard, ctx); // getting out is never blocked by a lost reply
      expect(pool.executed).toHaveLength(2);
    }
  });

  it('can be told which other errors prove that nothing moved', async () => {
    const pool = new FakeAdapter(POOL);
    class Reverted extends Error {}
    const module = new ActionModule([pool], { movedNothing: (err) => err instanceof VenueRefused || err instanceof Reverted });
    pool.failNext = new Reverted('reverted on chain');
    await expect(module.execute(published('RE-ENTER'), enter, yes, ctx)).rejects.toBeInstanceOf(Reverted);
    await module.execute(published('RE-ENTER'), enter, yes, ctx);
    expect(pool.executed).toHaveLength(1);
  });

  it('lets the loss stop exit once and then sell in several slices under the same call', async () => {
    const { pool, module, guard } = setup();
    const call = published('LEAVE', lossStop);
    await module.execute(call, exit(10_000), guard, ctx);
    for (let slice = 0; slice < 4; slice++) await module.execute(call, swap, guard, ctx);
    expect(pool.executed.map((e) => e.action.kind)).toEqual(['exit', 'swap', 'swap', 'swap', 'swap']);
    const err = await refusal(module.execute(call, exit(10_000), guard, ctx));
    expect(err.code).toBe('already-done');
  });

  it('asks the guard about every slice', async () => {
    const { pool, module } = setup();
    const call = published('LEAVE', lossStop);
    let allowed = 2;
    const counting: ActionGuard = () => (allowed-- > 0 ? { ok: true } : { ok: false, why: 'stop sale finished' });
    await module.execute(call, swap, counting, ctx);
    await module.execute(call, swap, counting, ctx);
    const err = await refusal(module.execute(call, swap, counting, ctx));
    expect(err.code).toBe('guard');
    expect(pool.executed).toHaveLength(2);
  });

  it('can share a durable record of what was done between two instances', async () => {
    const done = new Set<string>();
    const first = new FakeAdapter(POOL);
    await new ActionModule([first], { done }).execute(published('RE-ENTER'), enter, yes, ctx);
    const second = new FakeAdapter(POOL);
    const err = await refusal(new ActionModule([second], { done }).execute(published('RE-ENTER'), enter, yes, ctx));
    expect(err.code).toBe('already-done');
    expect(second.executed).toEqual([]);
  });

  it('will not be built with two adapters for one venue', () => {
    expect(() => new ActionModule([new FakeAdapter(POOL), new FakeAdapter(POOL)])).toThrow(/two adapters/);
  });
});
