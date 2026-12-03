import { describe, expect, it } from 'vitest';
import { describePlan, ethToWei, many, one, parseArgs, valueWithinShown } from '../../src/court/cli.js';

describe('script arguments', () => {
  it('reads values, repeated values and flags', () => {
    const args = parseArgs(['--send', '--from', '0xabc', '--evidence', 'a|https://x', '--evidence', 'b|https://y'], ['send'], ['from', 'evidence']);
    expect(args.flags.has('send')).toBe(true);
    expect(one(args, 'from')).toBe('0xabc');
    expect(many(args, 'evidence')).toEqual(['a|https://x', 'b|https://y']);
    expect(one(args, 'missing')).toBeUndefined();
  });

  it('refuses a stray word, a missing value and a repeated single value', () => {
    expect(() => parseArgs(['send'], ['send'], [])).toThrow(/unexpected/);
    expect(() => parseArgs(['--from'], ['send'], ['from'])).toThrow(/needs a value/);
    expect(() => one(parseArgs(['--from', 'a', '--from', 'b'], [], ['from']), 'from')).toThrow(/more than once/);
  });

  it('refuses a misspelled option instead of falling back to a default', () => {
    expect(() => parseArgs(['--post-bnod', '0'], ['send'], ['post-bond'])).toThrow(/unknown option: --post-bnod/);
    expect(() => parseArgs(['--sned'], ['send'], ['post-bond'])).toThrow(/unknown option: --sned/);
  });

  it('refuses an option where a value should be, and keeps an empty value as given', () => {
    expect(() => parseArgs(['--post-bond', '--send'], ['send'], ['post-bond'])).toThrow(/--post-bond needs a value/);
    expect(one(parseArgs(['--post-bond', ''], ['send'], ['post-bond']), 'post-bond')).toBe('');
    expect(() => ethToWei('', 'post-bond')).toThrow(/amount in ETH/);
  });

  it('does not send unless --send is there', () => {
    expect(parseArgs(['--from', '0xabc'], ['send'], ['from']).flags.has('send')).toBe(false);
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

describe('a cost read again just before sending', () => {
  const shown = 1_310_000_000_000_000n; // a 0.00081 ETH fee plus a 0.0005 ETH deposit

  it('is sent as it is when unchanged or lower', () => {
    expect(valueWithinShown(shown, shown, 'the filing cost')).toBe(shown);
    expect(valueWithinShown(shown, shown - 1n, 'the filing cost')).toBe(shown - 1n);
  });

  it('is never sent when it rose above what was shown', () => {
    expect(() => valueWithinShown(shown, 10_500_000_000_000_000n, 'the filing cost')).toThrow(/the filing cost rose from 0.00131 ETH .* to 0.0105 ETH .*Nothing was sent/);
    expect(() => valueWithinShown(shown, shown + 1n, 'the filing cost')).toThrow(/rose/);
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
