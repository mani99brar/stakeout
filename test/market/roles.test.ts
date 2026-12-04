import { describe, expect, it } from 'vitest';
import { roleProblems } from '../../src/market/roles.js';

const A = '0x' + 'a1'.repeat(20);
const O = '0x' + 'c3'.repeat(20);
const R = '0x' + 'd4'.repeat(20);

describe('the market contract roles checked at start', () => {
  it('agree when the contract names this key, the configured owner and arbitrator, whatever the letter case', () => {
    expect(roleProblems({ agent: A.toUpperCase().replace('0X', '0x'), owner: O, arbitrator: R }, { agent: A, owner: O, arbitrator: R })).toEqual([]);
  });

  it('name every role that differs', () => {
    const problems = roleProblems({ agent: O, owner: A, arbitrator: A }, { agent: A, owner: O, arbitrator: R });
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain('as its agent');
    expect(problems[1]).toContain('as its owner');
    expect(problems[2]).toContain('as its arbitrator');
  });

  it('refuse a role that cannot be compared', () => {
    expect(roleProblems({ agent: A, owner: O, arbitrator: R }, { agent: A, owner: null, arbitrator: R })).toEqual(['the owner account set for the agent has no EVM address to compare']);
  });
});
