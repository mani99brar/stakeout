// The relay reads a case from the court contract and from the court, and prints the ruling message for
// Hedera. These tests answer its reads from a table, the way Arbitrum Sepolia would, and check the message
// that comes out against the public log's own schema.
import { getAddress, id, Interface, JsonRpcProvider, toBeHex, zeroPadValue, type JsonRpcError, type JsonRpcPayload, type JsonRpcResult } from 'ethers';
import { describe, expect, it } from 'vitest';
import { KLEROS_CORE_ABI, LEASH_DISPUTE_ABI } from '../../src/court/abi.js';
import { courtExtraData } from '../../src/court/chain.js';
import { ARBITRUM_SEPOLIA } from '../../src/court/config.js';
import { relayedRuling } from '../../src/court/post.js';
import { readRelay } from '../../src/court/relay.js';
import { readCourtRuling, RULING_TAG } from '../../src/court/ruling.js';
import { LogMessageSchema } from '../../src/log/schema.js';

const CONTRACT = getAddress('0x00000000000000000000000000000000000000aa');
const CORE = ARBITRUM_SEPOLIA.klerosCore;
const CHALLENGER = '0x00000000000000000000000000000000000000c1';
const RULING_TX = `0x${'cd'.repeat(32)}`;
const REQUEST = 'leash-v2-22a80c385454';

const leash = new Interface(LEASH_DISPUTE_ABI);
const core = new Interface(KLEROS_CORE_ABI);

/**
 * A node that answers eth_call by the exact call data, so a read of the wrong dispute or the wrong request
 * finds nothing. Like a real node it reverts a call it has no answer for.
 */
class FakeNode extends JsonRpcProvider {
  calls = new Map<string, string>();
  code = new Map<string, string>();
  logs: { address: string; topics: string[]; data: string; transactionHash: string }[] = [];
  logsFail = false;

  constructor() {
    super('http://fake.invalid', ARBITRUM_SEPOLIA.chainId, { staticNetwork: true, batchMaxCount: 1 });
  }

  answer(to: string, data: string, result: string): this {
    this.calls.set(`${to.toLowerCase()}:${data.toLowerCase()}`, result);
    return this;
  }

  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
    const list = Array.isArray(payload) ? payload : [payload];
    const answers: (JsonRpcResult | JsonRpcError)[] = list.map((p) => {
      const params = p.params as unknown[];
      switch (p.method) {
        case 'eth_chainId':
          return { id: p.id, result: toBeHex(ARBITRUM_SEPOLIA.chainId) };
        case 'eth_blockNumber':
          return { id: p.id, result: toBeHex(20_000_000) };
        case 'eth_getCode':
          return { id: p.id, result: this.code.get(String(params[0]).toLowerCase()) ?? '0x' };
        case 'eth_call': {
          const tx = params[0] as { to: string; data: string };
          const result = this.calls.get(`${tx.to.toLowerCase()}:${tx.data.toLowerCase()}`);
          return result === undefined ? { id: p.id, error: { code: 3, message: 'execution reverted', data: '0x' } } : { id: p.id, result };
        }
        case 'eth_getLogs': {
          if (this.logsFail) return { id: p.id, error: { code: -32000, message: 'block range too large' } };
          const filter = params[0] as { address: string; topics: (string | null)[] };
          const found = this.logs.filter((l) => l.address.toLowerCase() === filter.address.toLowerCase() && filter.topics.every((t, i) => t === null || t === l.topics[i]));
          return {
            id: p.id,
            result: found.map((l, i) => ({
              ...l,
              blockNumber: toBeHex(19_000_000),
              blockHash: `0x${'11'.repeat(32)}`,
              transactionIndex: '0x0',
              logIndex: toBeHex(i),
              removed: false,
            })),
          };
        }
        default:
          return { id: p.id, error: { code: -32601, message: `method ${p.method} not available` } };
      }
    });
    return answers as JsonRpcResult[];
  }
}

// The contract's Outcome enum: 0 none, 1 pending, 2 kept, 3 broke, 4 refused.
const OUTCOME = { pending: 1, kept: 2, broke: 3, refused: 4 } as const;

interface CaseSetup {
  disputeId: bigint;
  outcome: keyof typeof OUTCOME;
  ruling: bigint;
  requestId?: string;
}

/** A court contract as court-deploy.ts makes it, holding the given cases, with the court's view of each. */
function node(cases: CaseSetup[], court: { ruled?: boolean; finalRuling?: bigint; period?: number } = {}): FakeNode {
  const n = new FakeNode();
  n.code.set(CONTRACT.toLowerCase(), '0x6080');
  n.answer(CONTRACT, leash.encodeFunctionData('arbitrator'), leash.encodeFunctionResult('arbitrator', [CORE]));
  n.answer(CONTRACT, leash.encodeFunctionData('arbitratorExtraData'), leash.encodeFunctionResult('arbitratorExtraData', [courtExtraData()]));
  const latest = new Map<string, bigint>();
  for (const c of cases) {
    const requestId = c.requestId ?? REQUEST;
    const decided = c.outcome !== 'pending';
    n.answer(
      CONTRACT,
      leash.encodeFunctionData('cases', [c.disputeId]),
      leash.encodeFunctionResult('cases', [CHALLENGER, OUTCOME[c.outcome], 1796342400, decided ? 1796347200 : 0, 2n * 10n ** 15n, 5n * 10n ** 14n, 81n * 10n ** 13n, c.ruling, 205, id(requestId), requestId]),
    );
    const ruled = court.ruled ?? decided;
    n.answer(CORE, core.encodeFunctionData('disputes', [c.disputeId]), core.encodeFunctionResult('disputes', [8, CONTRACT, court.period ?? (ruled ? 4 : 2), ruled, 1796347000]));
    n.answer(CORE, core.encodeFunctionData('currentRuling', [c.disputeId]), core.encodeFunctionResult('currentRuling', [court.finalRuling ?? c.ruling, false, false]));
    if (decided) {
      n.logs.push({
        address: CONTRACT,
        topics: [id('Ruling(address,uint256,uint256)'), zeroPadValue(CORE, 32), toBeHex(c.disputeId, 32)],
        data: toBeHex(c.ruling, 32),
        transactionHash: RULING_TX,
      });
    }
    latest.set(requestId, c.disputeId);
  }
  for (const [requestId, disputeId] of latest) {
    const state = cases.find((c) => c.disputeId === disputeId)!.outcome;
    const requestState = state === 'pending' ? 1 : state === 'broke' ? 2 : 0;
    n.answer(CONTRACT, leash.encodeFunctionData('requestStatus', [requestId]), leash.encodeFunctionResult('requestStatus', [requestState, true, disputeId]));
  }
  return n;
}

describe('the relay, against the court contract and the court', () => {
  it('prints a message the public log accepts for each of the three outcomes, naming the court and the dispute', async () => {
    const cases = [
      { outcome: 'kept', ruling: 1n, upheld: true },
      { outcome: 'broke', ruling: 2n, upheld: false },
      { outcome: 'refused', ruling: 0n, upheld: true },
    ] as const;
    for (const c of cases) {
      const read = await readRelay(node([{ disputeId: 240n, outcome: c.outcome, ruling: c.ruling }]), CONTRACT, { disputeId: 240n });
      if (!read.result.ok) throw new Error(read.result.why);
      const message = read.result.message;
      // As court-relay.ts prints it: one line of JSON, which court-post.ts reads back.
      const line = JSON.stringify(LogMessageSchema.parse(JSON.parse(JSON.stringify(message))));
      expect(relayedRuling(line).ruling).toEqual({ outcome: c.outcome, disputeId: 240n, ruling: c.ruling, chainId: 421614, contract: CONTRACT });
      expect(message).toMatchObject({ v: 1, type: 'ruling', proposalId: REQUEST, upheld: c.upheld, at: '2026-12-04T01:20:00.000Z' });
      expect(message.note.startsWith(`${RULING_TAG} outcome=${c.outcome} dispute=240 ruling=${c.ruling} chain=421614 contract=${CONTRACT} | `)).toBe(true);
      expect(message.note).toContain('(dispute 240,');
      expect(message.note).toContain(`https://sepolia.arbiscan.io/tx/${RULING_TX}`);
      expect(message.note).toContain('https://v2-testnet.kleros.builders/#/cases/240/overview');
      expect(readCourtRuling(message.note)?.outcome).toBe(c.outcome);
      expect(read.disputeId).toBe(240n);
    }
  });

  it('finds the case by its request id too', async () => {
    const read = await readRelay(node([{ disputeId: 241n, outcome: 'broke', ruling: 2n }]), CONTRACT, { requestId: REQUEST });
    expect(read.result.ok && read.result.message.note.includes('dispute=241')).toBe(true);
  });

  it('still prints the message, without the link, when the public RPC will not look back for the ruling transaction', async () => {
    const n = node([{ disputeId: 240n, outcome: 'kept', ruling: 1n }]);
    n.logsFail = true;
    const read = await readRelay(n, CONTRACT, { disputeId: 240n });
    expect(read.result.ok && !read.result.message.note.includes('arbiscan')).toBe(true);
    expect(read.notes.join('\n')).toMatch(/could not look up the ruling transaction/);
  });

  it('prints nothing while the case is open, and says where the court stands', async () => {
    const read = await readRelay(node([{ disputeId: 240n, outcome: 'pending', ruling: 0n }], { period: 2, finalRuling: 1n, ruled: false }), CONTRACT, { disputeId: 240n });
    expect(read.result).toEqual({ ok: false, why: 'dispute 240 has no delivered ruling yet' });
    expect(read.notes.join('\n')).toMatch(/period "vote"/);
    expect(read.notes.join('\n')).toMatch(/not final while an appeal is possible/);
  });

  it('says so when no case was ever filed about a request', async () => {
    const n = node([]);
    n.answer(CONTRACT, leash.encodeFunctionData('requestStatus', ['leash-none']), leash.encodeFunctionResult('requestStatus', [0, false, 0]));
    const read = await readRelay(n, CONTRACT, { requestId: 'leash-none' });
    expect(read.result).toEqual({ ok: false, why: 'no case was ever filed about request leash-none' });
  });

  it("refuses to relay a ruling the court has not delivered, or one that differs from the court's own", async () => {
    await expect(readRelay(node([{ disputeId: 240n, outcome: 'kept', ruling: 1n }], { ruled: false }), CONTRACT, { disputeId: 240n })).rejects.toThrow(/has not delivered/);
    await expect(readRelay(node([{ disputeId: 240n, outcome: 'kept', ruling: 1n }], { finalRuling: 2n }), CONTRACT, { disputeId: 240n })).rejects.toThrow(/final ruling is 2/);
  });

  it('refuses a contract that answers to another arbitrator, files in another court, or is not there', async () => {
    const other = node([{ disputeId: 240n, outcome: 'kept', ruling: 1n }]);
    other.answer(CONTRACT, leash.encodeFunctionData('arbitrator'), leash.encodeFunctionResult('arbitrator', [CHALLENGER]));
    await expect(readRelay(other, CONTRACT, { disputeId: 240n })).rejects.toThrow(/not to the Kleros court/);

    const general = node([{ disputeId: 240n, outcome: 'kept', ruling: 1n }]);
    general.answer(CONTRACT, leash.encodeFunctionData('arbitratorExtraData'), leash.encodeFunctionResult('arbitratorExtraData', ['0x']));
    await expect(readRelay(general, CONTRACT, { disputeId: 240n })).rejects.toThrow(/does not send its cases to court 8/);

    await expect(readRelay(new FakeNode(), CONTRACT, { disputeId: 240n })).rejects.toThrow(/no contract/);
  });

  it('gives no message for an older case once a later one about the same request is in court', async () => {
    const read = await readRelay(
      node([
        { disputeId: 240n, outcome: 'kept', ruling: 1n },
        { disputeId: 250n, outcome: 'pending', ruling: 0n },
      ]),
      CONTRACT,
      { disputeId: 240n },
    );
    expect(read.result.ok).toBe(false);
    if (!read.result.ok) expect(read.result.why).toMatch(/not the latest case.*--dispute 250/);
  });
});
