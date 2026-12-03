import { existsSync, readFileSync } from 'node:fs';
import { AbiCoder, Interface, JsonRpcProvider, type JsonRpcError, type JsonRpcPayload, type JsonRpcResult } from 'ethers';
import { describe, expect, it } from 'vitest';
import { KLEROS_CORE_ABI, LEASH_DISPUTE_ABI } from '../../src/court/abi.js';
import { assertArbitrumSepolia, courtExtraData, courtProblems, readCase, readCourt, type CourtFacts } from '../../src/court/chain.js';
import { ARBITRUM_SEPOLIA } from '../../src/court/config.js';

/**
 * A node that answers from a table and never touches the network. Like a real node it refuses a call to
 * an address or function it does not have, so a wrong address or selector fails the test.
 */
class FakeNode extends JsonRpcProvider {
  constructor(
    private readonly chainId: number,
    private readonly calls: Record<string, Record<string, string>> = {},
  ) {
    super('http://fake.invalid', ARBITRUM_SEPOLIA.chainId, { staticNetwork: true, batchMaxCount: 1 });
  }

  // ethers types this as results only, but reads an entry with an `error` field as the node refusing.
  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
    const list = Array.isArray(payload) ? payload : [payload];
    const answers: (JsonRpcResult | JsonRpcError)[] = list.map((p) => {
      if (p.method === 'eth_chainId') return { id: p.id, result: `0x${this.chainId.toString(16)}` };
      if (p.method === 'eth_call') {
        const tx = (p.params as [{ to: string; data: string }])[0];
        const answer = this.calls[tx.to.toLowerCase()]?.[tx.data.slice(0, 10)];
        if (answer !== undefined) return { id: p.id, result: answer };
        return { id: p.id, error: { code: 3, message: 'execution reverted', data: '0x' } };
      }
      return { id: p.id, error: { code: -32601, message: `method ${p.method} not available` } };
    });
    return answers as JsonRpcResult[];
  }
}

const core = new Interface(KLEROS_CORE_ABI);
const leash = new Interface(LEASH_DISPUTE_ABI);
const sel = (iface: Interface, name: string): string => iface.getFunction(name)!.selector;

describe('the extra data', () => {
  it('is the 96-byte form the court reads as court 8, three jurors, kit 1', () => {
    const data = courtExtraData();
    expect(data).toBe(`0x${'8'.padStart(64, '0')}${'3'.padStart(64, '0')}${'1'.padStart(64, '0')}`);
    expect(AbiCoder.defaultAbiCoder().decode(['uint256', 'uint256', 'uint256'], data)).toEqual([8n, 3n, 1n]);
  });
});

describe('the chain guard', () => {
  it('accepts Arbitrum Sepolia', async () => {
    await expect(assertArbitrumSepolia(new FakeNode(421614))).resolves.toBeUndefined();
  });

  it('refuses Arbitrum One and both Hedera networks, whatever the script was told', async () => {
    for (const chainId of [42161, 295, 296, 1]) {
      await expect(assertArbitrumSepolia(new FakeNode(chainId))).rejects.toThrow(/only talk to Arbitrum Sepolia/);
    }
  });
});

describe('reading the court', () => {
  const facts: CourtFacts = { version: '0.10.0', paused: false, feeForJuror: 270000000000000n, disabled: false, kitSupported: true, arbitrationCost: 810000000000000n };

  it('finds nothing wrong with the court as it was when this was written', () => {
    expect(courtProblems(facts)).toEqual([]);
  });

  it('catches extra data that would send the case to another court', () => {
    // The general court's fee for three jurors: what a too-short extra data silently costs.
    expect(courtProblems({ ...facts, arbitrationCost: 30000000000000n }).join()).toMatch(/another court/);
  });

  it('catches a paused or disabled court and an unsupported kit', () => {
    expect(courtProblems({ ...facts, paused: true }).join()).toMatch(/paused/);
    expect(courtProblems({ ...facts, disabled: true }).join()).toMatch(/disabled/);
    expect(courtProblems({ ...facts, kitSupported: false }).join()).toMatch(/dispute kit/);
  });

  it('decodes the court contract answers', async () => {
    const node = new FakeNode(421614, {
      [ARBITRUM_SEPOLIA.klerosCore.toLowerCase()]: {
        [sel(core, 'version')]: core.encodeFunctionResult('version', ['0.10.0']),
        [sel(core, 'paused')]: core.encodeFunctionResult('paused', [false]),
        [sel(core, 'courts')]: core.encodeFunctionResult('courts', [7, true, 11000n * 10n ** 18n, 170, 270000000000000n, 7, false]),
        [sel(core, 'isSupported')]: core.encodeFunctionResult('isSupported', [true]),
        [sel(core, 'arbitrationCost')]: core.encodeFunctionResult('arbitrationCost', [810000000000000n]),
      },
    });
    expect(await readCourt(node)).toEqual(facts);
  });
});

describe('reading a case', () => {
  const arbitrable = '0x00000000000000000000000000000000000000AA';
  const caseAnswer = (outcome: number, ruling: bigint, ruledAt: number): string =>
    leash.encodeFunctionResult('cases', [
      '0x00000000000000000000000000000000000000c1',
      outcome,
      1796200000,
      ruledAt,
      2000000000000000n,
      500000000000000n,
      810000000000000n,
      ruling,
      206,
      `0x${'ab'.repeat(32)}`,
      'leash-7',
    ]);

  it('turns the contract record into a case record', async () => {
    const node = new FakeNode(421614, { [arbitrable.toLowerCase()]: { [sel(leash, 'cases')]: caseAnswer(3, 2n, 1796202840) } });
    expect(await readCase(node, arbitrable, 226n)).toEqual({ arbitrable, disputeId: 226n, requestId: 'leash-7', outcome: 'broke', ruling: 2n, ruledAt: 1796202840 });
  });

  it('fails on an address that is not the contract', async () => {
    await expect(readCase(new FakeNode(421614), arbitrable, 226n)).rejects.toThrow();
  });
});

describe('the interface list', () => {
  const artifact = new URL('../../contracts/out/LeashDispute.sol/LeashDispute.json', import.meta.url);

  // Needs `forge build` in contracts/. Without the compiled contract there is nothing to compare against.
  it.skipIf(!existsSync(artifact))('matches the compiled contract, name for name and type for type', () => {
    const compiled = new Interface((JSON.parse(readFileSync(artifact, 'utf8')) as { abi: string[] }).abi);
    let checked = 0;
    leash.forEachFunction((fn) => {
      const real = compiled.getFunction(fn.name);
      expect(real, fn.name).not.toBeNull();
      expect(fn.format('full'), fn.name).toBe(real!.format('full'));
      checked++;
    });
    leash.forEachEvent((ev) => {
      const real = compiled.getEvent(ev.name);
      expect(real, ev.name).not.toBeNull();
      expect(ev.topicHash, ev.name).toBe(real!.topicHash);
      expect(ev.format('full').replace(/IArbitratorV2|address/g, 'A'), ev.name).toBe(real!.format('full').replace(/IArbitratorV2|address/g, 'A'));
      checked++;
    });
    expect(checked).toBe(LEASH_DISPUTE_ABI.length);
  });

  it('uses the five-argument DisputeRequest the test court indexes', () => {
    expect(leash.getEvent('DisputeRequest')!.topicHash).toBe('0x8bd32f430ff060e6bd204709b3790c9807987263d3230c580dc80b5f89e27186');
  });
});
