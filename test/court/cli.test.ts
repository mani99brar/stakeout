import { describe, expect, it } from 'vitest';
import { describePlan, ethToWei, many, one, parseArgs } from '../../src/court/cli.js';

describe('script arguments', () => {
  it('reads values, repeated values and flags', () => {
    const args = parseArgs(['--send', '--from', '0xabc', '--evidence', 'a|https://x', '--evidence', 'b|https://y'], ['send']);
    expect(args.flags.has('send')).toBe(true);
    expect(one(args, 'from')).toBe('0xabc');
    expect(many(args, 'evidence')).toEqual(['a|https://x', 'b|https://y']);
    expect(one(args, 'missing')).toBeUndefined();
  });

  it('refuses a stray word, a missing value and a repeated single value', () => {
    expect(() => parseArgs(['send'], ['send'])).toThrow(/unexpected/);
    expect(() => parseArgs(['--from'], ['send'])).toThrow(/needs a value/);
    expect(() => one(parseArgs(['--from', 'a', '--from', 'b'], []), 'from')).toThrow(/more than once/);
  });

  it('does not send unless --send is there', () => {
    expect(parseArgs(['--from', '0xabc'], ['send']).flags.has('send')).toBe(false);
  });
});

describe('amounts', () => {
  it('turns ETH on the command line into wei', () => {
    expect(ethToWei('0.002', 'bond')).toBe(2_000_000_000_000_000n);
    expect(ethToWei('1', 'bond')).toBe(10n ** 18n);
  });

  it('refuses anything that is not a plain amount', () => {
    for (const bad of ['-1', '1e18', '0x10', '1,5', '', 'abc', '0.0000000000000000001']) {
      expect(() => ethToWei(bad, 'bond'), bad).toThrow(/amount in ETH/);
    }
  });
});

describe('the plan printout', () => {
  it('names every transaction with its value, and totals value plus gas', () => {
    const text = describePlan(
      '0xFrom',
      [
        { what: 'Deploy', to: '(new contract)', call: 'constructor()', valueWei: 0n, gas: 1_000_000n },
        { what: 'Post bond', to: '0xTo', call: 'postBond()', valueWei: 2_000_000_000_000_000n },
      ],
      1_000_000_000n,
    );
    expect(text).toContain('From 0xFrom on Arbitrum Sepolia (chain 421614), 2 transaction(s):');
    expect(text).toContain('1. Deploy');
    expect(text).toContain('value: 0.002 ETH (2000000000000000 wei)');
    expect(text).toContain('gas:   not estimated');
    expect(text).toContain('Total leaving the account: about 0.003 ETH');
  });
});
