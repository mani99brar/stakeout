import { describe, expect, it } from 'vitest';
import { profileExternal } from '../../src/profile/external.js';
import { DefiLlama } from '../../src/watch/sources/defillama.js';
import { fakeNet, when } from '../watch/fake.js';

const NOW = Date.parse('2026-12-03T12:00:00Z');
const aave = { id: '1599', name: 'Aave V3', slug: 'aave-v3', address: '0x7fc6', category: 'Lending', chains: ['Ethereum', 'Base', 'Arbitrum', 'Plasma'], audits: '2', listedAt: 1648776877, parentProtocol: 'parent#aave', tvl: 13_807_406_201, change_1d: -5.6, change_7d: -10.4, chainTvls: { Ethereum: 9e9, Base: 1e9, Arbitrum: 8e8 } };
const dead = { id: '9001', name: 'Gone Finance', slug: 'gone-finance', address: null, category: 'Lending', chains: ['Base'], audits: '0', listedAt: 1790000000, tvl: 12_000, change_1d: null, change_7d: null };
const solana = { id: '9002', name: 'Elsewhere', slug: 'elsewhere', address: null, category: 'Dexs', chains: ['Solana'], audits: '1', tvl: 5e8, change_1d: 0, change_7d: 0 };
const hacks = [
  { date: 1773273600, name: 'Aave V3', classification: 'Oracle', technique: 'Oracle Misconfiguration', amount: 862_000, chain: ['Ethereum'], defillamaId: '1599' },
  { date: 1795000000, name: 'Gone Finance', classification: 'Access Control', technique: 'Private Key Compromise', amount: 4_000_000, chain: ['Base'], defillamaId: '9001' },
];

function llama() {
  const net = fakeNet([
    when(['api.llama.fi/protocols'], [aave, dead, solana]),
    when(['api.llama.fi/hacks'], hacks),
    when(['api.llama.fi/summary/fees/aave-v3'], { total7d: 9_570_782 }),
  ]);
  return { net, llama: new DefiLlama(net.http) };
}

describe('profileExternal', () => {
  it('reads a big protocol on another chain and marks it as a read with no stake', async () => {
    const p = await profileExternal('aave-v3', llama().llama, undefined, () => NOW);
    expect(p.venue).toMatchObject({ id: 'ethereum:protocol:aave-v3', chain: 'ethereum', network: 'mainnet', kind: 'lending' });
    expect(p.hasStake).toBe(false);
    expect(p.stakeNote).toBe('I have no money there; this is a read, not a stake.');
    expect(p.summary).toContain('Its keys and contracts were not read');
    expect(p.factors.find((f) => f.key === 'contract-control')!.finding).toMatch(/^Not read\./);
    expect(p.factors.find((f) => f.key === 'history')!.finding).toContain('Aave V3: $862,000 on 2026-03-12');
    expect(p.factors.find((f) => f.key === 'history')!.finding).toContain('audit status field for it is "2" (a status code');
    expect(p.factors.find((f) => f.key === 'history')!.finding).not.toMatch(/lists \d+ audits?/); // the field is a code, not a count
    expect(p.factors.find((f) => f.key === 'activity')!.finding).toContain('(estimate)');
    for (const f of p.factors) expect(f.evidence.length).toBeGreaterThan(0);
    expect(p.scores.security).toBeLessThan(85); // never full marks for something whose keys were not read
    expect(['B', 'C']).toContain(p.grade);
  });

  it('grades D a protocol that was drained and has not recovered', async () => {
    const p = await profileExternal('gone-finance', llama().llama, undefined, () => NOW);
    expect(p.grade).toBe('D');
    expect(p.factors[0]!).toMatchObject({ key: 'history', concern: 'blocking' });
    expect(p.factors[0]!.finding).toContain('drained and has not recovered');
    expect(p.venue.chain).toBe('base');
  });

  it('says the hack history is unknown when the hacks list cannot be read', async () => {
    const net = fakeNet([when(['api.llama.fi/protocols'], [aave]), when(['api.llama.fi/hacks'], { message: 'rate limited' }), when(['api.llama.fi/summary/fees/aave-v3'], { total7d: 9_570_782 })]);
    const p = await profileExternal('aave-v3', new DefiLlama(net.http), undefined, () => NOW);
    const history = p.factors.find((f) => f.key === 'history')!;
    expect(history.finding).toContain('past exploits are unknown');
    expect(history.finding).not.toContain('No exploit is recorded');
    expect(history.concern).toBe('medium');
    expect(p.sourcesDown).toEqual(['defillama-hacks']);
    expect(p.basis.some((b) => b.score === 'security' && b.why.includes('hacks list could not be read'))).toBe(true);
  });

  it('does not call a protocol drained for a hack of its sibling, or when its locked value is unknown', async () => {
    const small = { ...dead, id: '9003', name: 'Small Sibling', slug: 'small-sibling', parentProtocol: 'parent#gone' };
    const siblingHack = { ...hacks[1]!, name: 'Big Sibling', defillamaId: '9004', parentProtocolId: 'parent#gone' };
    const unknown = { ...dead, id: '9005', name: 'No Figure', slug: 'no-figure', tvl: null };
    const net = fakeNet([when(['api.llama.fi/protocols'], [small, unknown]), when(['api.llama.fi/hacks'], [siblingHack, { ...hacks[1]!, name: 'No Figure', defillamaId: '9005' }])]);
    const l = new DefiLlama(net.http);
    const sibling = await profileExternal('small-sibling', l, undefined, () => NOW);
    expect(sibling.forcedD).toBe(false);
    // Nothing here reads which asset a deposit holds, so even a "steady" category is marked moving.
    const rwa = await profileExternal('rwa-thing', new DefiLlama(fakeNet([when(['api.llama.fi/protocols'], [{ ...aave, id: '9010', slug: 'rwa-thing', category: 'RWA' }]), when(['api.llama.fi/hacks'], [])]).http), undefined, () => NOW);
    expect(rwa.venue.exposure).toBe('moving');
    expect(sibling.factors.find((f) => f.key === 'history')!.finding).toContain('Big Sibling: $4.0M');
    expect(sibling.factors.find((f) => f.key === 'history')!.finding).not.toContain('drained');
    const noFigure = await profileExternal('no-figure', l, undefined, () => NOW);
    expect(noFigure.forcedD).toBe(false);
    expect(noFigure.factors.find((f) => f.key === 'history')!).toMatchObject({ concern: 'high' });
    expect(noFigure.factors.find((f) => f.key === 'history')!.finding).toContain('whether it recovered is unknown');
  });

  it('refuses what it cannot place', async () => {
    const l = llama().llama;
    await expect(profileExternal('nope', l)).rejects.toThrow(/lists no protocol/);
    await expect(profileExternal('elsewhere', l)).rejects.toThrow(/not on a chain this agent knows/);
    await expect(profileExternal('../hacks', l)).rejects.toThrow(/not a DefiLlama protocol slug/);
  });
});
