import { describe, expect, it } from 'vitest';
import type { GetJson } from '../../src/shop/http.js';
import { makeTokenScan } from '../../src/shop/token-scan.js';
import { XrayError } from '../../src/shop/xray.js';

// Key fields as the mainnet mirror node returned them on 4 Dec 2026 (USDC's freeze key, WHBAR's supply key).
const TWO_OF_FOUR = {
  _type: 'ProtobufEncoded',
  key: '2a950108021290010a22122094f310b651327c0163d7f6257979e0b4e3fb4b61da23a9275b3a74b6a0126c010a2212207a23bc3635f0135ca902058f7eb5605e49642d87037fbe6c7897c5b878d7c1d20a22122093fbeb957df4172eac1781e1f0d41bf9bf6c1efc9ae379787d8e2bbaf6a2a45d0a221220cda5e1229b0cb5e121451f298fd8c5cb0c61770b7bc05432e536f3b075e1c607',
};
const CONTRACT = { _type: 'ProtobufEncoded', key: '0a0418d9f658' }; // contract 0.0.1456985
const ONE_KEY = { _type: 'ED25519', key: '0636cfc5037af7d2a7d4f17228a36bb6946ff011b12c1bd970963c6b4266b1ef' };
const OTHER_KEY = { _type: 'ECDSA_SECP256K1', key: '02' + 'ab'.repeat(32) };

const MIRROR = 'https://testnet.mirrornode.hedera.com/api/v1/tokens/';
const NOW = new Date('2026-12-05T12:00:00Z');
const NOW_S = NOW.getTime() / 1000;
const DAY_S = 86_400;

function record(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    token_id: id, name: 'Test', symbol: 'TST', decimals: '6', type: 'FUNGIBLE_COMMON', deleted: false, freeze_default: false,
    pause_status: 'NOT_APPLICABLE', supply_type: 'INFINITE', max_supply: '0', total_supply: '1000', treasury_account_id: '0.0.7',
    admin_key: null, supply_key: null, freeze_key: null, wipe_key: null, pause_key: null, kyc_key: null, fee_schedule_key: null,
    custom_fees: { created_timestamp: '1', fixed_fees: [], fractional_fees: [] },
    ...over,
  };
}

/**
 * A mirror node over a token's history: each version applies from its time on. Like the real one, a token
 * it does not know, or one read at a time before it was created, is a 404.
 */
function fakeMirror(history: Record<string, { from: number; rec: Record<string, unknown> }[]>, opts: { fail?: boolean } = {}) {
  const calls: string[] = [];
  const getJson: GetJson = async (url) => {
    calls.push(url);
    if (opts.fail) return { status: 500, json: undefined };
    const m = /\/tokens\/([^?]+)(?:\?timestamp=lte:(\d+)\.\d+)?$/.exec(url);
    if (!m) return { status: 400, json: { _status: { messages: [{ message: 'Invalid parameter' }] } } };
    const at = m[2] ? Number(m[2]) : Infinity;
    const version = (history[m[1]!] ?? []).filter((v) => v.from <= at).at(-1);
    return version ? { status: 200, json: version.rec } : { status: 404, json: { _status: { messages: [{ message: 'Not found' }] } } };
  };
  return { getJson, calls };
}

const scanner = (mirror: ReturnType<typeof fakeMirror>) => makeTokenScan({ network: 'testnet', getJson: mirror.getJson, now: () => NOW });

describe('token key scan', () => {
  it('says nobody for each key of a token with none, and finds nothing changed', async () => {
    const id = '0.0.100';
    const scan = await scanner(fakeMirror({ [id]: [{ from: 0, rec: record(id) }] }))(id);
    for (const k of ['admin', 'canMint', 'canWipe', 'canFreeze', 'canPause', 'canGrantKyc', 'canChangeFees'] as const) {
      expect(scan.token[k], k).toEqual({ held: false, by: 'nobody' });
    }
    expect(scan.token.url).toBe(`https://hashscan.io/testnet/token/${id}`);
    expect(scan.findings).toEqual([{ concern: 'none', finding: expect.stringContaining('has no keys at all') }]);
    expect(scan.changedLately).toMatchObject({ existedThen: true, keys: [], supply: { then: '1000', now: '1000', changed: false } });
    expect(scan.chargesFees).toBe(false);
  });

  it('reads a contract key and an m-of-n key, words findings by the grader, and lists custom fees', async () => {
    const id = '0.0.101';
    const rec = record(id, {
      supply_key: ONE_KEY,
      admin_key: CONTRACT,
      freeze_key: TWO_OF_FOUR,
      custom_fees: {
        fixed_fees: [{ amount: 5, collector_account_id: '0.0.9', denominating_token_id: null }],
        fractional_fees: [{ amount: { numerator: 1, denominator: 100 }, collector_account_id: '0.0.9', minimum: 1, maximum: null }],
      },
    });
    const scan = await scanner(fakeMirror({ [id]: [{ from: 0, rec }] }))(id);
    expect(scan.token.admin).toMatchObject({ kind: 'contract', contract: '0.0.1456985' });
    expect(scan.token.canFreeze).toMatchObject({ kind: 'threshold', needed: 2, of: 4 });
    expect(scan.token.canMint).toMatchObject({ kind: 'single-key', algorithm: 'ED25519' });
    expect(scan.findings).toEqual([
      // A contract the scan does not read counts 0.6 with the grader: 12 x 0.6 = 7.2, medium.
      { concern: 'medium', finding: 'The admin key is held by contract 0.0.1456985, so it can replace the other keys or delete the token.' },
      { concern: 'low', finding: 'The freeze key is held by any 2 of 4 keys, so it can lock the token in any account.' },
      { concern: 'low', finding: 'The supply key is held by one ED25519 key, so it can mint more at any time, or burn.' },
    ]);
    expect(scan.chargesFees).toBe(true);
    expect(scan.fees).toEqual([
      { kind: 'fixed', collector: '0.0.9', amount: '5', token: 'HBAR' },
      { kind: 'fractional', collector: '0.0.9', share: '1/100', minimum: '1' },
    ]);
  });

  it('shows a key replaced within 7 days and a changed supply under changed lately', async () => {
    const id = '0.0.102';
    const before = record(id, { supply_key: ONE_KEY, total_supply: '1000' });
    const after = record(id, { supply_key: OTHER_KEY, total_supply: '5000' });
    const m = fakeMirror({ [id]: [{ from: NOW_S - 30 * DAY_S, rec: before }, { from: NOW_S - 2 * DAY_S, rec: after }] });
    const scan = await scanner(m)(id);
    expect(scan.changedLately.keys).toEqual([expect.objectContaining({ key: 'supply' })]);
    expect(scan.changedLately.supply).toEqual({ then: '1000', now: '5000', changed: true });
    expect(scan.changedLately.since).toBe('2026-11-28T12:00:00.000Z');
    expect(m.calls[1]).toBe(`${MIRROR}${id}?timestamp=lte:${NOW_S - 7 * DAY_S}.000000000`);
  });

  it('says so when the token is younger than the 7 days', async () => {
    const id = '0.0.103';
    const scan = await scanner(fakeMirror({ [id]: [{ from: NOW_S - DAY_S, rec: record(id) }] }))(id);
    expect(scan.changedLately).toMatchObject({ existedThen: false, keys: [], supply: null });
    expect(scan.changedLately.note).toContain('did not exist 7 days ago');
  });

  it('marks a paused token blocking, as the grader does', async () => {
    const id = '0.0.104';
    const scan = await scanner(fakeMirror({ [id]: [{ from: 0, rec: record(id, { pause_status: 'PAUSED', pause_key: ONE_KEY }) }] }))(id);
    expect(scan.token.pausedNow).toBe(true);
    expect(scan.findings[0]).toEqual({ concern: 'blocking', finding: 'TST (0.0.104) is paused: every transfer of it is stopped.' });
  });

  it('refuses a malformed id without reading, and tells unknown from unreachable', async () => {
    const m = fakeMirror({});
    for (const bad of ['0.0.0', 'abc', '0.0.12/../x', '1.0.5']) {
      await expect(scanner(m)(bad)).rejects.toMatchObject({ status: 400 });
    }
    expect(m.calls).toHaveLength(0);
    await expect(scanner(m)('0.0.999')).rejects.toMatchObject({ status: 404 });
    await expect(scanner(fakeMirror({}, { fail: true }))('0.0.999')).rejects.toSatisfy((e) => e instanceof XrayError && e.status === 503);
    const throwing = makeTokenScan({ network: 'testnet', getJson: async () => { throw new Error('timeout'); }, now: () => NOW });
    await expect(throwing('0.0.5')).rejects.toMatchObject({ status: 503 });
  });

  it('keeps an answer for 10 minutes', async () => {
    const id = '0.0.105';
    const m = fakeMirror({ [id]: [{ from: 0, rec: record(id) }] });
    let now = NOW;
    const scan = makeTokenScan({ network: 'testnet', getJson: m.getJson, now: () => now });
    await scan(id);
    await scan(id);
    expect(m.calls).toHaveLength(2); // now and 7 days ago, once
    now = new Date(NOW.getTime() + 10 * 60_000);
    await scan(id);
    expect(m.calls).toHaveLength(4);
  });
});
