// The paid token key scan: who holds each of a Hedera token's keys, what fees it charges, and what
// changed in the last 7 days. Reads only the mirror node, through the X-ray's own token reader.
import type { Network } from '../config.js';
import { holderRisk } from '../profile/score.js';
import { decodeMirrorKey, type MirrorKey } from '../watch/hedera-key.js';
import type { MirrorToken } from '../watch/mirror.js';
import { keyChanges, type KeyChange } from '../watch/token-admin.js';
import { asArray, asBigInt, asString, field, httpGetJson, type GetJson } from './http.js';
import { XrayError, readTokenRecord, tokenFromRecord, type XrayToken } from './xray.js';

type Concern = 'none' | 'low' | 'medium' | 'high' | 'blocking'; // the grader's levels (RiskFactor['concern'])

export interface TokenFee {
  kind: 'fixed' | 'fractional' | 'royalty';
  collector: string;
  amount?: string; // fixed: in the smallest unit of `token`
  token?: string; // fixed: 'HBAR' or the token id it is paid in
  share?: string; // fractional and royalty: "numerator/denominator"
  minimum?: string;
  maximum?: string;
}

export interface TokenScan {
  kind: 'token-scan';
  network: Network;
  at: string;
  token: XrayToken; // id, name, symbol, HashScan link, who holds each key, paused now: the X-ray's own shape
  deleted: boolean;
  supply: { type: string; total: string; max: string; decimals: string; treasury: string };
  chargesFees: boolean;
  fees: TokenFee[];
  changedLately: {
    since: string;
    existedThen: boolean;
    keys: KeyChange[];
    supply: { then: string; now: string; changed: boolean } | null;
    note: string;
  };
  findings: { concern: Concern; finding: string }[];
  notes: string[];
}

export interface TokenScanOptions {
  network: Network;
  getJson?: GetJson;
  now?: () => Date;
  cacheMs?: number;
}

const DAY_MS = 86_400_000;
const LOOKBACK_DAYS = 7;
const TOKEN_ID = /^0\.0\.[1-9]\d*$/;

// shortcut: copied from POWER_WEIGHT and the token-admin-keys bands in src/profile/score.ts, which keeps them private;
// export them from there if the grader's weights ever change.
const ROLES = [
  { role: 'admin', field: 'admin_key', weight: 12, power: 'can replace the other keys or delete the token' },
  { role: 'wipe', field: 'wipe_key', weight: 10, power: 'can remove the token from any account' },
  { role: 'freeze', field: 'freeze_key', weight: 8, power: 'can lock the token in any account' },
  { role: 'pause', field: 'pause_key', weight: 8, power: 'can stop every transfer of the token' },
  { role: 'KYC', field: 'kyc_key', weight: 6, power: 'can bar any account from the token' },
  { role: 'supply', field: 'supply_key', weight: 4, power: 'can mint more at any time, or burn' },
  { role: 'fee-schedule', field: 'fee_schedule_key', weight: 3, power: 'can add or raise a fee on every transfer' },
] as const;
const BANDS: [number, number] = [4, 11.9];

function concernOf(points: number): Concern {
  if (points <= 0) return 'none';
  if (points <= BANDS[0]) return 'low';
  if (points <= BANDS[1]) return 'medium';
  return 'high';
}

/** Plain findings from the grader's rules: one per key someone holds, and a block if the token is paused or deleted. */
export function scanFindings(t: Record<string, unknown>, token: XrayToken): TokenScan['findings'] {
  const out: TokenScan['findings'] = [];
  const name = `${token.symbol || token.name || token.id} (${token.id})`;
  if (field(t, 'deleted') === true) out.push({ concern: 'blocking', finding: `${name} has been deleted: it can no longer be transferred.` });
  if (token.pausedNow) out.push({ concern: 'blocking', finding: `${name} is paused: every transfer of it is stopped.` });
  if (field(t, 'freeze_default') === true) out.push({ concern: 'high', finding: `${name} starts every new holder frozen until its freeze key holder unfreezes them.` });
  const total = asBigInt(field(t, 'total_supply')) ?? 0n;
  const max = asBigInt(field(t, 'max_supply')) ?? 0n;
  const words: Record<string, string> = {
    admin: token.admin.by, wipe: token.canWipe.by, freeze: token.canFreeze.by, pause: token.canPause.by,
    KYC: token.canGrantKyc.by, supply: token.canMint.by, 'fee-schedule': token.canChangeFees.by,
  };
  for (const r of ROLES) {
    // The grader's own reading of who holds a key: one signer is 1, several or a contract less.
    const { risk } = holderRisk({ key: decodeMirrorKey(field(t, r.field) as MirrorKey | null) });
    if (risk === 0) continue;
    // A supply key on a token already at its maximum supply cannot mint, as the grader counts it.
    const full = r.role === 'supply' && field(t, 'supply_type') === 'FINITE' && total >= max;
    const power = full ? 'can only burn: the supply is at its maximum' : r.power;
    out.push({ concern: concernOf(r.weight * risk * (full ? 0.25 : 1)), finding: `The ${r.role} key is held by ${words[r.role]}, so it ${power}.` });
  }
  if (out.length === 0) out.push({ concern: 'none', finding: `${name} has no keys at all: nobody can freeze, wipe, pause, mint or change it.` });
  return out;
}

function feesOf(t: unknown): TokenFee[] {
  const fees = field(t, 'custom_fees');
  const share = (a: unknown): string => `${String(field(a, 'numerator') ?? '?')}/${String(field(a, 'denominator') ?? '?')}`;
  const str = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : String(v));
  const out: TokenFee[] = [];
  for (const f of asArray(field(fees, 'fixed_fees'))) {
    out.push({ kind: 'fixed', collector: asString(field(f, 'collector_account_id')) ?? '', amount: str(field(f, 'amount')) ?? '0', token: asString(field(f, 'denominating_token_id')) ?? 'HBAR' });
  }
  for (const f of asArray(field(fees, 'fractional_fees'))) {
    const min = str(field(f, 'minimum'));
    const max = str(field(f, 'maximum'));
    out.push({ kind: 'fractional', collector: asString(field(f, 'collector_account_id')) ?? '', share: share(field(f, 'amount')), ...(min ? { minimum: min } : {}), ...(max ? { maximum: max } : {}) });
  }
  for (const f of asArray(field(fees, 'royalty_fees'))) {
    out.push({ kind: 'royalty', collector: asString(field(f, 'collector_account_id')) ?? '', share: share(field(f, 'amount')) });
  }
  return out;
}

/** Builds the scan reader: one token's answer, cached, or an XrayError (400 malformed, 404 unknown, 503 mirror failure). */
export function makeTokenScan(opts: TokenScanOptions): (tokenId: string) => Promise<TokenScan> {
  const getJson = opts.getJson ?? httpGetJson(20_000);
  const now = opts.now ?? (() => new Date());
  const cacheMs = opts.cacheMs ?? 10 * 60_000;
  const cache = new Map<string, { at: number; scan: TokenScan }>();

  const read = async (id: string, atSeconds?: string): Promise<Record<string, unknown> | undefined> => {
    try {
      return await readTokenRecord(getJson, opts.network, id, atSeconds);
    } catch (err) {
      if (err instanceof XrayError && err.status === 404) return undefined;
      // A bad reply, a timeout or a network error: the buyer is told to come back, and pays nothing.
      throw new XrayError('the mirror node could not be read just now; nothing was charged', 503);
    }
  };

  return async (tokenId) => {
    if (!TOKEN_ID.test(tokenId)) throw new XrayError('token must be a Hedera id such as 0.0.1234', 400);
    const at = now();
    const cached = cache.get(tokenId);
    if (cached && at.getTime() - cached.at < cacheMs) return cached.scan;

    const record = await read(tokenId);
    if (!record) throw new XrayError(`no token ${tokenId} on ${opts.network}`, 404);
    const sinceMs = at.getTime() - LOOKBACK_DAYS * DAY_MS;
    const then = await read(tokenId, `${Math.floor(sinceMs / 1000)}.000000000`);

    const token = tokenFromRecord(opts.network, tokenId, record);
    const fees = feesOf(record);
    const totalNow = String(field(record, 'total_supply') ?? '');
    const totalThen = then ? String(field(then, 'total_supply') ?? '') : '';
    const scan: TokenScan = {
      kind: 'token-scan',
      network: opts.network,
      at: at.toISOString(),
      token,
      deleted: field(record, 'deleted') === true,
      supply: {
        type: String(field(record, 'supply_type') ?? ''),
        total: totalNow,
        max: String(field(record, 'max_supply') ?? ''),
        decimals: String(field(record, 'decimals') ?? ''),
        treasury: String(field(record, 'treasury_account_id') ?? ''),
      },
      chargesFees: fees.length > 0,
      fees,
      changedLately: {
        since: new Date(sinceMs).toISOString(),
        existedThen: then !== undefined,
        keys: then ? keyChanges(then as unknown as MirrorToken, record as unknown as MirrorToken) : [],
        supply: then ? { then: totalThen, now: totalNow, changed: totalThen !== totalNow } : null,
        note:
          (then ? '' : `The token did not exist ${LOOKBACK_DAYS} days ago, so there is nothing to compare. `) +
          `This compares the token as it stood ${LOOKBACK_DAYS} days ago with now. A key changed and changed back in between, ` +
          'a mint offset by a burn, and anything older than that do not show. It does not list accounts that were frozen, wiped or had KYC revoked.',
      },
      findings: scanFindings(record, token),
      notes: [
        'Reads the mirror node only. A key held by a contract is named, but the contract itself is not read: who controls it, and whether it can be upgraded, is not checked here.',
        'Fees are listed as the token record states them; amounts are in the smallest unit of the token they are paid in.',
        'This is a scan, not a grade: a token is not a venue.',
      ],
    };
    if (cache.size > 5_000) cache.clear();
    cache.set(tokenId, { at: at.getTime(), scan });
    return scan;
  };
}
