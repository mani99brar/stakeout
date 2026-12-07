// Read-only checks against the live networks. Nothing here signs or sends.
// Run with: STAKEOUT_LIVE=1 npx vitest run test/venues/mainnet-read.live.test.ts
import { beforeAll, describe, expect, it } from 'vitest';
import { NETWORKS, longZero } from '../../src/config.js';
import { positionManagerAbi } from '../../src/venues/abis.js';
import { CallReverted, MirrorChain, SaucerV2Adapter, TokenHoldingAdapter, decodeRevert } from '../../src/venues/index.js';

describe('mainnet reads', () => {
  const chain = new MirrorChain('mainnet');

  it('reads the USDC/HBAR pool', async () => {
    const adapter = await SaucerV2Adapter.open({ chain, poolId: NETWORKS.mainnet.saucer.pool });
    expect(adapter.ref.id).toBe('hedera:saucerswap-v2:USDC-HBAR-1500');
    expect(adapter.ref.tokens).toEqual([NETWORKS.mainnet.tokens.usdc, NETWORKS.mainnet.tokens.whbar]);
    const state = await adapter.readVenue();
    console.log(adapter.ref.name, JSON.stringify(state, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    expect(state.pool?.feePips).toBe(1500);
    expect(state.pool?.tickSpacing).toBe(30);
    expect(state.pool!.liquidity > 0n).toBe(true);
    expect(state.priceUsd[NETWORKS.mainnet.tokens.usdc]).toBe(1);
    expect(state.priceUsd.HBAR).toBeGreaterThan(0.005);
    expect(state.priceUsd.HBAR).toBeLessThan(5);
    expect(state.priceUsd[NETWORKS.mainnet.tokens.whbar]).toBe(state.priceUsd.HBAR);
    expect(state.tvlUsd).toBeGreaterThan(100_000);
  });

  it('reads the USDC/USDT0 pool', async () => {
    const adapter = await SaucerV2Adapter.open({ chain, poolId: NETWORKS.mainnet.saucer.stablePool!, exposure: 'steady' });
    const state = await adapter.readVenue();
    console.log(adapter.ref.name, adapter.ref.id, JSON.stringify(state, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    expect(state.pool?.feePips).toBe(500);
    const other = adapter.ref.tokens.find((t) => t !== NETWORKS.mainnet.tokens.usdc)!;
    expect(state.priceUsd[other]).toBeGreaterThan(0.97);
    expect(state.priceUsd[other]).toBeLessThan(1.03);
    expect(state.tvlUsd).toBeGreaterThan(10_000);
  });

  it('reports a closed, empty position for an account with none', async () => {
    const adapter = await SaucerV2Adapter.open({ chain, poolId: NETWORKS.mainnet.saucer.pool });
    const position = await adapter.readPosition('0.0.800');
    expect(position.open).toBe(false);
    expect(position.valueUsd).toBe(0);
  });

  it('refuses to execute without a signer', async () => {
    const adapter = await SaucerV2Adapter.open({ chain, poolId: NETWORKS.mainnet.saucer.pool });
    await expect(adapter.execute({ kind: 'collect', venueId: adapter.ref.id }, 1)).rejects.toThrow(/read-only/);
  });
});

describe('testnet reads', () => {
  const chain = new MirrorChain('testnet');

  it('reads the testnet USDC/HBAR pool', async () => {
    const adapter = await SaucerV2Adapter.open({ chain, poolId: NETWORKS.testnet.saucer.pool });
    const state = await adapter.readVenue();
    console.log(adapter.ref.name, adapter.ref.id, JSON.stringify(state, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    expect(state.pool?.feePips).toBe(3000);
    expect(state.pool?.tickSpacing).toBe(60);
    expect(state.tvlUsd).toBeGreaterThan(0);
  });

  it('prices a token paired with HBAR through the USDC/HBAR pool', async () => {
    const holding = await TokenHoldingAdapter.open({ chain, tokenId: '0.0.1183558', poolId: '0.0.2661057' });
    const state = await holding.readVenue();
    console.log(holding.ref.name, holding.ref.id, JSON.stringify(state, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    expect(state.priceUsd['0.0.1183558']).toBeGreaterThan(0);
    expect(state.priceUsd.HBAR).toBeGreaterThan(0);
  });
});

// What the testnet position manager does with an addition to a position (increaseLiquidity), by the mirror node's
// dry runs only: nothing is signed or sent. test/venues/fakes.ts models each of these; its case names the check.
// A dry run cannot set an allowance, so every addition here is HBAR only: into a position wholly below the price,
// which holds only wrapped HBAR.
describe('testnet position manager: an addition, by dry runs only', () => {
  const chain = new MirrorChain('testnet');
  const cfg = NETWORKS.testnet;
  const manager = longZero(cfg.saucer.positionManager);
  const HBAR_SIDE = 50_000_000n; // 0.5 HBAR
  type Found = { serial: number; holder: string; tickLower: number; tickUpper: number; liquidity: bigint };
  let tick = 0;
  let fee = 0n;
  let open: Found | undefined;
  let closed: Found | undefined;
  let caller: string | undefined;

  beforeAll(async () => {
    const adapter = await SaucerV2Adapter.open({ chain, poolId: cfg.saucer.pool });
    tick = (await adapter.pool.slot()).tick;
    fee = await adapter.mintFeeTinybar();
    const [a, b] = adapter.pool.tokens;
    expect(b.isHbar).toBe(true); // below the price a position holds token1 only, so token1 must be the HBAR side
    type Nft = { serial_number?: number; account_id?: string; deleted?: boolean };
    let path: string | null = `/api/v1/tokens/${cfg.saucer.positionNft}/nfts?limit=100&order=desc`;
    const holders = new Set<string>();
    for (let page = 0; page < 3 && path && !(open && closed); page++) {
      const body: { nfts?: Nft[]; links?: { next?: string | null } } = await chain.get(path);
      const nfts = (body.nfts ?? []).filter((n) => !n.deleted && typeof n.serial_number === 'number' && typeof n.account_id === 'string');
      for (const n of nfts) holders.add(n.account_id!);
      for (let i = 0; i < nfts.length && !(open && closed); i += 10) {
        const batch = await Promise.all(
          nfts.slice(i, i + 10).map(async (n) => {
            const raw = await chain.call({ to: manager, data: positionManagerAbi.encodeFunctionData('positions', [n.serial_number!]) }).catch(() => null);
            if (!raw) return null;
            const p = positionManagerAbi.decodeFunctionResult('positions', raw);
            const same = (x: string, y: string): boolean => x.toLowerCase() === y.toLowerCase();
            if (!same(p.token0, a.address) || !same(p.token1, b.address) || Number(p.fee) !== adapter.pool.feePips) return null;
            if (Number(p.tickUpper) > tick) return null; // not wholly below the price
            return { serial: n.serial_number!, holder: n.account_id!, tickLower: Number(p.tickLower), tickUpper: Number(p.tickUpper), liquidity: BigInt(p.liquidity) };
          }),
        );
        for (const f of batch) {
          if (!f) continue;
          if (f.liquidity > 0n) open ??= f;
          else closed ??= f;
        }
      }
      path = body.links?.next ?? null;
    }
    // Any account with HBAR to spare that holds neither position.
    for (const id of holders) {
      if (id === open?.holder || id === closed?.holder) continue;
      const account = await chain.get<{ evm_address?: string; balance?: { balance?: number } }>(`/api/v1/accounts/${id}?transactions=false`);
      if (account.evm_address && (account.balance?.balance ?? 0) > 10 * 100_000_000) {
        caller = account.evm_address;
        break;
      }
    }
    console.log(`testnet pool at tick ${tick}; venue fee offered ${fee} tinybar; open position below the price: ${open?.serial} (${open?.tickLower}..${open?.tickUpper}, held by ${open?.holder}); closed: ${closed?.serial} (held by ${closed?.holder}); caller ${caller}`);
  }, 120_000);

  const add = (serial: number, opts: { value: bigint; amount1Min?: bigint; deadline?: bigint }): Promise<string> => {
    const increase = positionManagerAbi.encodeFunctionData('increaseLiquidity', [
      {
        tokenSN: serial,
        amount0Desired: 0n,
        amount1Desired: HBAR_SIDE,
        amount0Min: 0n,
        amount1Min: opts.amount1Min ?? 0n,
        deadline: opts.deadline ?? BigInt(Math.floor(Date.now() / 1000) + 180),
      },
    ]);
    const data = positionManagerAbi.encodeFunctionData('multicall', [[increase, positionManagerAbi.encodeFunctionData('refundETH')]]);
    return chain.call({ to: manager, data, from: caller!, valueTinybar: opts.value, gas: 2_200_000 });
  };
  const reverted = async (run: Promise<string>): Promise<CallReverted> => {
    const err = await run.then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CallReverted);
    console.log(`  reverted: ${(err as CallReverted).reason} (data ${(err as CallReverted).data || 'none'})`);
    return err as CallReverted;
  };
  const ranToTheEnd = (result: string): { liquidity: bigint; amount0: bigint; amount1: bigint } => {
    const results = positionManagerAbi.decodeFunctionResult('multicall', result)[0] as string[];
    const added = positionManagerAbi.decodeFunctionResult('increaseLiquidity', results[0]!);
    return { liquidity: BigInt(added.liquidity), amount0: BigInt(added.amount0), amount1: BigInt(added.amount1) };
  };
  const needs = (): { open: Found; caller: string } => {
    expect(open, 'an open position wholly below the price of the testnet pool, among the latest position NFTs').toBeDefined();
    expect(caller, 'an account with HBAR that holds neither position').toBeDefined();
    return { open: open!, caller: caller! };
  };

  it('refuses an addition sent with no value', async () => {
    const { open } = needs();
    expect((await reverted(add(open.serial, { value: 0n }))).reason).toContain('MF');
  });

  it('refuses a value that covers the fee but not the HBAR side', async () => {
    const { open } = needs();
    // Past the fee check, at the pull of wrapped HBAR from the caller.
    const { reason } = await reverted(add(open.serial, { value: fee }));
    expect(reason).not.toContain('MF');
    expect(reason).toMatch(/INSUFFICIENT_TOKEN_BALANCE|SPENDER_DOES_NOT_HAVE_ALLOWANCE/);
  });

  it('refuses a past deadline', async () => {
    const { open } = needs();
    expect((await reverted(add(open.serial, { value: fee + HBAR_SIDE, deadline: BigInt(Math.floor(Date.now() / 1000) - 600) }))).reason).toContain('Transaction too old');
  });

  it('refuses a serial that does not exist, with no reason', async () => {
    needs();
    const err = await reverted(add(999_999_999, { value: fee + HBAR_SIDE }));
    expect(decodeRevert(err.data)).toBeUndefined();
    expect(['', '0x']).toContain(err.data);
  });

  it('refuses minimums above what the addition takes', async () => {
    const { open } = needs();
    expect((await reverted(add(open.serial, { value: fee + HBAR_SIDE, amount1Min: 2n * HBAR_SIDE }))).reason).toContain('Price slippage check');
  });

  it('adds from an account that does not hold the NFT, to a position out of its range', async () => {
    const { open } = needs();
    const added = ranToTheEnd(await add(open.serial, { value: fee + HBAR_SIDE }));
    console.log(`  serial ${open.serial}: liquidity ${added.liquidity}, amounts ${added.amount0} / ${added.amount1}`);
    expect(added.liquidity > 0n && added.amount0 === 0n && added.amount1 > 0n).toBe(true);
  });

  it('adds from an account that does not hold the NFT, to a closed position', async () => {
    needs();
    expect(closed, 'a closed position wholly below the price of the testnet pool, among the latest position NFTs').toBeDefined();
    const added = ranToTheEnd(await add(closed!.serial, { value: fee + HBAR_SIDE }));
    console.log(`  serial ${closed!.serial}: liquidity ${added.liquidity}, amounts ${added.amount0} / ${added.amount1}`);
    expect(added.liquidity > 0n && added.amount1 > 0n).toBe(true);
  });
});
