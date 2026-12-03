import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { challengePeriodFromEnv, keyNameFor, rolesFromEnv, txUrl } from '../../src/log/cli.js';
import { DEFAULT_CHALLENGE_PERIOD_MS } from '../../src/log/governance.js';
import { loadTopics, topicsFile } from '../../src/log/topics.js';

afterEach(() => vi.unstubAllEnvs());

describe('script settings', () => {
  it('takes the three role accounts from the environment and never guesses the owner or the arbitrator', () => {
    vi.stubEnv('STAKEOUT_OWNER_ACCOUNT', '0.0.1');
    vi.stubEnv('STAKEOUT_ARBITRATOR_ACCOUNT', '0.0.2');
    vi.stubEnv('STAKEOUT_AGENT_ACCOUNT', '0.0.3');
    expect(rolesFromEnv('mainnet')).toEqual({ owner: '0.0.1', arbitrator: '0.0.2', agent: '0.0.3' });
    vi.stubEnv('STAKEOUT_ARBITRATOR_ACCOUNT', '');
    expect(() => rolesFromEnv('mainnet')).toThrow(/STAKEOUT_ARBITRATOR_ACCOUNT/);
    vi.stubEnv('STAKEOUT_ARBITRATOR_ACCOUNT', 'the judge');
    expect(() => rolesFromEnv('mainnet')).toThrow(/STAKEOUT_ARBITRATOR_ACCOUNT/);
  });

  it('has no default key for the owner or the arbitrator', () => {
    vi.stubEnv('STAKEOUT_OWNER_KEY', '');
    expect(() => keyNameFor('owner')).toThrow(/STAKEOUT_OWNER_KEY/);
    vi.stubEnv('STAKEOUT_ARBITRATOR_KEY', '');
    expect(() => keyNameFor('arbitrator')).toThrow(/STAKEOUT_ARBITRATOR_KEY/);
    vi.stubEnv('STAKEOUT_ARBITRATOR_KEY', 'some-entry');
    expect(keyNameFor('arbitrator')).toBe('some-entry');
  });

  it('uses four hours as the challenge period unless told otherwise', () => {
    vi.stubEnv('STAKEOUT_CHALLENGE_PERIOD_MS', '');
    expect(challengePeriodFromEnv()).toBe(DEFAULT_CHALLENGE_PERIOD_MS);
    expect(DEFAULT_CHALLENGE_PERIOD_MS).toBe(14_400_000);
    vi.stubEnv('STAKEOUT_CHALLENGE_PERIOD_MS', '60000');
    expect(challengePeriodFromEnv()).toBe(60_000);
    vi.stubEnv('STAKEOUT_CHALLENGE_PERIOD_MS', 'soon');
    expect(() => challengePeriodFromEnv()).toThrow();
  });

  it('writes transaction links the way the explorer reads them', () => {
    expect(txUrl('testnet', '0.0.88@1640084590.665216882')).toBe('https://hashscan.io/testnet/transaction/0.0.88-1640084590-665216882');
  });
});

describe('topic ids', () => {
  const dir = (): string => mkdtempSync(join(tmpdir(), 'stakeout-topics-'));

  it('come from the environment first, then from the saved record, and are never guessed', () => {
    const data = dir();
    expect(() => loadTopics('testnet', {}, data)).toThrow(/no topic id for calls/);
    writeFileSync(topicsFile('testnet', data), JSON.stringify({ network: 'testnet', calls: '0.0.1', books: '0.0.2', approvals: '0.0.3' }));
    expect(loadTopics('testnet', {}, data)).toEqual({ calls: '0.0.1', books: '0.0.2', approvals: '0.0.3' });
    expect(loadTopics('testnet', { STAKEOUT_TOPIC_GOVERNANCE: '0.0.9' }, data)).toEqual({ calls: '0.0.1', books: '0.0.2', approvals: '0.0.9' });
    expect(() => loadTopics('testnet', { STAKEOUT_TOPIC_BOOKS: 'books' }, data)).toThrow(/no topic id for books/);
  });

  it('refuses a record saved for the other network', () => {
    const data = dir();
    writeFileSync(topicsFile('mainnet', data), JSON.stringify({ network: 'testnet', calls: '0.0.1', books: '0.0.2', approvals: '0.0.3' }));
    expect(() => loadTopics('mainnet', {}, data)).toThrow(/is for testnet/);
  });
});
