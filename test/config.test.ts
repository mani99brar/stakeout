import { describe, expect, it } from 'vitest';
import { longZero, NETWORKS } from '../src/config.js';

describe('config', () => {
  it('turns a Hedera id into a long-zero address', () => {
    expect(longZero('0.0.456858')).toBe('0x000000000000000000000000000000000006f89a');
  });
  it('rejects anything that is not 0.0.N', () => {
    expect(() => longZero('0x1234')).toThrow();
  });
  it('keeps testnet and mainnet apart', () => {
    expect(NETWORKS.testnet.chainId).toBe(296);
    expect(NETWORKS.mainnet.chainId).toBe(295);
  });
});
