import type { JsonRpcProvider } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The keyring is replaced by a stand-in that only records that it was asked. No key exists in this test.
const loadKey = vi.hoisted(() =>
  vi.fn((): string => {
    throw new Error('the keyring was asked');
  }),
);
vi.mock('../../../src/keys.js', () => ({ KEY_NAMES: { agent: 'agent-entry' }, loadKey }));

const { baseWalletFromKeyring } = await import('../../../src/chains/base/provider.js');
const provider = {} as JsonRpcProvider; // never used: every path below stops before a wallet exists

afterEach(() => {
  vi.unstubAllEnvs();
  loadKey.mockClear();
});

describe('the Base wallet', () => {
  it('is not built in testnet mode, which is the default, and the keyring is not asked', () => {
    for (const mode of [undefined, 'testnet']) {
      vi.stubEnv('STAKEOUT_NETWORK', mode);
      expect(() => baseWalletFromKeyring(provider)).toThrow(/STAKEOUT_NETWORK=mainnet/);
    }
    expect(loadKey).not.toHaveBeenCalled();
  });
  it('asks the keyring only once mainnet is selected outright', () => {
    vi.stubEnv('STAKEOUT_NETWORK', 'mainnet');
    expect(() => baseWalletFromKeyring(provider)).toThrow('the keyring was asked');
    expect(loadKey).toHaveBeenCalledExactlyOnceWith('agent-entry');
  });
});
