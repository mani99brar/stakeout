import { describe, expect, it } from 'vitest';
import type { LogMessage } from '../../src/types.js';
import { OUTCOMES, outcomeFromChain, rulingMessage, type CaseRecord } from '../../src/court/ruling.js';

const base: CaseRecord = {
  arbitrable: '0x00000000000000000000000000000000000000AA',
  disputeId: 226n,
  requestId: 'leash-7',
  outcome: 'kept',
  ruling: 1n,
  ruledAt: Date.UTC(2026, 11, 2, 8, 52, 8) / 1000,
};

describe('the ruling message', () => {
  it('says the request is upheld when the jurors found the promise kept', () => {
    const result = rulingMessage(base);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const message: LogMessage = result.message; // it is a member of the shared log message type
    expect(message).toEqual({
      v: 1,
      type: 'ruling',
      proposalId: 'leash-7',
      upheld: true,
      note: expect.stringContaining('the agent kept its promise (dispute 226, ruling 1)'),
      at: '2026-12-02T08:52:08.000Z',
    });
    expect(result.message.note).toContain('https://v2-testnet.kleros.builders/#/cases/226/overview');
    expect(result.message.note).toContain(base.arbitrable);
  });

  it('says the request is not upheld when the jurors found the promise broken', () => {
    const result = rulingMessage({ ...base, outcome: 'broke', ruling: 2n, rulingTx: '0xabc' });
    expect(result.ok && result.message.upheld).toBe(false);
    expect(result.ok && result.message.note).toContain('the agent broke its promise');
    expect(result.ok && result.message.note).toContain('https://sepolia.arbiscan.io/tx/0xabc');
  });

  it('gives no message for a refusal, and says why', () => {
    const result = rulingMessage({ ...base, outcome: 'refused', ruling: 0n });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.why).toMatch(/refused to arbitrate[\s\S]*Nothing was decided/);
  });

  it('gives no message before the court has delivered its ruling', () => {
    expect(rulingMessage({ ...base, outcome: 'pending', ruling: 0n, ruledAt: 0 })).toEqual({ ok: false, why: expect.stringContaining('no delivered ruling') });
    expect(rulingMessage({ ...base, outcome: 'none', ruledAt: 0 }).ok).toBe(false);
    expect(rulingMessage({ ...base, ruledAt: 0 }).ok).toBe(false);
  });

  it('reads outcomes in the contract order', () => {
    expect(OUTCOMES).toEqual(['none', 'pending', 'kept', 'broke', 'refused']);
    expect(outcomeFromChain(3n)).toBe('broke');
    expect(() => outcomeFromChain(5n)).toThrow();
  });
});
