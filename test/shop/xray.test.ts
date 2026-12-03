import { describe, expect, it } from 'vitest';
import type { JsonReply } from '../../src/shop/http.js';
import { describeKey } from '../../src/shop/token-keys.js';
import { makeXray, XrayError } from '../../src/shop/xray.js';

// Key fields exactly as the mainnet mirror node returned them on 4 Dec 2026.
const USDC_FREEZE_KEY = {
  _type: 'ProtobufEncoded',
  key: '2a950108021290010a22122094f310b651327c0163d7f6257979e0b4e3fb4b61da23a9275b3a74b6a0126c010a2212207a23bc3635f0135ca902058f7eb5605e49642d87037fbe6c7897c5b878d7c1d20a22122093fbeb957df4172eac1781e1f0d41bf9bf6c1efc9ae379787d8e2bbaf6a2a45d0a221220cda5e1229b0cb5e121451f298fd8c5cb0c61770b7bc05432e536f3b075e1c607',
};
const WHBAR_SUPPLY_KEY = { _type: 'ProtobufEncoded', key: '0a0418d9f658' };
const SAUCE_ADMIN_KEY = { _type: 'ED25519', key: '0636cfc5037af7d2a7d4f17228a36bb6946ff011b12c1bd970963c6b4266b1ef' };

describe('token keys', () => {
  it('reads a key the record gives as null as nobody', () => {
    expect(describeKey(null)).toEqual({ held: false, by: 'nobody' });
  });

  it('does not read a key the record leaves out as nobody', () => {
    expect(describeKey(undefined)).toMatchObject({ held: true, kind: 'unknown' });
  });

  it('reads a contract key given by EVM address', () => {
    // Key { contractID: ContractID { evm_address: 20 bytes } }
    const address = 'ab'.repeat(20);
    expect(describeKey({ _type: 'ProtobufEncoded', key: '0a16' + '2214' + address })).toEqual({ held: true, kind: 'contract', by: `contract 0x${address}`, contract: `0x${address}` });
  });

  it('reads a single key', () => {
    expect(describeKey(SAUCE_ADMIN_KEY)).toEqual({ held: true, kind: 'single-key', by: 'one ED25519 key', algorithm: 'ED25519', publicKey: SAUCE_ADMIN_KEY.key });
  });

  it('reads a contract key (wrapped HBAR is minted by its contract 0.0.1456985)', () => {
    expect(describeKey(WHBAR_SUPPLY_KEY)).toEqual({ held: true, kind: 'contract', by: 'contract 0.0.1456985', contract: '0.0.1456985' });
  });

  it('reads an m-of-n key (USDC can be frozen by any 2 of 4 keys)', () => {
    expect(describeKey(USDC_FREEZE_KEY)).toEqual({ held: true, kind: 'threshold', by: 'any 2 of 4 keys', needed: 2, of: 4 });
  });

  it('reads a key list as all of its keys', () => {
    // KeyList { keys: [ed25519(32 x 0x11), ed25519(32 x 0x22)] }
    const one = (byte: string) => '0a22' + '1220' + byte.repeat(32);
    const hex = '32' + (2 * 36).toString(16).padStart(2, '0') + one('11') + one('22');
    expect(describeKey({ _type: 'ProtobufEncoded', key: hex })).toEqual({ held: true, kind: 'key-list', by: 'all 2 keys of a list, signing together', of: 2 });
  });

  it('never calls an unreadable key nobody', () => {
    for (const odd of [{ _type: 'ProtobufEncoded', key: 'zz' }, { _type: 'ProtobufEncoded', key: '0aff01' }, { _type: 'ProtobufEncoded', key: '' }, { _type: 'Strange', key: '00' }, 'text', { key: '00' }]) {
      const out = describeKey(odd);
      expect(out.held, JSON.stringify(odd)).toBe(true);
      expect(out, JSON.stringify(odd)).toMatchObject({ kind: 'unknown' });
    }
  });
});

// ---------- the X-ray over canned replies ----------

const MIRROR = 'https://mainnet-public.mirrornode.hedera.com';
const SAUCER = 'https://api.saucerswap.finance';
const token = (name: string, keys: Record<string, unknown> = {}) => ({
  name,
  symbol: name,
  admin_key: null,
  freeze_key: null,
  wipe_key: null,
  supply_key: null,
  pause_key: null,
  kyc_key: null,
  fee_schedule_key: null,
  pause_status: 'NOT_APPLICABLE',
  ...keys,
});

function world(over: Record<string, JsonReply> = {}) {
  const asked: string[] = [];
  const replies: Record<string, JsonReply> = {
    [`${MIRROR}/api/v1/accounts/0.0.8013259/tokens?limit=100`]: {
      status: 200,
      json: {
        tokens: [
          { token_id: '0.0.456858', balance: 1988684273 },
          { token_id: '0.0.1062796', balance: 5000 }, // a V1 LP token
          { token_id: '0.0.777', balance: 0 }, // an LP token with nothing in it
        ],
        links: { next: '/api/v1/accounts/0.0.8013259/tokens?limit=100&token.id=gt:0.0.1062796' },
      },
    },
    [`${MIRROR}/api/v1/accounts/0.0.8013259/tokens?limit=100&token.id=gt:0.0.1062796`]: { status: 200, json: { tokens: [], links: { next: null } } },
    [`${SAUCER}/v2/nfts/0.0.8013259/positions`]: {
      status: 200,
      json: [
        { tokenSN: 48579, deleted: true, token0: { id: '0.0.1456986' }, token1: { id: '0.0.4794920' }, fee: 3000, tickLower: 1, tickUpper: 2, liquidity: '0' },
        { tokenSN: 78322, deleted: false, token0: { id: '0.0.731861' }, token1: { id: '0.0.1456986' }, fee: 3000, tickLower: 27180, tickUpper: 27240, liquidity: '416530871393502' },
      ],
    },
    [`${SAUCER}/pools`]: {
      status: 200,
      json: [
        { contractId: '0.0.1062795', lpToken: { id: '0.0.1062796' }, tokenA: { id: '0.0.731861' }, tokenB: { id: '0.0.1062664' } },
        { contractId: '0.0.776', lpToken: { id: '0.0.777' }, tokenA: { id: '0.0.1' }, tokenB: { id: '0.0.2' } },
      ],
    },
    [`${MIRROR}/api/v1/tokens/0.0.731861`]: { status: 200, json: token('SAUCE', { token_id: '0.0.731861', admin_key: SAUCE_ADMIN_KEY, supply_key: { _type: 'ProtobufEncoded', key: '0a0418fbe241' } }) },
    [`${MIRROR}/api/v1/tokens/0.0.1456986`]: { status: 200, json: token('WHBAR', { token_id: '0.0.1456986', supply_key: WHBAR_SUPPLY_KEY }) },
    [`${MIRROR}/api/v1/tokens/0.0.1062664`]: { status: 200, json: token('WHBAR [old]', { token_id: '0.0.1062664', freeze_key: USDC_FREEZE_KEY, pause_status: 'PAUSED' }) },
    ...over,
  };
  const getJson = async (url: string): Promise<JsonReply> => {
    asked.push(url);
    return replies[url] ?? { status: 404, json: { _status: { messages: [{ message: 'Not found' }] } } };
  };
  return { asked, getJson };
}

describe('X-ray', () => {
  const now = () => new Date('2026-12-04T03:00:00.000Z');

  it('lists live V2 positions and V1 liquidity tokens, with who controls each token in them', async () => {
    const w = world();
    const report = await makeXray({ network: 'mainnet', getJson: w.getJson, now })('0.0.8013259');
    expect(report).toMatchObject({ kind: 'xray', account: '0.0.8013259', network: 'mainnet', at: '2026-12-04T03:00:00.000Z' });
    expect(report.positions).toEqual([
      {
        kind: 'saucerswap-v2',
        tokens: ['0.0.731861', '0.0.1456986'],
        holding: { token: '0.0.4054027', serial: 78322 },
        feePips: 3000,
        ticks: { lower: 27180, upper: 27240 },
        liquidity: '416530871393502',
        url: 'https://hashscan.io/mainnet/token/0.0.4054027/78322',
      },
      {
        kind: 'saucerswap-v1',
        tokens: ['0.0.731861', '0.0.1062664'],
        holding: { token: '0.0.1062796', balance: '5000' },
        url: 'https://hashscan.io/mainnet/contract/0.0.1062795',
      },
    ]);
    expect(report.tokens.map((t) => t.id)).toEqual(['0.0.731861', '0.0.1456986', '0.0.1062664']);
    const [sauce, whbar, old] = report.tokens;
    expect(sauce).toMatchObject({ symbol: 'SAUCE', canFreeze: { held: false }, canWipe: { held: false }, canMint: { kind: 'contract', contract: '0.0.1077627' }, admin: { kind: 'single-key' }, pausedNow: false });
    expect(whbar).toMatchObject({ canMint: { by: 'contract 0.0.1456985' }, admin: { held: false }, url: 'https://hashscan.io/mainnet/token/0.0.1456986' });
    expect(old).toMatchObject({ canFreeze: { by: 'any 2 of 4 keys' }, pausedNow: true });
    // Plain USDC in the wallet is not a position, so its keys are not looked up.
    expect(w.asked).not.toContain(`${MIRROR}/api/v1/tokens/0.0.456858`);
  });

  it('says so when the account has no position', async () => {
    const w = world({
      [`${MIRROR}/api/v1/accounts/0.0.8013259/tokens?limit=100`]: { status: 200, json: { tokens: [], links: { next: null } } },
      [`${SAUCER}/v2/nfts/0.0.8013259/positions`]: { status: 200, json: [] },
    });
    const report = await makeXray({ network: 'mainnet', getJson: w.getJson, now })('0.0.8013259');
    expect(report.positions).toEqual([]);
    expect(report.tokens).toEqual([]);
    expect(report.notes.join(' ')).toContain('No SaucerSwap position was found');
  });

  it('refuses anything that is not an account id before it calls out', async () => {
    const w = world();
    const xray = makeXray({ network: 'mainnet', getJson: w.getJson, now });
    for (const bad of ['0x79867c9238165ccdc8b6642685a50ff0a4f5177d', '0.0.0', '0.0.12/../../x', '']) {
      await expect(xray(bad)).rejects.toMatchObject({ status: 400 });
    }
    expect(w.asked).toEqual([]);
  });

  it('answers 404 for an account the network does not have and 502 when a source fails', async () => {
    const w = world();
    const xray = makeXray({ network: 'mainnet', getJson: w.getJson, now });
    await expect(xray('0.0.999')).rejects.toBeInstanceOf(XrayError);
    await expect(xray('0.0.999')).rejects.toMatchObject({ status: 404 });
    const broken = world({ [`${SAUCER}/pools`]: { status: 503, json: undefined } });
    await expect(makeXray({ network: 'mainnet', getJson: broken.getJson, now })('0.0.8013259')).rejects.toMatchObject({ status: 502 });
  });

  it('reports a source failure, not "nobody", when a token record comes back incomplete', async () => {
    const w = world({ [`${MIRROR}/api/v1/tokens/0.0.1456986`]: { status: 200, json: { name: 'WHBAR' } } });
    const xray = makeXray({ network: 'mainnet', getJson: w.getJson, now });
    await expect(xray('0.0.8013259')).rejects.toMatchObject({ status: 502 });
    // The incomplete reply is not remembered: the next call asks again.
    await expect(xray('0.0.8013259')).rejects.toMatchObject({ status: 502 });
    expect(w.asked.filter((u) => u === `${MIRROR}/api/v1/tokens/0.0.1456986`)).toHaveLength(2);
  });

  it('follows only the mirror node\'s own paging links', async () => {
    const w = world({
      [`${MIRROR}/api/v1/accounts/0.0.8013259/tokens?limit=100`]: { status: 200, json: { tokens: [], links: { next: 'https://elsewhere.example/api/v1/steal' } } },
    });
    await makeXray({ network: 'mainnet', getJson: w.getJson, now })('0.0.8013259');
    expect(w.asked.some((u) => u.includes('elsewhere.example'))).toBe(false);
  });

  it('asks for the pool list and a token once, then answers from memory for a while', async () => {
    const w = world();
    const xray = makeXray({ network: 'mainnet', getJson: w.getJson, now });
    await xray('0.0.8013259');
    await xray('0.0.8013259');
    expect(w.asked.filter((u) => u === `${SAUCER}/pools`)).toHaveLength(1);
    expect(w.asked.filter((u) => u === `${MIRROR}/api/v1/tokens/0.0.731861`)).toHaveLength(1);
  });

  it('caps how many positions it lists and says how many there were', async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ tokenSN: i + 1, deleted: false, token0: { id: '0.0.731861' }, token1: { id: '0.0.1456986' }, liquidity: '1' }));
    const w = world({ [`${SAUCER}/v2/nfts/0.0.8013259/positions`]: { status: 200, json: many } });
    const report = await makeXray({ network: 'mainnet', getJson: w.getJson, now, maxPositions: 3 })('0.0.8013259');
    expect(report.positions).toHaveLength(3);
    expect(report.notes.join(' ')).toContain('6 positions found; the first 3 are shown.');
  });
});
