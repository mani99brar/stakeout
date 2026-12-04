// Read-only checks against the real court on Arbitrum Sepolia. Nothing here signs or sends.
// Run with: STAKEOUT_LIVE=1 npx vitest run test/court/court.live.test.ts
//
// Dispute 225 is a case another arbitrable filed in court 8 on 2 Dec 2026 and the court ruled 1. Reading it
// through the same interface list the relay uses proves the relay decodes the court's answers by name.
import { Contract, getAddress } from 'ethers';
import { describe, expect, it } from 'vitest';
import { KLEROS_CORE_ABI } from '../../src/court/abi.js';
import { courtProblems, readCourt } from '../../src/court/chain.js';
import { ARBITRUM_SEPOLIA } from '../../src/court/config.js';
import { arbitrumSepoliaProvider } from '../../src/court/sender.js';

describe('the court on Arbitrum Sepolia', () => {
  it('is the court the scripts expect: court 8, three jurors, version 0.10.0', async () => {
    const court = await readCourt(await arbitrumSepoliaProvider());
    console.log(`court: version ${court.version}, fee ${court.arbitrationCost} wei for three jurors`);
    expect(courtProblems(court)).toEqual([]);
    expect(court.version).toBe('0.10.0');
  });

  it("decodes a delivered ruling the way the relay reads it", async () => {
    const core = new Contract(ARBITRUM_SEPOLIA.klerosCore, KLEROS_CORE_ABI, await arbitrumSepoliaProvider());
    const d = (await core.getFunction('disputes')(225n)) as { courtID: bigint; arbitrated: string; period: bigint; ruled: boolean };
    const r = (await core.getFunction('currentRuling')(225n)) as { ruling: bigint; tied: boolean; overridden: boolean };
    expect(d.courtID).toBe(8n);
    expect(getAddress(d.arbitrated)).toMatch(/^0x4c36/i);
    expect(d.period).toBe(4n); // execution
    expect(d.ruled).toBe(true);
    expect(r.ruling).toBe(1n);
    expect(r.tied).toBe(false);
  });
});
