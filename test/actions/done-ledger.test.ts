import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ActionModule, ActionRefused, FileDoneLedger, planEnter, usdcAmount } from '../../src/actions/index.js';
import { HBAR, SaucerV2Adapter, readWallet } from '../../src/venues/index.js';
import { VenueRefused, type ChainReader } from '../../src/venues/ports.js';
import type { Action, ActionGuard, ActionReceipt, Call, GuardContext, PositionState, PublishedCall, VenueAdapter, VenueRef, VenueState, Word } from '../../src/types.js';
import { standardWorld } from '../venues/fakes.js';

const POOL = 'hedera:saucerswap-v2:USDC-HBAR-3000';
const USDC = '0.0.5449';
const folders: string[] = [];
function freshPath(): string {
  const folder = mkdtempSync(join(tmpdir(), 'done-ledger-'));
  folders.push(folder);
  return join(folder, 'state', 'done.jsonl'); // the folder in between does not exist yet
}
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
const lines = (path: string): { op: string; key: string }[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { op: string; key: string });

describe('the done-ledger file', () => {
  it('creates its file, remembers what was added and forgets what was deleted', () => {
    const path = freshPath();
    const ledger = FileDoneLedger.open(path, { now: () => new Date('2027-01-15T08:00:00.000Z') });
    expect(ledger.has('testnet:0.0.7001:12:enter')).toBe(false);
    ledger.add('testnet:0.0.7001:12:enter');
    ledger.add('testnet:0.0.7001:12:enter'); // a second add writes nothing
    ledger.add('testnet:0.0.7001:13:exit');
    expect(ledger.delete('testnet:0.0.7001:13:exit')).toBe(true);
    expect(ledger.delete('testnet:0.0.7001:99:exit')).toBe(false);
    expect(ledger.has('testnet:0.0.7001:12:enter')).toBe(true);
    expect(ledger.has('testnet:0.0.7001:13:exit')).toBe(false);
    expect(ledger.size).toBe(1);
    expect(readFileSync(path, 'utf8')).toBe(
      '{"v":1,"op":"add","key":"testnet:0.0.7001:12:enter","at":"2027-01-15T08:00:00.000Z"}\n' +
        '{"v":1,"op":"add","key":"testnet:0.0.7001:13:exit","at":"2027-01-15T08:00:00.000Z"}\n' +
        '{"v":1,"op":"delete","key":"testnet:0.0.7001:13:exit","at":"2027-01-15T08:00:00.000Z"}\n',
    );
    ledger.close();
  });

  it('reads the same answers back after being closed and opened again, and from a second reader with no close at all', () => {
    const path = freshPath();
    const first = FileDoneLedger.open(path);
    first.add('a');
    first.add('b');
    first.delete('a');
    // No close: the process is simply gone. Every line was flushed as it was written.
    const second = FileDoneLedger.open(path);
    expect([second.has('a'), second.has('b'), second.size]).toEqual([false, true, 1]);
    second.add('c');
    second.close();
    const third = FileDoneLedger.open(path);
    expect([third.has('a'), third.has('b'), third.has('c')]).toEqual([false, true, true]);
    third.close();
    first.close();
  });

  it('drops a last line that was cut off mid-write, and writes the next one on a line of its own', () => {
    const path = freshPath();
    const first = FileDoneLedger.open(path);
    first.add('whole');
    first.close();
    appendFileSync(path, '{"v":1,"op":"add","key":"tor'); // the process died inside this write, before any send
    const second = FileDoneLedger.open(path);
    expect(second.has('whole')).toBe(true);
    expect(second.size).toBe(1);
    second.add('next');
    second.close();
    expect(lines(path).map((line) => line.key)).toEqual(['whole', 'next']);
  });

  it('keeps a complete last line that only lacks its line end', () => {
    const path = freshPath();
    FileDoneLedger.open(path).close();
    writeFileSync(path, '{"v":1,"op":"add","key":"kept","at":"2027-01-15T08:00:00.000Z"}');
    const ledger = FileDoneLedger.open(path);
    expect(ledger.has('kept')).toBe(true);
    ledger.add('next');
    ledger.close();
    expect(lines(path).map((line) => line.key)).toEqual(['kept', 'next']);
  });

  it.each([
    ['is not JSON', 'garbage'],
    ['has an operation it does not know', '{"v":1,"op":"forget-everything","key":"a"}'],
    ['has no key', '{"v":1,"op":"add"}'],
    ['is from a format it does not know', '{"v":2,"op":"add","key":"a"}'],
  ])('refuses to open a file with a line in the middle that %s', (_what, bad) => {
    const path = freshPath();
    FileDoneLedger.open(path).close();
    writeFileSync(path, `{"v":1,"op":"add","key":"a","at":"x"}\n${bad}\n{"v":1,"op":"add","key":"b","at":"x"}\n`);
    expect(() => FileDoneLedger.open(path)).toThrow(/line 2 cannot be read/);
  });

  it('throws on a write after it was closed, so a send that depends on it does not go out', () => {
    const ledger = FileDoneLedger.open(freshPath());
    ledger.close();
    expect(() => ledger.add('a')).toThrow(/closed/);
  });
});

// ---------- with the action module, across a restart ----------

class FakeAdapter implements VenueAdapter {
  readonly ref: VenueRef = { id: POOL, chain: 'hedera', network: 'testnet', kind: 'saucerswap-v2-pool', name: POOL, tokens: [USDC, '0.0.15058'], exposure: 'moving' };
  readonly executed: Action[] = [];
  failNext: Error | undefined; // thrown before anything is recorded: nothing was sent
  failAfterNext: Error | undefined; // thrown after recording: it was sent, the reply was lost
  hold: Promise<void> | undefined; // a send still in flight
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
    this.executed.push(action);
    if (this.hold) await this.hold;
    if (this.failAfterNext) {
      const err = this.failAfterNext;
      this.failAfterNext = undefined;
      throw err;
    }
    return { callSeq, action: action.kind, venueId: action.venueId, txId: '0.0.5001@1800000000.000000001', consensusAt: '2027-01-15T08:00:00.000Z', url: 'https://hashscan.io/testnet/transaction/x', received: [], spent: [], networkFee: { token: 'HBAR', amount: 1n } };
  }
}

const ctx = { leash: {}, profiles: [], positions: [], venues: [] } as unknown as GuardContext;
const yes: ActionGuard = () => ({ ok: true });
function published(word: Word, extra: Partial<Call> = {}): PublishedCall {
  return {
    call: { seq: 12, at: '2027-01-15T07:59:58.000Z', venueId: POOL, word, reason: 'test', kind: 'allocation', evidence: [], decidedBy: { by: 'model', model: 'test-model', promptHash: 'abc' }, policyHash: 'def', leashVersion: 1, ...extra },
    ref: { topicId: '0.0.7001', sequenceNumber: 40, consensusAt: '2027-01-15T08:00:00.000Z', url: 'https://hashscan.io/testnet/topic/0.0.7001' },
  };
}
const enter: Action = { kind: 'enter', venueId: POOL, give: [{ token: USDC, amount: 1_000_000n }], min: [{ token: USDC, amount: 990_000n }] };
const entrySwap: Action = { kind: 'swap', venueId: POOL, give: { token: USDC, amount: 500_000n }, min: { token: 'HBAR', amount: 20_000_000n } };
const partial: Action = { kind: 'exit', venueId: POOL, fractionBps: 2_500, min: [{ token: USDC, amount: 1n }, { token: 'HBAR', amount: 1n }] };
const fullExit: Action = { kind: 'exit', venueId: POOL, fractionBps: 10_000, min: [{ token: USDC, amount: 1n }, { token: 'HBAR', amount: 1n }] };

/** A process: its own adapter object, its own module, the ledger opened from the same file. */
function boot(path: string): { adapter: FakeAdapter; module: ActionModule; ledger: FileDoneLedger } {
  const adapter = new FakeAdapter();
  const ledger = FileDoneLedger.open(path);
  return { adapter, module: new ActionModule([adapter], { done: ledger }), ledger };
}
async function refusalCode(run: Promise<unknown>): Promise<string> {
  const err = await run.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ActionRefused);
  return (err as ActionRefused).code;
}

describe('one call, one move, across a restart', () => {
  it.each([
    ['an enter', published('RE-ENTER'), enter],
    ['an entry swap', published('RE-ENTER'), entrySwap],
    ['a partial exit', published('PARTIAL', { fractionBps: 2_500 }), partial],
  ] as [string, PublishedCall, Action][])('a restart in the middle of %s leaves the call spent', async (_what, call, action) => {
    const path = freshPath();
    const before = boot(path);
    // The transaction is out and the process dies before any reply: the promise below never settles.
    before.adapter.hold = new Promise(() => {});
    void before.module.execute(call, action, yes, ctx);
    await new Promise((resolve) => setImmediate(resolve));
    expect(before.adapter.executed).toEqual([action]);

    const after = boot(path); // the restart: nothing in memory survives, only the file
    expect(await refusalCode(after.module.execute(call, action, yes, ctx))).toBe('already-done');
    expect(after.adapter.executed).toEqual([]);
    // The next call moves again.
    await after.module.execute({ ...call, call: { ...call.call, seq: 13 } }, action, yes, ctx);
    expect(after.adapter.executed).toEqual([action]);
  });

  it('remembers after a restart that a move went through, and that its outcome was unknown', async () => {
    const path = freshPath();
    const first = boot(path);
    await first.module.execute(published('RE-ENTER'), enter, yes, ctx);
    first.adapter.failAfterNext = new Error('fetch failed');
    await expect(first.module.execute(published('PARTIAL', { seq: 13, fractionBps: 2_500 }), partial, yes, ctx)).rejects.toThrow('fetch failed');
    first.ledger.close();

    const second = boot(path);
    expect(await refusalCode(second.module.execute(published('RE-ENTER'), enter, yes, ctx))).toBe('already-done');
    expect(await refusalCode(second.module.execute(published('PARTIAL', { seq: 13, fractionBps: 2_500 }), partial, yes, ctx))).toBe('already-done');
    expect(second.adapter.executed).toEqual([]);
  });

  it('remembers after a restart that a refused move was taken back, so the call can still act', async () => {
    const path = freshPath();
    const first = boot(path);
    first.adapter.failNext = new VenueRefused('simulation-failed', 'would fail: Price slippage check');
    await expect(first.module.execute(published('RE-ENTER'), enter, yes, ctx)).rejects.toBeInstanceOf(VenueRefused);
    expect(lines(path).map((line) => line.op)).toEqual(['add', 'delete']);

    const second = boot(path);
    await second.module.execute(published('RE-ENTER'), enter, yes, ctx);
    expect(second.adapter.executed).toEqual([enter]);
  });

  it('refuses an entry swap after a restart once the call has had its enter', async () => {
    const path = freshPath();
    await boot(path).module.execute(published('RE-ENTER'), enter, yes, ctx);
    const second = boot(path);
    expect(await refusalCode(second.module.execute(published('RE-ENTER'), entrySwap, yes, ctx))).toBe('already-done');
  });

  it('never blocks a full exit: one whose reply was lost before the restart can be sent again after it', async () => {
    const path = freshPath();
    const first = boot(path);
    first.adapter.failAfterNext = new Error('fetch failed');
    await expect(first.module.execute(published('LEAVE'), fullExit, yes, ctx)).rejects.toThrow('fetch failed');
    const second = boot(path);
    await second.module.execute(published('LEAVE'), fullExit, yes, ctx);
    expect(second.adapter.executed).toEqual([fullExit]);
    // Once it is known to be done, it is done after a restart too.
    expect(await refusalCode(boot(path).module.execute(published('LEAVE'), fullExit, yes, ctx))).toBe('already-done');
  });
});

// ---------- an addition to an open position, across a restart, on the real adapter over the stand-in chain ----------

const RESERVE = 5n * 100_000_000n;
const HBAR_OFFERED = 5n * 100_000_000n; // more than any enter here takes: the USDC side decides its size

/** One chain that outlives every process. With `opened`, it holds the agent's position from a first enter of $2. */
async function chainWithPosition(opened = true) {
  const s = standardWorld();
  const open = (chain: ChainReader = s.world): Promise<SaucerV2Adapter> =>
    SaucerV2Adapter.open({ chain, poolId: s.poolId, sender: s.world.sender(s.agent), pause: async () => {}, now: () => s.world.nowSeconds * 1000 });
  /** An enter of `dollars` of USDC and the HBAR that matches it, planned on a fresh read: with `adding`, into the open position. */
  const planned = async (pool: SaucerV2Adapter, dollars: number, adding = true): Promise<Extract<Action, { kind: 'enter' }>> => {
    const base = {
      venue: pool.ref,
      state: await pool.readVenue(),
      wallet: await readWallet(s.world, s.agent.id, [s.usdc]),
      give: [usdcAmount('testnet', dollars), { token: HBAR, amount: HBAR_OFFERED }],
      feeReserveTinybar: RESERVE,
    };
    if (!adding) return planEnter(base).enter;
    const [held] = (await pool.readPositions(s.agent.id)).filter((p) => p.open);
    const { tokenSerial, tickLower, tickUpper, liquidity } = held!.range;
    return planEnter({ ...base, range: { tickLower, tickUpper }, into: { tokenSerial, liquidity } }).enter;
  };
  if (opened) {
    const first = await open();
    await first.execute(await planned(first, 2, false), 1);
  }
  const liquidity = (): bigint[] => s.world.positionsOf(s.agent.evm).map((p) => p.liquidity);
  return { ...s, open, planned, liquidity, nfts: s.world.positionCount() };
}
type Chain = Awaited<ReturnType<typeof chainWithPosition>>;

/** A process on that chain: its own adapter object and module, and the ledger opened from the same file. */
async function bootOn(c: Chain, path: string, venue?: (pool: SaucerV2Adapter) => VenueAdapter, chain?: ChainReader) {
  const pool = await c.open(chain);
  const ledger = FileDoneLedger.open(path);
  const module = new ActionModule([venue ? venue(pool) : pool], { done: ledger });
  const call = (seq: number): PublishedCall => published('RE-ENTER', { venueId: pool.ref.id, seq });
  return { pool, ledger, module, call };
}

/** The adapter, except that once its next send has gone through the reply is lost: `then` says what the caller sees. */
function replyLost(pool: SaucerV2Adapter, then: () => Promise<never>): VenueAdapter {
  let armed = true;
  return {
    ref: pool.ref,
    readVenue: () => pool.readVenue(),
    readPosition: (owner) => pool.readPosition(owner),
    execute: async (action, callSeq) => {
      const receipt = await pool.execute(action, callSeq);
      if (!armed) return receipt;
      armed = false;
      return then();
    },
  };
}

describe('an addition to an open position, across a restart', () => {
  it('a restart in the middle of an addition leaves the call spent', async () => {
    const c = await chainWithPosition();
    const path = freshPath();
    let landed = (): void => {};
    const sentOut = new Promise<void>((resolve) => (landed = resolve));
    // The addition goes through, and the process dies before any reply: the promise never settles.
    const before = await bootOn(c, path, (pool) => replyLost(pool, () => (landed(), new Promise<never>(() => {}))));
    const addition = await c.planned(before.pool, 1);
    void before.module.execute(before.call(30), addition, yes, ctx);
    await sentOut;
    const raised = c.liquidity();
    expect(raised[0]! > addition.into!.liquidity).toBe(true);

    const after = await bootOn(c, path); // the restart: only the file and the chain survive
    const again = await c.planned(after.pool, 1); // planned on the position as it reads now, so the venue would take it
    const sent = c.world.sent.length;
    expect(await refusalCode(after.module.execute(after.call(30), again, yes, ctx))).toBe('already-done');
    expect(c.world.sent).toHaveLength(sent);
    expect(c.liquidity()).toEqual(raised);
    // The next call adds again, into the same NFT.
    await after.module.execute(after.call(31), again, yes, ctx);
    expect(c.liquidity()).toHaveLength(1);
    expect(c.liquidity()[0]! > raised[0]!).toBe(true);
    expect(c.world.positionCount()).toBe(c.nfts);
  });

  it('refuses after a restart an addition under a call that already had its enter, whether that enter opened the position or added to it', async () => {
    // No position yet: the first process opens it under call 40.
    const c = await chainWithPosition(false);
    const path = freshPath();
    const first = await bootOn(c, path);
    await first.module.execute(first.call(40), await c.planned(first.pool, 2, false), yes, ctx);
    first.ledger.close();
    const opened = c.liquidity();
    expect(opened).toHaveLength(1);

    const second = await bootOn(c, path);
    const sent = c.world.sent.length;
    expect(await refusalCode(second.module.execute(second.call(40), await c.planned(second.pool, 1), yes, ctx))).toBe('already-done');
    expect(c.world.sent).toHaveLength(sent);
    expect(c.liquidity()).toEqual(opened);
    await second.module.execute(second.call(41), await c.planned(second.pool, 1), yes, ctx);
    const added = c.liquidity();
    expect(added[0]! > opened[0]!).toBe(true);
    second.ledger.close();

    const third = await bootOn(c, path);
    const swap = await third.pool.planSwap({ token: c.usdc, amount: 500_000n });
    const sentNow = c.world.sent.length;
    expect(await refusalCode(third.module.execute(third.call(41), await c.planned(third.pool, 1), yes, ctx))).toBe('already-done');
    expect(await refusalCode(third.module.execute(third.call(41), swap, yes, ctx))).toBe('already-done');
    expect(c.world.sent).toHaveLength(sentNow);
    expect(c.liquidity()).toEqual(added);
    expect(c.world.positionCount()).toBe(1);
  });

  it('refuses after a restart an addition whose outcome was unknown, and the swap under its call too', async () => {
    const c = await chainWithPosition();
    const path = freshPath();
    const before = await bootOn(c, path, (pool) => replyLost(pool, () => Promise.reject(new Error('fetch failed'))));
    const addition = await c.planned(before.pool, 1);
    await expect(before.module.execute(before.call(50), addition, yes, ctx)).rejects.toThrow('fetch failed');
    const raised = c.liquidity();
    expect(raised[0]! > addition.into!.liquidity).toBe(true);
    before.ledger.close();

    const after = await bootOn(c, path);
    const swap = await after.pool.planSwap({ token: c.usdc, amount: 500_000n });
    const sent = c.world.sent.length;
    expect(await refusalCode(after.module.execute(after.call(50), await c.planned(after.pool, 1), yes, ctx))).toBe('already-done');
    expect(await refusalCode(after.module.execute(after.call(50), swap, yes, ctx))).toBe('already-done');
    expect(c.world.sent).toHaveLength(sent);
    expect(c.liquidity()).toEqual(raised); // raised once
    expect(c.world.positionCount()).toBe(c.nfts);
  });

  it('takes back an addition refused because a read failed, so after a restart the call can still add', async () => {
    const c = await chainWithPosition();
    const path = freshPath();
    // The mirror node cannot list the account's position NFTs or give their history.
    let broken = false;
    const flaky: ChainReader = {
      network: c.world.network,
      get: <T>(p: string): Promise<T> => (broken && p.includes('/nfts') ? Promise.reject(new Error('mirror node 503')) : c.world.get<T>(p)),
      call: (req) => c.world.call(req),
    };
    const before = await bootOn(c, path, undefined, flaky);
    const addition = await c.planned(before.pool, 1);
    broken = true;
    const sent = c.world.sent.length;
    const err = await before.module.execute(before.call(60), addition, yes, ctx).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(VenueRefused);
    expect((err as VenueRefused).code).toBe('read-failed');
    expect(c.world.sent).toHaveLength(sent);
    expect(c.world.openAllowances()).toEqual([]);
    expect(lines(path).map((line) => line.op)).toEqual(['add', 'delete']);
    before.ledger.close();

    const after = await bootOn(c, path);
    await after.module.execute(after.call(60), addition, yes, ctx);
    expect(c.liquidity()[0]! > addition.into!.liquidity).toBe(true);
    expect(c.world.positionCount()).toBe(c.nfts);
  });
});
