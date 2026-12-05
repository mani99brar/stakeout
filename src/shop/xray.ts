// The free X-ray: an account's SaucerSwap positions, and for every token in them who can
// freeze it, wipe it or mint more of it. Reads only: the mirror node and SaucerSwap's public API.
import { NETWORKS, type Network } from '../config.js';
import { asArray, asBigInt, asString, field, httpGetJson, type GetJson } from './http.js';
import { describeKey, type KeyHolder } from './token-keys.js';

export interface XrayPosition {
  kind: 'saucerswap-v2' | 'saucerswap-v1';
  tokens: string[]; // the two tokens in the pool
  // V2: the position NFT. V1: the pool's LP token.
  holding: { token: string; serial?: number; balance?: string };
  feePips?: number; // V2 only
  ticks?: { lower: number; upper: number }; // V2 only
  liquidity?: string; // V2 only
  url: string;
}

export interface XrayToken {
  id: string;
  name: string;
  symbol: string;
  canFreeze: KeyHolder; // freeze one account's balance
  canWipe: KeyHolder; // remove tokens from an account
  canMint: KeyHolder; // mint or burn supply
  canPause: KeyHolder; // stop every transfer of the token
  canGrantKyc: KeyHolder; // where set, an account needs its approval to hold the token
  canChangeFees: KeyHolder; // add or change fees taken on transfer
  admin: KeyHolder; // can replace any key above that exists; it cannot add one that was never set
  pausedNow: boolean;
  url: string;
}

export interface XrayReport {
  kind: 'xray';
  account: string;
  network: Network;
  at: string;
  positions: XrayPosition[];
  tokens: XrayToken[];
  notes: string[];
}

export interface XrayOptions {
  network: Network;
  getJson?: GetJson;
  now?: () => Date;
  maxPositions?: number; // positions beyond this are counted in a note, not listed
  cacheMs?: number;
}

export class XrayError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

interface V1Pool {
  lpToken: string;
  contract: string;
  tokens: string[];
}

/** Builds the X-ray reader. It keeps short-lived caches so repeat calls do not hammer the public APIs. */
export function makeXray(opts: XrayOptions): (accountId: string) => Promise<XrayReport> {
  const cfg = NETWORKS[opts.network];
  const getJson = opts.getJson ?? httpGetJson(20_000);
  const now = opts.now ?? (() => new Date());
  const maxPositions = opts.maxPositions ?? 40;
  const cacheMs = opts.cacheMs ?? 10 * 60_000;

  let v1Pools: { at: number; byLpToken: Map<string, V1Pool> } | undefined;
  const tokenInfo = makeTokenInfo({ network: opts.network, getJson, now, cacheMs });

  async function loadV1Pools(): Promise<Map<string, V1Pool>> {
    if (v1Pools && now().getTime() - v1Pools.at < cacheMs) return v1Pools.byLpToken;
    const reply = await getJson(`${cfg.saucerApi}/pools`);
    if (reply.status !== 200 || !Array.isArray(reply.json)) throw new XrayError('SaucerSwap did not return its V1 pools', 502);
    const byLpToken = new Map<string, V1Pool>();
    for (const pool of reply.json) {
      const lpToken = asString(field(field(pool, 'lpToken'), 'id'));
      const a = asString(field(field(pool, 'tokenA'), 'id'));
      const b = asString(field(field(pool, 'tokenB'), 'id'));
      const contract = asString(field(pool, 'contractId'));
      if (lpToken && a && b && contract) byLpToken.set(lpToken, { lpToken, contract, tokens: [a, b] });
    }
    v1Pools = { at: now().getTime(), byLpToken };
    return byLpToken;
  }

  /** Every token the account holds a balance of, following the mirror node's paging. */
  async function heldTokens(accountId: string): Promise<Map<string, bigint>> {
    const held = new Map<string, bigint>();
    let path: string | undefined = `/api/v1/accounts/${accountId}/tokens?limit=100`;
    for (let page = 0; path && page < 10; page++) {
      const reply = await getJson(cfg.mirror + path);
      if (reply.status === 404) throw new XrayError(`no account ${accountId} on ${opts.network}`, 404);
      if (reply.status !== 200) throw new XrayError('the mirror node did not return the account\'s tokens', 502);
      for (const t of asArray(field(reply.json, 'tokens'))) {
        const id = asString(field(t, 'token_id'));
        const balance = asBigInt(field(t, 'balance'));
        if (id && balance !== undefined && balance > 0n) held.set(id, balance);
      }
      const next = asString(field(field(reply.json, 'links'), 'next'));
      // Follow only a path on the mirror node itself, never a full URL handed back in the body.
      path = next && next.startsWith('/api/v1/') ? next : undefined;
    }
    return held;
  }

  async function v2Positions(accountId: string): Promise<XrayPosition[]> {
    const reply = await getJson(`${cfg.saucerApi}/v2/nfts/${accountId}/positions`);
    if (reply.status !== 200 || !Array.isArray(reply.json)) throw new XrayError('SaucerSwap did not return the account\'s V2 positions', 502);
    const out: XrayPosition[] = [];
    for (const p of reply.json) {
      if (field(p, 'deleted') === true) continue;
      const token0 = asString(field(field(p, 'token0'), 'id'));
      const token1 = asString(field(field(p, 'token1'), 'id'));
      const serial = field(p, 'tokenSN');
      const liquidity = asBigInt(field(p, 'liquidity'));
      if (!token0 || !token1 || typeof serial !== 'number') continue;
      const lower = field(p, 'tickLower');
      const upper = field(p, 'tickUpper');
      const fee = field(p, 'fee');
      out.push({
        kind: 'saucerswap-v2',
        tokens: [token0, token1],
        holding: { token: cfg.saucer.positionNft, serial },
        ...(typeof fee === 'number' ? { feePips: fee } : {}),
        ...(typeof lower === 'number' && typeof upper === 'number' ? { ticks: { lower, upper } } : {}),
        ...(liquidity !== undefined ? { liquidity: liquidity.toString() } : {}),
        url: `${cfg.hashscan}/token/${cfg.saucer.positionNft}/${serial}`,
      });
    }
    return out;
  }

  return async (accountId) => {
    if (!/^0\.0\.[1-9]\d*$/.test(accountId)) throw new XrayError('account must be a Hedera id such as 0.0.1234', 400);
    const notes: string[] = [
      'Covers SaucerSwap V2 positions and V1 liquidity tokens held in the account itself. Tokens staked in farms, vaults or auto pools are not listed.',
    ];

    const [held, v2, pools] = await Promise.all([heldTokens(accountId), v2Positions(accountId), loadV1Pools()]);
    const v1: XrayPosition[] = [];
    for (const [tokenId, balance] of held) {
      const pool = pools.get(tokenId);
      if (pool) {
        v1.push({
          kind: 'saucerswap-v1',
          tokens: pool.tokens,
          holding: { token: tokenId, balance: balance.toString() },
          url: `${cfg.hashscan}/contract/${pool.contract}`,
        });
      }
    }

    const all = [...v2, ...v1];
    const positions = all.slice(0, maxPositions);
    if (all.length > positions.length) notes.push(`${all.length} positions found; the first ${positions.length} are shown.`);
    if (all.length === 0) notes.push('No SaucerSwap position was found for this account.');

    // The wrapped-HBAR token is a real HTS token with keys of its own, so it is listed like any other.
    const tokenIds = [...new Set(positions.flatMap((p) => p.tokens))];
    const tokens: XrayToken[] = [];
    for (const id of tokenIds) tokens.push(await tokenInfo(id)); // one at a time: the public mirror node throttles bursts

    return { kind: 'xray', account: accountId, network: opts.network, at: now().toISOString(), positions, tokens, notes };
  };
}

/**
 * A token's mirror-node record, now or as it stood at `atSeconds` (a consensus timestamp).
 * An unknown token is a 404; any other failure, or a reply that is not this token's record, a 502.
 */
export async function readTokenRecord(getJson: GetJson, network: Network, id: string, atSeconds?: string): Promise<Record<string, unknown>> {
  const q = atSeconds ? `?timestamp=lte:${atSeconds}` : '';
  const reply = await getJson(`${NETWORKS[network].mirror}/api/v1/tokens/${id}${q}`);
  if (reply.status === 404) throw new XrayError(`no token ${id} on ${network}`, 404);
  // A reply that is not this token's record says nothing about who holds its keys.
  if (reply.status !== 200 || field(reply.json, 'token_id') !== id) throw new XrayError(`the mirror node did not return token ${id}`, 502);
  return reply.json as Record<string, unknown>;
}

/** Who holds each of a token's keys, from its mirror-node record. */
export function tokenFromRecord(network: Network, id: string, t: unknown): XrayToken {
  return {
    id,
    name: asString(field(t, 'name')) ?? '',
    symbol: asString(field(t, 'symbol')) ?? '',
    canFreeze: describeKey(field(t, 'freeze_key')),
    canWipe: describeKey(field(t, 'wipe_key')),
    canMint: describeKey(field(t, 'supply_key')),
    canPause: describeKey(field(t, 'pause_key')),
    canGrantKyc: describeKey(field(t, 'kyc_key')),
    canChangeFees: describeKey(field(t, 'fee_schedule_key')),
    admin: describeKey(field(t, 'admin_key')),
    pausedNow: field(t, 'pause_status') === 'PAUSED',
    url: `${NETWORKS[network].hashscan}/token/${id}`,
  };
}

/** The X-ray's token reader, with a cache. Any failure is a 502: the token came from the account's own positions. */
export function makeTokenInfo(opts: { network: Network; getJson: GetJson; now: () => Date; cacheMs: number }): (id: string) => Promise<XrayToken> {
  const cache = new Map<string, { at: number; token: XrayToken }>();
  return async (id) => {
    const cached = cache.get(id);
    if (cached && opts.now().getTime() - cached.at < opts.cacheMs) return cached.token;
    let record;
    try {
      record = await readTokenRecord(opts.getJson, opts.network, id);
    } catch (err) {
      throw err instanceof XrayError ? new XrayError(`the mirror node did not return token ${id}`, 502) : err;
    }
    const token = tokenFromRecord(opts.network, id, record);
    cache.set(id, { at: opts.now().getTime(), token });
    return token;
  };
}
