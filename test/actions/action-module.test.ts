import { describe, expect, it } from 'vitest';
import { ActionModule, ActionRefused, planEnter, usdcAmount } from '../../src/actions/index.js';
import { doneLedgerKey } from '../../src/actions/action-module.js';
import { HBAR, SaucerV2Adapter, readWallet, type PoolActionReceipt } from '../../src/venues/index.js';
import { VenueRefused } from '../../src/venues/ports.js';
import { standardWorld } from '../venues/fakes.js';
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
const USDC = '0.0.5449'; // testnet ids, as in src/config.ts
const WHBAR = '0.0.15058';
const SAUCE = '0.0.1183558';

/** An adapter that only records what it was asked to do. */
class FakeAdapter implements VenueAdapter {
  readonly ref: VenueRef;
  readonly executed: { action: Action; callSeq: number }[] = [];
  /** Throw this on the next execute, before anything is recorded: the venue turned the action away. */
  failNext: Error | undefined;
  /** Throw this on the next execute after recording it: the money moved, then something went wrong. */
  failAfterNext: Error | undefined;
  /** When set, every execute waits for it first: a send that is still in flight. */
  hold: Promise<void> | undefined;
  /** Called as execute starts, before anything is recorded. */
  onExecute: (() => void) | undefined;
  constructor(id: string, kind: VenueRef['kind'] = id === OTHER ? 'token-holding' : 'saucerswap-v2-pool', tokens: string[] = id === OTHER ? [SAUCE] : [USDC, WHBAR]) {
    this.ref = { id, chain: 'hedera', network: 'testnet', kind, name: id, tokens, exposure: 'moving' };
  }
  async readVenue(): Promise<VenueState> {
    throw new Error('not used');
  }
  async readPosition(): Promise<PositionState> {
    throw new Error('not used');
  }
  async execute(action: Action, callSeq: number): Promise<ActionReceipt> {
    this.onExecute?.();
    if (this.hold) await this.hold;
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

  it('a LEAVE call that also names a share of the position', async () => {
    const { pool, module, guard } = setup();
    const err = await refusal(module.execute(published('LEAVE', { fractionBps: 5_000 }), exit(10_000), guard, ctx));
    expect(err.code).toBe('fraction-mismatch');
    expect(pool.executed).toEqual([]);
    // Saying "everything" in so many words is not a contradiction.
    await module.execute(published('LEAVE', { fractionBps: 10_000 }), exit(10_000), guard, ctx);
    expect(pool.executed).toHaveLength(1);
  });

  it.each([
    ['buys with USDC', { kind: 'swap', venueId: POOL, give: { token: '0.0.5449', amount: 100_000_000n }, min: { token: 'HBAR', amount: 1n } }],
    ['pays out a token that is not USDC', { kind: 'swap', venueId: POOL, give: { token: 'HBAR', amount: 10_000_000n }, min: { token: '0.0.1183558', amount: 1n } }],
  ] as [string, Action][])('a loss-stop swap that %s', async (_what, action) => {
    const { pool, module, guard } = setup();
    const err = await refusal(module.execute(published('LEAVE', lossStop), action, guard, ctx));
    expect(err.code).toBe('word-does-not-allow');
    expect(pool.executed).toEqual([]);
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

  it('sends the action that was checked, whatever the caller does to its own copy afterwards', async () => {
    const { pool, module, guard, guardCalls } = setup();
    let release = (): void => {};
    pool.hold = new Promise((resolve) => (release = resolve));
    const action = exit(2_500) as Extract<Action, { kind: 'exit' }>;
    const call = published('PARTIAL', { fractionBps: 2_500 });
    const running = module.execute(call, action, guard, ctx);
    action.fractionBps = 10_000; // changed while the send is in flight
    call.call.venueId = OTHER;
    release();
    const receipt = await running;
    expect(pool.executed).toEqual([{ action: exit(2_500), callSeq: 12 }]);
    expect(guardCalls).toEqual([exit(2_500)]);
    expect(receipt.venueId).toBe(POOL);
  });

  it('runs overlapping actions one after the other, so a call cannot be used twice', async () => {
    const { pool, module, guard } = setup();
    let release = (): void => {};
    pool.hold = new Promise((resolve) => (release = resolve));
    let inFlight = 0;
    let mostInFlight = 0;
    pool.onExecute = () => {
      mostInFlight = Math.max(mostInFlight, ++inFlight);
    };
    const settle = (run: Promise<unknown>): Promise<unknown> =>
      run.then(
        (value) => (inFlight--, value),
        (err: unknown) => err,
      );
    const call = published('RE-ENTER');
    const first = settle(module.execute(call, enter, guard, ctx));
    const second = settle(module.execute(call, enter, guard, ctx));
    const next = settle(module.execute(published('STAY', { seq: 13 }), collect, guard, ctx));
    release();
    expect(await first).toMatchObject({ action: 'enter' });
    expect(await second).toMatchObject({ code: 'already-done' });
    expect(await next).toMatchObject({ action: 'collect' }); // a refused action does not hold up the one behind it
    expect(mostInFlight).toBe(1);
    expect(pool.executed.map((e) => e.action.kind)).toEqual(['enter', 'collect']);
  });

  it('writes an enter or a partial exit down before it is sent, so a crash mid-send cannot open the call again', async () => {
    for (const [word, extra, action] of [
      ['PARTIAL', { fractionBps: 2_500 }, exit(2_500)],
      ['RE-ENTER', {}, enter],
    ] as [Word, Partial<Call>, Action][]) {
      const done = new Set<string>();
      const pool = new FakeAdapter(POOL);
      let writtenBeforeSend = false;
      pool.onExecute = () => {
        writtenBeforeSend = done.has(`testnet:0.0.7001:12:${action.kind}`);
      };
      await new ActionModule([pool], { done }).execute(published(word, extra), action, yes, ctx);
      expect(writtenBeforeSend).toBe(true);
    }
  });

  it('spends the call on a refusal when the record cannot forget', async () => {
    const keys = new Set<string>();
    const done = { has: (key: string) => keys.has(key), add: (key: string) => void keys.add(key) };
    const pool = new FakeAdapter(POOL);
    const module = new ActionModule([pool], { done });
    pool.failNext = new VenueRefused('simulation-failed', 'would fail: Price slippage check');
    await expect(module.execute(published('RE-ENTER'), enter, yes, ctx)).rejects.toBeInstanceOf(VenueRefused);
    const err = await refusal(module.execute(published('RE-ENTER'), enter, yes, ctx));
    expect(err.code).toBe('already-done');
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

describe('RE-ENTER and the swap that prepares the entry', () => {
  const buyHbar: Action = { kind: 'swap', venueId: POOL, give: { token: USDC, amount: 500_000n }, min: { token: 'HBAR', amount: 20_000_000n } };
  const sellHbar: Action = { kind: 'swap', venueId: POOL, give: { token: 'HBAR', amount: 20_000_000n }, min: { token: USDC, amount: 400_000n } };

  it.each([
    ['USDC for the pool\'s HBAR side', buyHbar],
    ['HBAR for the pool\'s USDC side', sellHbar],
    ['the wrapped-HBAR token named by its id', { kind: 'swap', venueId: POOL, give: { token: USDC, amount: 500_000n }, min: { token: WHBAR, amount: 20_000_000n } }],
  ] as [string, Action][])('runs a swap of %s through the call\'s own pool, once the guard accepts it', async (_what, action) => {
    const { pool, other, module, guard, guardCalls } = setup();
    const receipt = await module.execute(published('RE-ENTER'), action, guard, ctx);
    expect(pool.executed).toEqual([{ action, callSeq: 12 }]);
    expect(other.executed).toEqual([]);
    expect(guardCalls).toEqual([action]);
    expect(receipt).toMatchObject({ action: 'swap', venueId: POOL });
  });

  it('runs the swap and then the enter under one call', async () => {
    const { pool, module, guard } = setup();
    const call = published('RE-ENTER');
    await module.execute(call, buyHbar, guard, ctx);
    await module.execute(call, enter, guard, ctx);
    expect(pool.executed.map((e) => e.action.kind)).toEqual(['swap', 'enter']);
  });

  const holdingCall = { venueId: OTHER };
  const refused: [string, Partial<Call>, Action][] = [
    ['a swap in a token holding, whose enter does the buying', holdingCall, { kind: 'swap', venueId: OTHER, give: { token: 'HBAR', amount: 30_000_000n }, min: { token: SAUCE, amount: 1n } }],
    ['a swap that buys a token outside the pool', {}, { kind: 'swap', venueId: POOL, give: { token: USDC, amount: 500_000n }, min: { token: SAUCE, amount: 1n } }],
    ['a swap that sells a token outside the pool', {}, { kind: 'swap', venueId: POOL, give: { token: SAUCE, amount: 500_000n }, min: { token: USDC, amount: 1n } }],
    ['a swap of HBAR for its own wrapped token', {}, { kind: 'swap', venueId: POOL, give: { token: 'HBAR', amount: 1_000_000n }, min: { token: WHBAR, amount: 1n } }],
    ['a swap of a token for itself', {}, { kind: 'swap', venueId: POOL, give: { token: USDC, amount: 1_000_000n }, min: { token: USDC, amount: 1n } }],
  ];
  it.each(refused)('refuses %s, before the leash is asked', async (_what, extra, action) => {
    const { pool, other, module, guard, guardCalls } = setup();
    const err = await refusal(module.execute(published('RE-ENTER', extra), action, guard, ctx));
    expect(err.code).toBe('word-does-not-allow');
    expect(pool.executed).toEqual([]);
    expect(other.executed).toEqual([]);
    expect(guardCalls).toEqual([]);
  });

  it.each(['lending', 'other'] as VenueRef['kind'][])('refuses a swap in a %s venue', async (kind) => {
    const venue = new FakeAdapter(POOL, kind);
    const err = await refusal(new ActionModule([venue]).execute(published('RE-ENTER'), buyHbar, yes, ctx));
    expect(err.code).toBe('word-does-not-allow');
    expect(venue.executed).toEqual([]);
  });

  it('refuses a swap for another venue than the call names, and one for a venue with no adapter', async () => {
    const { pool, other, module, guard } = setup();
    expect((await refusal(module.execute(published('RE-ENTER', holdingCall), buyHbar, guard, ctx))).code).toBe('wrong-venue');
    const unknown = 'hedera:saucerswap-v2:USDC-USDT0-500';
    const err = await refusal(module.execute(published('RE-ENTER', { venueId: unknown }), { ...buyHbar, venueId: unknown }, guard, ctx));
    expect(err.code).toBe('unknown-venue');
    expect(pool.executed).toEqual([]);
    expect(other.executed).toEqual([]);
  });

  it('refuses the swap when the guard does', async () => {
    const { pool, module } = setup();
    const err = await refusal(module.execute(published('RE-ENTER'), buyHbar, () => ({ ok: false, why: 'the leash is exit-only' }), ctx));
    expect(err.code).toBe('guard');
    expect(err.message).toContain('exit-only');
    expect(pool.executed).toEqual([]);
  });

  it('does not ask a RE-ENTER swap to pay out USDC, and still asks it of the loss stop', async () => {
    const { pool, module, guard } = setup();
    await module.execute(published('RE-ENTER'), buyHbar, guard, ctx); // pays out HBAR
    expect(pool.executed).toHaveLength(1);
    const err = await refusal(module.execute(published('LEAVE', { ...lossStop, seq: 13 }), buyHbar, guard, ctx));
    expect(err.code).toBe('word-does-not-allow');
    expect(pool.executed).toHaveLength(1);
  });

  it('allows one swap per call, and none once the call has had its enter', async () => {
    const { pool, module, guard } = setup();
    const call = published('RE-ENTER');
    await module.execute(call, buyHbar, guard, ctx);
    expect((await refusal(module.execute(call, buyHbar, guard, ctx))).code).toBe('already-done');
    expect((await refusal(module.execute(call, sellHbar, guard, ctx))).code).toBe('already-done');
    expect(pool.executed).toHaveLength(1);

    const next = published('RE-ENTER', { seq: 13 });
    await module.execute(next, enter, guard, ctx);
    const err = await refusal(module.execute(next, buyHbar, guard, ctx));
    expect(err.code).toBe('already-done');
    expect(err.message).toContain('already had its enter');
    expect(pool.executed.map((e) => e.action.kind)).toEqual(['swap', 'enter']);
  });

  it('writes the swap down before it is sent, keeps it spent after an unknown outcome and frees it after a refusal', async () => {
    const done = new Set<string>();
    const pool = new FakeAdapter(POOL);
    const module = new ActionModule([pool], { done });
    const call = published('RE-ENTER');
    let writtenBeforeSend = false;
    pool.onExecute = () => {
      writtenBeforeSend = done.has('testnet:0.0.7001:12:swap');
    };
    // The venue turned it away before sending: the call keeps its swap.
    pool.failNext = new VenueRefused('simulation-failed', 'would fail: Too little received');
    await expect(module.execute(call, buyHbar, yes, ctx)).rejects.toBeInstanceOf(VenueRefused);
    expect(writtenBeforeSend).toBe(true);
    expect(done.size).toBe(0);
    // It went out and the reply was lost: the call's swap is spent, its enter is not.
    pool.failAfterNext = new Error('fetch failed');
    await expect(module.execute(call, buyHbar, yes, ctx)).rejects.toThrow('fetch failed');
    expect((await refusal(module.execute(call, buyHbar, yes, ctx))).code).toBe('already-done');
    await module.execute(call, enter, yes, ctx);
    expect(pool.executed.map((e) => e.action.kind)).toEqual(['swap', 'enter']);
  });
});

describe('what a call has done is kept by network, topic and call number', () => {
  it('does not mix up the same call number on two topics', async () => {
    const done = new Set<string>();
    const pool = new FakeAdapter(POOL);
    const module = new ActionModule([pool], { done });
    await module.execute(published('RE-ENTER'), enter, yes, ctx);
    await module.execute(published('RE-ENTER', {}, { topicId: '0.0.7002' }), enter, yes, ctx);
    expect([...done].sort()).toEqual(['testnet:0.0.7001:12:enter', 'testnet:0.0.7002:12:enter']);
    expect((await refusal(module.execute(published('RE-ENTER'), enter, yes, ctx))).code).toBe('already-done');
  });

  it('keeps a partial exit under the key doneLedgerKey builds, keeps it after an unknown outcome and takes it back after a refusal', async () => {
    const done = new Set<string>();
    const pool = new FakeAdapter(POOL);
    const module = new ActionModule([pool], { done });
    const partial = (seq: number, topicId = '0.0.7001'): PublishedCall => published('PARTIAL', { seq, fractionBps: 2_500 }, { topicId });
    let writtenBeforeSend: string[] = [];
    pool.onExecute = () => {
      writtenBeforeSend = [...done];
    };
    await module.execute(partial(12, '0.0.7003'), exit(2_500), yes, ctx);
    expect(writtenBeforeSend).toEqual([doneLedgerKey('testnet', '0.0.7003', 12, 'exit')]);
    expect([...done]).toEqual([doneLedgerKey('testnet', '0.0.7003', 12, 'exit')]);

    pool.failAfterNext = new Error('fetch failed');
    await expect(module.execute(partial(13), exit(2_500), yes, ctx)).rejects.toThrow('fetch failed');
    expect(done.has(doneLedgerKey('testnet', '0.0.7001', 13, 'exit'))).toBe(true);

    pool.failNext = new VenueRefused('read-failed', 'the position could not be read, so nothing was sent');
    await expect(module.execute(partial(14), exit(2_500), yes, ctx)).rejects.toBeInstanceOf(VenueRefused);
    expect(done.has(doneLedgerKey('testnet', '0.0.7001', 14, 'exit'))).toBe(false);

    // An exit ahead of a slow log is keyed under the topic it was sent to, as the same call is once it lands.
    await module.executeLateExit(partial(15).call, { topicId: '0.0.7001' }, exit(2_500), yes, ctx);
    expect(done.has(doneLedgerKey('testnet', '0.0.7001', 15, 'exit'))).toBe(true);
    expect(doneLedgerKey('mainnet', '0.0.9', 3, 'enter')).toBe('mainnet:0.0.9:3:enter');
  });

  it('hands back the receipt of a full exit even when writing it down fails afterwards', async () => {
    const keys = new Set<string>();
    let broken = false;
    const done = {
      has: (key: string) => keys.has(key),
      add: (key: string) => {
        if (broken) throw new Error('disk full');
        keys.add(key);
      },
    };
    const pool = new FakeAdapter(POOL);
    const module = new ActionModule([pool], { done });
    broken = true;
    const receipt = await module.execute(published('LEAVE'), exit(10_000), yes, ctx);
    expect(receipt).toMatchObject({ action: 'exit' });
    // An enter is different: it is written down first, so a ledger that cannot write stops it before the send.
    await expect(module.execute(published('RE-ENTER', { seq: 13 }), enter, yes, ctx)).rejects.toThrow('disk full');
    expect(pool.executed.map((e) => e.action.kind)).toEqual(['exit']);
  });
});

// ---------- with a position already open: the real SaucerSwap adapter over the stand-in chain ----------

const RESERVE = 5n * 100_000_000n;
const HBAR_OFFERED = 5n * 100_000_000n; // more than any enter here takes: the USDC side decides its size

/** A venue that already holds the agent's position: one enter of $2, sent straight to the adapter. */
async function venueWithPosition() {
  const s = standardWorld();
  const pool = await SaucerV2Adapter.open({ chain: s.world, poolId: s.poolId, sender: s.world.sender(s.agent), pause: async () => {}, now: () => s.world.nowSeconds * 1000 });
  /** An enter of `dollars` of USDC and the HBAR that matches it, planned on a fresh read: with `adding`, into the open position. */
  const planned = async (dollars: number, adding = true): Promise<Extract<Action, { kind: 'enter' }>> => {
    const base = {
      venue: pool.ref,
      state: await pool.readVenue(),
      wallet: await readWallet(s.world, s.agent.id, [s.usdc]),
      give: [usdcAmount('testnet', dollars), { token: HBAR, amount: HBAR_OFFERED }],
      feeReserveTinybar: RESERVE,
    };
    if (!adding) return planEnter(base).enter;
    const [open] = (await pool.readPositions(s.agent.id)).filter((p) => p.open);
    const { tokenSerial, tickLower, tickUpper, liquidity } = open!.range;
    return planEnter({ ...base, range: { tickLower, tickUpper }, into: { tokenSerial, liquidity } }).enter;
  };
  await pool.execute(await planned(2, false), 1);
  const liquidity = (): bigint[] => s.world.positionsOf(s.agent.evm).map((p) => p.liquidity);
  const call = (word: Word, extra: Partial<Call> = {}): PublishedCall => published(word, { venueId: pool.ref.id, seq: 21, ...extra });
  const swap = await pool.planSwap({ token: s.usdc, amount: 500_000n });
  return { ...s, pool, planned, liquidity, call, swap, nfts: s.world.positionCount() };
}

describe('one move per call when the venue already holds a position', () => {
  it('adds to the open position once under a RE-ENTER call: one swap, one addition, and no second of either however freshly planned', async () => {
    const v = await venueWithPosition();
    const module = new ActionModule([v.pool]);
    const [before] = v.liquidity();
    await module.execute(v.call('RE-ENTER'), v.swap, yes, ctx);
    const addition = await v.planned(1);
    const receipt = (await module.execute(v.call('RE-ENTER'), addition, yes, ctx)) as PoolActionReceipt;
    expect(receipt.position?.tokenSerial).toBe(addition.into!.tokenSerial);
    const raised = v.liquidity();
    expect(raised).toHaveLength(1);
    expect(raised[0]! > before!).toBe(true);

    // A second addition planned on the read after the first, so the venue would take it, a second swap, and an
    // enter that would open a new position: the call has had its enter, whichever kind it was.
    const again = await v.planned(1);
    expect(again.into!.liquidity).toBe(raised[0]);
    const sent = v.world.sent.length;
    for (const action of [again, addition, v.swap, await v.planned(1, false)]) {
      expect((await refusal(module.execute(v.call('RE-ENTER'), action, yes, ctx))).code).toBe('already-done');
    }
    expect(v.world.sent).toHaveLength(sent);
    expect(v.liquidity()).toEqual(raised);
    expect(v.world.positionCount()).toBe(v.nfts);

    // The next call adds again, into the same NFT.
    const next = (await module.execute(v.call('RE-ENTER', { seq: 22 }), again, yes, ctx)) as PoolActionReceipt;
    expect(next.position?.tokenSerial).toBe(addition.into!.tokenSerial);
    expect(v.liquidity()).toHaveLength(1);
    expect(v.liquidity()[0]! > raised[0]!).toBe(true);
    expect(v.world.positionCount()).toBe(v.nfts);
  });

  it('refuses an addition under STAY, PARTIAL and LEAVE before the venue is touched', async () => {
    const v = await venueWithPosition();
    const module = new ActionModule([v.pool]);
    const addition = await v.planned(1);
    const sent = v.world.sent.length;
    for (const [word, extra] of [
      ['STAY', {}],
      ['PARTIAL', { fractionBps: 2_500 }],
      ['LEAVE', {}],
      ['LEAVE', lossStop],
    ] as [Word, Partial<Call>][]) {
      expect((await refusal(module.execute(v.call(word, extra), addition, yes, ctx))).code).toBe('word-does-not-allow');
    }
    expect(v.world.sent).toHaveLength(sent);
    expect(v.liquidity()).toEqual([addition.into!.liquidity]);
  });

  it('does not repeat an addition that went through with its reply lost; a new call is the way forward', async () => {
    const v = await venueWithPosition();
    let loseReply = true;
    // The addition goes through on the chain; the reply never reaches the module.
    const venue: VenueAdapter = {
      ref: v.pool.ref,
      readVenue: () => v.pool.readVenue(),
      readPosition: (owner) => v.pool.readPosition(owner),
      execute: async (action, callSeq) => {
        const receipt = await v.pool.execute(action, callSeq);
        if (!loseReply) return receipt;
        loseReply = false;
        throw new Error('fetch failed');
      },
    };
    const module = new ActionModule([venue]);
    const addition = await v.planned(1);
    await expect(module.execute(v.call('RE-ENTER'), addition, yes, ctx)).rejects.toThrow('fetch failed');
    const raised = v.liquidity();
    expect(raised[0]! > addition.into!.liquidity).toBe(true);

    const again = await v.planned(1);
    const sent = v.world.sent.length;
    const err = await refusal(module.execute(v.call('RE-ENTER'), again, yes, ctx));
    expect(err.code).toBe('already-done');
    expect(err.message).toContain('not known');
    expect((await refusal(module.execute(v.call('RE-ENTER'), v.swap, yes, ctx))).code).toBe('already-done');
    expect(v.world.sent).toHaveLength(sent);
    expect(v.liquidity()).toEqual(raised); // raised once

    await module.execute(v.call('RE-ENTER', { seq: 22 }), again, yes, ctx);
    expect(v.liquidity()[0]! > raised[0]!).toBe(true);
    expect(v.world.positionCount()).toBe(v.nfts);
  });

  it('keeps the call when the venue refuses an addition on its fresh read, before anything is sent', async () => {
    const v = await venueWithPosition();
    const module = new ActionModule([v.pool]);
    const addition = await v.planned(1);
    // Planned for a position that holds less than the one open now, as after an exit of a share since the plan.
    const stale = { ...addition, into: { ...addition.into!, liquidity: addition.into!.liquidity - 1n } };
    const sent = v.world.sent.length;
    const err = await module.execute(v.call('RE-ENTER'), stale, yes, ctx).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(VenueRefused);
    expect((err as VenueRefused).code).toBe('position-changed');
    expect(v.world.sent).toHaveLength(sent);
    expect(v.world.openAllowances()).toEqual([]);
    // Nothing moved, so the call's one enter is still to come.
    await module.execute(v.call('RE-ENTER'), addition, yes, ctx);
    expect(v.liquidity()[0]! > addition.into!.liquidity).toBe(true);
    expect((await refusal(module.execute(v.call('RE-ENTER'), await v.planned(1), yes, ctx))).code).toBe('already-done');
  });
});
