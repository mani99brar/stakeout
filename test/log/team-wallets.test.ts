import { describe, expect, it } from 'vitest';
import { Mirror } from '../../src/log/mirror.js';
import {
  mirrorAccountLookup,
  parseTeamList,
  teamWallets,
  teamWalletsFromEnv,
  type AccountForms,
  type AccountLookup,
} from '../../src/log/team-wallets.js';
import { FakeHedera } from './fake-hedera.js';

// Three accounts, each under both of its names.
const TEAM_A = { accountId: '0.0.7001', evmAddress: '0xabcdef0123456789abcdef0123456789abcdef01' };
const TEAM_B = { accountId: '0.0.7002', evmAddress: '0x1111111111222222222233333333334444444444' };
const CUSTOMER = { accountId: '0.0.424242', evmAddress: '0x9999999999888888888877777777776666666666' };
const PLAIN = { accountId: '0.0.5005', evmAddress: '0x000000000000000000000000000000000000138d' }; // no address of its own: 0x138d = 5005

/** A lookup over a fixed set of accounts that records what it was asked and can be switched off. */
function directory(accounts: AccountForms[] = [TEAM_A, TEAM_B, CUSTOMER, PLAIN]) {
  const asked: string[] = [];
  const state = { down: false };
  const lookup: AccountLookup = async (name) => {
    asked.push(name);
    if (state.down) throw new Error('mirror node unreachable');
    return accounts.find((a) => a.accountId === name || a.evmAddress === name);
  };
  return { lookup, asked, state };
}

describe('the team list setting', () => {
  it('takes account ids and addresses in any letter case, or the word none', () => {
    expect(parseTeamList('0.0.11, 0xABCDEF0123456789abcdef0123456789ABCDEF01 ,0.0.12')).toEqual(['0.0.11', '0xabcdef0123456789abcdef0123456789abcdef01', '0.0.12']);
    expect(parseTeamList('none')).toEqual([]);
    expect(parseTeamList(' none ')).toEqual([]);
  });

  it('refuses a missing, blank or malformed list, so an empty list is never an accident', () => {
    for (const bad of [undefined, '', ' ', ',', '0.0.11,', '0.0.11,,0.0.12', 'none,0.0.11', '0.0.0', '1.2.3', '0x1234', '0xzz11111111222222222233333333334444444444', 'alice']) {
      expect(() => parseTeamList(bad), JSON.stringify(bad)).toThrow(/STAKEOUT_TEAM_WALLETS/);
    }
    expect(() => teamWallets({ list: undefined })).toThrow(/STAKEOUT_TEAM_WALLETS/);
    expect(() => teamWallets({ list: [''] })).toThrow(/STAKEOUT_TEAM_WALLETS/);
    expect(() => teamWalletsFromEnv({ env: {} })).toThrow(/STAKEOUT_TEAM_WALLETS/);
  });

  it('never repeats a bad entry in its refusal, in case a secret was pasted there by mistake', () => {
    const pasted = '0x' + '7f'.repeat(32); // the length of a private key, not of an address
    let message = '';
    try {
      parseTeamList(`0.0.11,${pasted}`);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/entry 2 of STAKEOUT_TEAM_WALLETS/);
    expect(message).not.toContain(pasted);
    expect(message).not.toContain('7f7f');
  });

  it('is read from STAKEOUT_TEAM_WALLETS', async () => {
    const team = teamWalletsFromEnv({ env: { STAKEOUT_TEAM_WALLETS: `${TEAM_A.accountId},${TEAM_B.evmAddress.toUpperCase().replace('0X', '0x')}` } });
    expect(team.listed).toEqual([TEAM_A.accountId, TEAM_B.evmAddress]);
    expect(await team.isTeam(TEAM_A.accountId)).toBe(true);
    expect(teamWalletsFromEnv({ env: { STAKEOUT_TEAM_WALLETS: 'none' } }).listed).toEqual([]);
  });
});

describe('who is the team', () => {
  it('knows a listed wallet in the form it was listed, with no lookup', async () => {
    const dir = directory();
    const team = teamWallets({ list: [TEAM_A.accountId, TEAM_B.evmAddress], lookup: dir.lookup });
    expect(await team.classify(TEAM_A.accountId)).toBe('team');
    expect(await team.classify(` ${TEAM_A.accountId} `)).toBe('team');
    expect(await team.classify(TEAM_B.evmAddress)).toBe('team');
    expect(await team.classify(TEAM_B.evmAddress.toUpperCase().replace('0X', '0x'))).toBe('team');
    expect(await team.isTeam(TEAM_B.evmAddress)).toBe(true);
    expect(dir.asked).toEqual([]);
  });

  it('knows a wallet listed by address when the payer is recorded by account id', async () => {
    const dir = directory();
    const team = teamWallets({ list: [TEAM_B.evmAddress], lookup: dir.lookup });
    expect(await team.classify(TEAM_B.accountId)).toBe('team');
    expect(await team.isTeam(TEAM_B.accountId)).toBe(true);
    expect(await team.classify(CUSTOMER.accountId)).toBe('outsider');
    // The listed address was resolved once; after that an account id is settled without asking again.
    expect(dir.asked).toEqual([TEAM_B.evmAddress]);
  });

  it('knows a wallet listed by account id when the payer is recorded by address', async () => {
    const dir = directory();
    const team = teamWallets({ list: [TEAM_A.accountId], lookup: dir.lookup });
    expect(await team.classify(TEAM_A.evmAddress)).toBe('team');
    expect(await team.classify(CUSTOMER.evmAddress)).toBe('outsider');
    expect(dir.asked).toEqual([TEAM_A.evmAddress, CUSTOMER.evmAddress]);
  });

  it('reads an address that is only the account number in hex as that account, with no lookup', async () => {
    const dir = directory();
    const byId = teamWallets({ list: [PLAIN.accountId], lookup: dir.lookup });
    expect(await byId.classify(PLAIN.evmAddress)).toBe('team');
    const byAddress = teamWallets({ list: [PLAIN.evmAddress], lookup: dir.lookup });
    expect(await byAddress.classify(PLAIN.accountId)).toBe('team');
    expect(await byAddress.classify('0.0.5006')).toBe('outsider');
    expect(dir.asked).toEqual([]);
  });

  it('calls an outsider an outsider only when the comparison was complete', async () => {
    const dir = directory();
    const team = teamWallets({ list: [TEAM_A.accountId, TEAM_B.accountId], lookup: dir.lookup });
    // Every team wallet is known by id and so is the payer: nothing is missing, nothing is asked.
    expect(await team.classify(CUSTOMER.accountId)).toBe('outsider');
    expect(dir.asked).toEqual([]);
    expect(await teamWallets({ list: 'none' }).classify(CUSTOMER.accountId)).toBe('outsider');
  });

  it('answers unidentified when the lookup it needs does not answer', async () => {
    const dir = directory();
    dir.state.down = true;
    // Listed by address, payer recorded by id: with the mirror node down, nobody can say.
    const byAddress = teamWallets({ list: [TEAM_B.evmAddress], lookup: dir.lookup });
    expect(await byAddress.classify(TEAM_B.accountId)).toBe('unidentified');
    expect(await byAddress.classify(CUSTOMER.accountId)).toBe('unidentified');
    expect(await byAddress.isTeam(CUSTOMER.accountId)).toBe(false);
    // Listed by id, payer recorded by address: the same.
    const byId = teamWallets({ list: [TEAM_A.accountId], lookup: dir.lookup });
    expect(await byId.classify(TEAM_A.evmAddress)).toBe('unidentified');
    expect(await byId.classify(CUSTOMER.evmAddress)).toBe('unidentified');
    // A failure is not remembered: once the mirror node answers, so does the list.
    dir.state.down = false;
    expect(await byAddress.classify(TEAM_B.accountId)).toBe('team');
    expect(await byAddress.classify(CUSTOMER.accountId)).toBe('outsider');
    expect(await byId.classify(TEAM_A.evmAddress)).toBe('team');
    expect(await byId.classify(CUSTOMER.evmAddress)).toBe('outsider');
  });

  it('answers unidentified across the two forms when it was given no lookup at all', async () => {
    const team = teamWallets({ list: [TEAM_A.accountId, TEAM_B.evmAddress] });
    expect(await team.classify(TEAM_A.accountId)).toBe('team');
    expect(await team.classify(TEAM_B.evmAddress)).toBe('team');
    expect(await team.classify(TEAM_B.accountId)).toBe('unidentified');
    expect(await team.classify(CUSTOMER.accountId)).toBe('unidentified');
    expect(await team.classify(CUSTOMER.evmAddress)).toBe('unidentified');
  });

  it('checks the payer’s own address while a listed address has no account the mirror node knows', async () => {
    // The mirror node knows the customer and team B, but has no account yet for the listed address.
    const unknownAddress = '0x5555555555555555555555555555555555555555';
    const dir = directory([TEAM_B, CUSTOMER]);
    const team = teamWallets({ list: [unknownAddress], lookup: dir.lookup });
    expect(await team.classify(CUSTOMER.accountId)).toBe('outsider'); // its own address was read and is not the listed one
    expect(dir.asked).toContain(CUSTOMER.accountId);
    expect(await team.classify('0.0.31337')).toBe('unidentified'); // an account the mirror node cannot show
    // The day an account appears behind the listed address, a payment from it is the team's.
    const late = { accountId: '0.0.8080', evmAddress: unknownAddress };
    const later = directory([TEAM_B, CUSTOMER, late]);
    const teamLater = teamWallets({ list: [unknownAddress], lookup: later.lookup });
    expect(await teamLater.classify(late.accountId)).toBe('team');
  });

  it('answers unidentified for something that is not an account at all', async () => {
    const team = teamWallets({ list: [TEAM_A.accountId], lookup: directory().lookup });
    for (const bad of [undefined, '', 'alice', '0x1234', '0.0.0', '0x0000000000000000000000000000000000000000']) {
      expect(await team.classify(bad), JSON.stringify(bad)).toBe('unidentified');
    }
  });

  it('does not trust a lookup that answers with something other than an account', async () => {
    const odd: AccountLookup = async () => ({ accountId: 'not-an-id' });
    expect(await teamWallets({ list: [TEAM_A.accountId], lookup: odd }).classify(CUSTOMER.evmAddress)).toBe('unidentified');
  });
});

describe('the mirror node lookup', () => {
  function mirrored() {
    const hedera = new FakeHedera();
    hedera.accounts.set(TEAM_B.accountId, { memo: '', key: '02aa', evmAddress: TEAM_B.evmAddress });
    hedera.accounts.set(CUSTOMER.accountId, { memo: '', key: '02bb', evmAddress: CUSTOMER.evmAddress });
    hedera.accounts.set(PLAIN.accountId, { memo: '', key: '02cc' });
    const mirror = new Mirror('https://mirror.test', { fetch: hedera.fetch, retries: 1, retryDelayMs: 1 });
    return { hedera, lookup: mirrorAccountLookup(mirror) };
  }

  it('finds an account by either name and gives both', async () => {
    const { hedera, lookup } = mirrored();
    expect(await lookup(TEAM_B.accountId)).toEqual(TEAM_B);
    expect(await lookup(TEAM_B.evmAddress.toUpperCase().replace('0X', '0x'))).toEqual(TEAM_B);
    expect(await lookup(PLAIN.accountId)).toEqual(PLAIN);
    expect(hedera.requests[0]).toBe(`/api/v1/accounts/${TEAM_B.accountId}?transactions=false`);
    expect(hedera.requests[1]).toBe(`/api/v1/accounts/${TEAM_B.evmAddress}?transactions=false`);
  });

  it('says undefined for an account that does not exist, and throws when it could not read', async () => {
    const { hedera, lookup } = mirrored();
    expect(await lookup('0.0.999')).toBeUndefined();
    expect(await lookup('0x5555555555555555555555555555555555555555')).toBeUndefined();
    expect(await lookup('alice')).toBeUndefined();
    hedera.failNext = [503, 503];
    await expect(lookup(TEAM_B.accountId)).rejects.toThrow(/503/);
  });

  it('tells a team wallet listed by address from a customer, both recorded by account id', async () => {
    const { hedera, lookup } = mirrored();
    const team = teamWallets({ list: [TEAM_B.evmAddress], lookup });
    expect(await team.classify(TEAM_B.accountId)).toBe('team');
    expect(await team.classify(CUSTOMER.accountId)).toBe('outsider');
    // The listed address cannot be read, but the payer's own address can: that still settles it.
    hedera.failNext = [503, 503];
    expect(await teamWallets({ list: [TEAM_B.evmAddress], lookup }).classify(CUSTOMER.accountId)).toBe('outsider');
    // Neither can be read: nobody can say.
    hedera.failNext = [503, 503, 503, 503];
    expect(await teamWallets({ list: [TEAM_B.evmAddress], lookup }).classify(CUSTOMER.accountId)).toBe('unidentified');
  });
});
