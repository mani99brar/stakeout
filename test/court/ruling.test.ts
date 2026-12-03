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
    const result = rulingMessage(base, base);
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
    const broke: CaseRecord = { ...base, outcome: 'broke', ruling: 2n, rulingTx: '0xabc' };
    const result = rulingMessage(broke, broke);
    expect(result.ok && result.message.upheld).toBe(false);
    expect(result.ok && result.message.note).toContain('the agent broke its promise');
    expect(result.ok && result.message.note).toContain('https://sepolia.arbiscan.io/tx/0xabc');
  });

  it('gives no message for a refusal, and says why', () => {
    const refused: CaseRecord = { ...base, outcome: 'refused', ruling: 0n };
    const result = rulingMessage(refused, refused);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.why).toMatch(/refused to arbitrate[\s\S]*Nothing was decided/);
  });

  it('gives no message before the court has delivered its ruling', () => {
    expect(rulingMessage({ ...base, outcome: 'pending', ruling: 0n, ruledAt: 0 }, base)).toEqual({ ok: false, why: expect.stringContaining('no delivered ruling') });
    expect(rulingMessage({ ...base, outcome: 'none', ruledAt: 0 }, base).ok).toBe(false);
    expect(rulingMessage({ ...base, ruledAt: 0 }, base).ok).toBe(false);
  });

  it('gives no message when the recorded outcome and the court\'s number disagree', () => {
    for (const record of [
      { ...base, outcome: 'broke', ruling: 1n },
      { ...base, outcome: 'kept', ruling: 2n },
      { ...base, outcome: 'kept', ruling: 0n },
      { ...base, outcome: 'broke', ruling: 3n },
    ] satisfies CaseRecord[]) {
      const result = rulingMessage(record, record);
      expect(result.ok, `${record.outcome} ${record.ruling}`).toBe(false);
      expect(!result.ok && result.why).toContain('do not agree');
    }
  });

  it('gives no message for a kept ruling once a later case about the same request is in court or decided', () => {
    const later = { ...base, disputeId: 230n };
    for (const outcome of ['pending', 'kept', 'broke'] as const) {
      const result = rulingMessage(base, { ...later, outcome });
      expect(result.ok, outcome).toBe(false);
      expect(!result.ok && result.why).toMatch(/dispute 226 is not the latest case about request leash-7: dispute 230 was filed later/);
    }
    // The later case itself is the one that speaks for the request.
    const brokeLater: CaseRecord = { ...later, outcome: 'broke', ruling: 2n };
    const result = rulingMessage(brokeLater, brokeLater);
    expect(result.ok && result.message.upheld).toBe(false);
  });

  it('lets a kept ruling stand when the only later case was refused, which decided nothing', () => {
    const result = rulingMessage(base, { ...base, disputeId: 230n, outcome: 'refused' });
    expect(result.ok && result.message.upheld).toBe(true);
  });

  it('gives no message when the latest case the contract names is about another request', () => {
    const result = rulingMessage(base, { disputeId: 230n, requestId: 'leash-8', outcome: 'refused' });
    expect(result.ok).toBe(false);
  });

  it('reads outcomes in the contract order', () => {
    expect(OUTCOMES).toEqual(['none', 'pending', 'kept', 'broke', 'refused']);
    expect(outcomeFromChain(3n)).toBe('broke');
    expect(() => outcomeFromChain(5n)).toThrow();
  });
});
