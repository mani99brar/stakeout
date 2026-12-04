// The fee figures measured on testnet, kept in dollars, and the HBAR a move must find in the account first.
import { describe, expect, it } from 'vitest';
import { callSteps, FEE_USD, hbarNeeded, hbarSpent, MEASURED_USD_PER_HBAR, NO_RATE_MARGIN, usdToTinybar } from '../../src/actions/fees.js';

const AT_MEASURE = { networkHbarUsd: MEASURED_USD_PER_HBAR, hbarUsd: MEASURED_USD_PER_HBAR };
const hbar = (tinybar: bigint): number => Number(tinybar) / 1e8;
const sale = callSteps([{ action: { kind: 'exit', venueId: 'hedera:token:0.0.1183558', fractionBps: 10_000, min: [{ token: 'HBAR', amount: 1n }] }, kind: 'token' }]);

describe('fees of a move', () => {
  it('charges a token sale about what testnet charged: 2.7 HBAR with its allowance, and 0.3 for the messages', () => {
    expect(hbar(hbarSpent(sale, AT_MEASURE))).toBeCloseTo(3.0, 1);
  });

  it('asks the account to hold what the swap\'s gas limit could cost once the allowance is paid, not the swap\'s usual charge', () => {
    // 0.3 for the messages, 1.02 for the allowance, then 1,800,000 gas at 173 tinybars: about 3.1 HBAR.
    expect(hbar(hbarNeeded(sale, AT_MEASURE))).toBeGreaterThan(0.3 + 1.02 + 3.1);
    // About 2.4 HBAR held, as on testnet when the swap was refused, is not enough.
    expect(hbarNeeded(sale, AT_MEASURE)).toBeGreaterThan(240_000_000n);
  });

  it('turns dollars into HBAR at the network rate, and at the pool price with a margin when the rate is unknown', () => {
    expect(usdToTinybar(FEE_USD.allowance, AT_MEASURE)).toBe(102_000_000n);
    // HBAR doubled: the same dollar fee is half the HBAR.
    expect(usdToTinybar(FEE_USD.allowance, { networkHbarUsd: 2 * MEASURED_USD_PER_HBAR, hbarUsd: 1 })).toBe(51_000_000n);
    expect(hbar(usdToTinybar(FEE_USD.allowance, { hbarUsd: MEASURED_USD_PER_HBAR }))).toBeCloseTo(1.02 * NO_RATE_MARGIN, 6);
  });

  it('counts HBAR a swap pays out as there for the step after it, and HBAR a step sends as needed', () => {
    const entry = callSteps([
      { action: { kind: 'swap', venueId: 'p', give: { token: '0.0.456858', amount: 100n }, min: { token: 'HBAR', amount: 1_000n * 100_000_000n } }, kind: 'pool' },
      { action: { kind: 'enter', venueId: 'p', give: [{ token: '0.0.456858', amount: 100n }, { token: 'HBAR', amount: 1_000n * 100_000_000n }], min: [] }, kind: 'pool' },
    ]);
    // The 1,000 HBAR the position takes comes from the swap: the account need not hold it beforehand.
    expect(hbar(hbarNeeded(entry, AT_MEASURE))).toBeLessThan(15);
    // The entry is about 6.0 HBAR all in, with the venue's charge for a new position, and 0.3 for the messages,
    // and 1.02 more for taking back what the position left of its USDC allowance.
    expect(hbar(hbarSpent(entry, AT_MEASURE))).toBeCloseTo(6.3 + 1.02, 1);
  });

  it('counts taking back an allowance the position left over as spent, and not the swap\'s, which follows only a failure', () => {
    const position = callSteps([{ action: { kind: 'enter', venueId: 'p', give: [{ token: '0.0.456858', amount: 100n }], min: [] }, kind: 'pool' }]);
    // 0.3 messages, 1.02 allowance, 1.24 mint, 1.02 venue charge, 1.02 take-back.
    expect(hbar(hbarSpent(position, AT_MEASURE))).toBeCloseTo(0.3 + 1.02 + 1.24 + 1.02 + 1.02, 2);
    const swap = callSteps([{ action: { kind: 'swap', venueId: 'p', give: { token: '0.0.456858', amount: 100n }, min: { token: '0.0.731861', amount: 1n } }, kind: 'pool' }]);
    expect(hbar(hbarSpent(swap, AT_MEASURE))).toBeCloseTo(0.3 + 1.02 + 0.4, 2);
  });
});
