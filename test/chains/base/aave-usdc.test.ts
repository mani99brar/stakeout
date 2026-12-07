import { describe, expect, it } from 'vitest';
import { AaveBaseUsdcAdapter, ExecutionError, Refusal, type RefusalCode } from '../../../src/chains/base/aave-usdc.js';
import { AAVE_V3_BASE, USDC_BASE, VENUE_ID } from '../../../src/chains/base/addresses.js';
import type { Action } from '../../../src/types.js';
import { FakeBase } from './fake-base.js';

// Anvil's well-known test addresses. No key is needed here: the fake does not check signatures.
const ME = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const OTHER = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const MAX = (1n << 256n) - 1n;
const USD = 1_000_000n; // one USDC in smallest units
const lc = (a: string): string => a.toLowerCase();

function setup(opts: { enabled?: unknown; funded?: bigint; signer?: boolean; rawReceipts?: boolean } = {}) {
  const chain = new FakeBase();
  chain.fund(ME, opts.funded ?? 1_000n * USD);
  const reader = chain.reader({ rawReceipts: opts.rawReceipts });
  const adapter = new AaveBaseUsdcAdapter({
    provider: reader,
    signer: opts.signer === false ? undefined : chain.signer(ME, { provider: reader }),
    enabled: ('enabled' in opts ? opts.enabled : true) as boolean,
    pollMs: 1,
  });
  return { chain, adapter };
}
const enter = (amount: bigint, extra: object = {}): Action => ({ kind: 'enter', venueId: VENUE_ID, give: [{ token: USDC_BASE, amount }], min: [], ...extra }) as Action;
const exit = (fractionBps: number, extra: object = {}): Action => ({ kind: 'exit', venueId: VENUE_ID, fractionBps, min: [], ...extra }) as Action;

async function refusal(run: Promise<unknown>): Promise<RefusalCode> {
  try {
    await run;
  } catch (err) {
    if (err instanceof Refusal) return err.code;
    throw err;
  }
  throw new Error('expected a refusal, but the action went through');
}
async function failure(run: Promise<unknown>): Promise<ExecutionError> {
  try {
    await run;
  } catch (err) {
    if (err instanceof ExecutionError) return err;
    throw err;
  }
  throw new Error('expected an execution error, but the action went through');
}

describe('the venue it describes', () => {
  it('is a steady lending venue on Base', () => {
    const { adapter } = setup();
    expect(adapter.ref).toMatchObject({ id: 'base:aave-v3:USDC', chain: 'base', network: 'mainnet', kind: 'lending', exposure: 'steady' });
    expect(adapter.ref.contract).toBe(AAVE_V3_BASE.pool);
    expect(adapter.ref.tokens).toEqual([USDC_BASE]);
  });
});

describe('reads', () => {
  it('reports the reserve: liquidity, utilisation, rate, flags, value and price', async () => {
    const { chain, adapter } = setup();
    const v = await adapter.readVenue();
    expect(v.venueId).toBe(VENUE_ID);
    expect(v.at).toBe(new Date(chain.timestamp * 1000).toISOString());
    expect(v.priceUsd).toEqual({ [USDC_BASE]: 0.99977445 });
    expect(v.lending.totalSupplied).toBe(150_000_000n * USD);
    expect(v.lending.totalBorrowed).toBe(135_000_000n * USD);
    expect(v.lending.availableLiquidity).toBe(15_000_000n * USD);
    expect(v.lending.utilisationBps).toBe(9_000);
    expect(v.lending.supplyRatePct).toBe(4.032103);
    expect(v.lending.supplyCap).toBe(230_000_000n * USD);
    expect(v.lending).toMatchObject({ active: true, frozen: false, paused: false, block: chain.blockNumber });
    expect(v.tvlUsd).toBe(149_966_167.5);
  });
  it('reads every figure at one block', async () => {
    const { chain, adapter } = setup();
    await adapter.readVenue();
    expect(chain.reads.length).toBeGreaterThan(0);
    expect(new Set(chain.reads.map((r) => r.blockTag))).toEqual(new Set([chain.blockNumber]));
  });
  it('reports frozen, paused and inactive as they are', async () => {
    const { chain, adapter } = setup();
    chain.reserve.frozen = true;
    expect((await adapter.readVenue()).lending).toMatchObject({ active: true, frozen: true, paused: false });
    chain.reserve.paused = true;
    chain.reserve.active = false;
    expect((await adapter.readVenue()).lending).toMatchObject({ active: false, frozen: true, paused: true });
  });
  it('counts only what can really be paid out as available', async () => {
    const { chain, adapter } = setup();
    chain.reserve.virtualBalance = 4n * USD; // Aave's own accounting is lower than the tokens held
    expect((await adapter.readVenue()).lending.availableLiquidity).toBe(4n * USD);
    chain.reserve.virtualBalance = 99_000_000n * USD; // or higher than the tokens held
    expect((await adapter.readVenue()).lending.availableLiquidity).toBe(15_000_000n * USD);
  });
  it('reports an uncapped reserve as having no cap', async () => {
    const { chain, adapter } = setup();
    chain.reserve.supplyCapWhole = 0n;
    expect((await adapter.readVenue()).lending.supplyCap).toBeNull();
  });
  it('reads an empty position as closed', async () => {
    const { adapter } = setup();
    expect(await adapter.readPosition(ME)).toMatchObject({ venueId: VENUE_ID, open: false, holdings: [], unclaimed: [], valueUsd: 0 });
  });
  it('reads a position as USDC with its dollar value, and never reports unclaimed interest', async () => {
    const { chain, adapter } = setup();
    chain.aUsdc.set(lc(OTHER), 250n * USD);
    const p = await adapter.readPosition(OTHER.toLowerCase());
    expect(p.open).toBe(true);
    expect(p.holdings).toEqual([{ token: USDC_BASE, amount: 250n * USD }]);
    expect(p.unclaimed).toEqual([]);
    expect(p.valueUsd).toBe(249.943612);
  });
  it('rejects an owner that is not an address', async () => {
    const { adapter } = setup();
    await expect(adapter.readPosition('0.0.1234')).rejects.toThrow();
  });
});

describe('the off-switch', () => {
  const everyAction: Action[] = [
    enter(10n * USD),
    exit(10_000),
    { kind: 'collect', venueId: VENUE_ID },
    { kind: 'swap', venueId: VENUE_ID, give: { token: USDC_BASE, amount: 1n }, min: { token: USDC_BASE, amount: 1n } },
  ];
  it('is off unless told otherwise, and then refuses every action without touching the chain', async () => {
    const { chain, adapter } = setup({ enabled: undefined });
    chain.aUsdc.set(lc(ME), 50n * USD);
    expect(adapter.enabled).toBe(false);
    for (const action of everyAction) expect(await refusal(adapter.execute(action, 1))).toBe('switched-off');
    expect(chain.sent).toEqual([]);
    expect(chain.reads).toEqual([]);
    expect(chain.usdcOf(ME)).toBe(1_000n * USD);
    expect(chain.suppliedOf(ME)).toBe(50n * USD);
  });
  it('treats anything but exactly true as off', async () => {
    for (const value of [false, 'true', 1, {}, null]) {
      const { chain, adapter } = setup({ enabled: value });
      expect(adapter.enabled).toBe(false);
      expect(await refusal(adapter.execute(enter(10n * USD), 1))).toBe('switched-off');
      expect(chain.sent).toEqual([]);
    }
  });
  it('cannot be switched on after construction', async () => {
    const { chain, adapter } = setup({ enabled: false });
    expect(() => {
      (adapter as unknown as { enabled: boolean }).enabled = true;
    }).toThrow(TypeError);
    expect(await refusal(adapter.execute(enter(10n * USD), 1))).toBe('switched-off');
    expect(chain.sent).toEqual([]);
  });
  it('still reads while off', async () => {
    const { adapter } = setup({ enabled: false });
    expect((await adapter.readVenue()).lending.active).toBe(true);
    expect((await adapter.readPosition(ME)).open).toBe(false);
  });
});

describe('what it refuses before sending anything', () => {
  const cases: [string, Action | unknown, RefusalCode][] = [
    ['another venue', { ...enter(USD), venueId: 'hedera:saucerswap-v2:USDC-HBAR-1500' }, 'wrong-venue'],
    ['a swap', { kind: 'swap', venueId: VENUE_ID, give: { token: USDC_BASE, amount: 1n }, min: { token: USDC_BASE, amount: 1n } }, 'unsupported-action'],
    ['a collect', { kind: 'collect', venueId: VENUE_ID }, 'nothing-to-collect'],
    ['an unknown kind', { kind: 'borrow', venueId: VENUE_ID }, 'unsupported-action'],
    ['something that is not an action', null, 'bad-action'],
    ['an action carrying a function', enter(USD, { then: () => undefined }), 'bad-action'],
    ['two tokens given', enter(USD, { give: [{ token: USDC_BASE, amount: USD }, { token: USDC_BASE, amount: USD }] }), 'bad-action'],
    ['nothing given', enter(USD, { give: [] }), 'bad-action'],
    ['a token that is not USDC', enter(USD, { give: [{ token: AAVE_V3_BASE.aUsdc, amount: USD }] }), 'bad-action'],
    ['a zero amount', enter(0n), 'bad-action'],
    ['a negative amount', enter(-5n), 'bad-action'],
    ['an amount of "everything"', enter(MAX), 'bad-action'],
    ['an amount that is a number', enter(USD, { give: [{ token: USDC_BASE, amount: 1_000_000 }] }), 'bad-action'],
    ['a price range on a loan', enter(USD, { range: { tickLower: -10, tickUpper: 10 } }), 'bad-action'],
    ['an enter that adds to a pool position by serial', enter(USD, { into: { tokenSerial: 7, liquidity: 1_000n } }), 'not-supported'],
    ['a minimum in another token', enter(USD, { min: [{ token: AAVE_V3_BASE.aUsdc, amount: 1n }] }), 'bad-action'],
    ['a minimum above the amount given', enter(USD, { min: [{ token: USDC_BASE, amount: USD + 1n }] }), 'minimum-not-reachable'],
    ['a missing minimum list', enter(USD, { min: undefined }), 'bad-action'],
    ['an exit of nothing', exit(0), 'bad-action'],
    ['an exit of more than everything', exit(10_001), 'bad-action'],
    ['an exit of half a basis point', exit(0.5), 'bad-action'],
    ['an exit fraction given as text', exit('5000' as unknown as number), 'bad-action'],
    ['an exit minimum in another token', exit(5_000, { min: [{ token: AAVE_V3_BASE.aUsdc, amount: 1n }] }), 'bad-action'],
  ];
  for (const [name, action, code] of cases) {
    it(`refuses ${name}`, async () => {
      const { chain, adapter } = setup();
      chain.aUsdc.set(lc(ME), 50n * USD);
      expect(await refusal(adapter.execute(action as Action, 1))).toBe(code);
      expect(chain.sent).toEqual([]);
    });
  }
  it('refuses a call number that is not a positive whole number', async () => {
    const { chain, adapter } = setup();
    for (const seq of [0, -1, 1.5, Number.NaN]) expect(await refusal(adapter.execute(enter(USD), seq))).toBe('bad-action');
    expect(chain.sent).toEqual([]);
  });
  it('refuses without a wallet', async () => {
    const { chain, adapter } = setup({ signer: false });
    expect(await refusal(adapter.execute(enter(USD), 1))).toBe('no-signer');
    expect(chain.sent).toEqual([]);
  });
  it('refuses when the reads come from another chain', async () => {
    const { chain, adapter } = setup();
    chain.chainId = 1n;
    expect(await refusal(adapter.execute(enter(USD), 1))).toBe('wrong-chain');
    expect(chain.sent).toEqual([]);
    // The read connection is checked on its own account too, with no wallet in the picture.
    const readOnly = setup({ signer: false });
    readOnly.chain.chainId = 1n;
    expect(await refusal(readOnly.adapter.verifyDeployment())).toBe('wrong-chain');
  });
  it('refuses when the wallet and the reads use different connections, even ones that report the same chain', async () => {
    // A local fork and the real network both answer 8453. Reads from one must never decide what is sent on the other.
    const [readFrom, sendTo] = [new FakeBase(), new FakeBase()];
    for (const chain of [readFrom, sendTo]) {
      chain.fund(ME, 100n * USD);
      chain.aUsdc.set(lc(ME), 100n * USD);
    }
    const adapter = new AaveBaseUsdcAdapter({ provider: readFrom.reader(), signer: sendTo.signer(ME, { provider: sendTo.reader() }), enabled: true, pollMs: 1 });
    expect(await refusal(adapter.execute(enter(USD), 1))).toBe('split-connection');
    expect(await refusal(adapter.execute(exit(10_000), 2))).toBe('split-connection');
    expect(readFrom.sent).toEqual([]);
    expect(sendTo.sent).toEqual([]);
    expect(sendTo.suppliedOf(ME)).toBe(100n * USD);
  });
  it('refuses when the wallet is connected to another chain', async () => {
    const chain = new FakeBase();
    chain.fund(ME, 100n * USD);
    const adapter = new AaveBaseUsdcAdapter({ provider: chain.reader(), signer: chain.signer(ME, { chainId: 84532n }), enabled: true, pollMs: 1 });
    expect(await refusal(adapter.execute(enter(USD), 1))).toBe('wrong-chain');
    expect(chain.sent).toEqual([]);
  });
  it('refuses when the chain does not match the addresses it was built with', async () => {
    for (const breakIt of [
      (c: FakeBase) => void (c.registry.pool = OTHER),
      (c: FakeBase) => void (c.registry.dataProvider = OTHER),
      (c: FakeBase) => void (c.registry.oracle = OTHER),
      (c: FakeBase) => void (c.usdcSymbol = 'USDbC'),
    ]) {
      const { chain, adapter } = setup();
      breakIt(chain);
      expect(await refusal(adapter.execute(enter(USD), 1))).toBe('deployment-mismatch');
      expect(chain.sent).toEqual([]);
    }
  });
});

describe('entering', () => {
  it('approves the exact amount to the pool, then supplies it for the wallet itself', async () => {
    const { chain, adapter } = setup();
    const receipt = await adapter.execute(enter(250n * USD), 7);

    expect(chain.sent.map((t) => [t.kind, lc(t.to), t.nonce, t.outcome])).toEqual([
      ['approve', lc(USDC_BASE), 0, 'mined'],
      ['supply', lc(AAVE_V3_BASE.pool), 1, 'mined'],
    ]);
    expect(chain.sent[0]!.args).toEqual([AAVE_V3_BASE.pool, 250n * USD]);
    expect(chain.sent[1]!.args).toEqual([USDC_BASE, 250n * USD, ME, 0n]);

    expect(chain.usdcOf(ME)).toBe(750n * USD);
    expect(chain.suppliedOf(ME)).toBe(250n * USD);
    expect(chain.allowanceOf(ME, AAVE_V3_BASE.pool)).toBe(0n);

    expect(receipt).toMatchObject({ callSeq: 7, action: 'enter', venueId: VENUE_ID, txId: chain.sent[1]!.hash });
    expect(receipt.spent).toEqual([{ token: USDC_BASE, amount: 250n * USD }]);
    expect(receipt.received).toEqual([]);
    expect(receipt.url).toBe(`https://basescan.org/tx/${chain.sent[1]!.hash}`);
    expect(receipt.consensusAt).toBe(new Date(chain.timestamp * 1000).toISOString());
    expect(receipt.steps.map((s) => s.step)).toEqual(['approve', 'supply']);
    // Two transactions, each 100 000 gas at 5 000 000 wei plus a 3 000 000 000 wei L1 fee.
    expect(receipt.networkFee).toEqual({ token: 'ETH', amount: 2n * (100_000n * 5_000_000n + 3_000_000_000n) });
    expect(receipt.l1FeeIncluded).toBe(true);
    expect((await adapter.readPosition(ME)).holdings).toEqual([{ token: USDC_BASE, amount: 250n * USD }]);
  });
  it('says so when the node reports no L1 fee', async () => {
    const { chain, adapter } = setup();
    chain.l1Fee = null;
    const receipt = await adapter.execute(enter(USD), 1);
    expect(receipt.l1FeeIncluded).toBe(false);
    expect(receipt.networkFee.amount).toBe(2n * 100_000n * 5_000_000n);
    const plain = setup({ rawReceipts: false });
    expect((await plain.adapter.execute(enter(USD), 1)).l1FeeIncluded).toBe(false);
  });
  it('accepts a minimum up to the amount given', async () => {
    const { chain, adapter } = setup();
    await adapter.execute(enter(10n * USD, { min: [{ token: USDC_BASE, amount: 10n * USD }] }), 1);
    expect(chain.suppliedOf(ME)).toBe(10n * USD);
  });
  for (const [name, breakIt, code] of [
    ['frozen', (c: FakeBase) => void (c.reserve.frozen = true), 'reserve-frozen'],
    ['paused', (c: FakeBase) => void (c.reserve.paused = true), 'reserve-paused'],
    ['not active', (c: FakeBase) => void (c.reserve.active = false), 'reserve-not-active'],
    ['full', (c: FakeBase) => void (c.reserve.supplyCapWhole = 150_000_000n), 'supply-cap'],
  ] as const) {
    it(`refuses when the reserve is ${name}, before any approval`, async () => {
      const { chain, adapter } = setup();
      breakIt(chain);
      expect(await refusal(adapter.execute(enter(10n * USD), 1))).toBe(code);
      expect(chain.sent).toEqual([]);
      expect(chain.allowanceOf(ME, AAVE_V3_BASE.pool)).toBe(0n);
    });
  }
  it('refuses to give more than the wallet holds', async () => {
    const { chain, adapter } = setup({ funded: 5n * USD });
    expect(await refusal(adapter.execute(enter(5n * USD + 1n), 1))).toBe('insufficient-balance');
    expect(chain.sent).toEqual([]);
  });
  it('takes the allowance back when the node rejects the supply', async () => {
    const { chain, adapter } = setup();
    chain.failNext('supply', 'reject');
    const err = await failure(adapter.execute(enter(10n * USD), 1));
    expect(err.detail).toMatchObject({ step: 'supply', state: 'not-sent', allowance: 'none' });
    // The rejected supply used no nonce, so the revoke goes out with the same one.
    expect(chain.sent.map((t) => [t.kind, t.nonce, t.outcome])).toEqual([['approve', 0, 'mined'], ['supply', 1, 'rejected'], ['approve', 1, 'mined']]);
    expect(chain.sent[2]!.args).toEqual([AAVE_V3_BASE.pool, 0n]);
    expect(chain.allowanceOf(ME, AAVE_V3_BASE.pool)).toBe(0n);
    expect(chain.usdcOf(ME)).toBe(1_000n * USD);
    expect(chain.suppliedOf(ME)).toBe(0n);
    expect(err.detail.txIds).toEqual([chain.sent[0]!.hash, chain.sent[2]!.hash]);
  });
  it('takes the allowance back when the supply is mined and fails', async () => {
    const { chain, adapter } = setup();
    chain.failNext('supply', 'revert');
    const err = await failure(adapter.execute(enter(10n * USD), 1));
    expect(err.detail).toMatchObject({ step: 'supply', state: 'reverted', allowance: 'none' });
    // The failed supply used its nonce, so the revoke takes the next one.
    expect(chain.sent.map((t) => [t.kind, t.nonce, t.outcome])).toEqual([['approve', 0, 'mined'], ['supply', 1, 'reverted'], ['approve', 2, 'mined']]);
    expect(chain.allowanceOf(ME, AAVE_V3_BASE.pool)).toBe(0n);
    expect(chain.suppliedOf(ME)).toBe(0n);
  });
  it('sends nothing more, and says the allowance may be open, when the supply is lost from sight', async () => {
    const { chain, adapter } = setup();
    chain.failNext('supply', 'lose');
    const err = await failure(adapter.execute(enter(10n * USD), 1));
    expect(err.detail).toMatchObject({ step: 'supply', state: 'unknown', allowance: 'maybe-open' });
    expect(chain.sent.map((t) => t.kind)).toEqual(['approve', 'supply']);
    expect(err.message).toContain('may still be open');
  });
  it('does not supply on an allowance that is not exactly the one it approved, and takes it back', async () => {
    const chain = new FakeBase();
    chain.fund(ME, 1_000n * USD);
    const reader = chain.reader();
    const read = reader.call;
    // Something else raises the allowance after the approval is mined and before the supply goes out.
    reader.call = async (tx) => {
      if (chain.sent.length === 1) chain.allowances.set(`${lc(ME)}>${lc(AAVE_V3_BASE.pool)}`, 100n * USD);
      return read(tx);
    };
    const adapter = new AaveBaseUsdcAdapter({ provider: reader, signer: chain.signer(ME, { provider: reader }), enabled: true, pollMs: 1 });
    const err = await failure(adapter.execute(enter(10n * USD), 1));
    expect(err.detail).toMatchObject({ step: 'supply', state: 'not-sent', allowance: 'none' });
    expect(chain.sent.map((t) => [t.kind, t.args[1]])).toEqual([['approve', 10n * USD], ['approve', 0n]]);
    expect(chain.allowanceOf(ME, AAVE_V3_BASE.pool)).toBe(0n);
    expect(chain.suppliedOf(ME)).toBe(0n);
  });
  it('stops at a failed approval without supplying', async () => {
    const { chain, adapter } = setup();
    chain.failNext('approve', 'revert');
    const err = await failure(adapter.execute(enter(10n * USD), 1));
    expect(err.detail).toMatchObject({ step: 'approve', state: 'reverted', allowance: 'none' });
    expect(chain.sent.map((t) => t.kind)).toEqual(['approve']);
    expect(chain.suppliedOf(ME)).toBe(0n);
  });
  it('runs two actions one after the other, never interleaved', async () => {
    const { chain, adapter } = setup();
    const [a, b] = await Promise.all([adapter.execute(enter(10n * USD), 1), adapter.execute(enter(20n * USD), 2)]);
    expect(chain.sent.map((t) => [t.kind, t.nonce])).toEqual([['approve', 0], ['supply', 1], ['approve', 2], ['supply', 3]]);
    expect([a.callSeq, b.callSeq]).toEqual([1, 2]);
    expect(chain.suppliedOf(ME)).toBe(30n * USD);
    expect(chain.allowanceOf(ME, AAVE_V3_BASE.pool)).toBe(0n);
  });
  it('sends what the action said when it was handed over, even if the caller changes the object afterwards', async () => {
    const { chain, adapter } = setup();
    const give = [{ token: USDC_BASE, amount: 10n * USD }];
    const first = adapter.execute({ kind: 'enter', venueId: VENUE_ID, give, min: [] }, 1);
    give[0]!.amount = 900n * USD; // the caller reuses its object for something bigger before the first has run
    await first;
    expect(chain.sent.map((t) => t.args[1])).toEqual([10n * USD, 10n * USD]);
    expect(chain.suppliedOf(ME)).toBe(10n * USD);

    const leave = { kind: 'exit', venueId: VENUE_ID, fractionBps: 2_500, min: [] } satisfies Action;
    const second = adapter.execute(leave, 2);
    leave.fractionBps = 10_000;
    await second;
    expect(chain.suppliedOf(ME)).toBe(7_500_000n);
  });
  it('keeps working after an action that failed', async () => {
    const { chain, adapter } = setup();
    expect(await refusal(adapter.execute(enter(0n), 1))).toBe('bad-action');
    await adapter.execute(enter(10n * USD), 2);
    expect(chain.suppliedOf(ME)).toBe(10n * USD);
  });
});

describe('exiting', () => {
  async function entered(amount = 100n * USD) {
    const s = setup();
    await s.adapter.execute(enter(amount), 1);
    s.chain.sent.length = 0;
    return s;
  }
  it('withdraws half to the wallet itself', async () => {
    const { chain, adapter } = await entered();
    const receipt = await adapter.execute(exit(5_000), 2);
    expect(chain.sent.map((t) => [t.kind, lc(t.to), t.outcome])).toEqual([['withdraw', lc(AAVE_V3_BASE.pool), 'mined']]);
    expect(chain.sent[0]!.args).toEqual([USDC_BASE, 50n * USD, ME]);
    expect(chain.suppliedOf(ME)).toBe(50n * USD);
    expect(chain.usdcOf(ME)).toBe(950n * USD);
    expect(receipt).toMatchObject({ callSeq: 2, action: 'exit', txId: chain.sent[0]!.hash });
    expect(receipt.received).toEqual([{ token: USDC_BASE, amount: 50n * USD }]);
    expect(receipt.spent).toEqual([]);
    expect(receipt.networkFee).toEqual({ token: 'ETH', amount: 100_000n * 5_000_000n + 3_000_000_000n });
  });
  it('asks for everything on a full exit, so interest leaves too and nothing is left behind', async () => {
    const { chain, adapter } = await entered();
    chain.accrue(37n); // 0.37% of interest
    const receipt = await adapter.execute(exit(10_000), 2);
    expect(chain.sent[0]!.args).toEqual([USDC_BASE, MAX, ME]);
    expect(receipt.received).toEqual([{ token: USDC_BASE, amount: 100_370_000n }]);
    expect(chain.suppliedOf(ME)).toBe(0n);
    expect(chain.usdcOf(ME)).toBe(1_000_370_000n);
    expect((await adapter.readPosition(ME)).open).toBe(false);
  });
  it('rounds a fraction down', async () => {
    const { chain, adapter } = await entered(999n);
    await adapter.execute(exit(3_333), 2);
    expect(chain.sent[0]!.args).toEqual([USDC_BASE, 332n, ME]);
    expect(chain.suppliedOf(ME)).toBe(667n);
  });
  it('still exits a frozen reserve, because Aave still pays withdrawals from one', async () => {
    const { chain, adapter } = await entered();
    chain.reserve.frozen = true;
    await adapter.execute(exit(10_000), 2);
    expect(chain.suppliedOf(ME)).toBe(0n);
    expect(chain.usdcOf(ME)).toBe(1_000n * USD);
  });
  for (const [name, breakIt, code] of [
    ['paused', (c: FakeBase) => void (c.reserve.paused = true), 'reserve-paused'],
    ['not active', (c: FakeBase) => void (c.reserve.active = false), 'reserve-not-active'],
    ['short of liquidity', (c: FakeBase) => void (c.reserve.virtualBalance = 99n * USD), 'not-enough-liquidity'],
  ] as const) {
    it(`refuses when the reserve is ${name}`, async () => {
      const { chain, adapter } = await entered();
      breakIt(chain);
      expect(await refusal(adapter.execute(exit(10_000), 2))).toBe(code);
      expect(chain.sent).toEqual([]);
      expect(chain.suppliedOf(ME)).toBe(100n * USD);
    });
  }
  it('refuses when there is no position', async () => {
    const { chain, adapter } = setup();
    expect(await refusal(adapter.execute(exit(10_000), 1))).toBe('no-position');
    expect(chain.sent).toEqual([]);
  });
  it('refuses a fraction that rounds to nothing', async () => {
    const { chain, adapter } = await entered(9n);
    expect(await refusal(adapter.execute(exit(1), 2))).toBe('bad-action');
    expect(chain.sent).toEqual([]);
  });
  it('refuses a minimum the exit cannot reach, and honours one it can', async () => {
    const { chain, adapter } = await entered();
    expect(await refusal(adapter.execute(exit(5_000, { min: [{ token: USDC_BASE, amount: 50n * USD + 1n }] }), 2))).toBe('minimum-not-reachable');
    expect(chain.sent).toEqual([]);
    const receipt = await adapter.execute(exit(5_000, { min: [{ token: USDC_BASE, amount: 50n * USD }] }), 3);
    expect(receipt.received).toEqual([{ token: USDC_BASE, amount: 50n * USD }]);
  });
  it('does not report a full exit as done when its receipt shows nothing paid', async () => {
    const { chain, adapter } = await entered();
    chain.dropLogs = true; // the withdrawal is mined, but the node's receipt carries no events
    const err = await failure(adapter.execute(exit(10_000), 2));
    expect(err.detail).toMatchObject({ step: 'check', state: 'mined', txIds: [chain.sent[0]!.hash] });
    expect(err.detail.receipt?.received).toEqual([{ token: USDC_BASE, amount: 0n }]);
    expect(err.message).toContain('Read the position');
  });
  it('reports a withdrawal the node rejects without claiming money moved', async () => {
    const { chain, adapter } = await entered();
    chain.failNext('withdraw', 'reject');
    const err = await failure(adapter.execute(exit(10_000), 2));
    expect(err.detail).toMatchObject({ step: 'withdraw', state: 'not-sent', txIds: [], allowance: 'none' });
    expect(chain.suppliedOf(ME)).toBe(100n * USD);
  });
  it('reports a withdrawal lost from sight as unknown, with its transaction id', async () => {
    const { chain, adapter } = await entered();
    chain.failNext('withdraw', 'lose');
    const err = await failure(adapter.execute(exit(10_000), 2));
    expect(err.detail).toMatchObject({ step: 'withdraw', state: 'unknown', txIds: [chain.sent[0]!.hash] });
  });
});

describe('where the money can go', () => {
  // Fields an attacker, a confused caller or a model might add. None of them is part of an Action.
  const redirect = { recipient: OTHER, to: OTHER, onBehalfOf: OTHER, owner: OTHER, account: OTHER, from: OTHER, spender: OTHER };

  it('supplies for the wallet itself, whatever extra fields the action carries', async () => {
    const { chain, adapter } = setup();
    await adapter.execute(enter(100n * USD, redirect), 1);
    expect(chain.sent[0]!.args).toEqual([AAVE_V3_BASE.pool, 100n * USD]); // the allowance still goes to the pool only
    expect(chain.sent[1]!.args[2]).toBe(ME);
    expect(chain.suppliedOf(ME)).toBe(100n * USD);
    expect(chain.suppliedOf(OTHER)).toBe(0n);
    expect(chain.allowanceOf(ME, OTHER)).toBe(0n);
  });
  it('withdraws to the wallet itself, whatever extra fields the action carries', async () => {
    const { chain, adapter } = setup();
    await adapter.execute(enter(100n * USD), 1);
    await adapter.execute(exit(4_000, redirect), 2);
    await adapter.execute(exit(10_000, redirect), 3);
    expect(chain.sent.filter((t) => t.kind === 'withdraw').map((t) => t.args[2])).toEqual([ME, ME]);
    expect(chain.usdcOf(ME)).toBe(1_000n * USD);
    expect(chain.usdcOf(OTHER)).toBe(0n);
  });
  it('only ever sends to USDC and the pool, and only ever approves the pool', async () => {
    const { chain, adapter } = setup();
    await adapter.execute(enter(100n * USD, redirect), 1);
    chain.failNext('supply', 'reject');
    await failure(adapter.execute(enter(50n * USD, redirect), 2));
    await adapter.execute(exit(10_000, redirect), 3);
    for (const tx of chain.sent) {
      expect(lc(tx.from)).toBe(lc(ME));
      expect([lc(USDC_BASE), lc(AAVE_V3_BASE.pool)]).toContain(lc(tx.to));
      if (tx.kind === 'approve') expect(tx.args[0]).toBe(AAVE_V3_BASE.pool);
    }
    expect([...chain.allowances.keys()]).toEqual([`${lc(ME)}>${lc(AAVE_V3_BASE.pool)}`]);
  });
  it('keeps the wallet and every step of the money path out of reach of whoever holds the adapter', async () => {
    // A caller that could reach a step directly could run it while the adapter is off, or hand it an address.
    const { chain, adapter } = setup({ enabled: false });
    const open = adapter as unknown as Record<string, unknown>;
    for (const name of ['signer', 'provider', 'run', 'prepare', 'enter', 'exit', 'send', 'verified', 'queue']) {
      expect(open[name], name).toBeUndefined();
    }
    expect(JSON.stringify(adapter)).not.toContain(ME);
    expect(chain.sent).toEqual([]);
  });
  it('reading someone else\'s position does not let an action touch it', async () => {
    const { chain, adapter } = setup();
    chain.aUsdc.set(lc(OTHER), 500n * USD);
    expect((await adapter.readPosition(OTHER)).open).toBe(true);
    expect(await refusal(adapter.execute(exit(10_000), 1))).toBe('no-position');
    expect(chain.suppliedOf(OTHER)).toBe(500n * USD);
  });
});
