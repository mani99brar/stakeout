import { Interface } from 'ethers';
import { describe, expect, it } from 'vitest';
import { answerFromCode, ANSWER_CODE, MARKET_ABI, MARKET_WRITE_FUNCTIONS, phaseFromCode } from '../../src/market/abi.js';
import { checkRoles, readMarketArtifact } from '../../src/market/deploy.js';

const written = new Interface(MARKET_ABI);

describe('market interface', () => {
  it('maps answers and phases to the contract codes', () => {
    expect(ANSWER_CODE).toEqual({ yes: 1, no: 2, void: 3 });
    expect([0, 1, 2, 3].map(answerFromCode)).toEqual([null, 'yes', 'no', 'void']);
    expect([0n, 1n, 2n, 3n, 4n, 5n].map(phaseFromCode)).toEqual(['none', 'open', 'proposed', 'challenged', 'final', 'expired']);
    expect(() => answerFromCode(4)).toThrow();
    expect(() => phaseFromCode(6)).toThrow();
  });

  it('lists every function that changes state, and no way to withdraw', () => {
    const writes: string[] = [];
    written.forEachFunction((f) => {
      if (f.stateMutability !== 'view' && f.stateMutability !== 'pure') writes.push(f.name);
    });
    expect(writes.sort()).toEqual([...MARKET_WRITE_FUNCTIONS].sort());
  });
});

// Compiled output is not kept in the repository, so this part runs only after `forge build`.
const artifact = readMarketArtifact();

describe.skipIf(!artifact)('market interface against the compiled contract', () => {
  const compiled = new Interface(artifact?.abi ?? []);

  const signatures = (iface: Interface): { functions: string[]; events: string[]; errors: string[] } => {
    const functions: string[] = [];
    const events: string[] = [];
    const errors: string[] = [];
    iface.forEachFunction((f) => functions.push(`${f.format('sighash')} ${f.stateMutability} -> ${f.outputs.map((o) => o.type).join(',')}`));
    iface.forEachEvent((e) => events.push(e.format('sighash') + ' ' + e.inputs.map((i) => (i.indexed ? 'i' : '-')).join('')));
    iface.forEachError((e) => errors.push(e.format('sighash')));
    return { functions: functions.sort(), events: events.sort(), errors: errors.sort() };
  };

  it('has the same functions, events and errors as the hand-written interface', () => {
    expect(signatures(written)).toEqual(signatures(compiled));
  });

  it('has the same constructor', () => {
    const types = (iface: Interface): string[] => iface.deploy.inputs.map((i) => i.type);
    expect(types(written)).toEqual(types(compiled));
    expect(written.deploy.payable).toBe(compiled.deploy.payable);
  });
});

describe('role checks before deployment', () => {
  const a = '0x00000000000000000000000000000000000000a1';
  const b = '0x00000000000000000000000000000000000000b2';
  const c = '0x00000000000000000000000000000000000000c3';

  it('accepts three accounts, and one account as both arbitrator and owner', () => {
    const lower = (r: { agent: string; arbitrator: string; owner: string }): string[] =>
      [r.agent, r.arbitrator, r.owner].map((x) => x.toLowerCase());
    expect(lower(checkRoles({ agent: a, arbitrator: b, owner: c }))).toEqual([a, b, c]);
    expect(lower(checkRoles({ agent: a, arbitrator: b, owner: b }))).toEqual([a, b, b]);
  });

  it('refuses an agent that holds a second role, in any letter case', () => {
    expect(() => checkRoles({ agent: a, arbitrator: a, owner: c })).toThrow(/agent cannot also be/);
    expect(() => checkRoles({ agent: a, arbitrator: b, owner: checkRoles({ agent: a, arbitrator: b, owner: c }).agent })).toThrow(
      /agent cannot also be/,
    );
  });

  it('refuses the zero address and anything that is not an address', () => {
    const zero = '0x0000000000000000000000000000000000000000';
    expect(() => checkRoles({ agent: zero, arbitrator: b, owner: c })).toThrow(/zero address/);
    expect(() => checkRoles({ agent: a, arbitrator: '0.0.123', owner: c })).toThrow();
  });
});
