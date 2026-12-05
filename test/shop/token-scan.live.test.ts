// Reads the real testnet mirror node; runs only with STAKEOUT_LIVE=1. Sends nothing.
import { describe, expect, it } from 'vitest';
import { NETWORKS } from '../../src/config.js';
import { makeTokenScan } from '../../src/shop/token-scan.js';

describe('token key scan, live', () => {
  it('scans testnet USDC and its state 7 days ago, and finds an unknown token unknown', async () => {
    const scan = makeTokenScan({ network: 'testnet' });
    const usdc = NETWORKS.testnet.tokens.usdc;
    const out = await scan(usdc);
    expect(out.token).toMatchObject({ id: usdc, url: `https://hashscan.io/testnet/token/${usdc}` });
    expect(out.changedLately.existedThen).toBe(true);
    expect(out.findings.length).toBeGreaterThan(0);
    await expect(scan('0.0.999999999')).rejects.toMatchObject({ status: 404 });
  });
});
