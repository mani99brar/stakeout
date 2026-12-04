// Read-only checks against a deployed market. Sends nothing and needs no key.
//   STAKEOUT_LIVE=1 STAKEOUT_NETWORK=testnet STAKEOUT_MARKET_CONTRACT=<0.0.N or 0x…> npx vitest run test/market
import { randomBytes } from 'node:crypto';
import { hexlify, isCallException, JsonRpcProvider, Wallet } from 'ethers';
import { describe, expect, it } from 'vitest';
import { netFromEnv, NETWORKS } from '../../src/config.js';
import { ethersMarketPort, marketReader } from '../../src/market/evm.js';
import { resolveAccount } from '../../src/market/mirror.js';

const target = process.env.STAKEOUT_MARKET_CONTRACT;

describe.skipIf(!target)('a deployed market, read-only', () => {
  const network = netFromEnv();
  const cfg = NETWORKS[network];
  const provider = new JsonRpcProvider(cfg.jsonRpc[0], cfg.chainId, { staticNetwork: true });
  // A key made for this run and never funded. The port wants a wallet; its reads name no sender.
  const reader = new Wallet(hexlify(randomBytes(32)), provider);

  it('is a contract whose agent holds no second role', async () => {
    const market = await resolveAccount(network, target!);
    expect(market.kind).toBe('contract');
    const roles = await ethersMarketPort(reader, market.evmAddress).roles();
    for (const role of [roles.agent, roles.arbitrator, roles.owner]) expect(role).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(roles.agent).not.toBe(roles.arbitrator);
    expect(roles.agent).not.toBe(roles.owner);
  });

  it('has the windows the source states', async () => {
    const market = await resolveAccount(network, target!);
    const contract = marketReader(provider, market.evmAddress);
    const day = 86_400n;
    expect(await contract.getFunction('MAX_WINDOW').staticCall()).toBe(30n * day);
    expect(await contract.getFunction('ANSWER_WINDOW').staticCall()).toBe(7n * day);
    expect(await contract.getFunction('RULING_WINDOW').staticCall()).toBe(30n * day);
  });

  it('knows nothing of a question that was never opened', async () => {
    const market = await resolveAccount(network, target!);
    const port = ethersMarketPort(reader, market.evmAddress);
    const unknown = hexlify(randomBytes(32));
    const q = await port.question(unknown);
    expect(q.phase).toBe('none');
    expect(q.yesPot + q.noPot + q.reward).toBe(0n);
    expect(await port.claimable(unknown, reader.address)).toBe(0n);
  });

  it('answers a read pinned to the latest block', async () => {
    const market = await resolveAccount(network, target!);
    const port = ethersMarketPort(reader, market.evmAddress);
    const head = await port.chainHead();
    expect(head.block).toBeGreaterThan(0n);
    expect(head.time).toBeGreaterThan(1_700_000_000n);
    const q = await port.question(hexlify(randomBytes(32)), head.block);
    expect(q.phase).toBe('none');
  });

  it('would refuse an open call from an account that is not the agent', async () => {
    const market = await resolveAccount(network, target!);
    const port = ethersMarketPort(reader, market.evmAddress);
    const closesAt = (await port.chainTime()) + 600n;
    // The arbitrator is an account that exists and is never the agent.
    const from = (await port.roles()).arbitrator;
    const call = marketReader(provider, market.evmAddress)
      .getFunction('open')
      .staticCall(hexlify(randomBytes(32)), closesAt, 60n, 1n, 1n, { from });
    const err = await call.then(
      () => null,
      (e: unknown) => e,
    );
    expect(isCallException(err)).toBe(true);
    if (isCallException(err)) expect(err.revert?.name).toBe('NotAgent');
  });
});
