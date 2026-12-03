import { randomBytes } from 'node:crypto';
import { hexlify, JsonRpcProvider, Wallet } from 'ethers';
import { afterEach, describe, expect, it } from 'vitest';
import { NETWORKS } from '../../src/config.js';
import { requireSelectedNetwork, sendAndWait } from '../../src/market/evm.js';

// Nothing listens here. A send that got as far as the network would fail with a connection error.
const NOWHERE = 'http://127.0.0.1:9';

// A key made for this run and never funded.
const walletOn = (chainId: number): Wallet =>
  new Wallet(hexlify(randomBytes(32)), new JsonRpcProvider(NOWHERE, chainId, { staticNetwork: true }));

describe('the network a transaction may be signed for', () => {
  const before = process.env.STAKEOUT_NETWORK;
  afterEach(() => {
    if (before === undefined) delete process.env.STAKEOUT_NETWORK;
    else process.env.STAKEOUT_NETWORK = before;
  });

  it('is testnet unless mainnet is selected by name', () => {
    delete process.env.STAKEOUT_NETWORK;
    expect(() => requireSelectedNetwork(BigInt(NETWORKS.testnet.chainId))).not.toThrow();
    expect(() => requireSelectedNetwork(BigInt(NETWORKS.mainnet.chainId))).toThrow(/refusing to sign/);
    expect(() => requireSelectedNetwork(1n)).toThrow(/refusing to sign/);

    process.env.STAKEOUT_NETWORK = 'mainnet';
    expect(() => requireSelectedNetwork(BigInt(NETWORKS.mainnet.chainId))).not.toThrow();
    expect(() => requireSelectedNetwork(BigInt(NETWORKS.testnet.chainId))).toThrow(/refusing to sign/);
  });

  it('stops a wallet connected to mainnet before anything is read or signed', async () => {
    delete process.env.STAKEOUT_NETWORK;
    const send = sendAndWait(walletOn(NETWORKS.mainnet.chainId), { to: '0x' + '11'.repeat(20), value: 1n, gasLimit: 30_000n });
    // The refusal comes first: had it reached the node, the error would be about the connection.
    await expect(send).rejects.toThrow(/refusing to sign: the wallet is connected to chain 295/);
  });
});
