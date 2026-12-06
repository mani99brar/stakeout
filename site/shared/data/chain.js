// Reads of accounts, tokens and finished transactions from the mirror node's REST records.
import { KNOWN_TOKENS } from './networks.js';
import { allPages, MirrorError } from './mirror.js';

const ID = /^\d+\.\d+\.\d+$/;
const FOREVER = Infinity;
const SHORT = 20 * 1000;

export const whole = (value) => {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  return null;
};

// ---------------------------------------------------------------- tokens

const store = (() => {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.getItem('stakeout-data:probe');
      return localStorage;
    }
  } catch {}
  return null;
})();

/** A token's symbol, name, decimals and type. These never change, so they are kept between visits. */
export async function tokenInfo(mirror, network, id) {
  const known = KNOWN_TOKENS[network]?.[id];
  if (known) return { id, ...known };
  const key = `stakeout-data:token:${network}:${id}`;
  try {
    const raw = store && store.getItem(key);
    if (raw) {
      const t = JSON.parse(raw);
      if (t && typeof t.symbol === 'string' && Number.isInteger(t.decimals)) return { id, ...t };
    }
  } catch {}
  const body = await mirror.get(`/api/v1/tokens/${id}`, { ttlMs: FOREVER });
  const decimals = Number(body?.decimals);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) throw new MirrorError(`token ${id} has no usable decimals`);
  const t = { symbol: String(body.symbol ?? id), name: String(body.name ?? ''), decimals, type: String(body.type ?? '') };
  try {
    if (store) store.setItem(key, JSON.stringify(t));
  } catch {}
  return { id, ...t };
}

// ---------------------------------------------------------------- the account

/** The account now: HBAR, every token balance, its EVM address, and when the mirror node took the balance. */
export async function readAccount(mirror, accountId) {
  const acct = await mirror.get(`/api/v1/accounts/${accountId}?transactions=false`, { ttlMs: SHORT });
  const tinybar = whole(acct?.balance?.balance);
  if (tinybar === null) throw new MirrorError('the mirror node gave no HBAR balance for the account');
  let list = Array.isArray(acct.balance.tokens) ? acct.balance.tokens : null;
  // The account record lists token balances; past 50 the full list is paged instead.
  if (!list || list.length >= 50) list = await allPages(mirror, `/api/v1/accounts/${accountId}/tokens?limit=100`, 'tokens', { ttlMs: SHORT });
  const tokens = [];
  for (const t of list) {
    const amount = whole(t?.balance);
    const id = String(t?.token_id ?? '');
    if (ID.test(id) && amount !== null) tokens.push({ token: id, amount });
  }
  return {
    account: String(acct.account ?? accountId),
    evmAddress: typeof acct.evm_address === 'string' ? acct.evm_address : null,
    tinybar,
    balanceTs: String(acct.balance.timestamp ?? ''),
    tokens,
  };
}

/** The account's tokens of one NFT kind (serial numbers), paged in full. */
export async function readNftSerials(mirror, accountId, tokenId) {
  const list = await allPages(mirror, `/api/v1/accounts/${accountId}/nfts?token.id=${tokenId}&limit=100`, 'nfts', { ttlMs: SHORT });
  return list.filter((n) => n && !n.deleted && Number.isSafeInteger(n.serial_number)).map((n) => n.serial_number);
}

/**
 * Whether the account itself paid for the transfer that brought this position token in: the product's adapter
 * counts only such tokens as the account's own (anyone can mint a position to any account). The newest page of the
 * token's history is enough, as in the adapter.
 */
export async function broughtInBy(mirror, positionNft, serial, accountId) {
  const body = await mirror.get(`/api/v1/tokens/${positionNft}/nfts/${serial}/transactions?order=desc&limit=100`, { ttlMs: FOREVER });
  const rows = body?.transactions;
  if (!Array.isArray(rows)) throw new MirrorError(`the mirror node answered without the history of position token ${serial}`);
  let newest = null;
  for (const row of rows) {
    if (row?.receiver_account_id !== accountId) continue;
    const at = /^(\d+)\.(\d{1,9})$/.exec(String(row.consensus_timestamp));
    const id = /^(\d+\.\d+\.\d+)-\d+-\d+$/.exec(String(row.transaction_id));
    if (!at || !id) throw new MirrorError(`a transfer of position token ${serial} cannot be read`);
    const time = BigInt(at[1]) * 1000000000n + BigInt(at[2].padEnd(9, '0'));
    if (!newest || time > newest.at) newest = { at: time, payer: id[1], ts: String(row.consensus_timestamp) };
  }
  if (!newest) throw new MirrorError(`the history of position token ${serial} does not show it coming into ${accountId}`);
  return { own: newest.payer === accountId, payer: newest.payer, ts: newest.ts };
}

// ---------------------------------------------------------------- finished transactions

/** The mirror node's form of a transaction id: 0.0.N@secs.nanos becomes 0.0.N-secs-nanos. */
export const txKey = (id) => String(id).replace('@', '-').replace(/\.(\d+)$/, '-$1');

/** Every record of one transaction (its own and those made inside it). Kept for the page view once found. */
export async function readTxRecords(mirror, txId) {
  try {
    const body = await mirror.get(`/api/v1/transactions/${txKey(txId)}`, { ttlMs: FOREVER });
    const records = body && body.transactions;
    if (!Array.isArray(records) || records.length === 0) return { ok: false, why: 'the mirror node gave no records of it' };
    return { ok: true, records };
  } catch (err) {
    if (err instanceof MirrorError && err.status === 404) return { ok: false, why: 'it is not on the mirror node yet', retry: true };
    throw err;
  }
}

/**
 * What one transaction did to an account, from the network's own records of it: HBAR from the transaction's own
 * record (which nets every HBAR movement in it) with the network fee taken out, tokens and position tokens from it
 * and the records made inside it. `pool`, when given, also gives what moved in and out of that pool's account in the
 * same transaction (the amounts that went into or came out of a position).
 * The same reading the product uses for a transaction with no receipt.
 */
export function txEffect(records, account, pool = null) {
  const no = (why) => ({ ok: false, why });
  const rows = records.filter((r) => typeof r === 'object' && r !== null);
  if (rows.length !== records.length || rows.some((r) => typeof r.nonce !== 'number')) return no('its records are in a form not known');
  const tops = rows.filter((r) => r.nonce === 0 && r.scheduled !== true);
  const through = tops.filter((r) => r.result === 'SUCCESS');
  if (through.length === 0) return no(`it did not go through (${tops.map((r) => String(r.result)).join(', ') || 'no record'})`);
  if (through.length > 1) return no('more than one record of it went through');
  const main = through[0];
  if (typeof main.consensus_timestamp !== 'string' || typeof main.transaction_id !== 'string') return no('its record gives no time');
  if (!main.transaction_id.startsWith(`${account}-`)) return no('it was not paid for by the agent');
  const own = rows.filter((r) => r.nonce !== 0 && r.parent_consensus_timestamp === main.consensus_timestamp);
  if (own.some((r) => r.result !== 'SUCCESS')) return no('a step inside it did not go through');
  const fee = whole(main.charged_tx_fee);
  if (fee === null || fee < 0n) return no('its fee is not a whole number');
  let net = null;
  let poolHbar = 0n;
  for (const t of Array.isArray(main.transfers) ? main.transfers : []) {
    const amount = whole(t?.amount);
    if (t?.account === account) {
      if (amount === null) return no('an HBAR amount in its record is not a whole number');
      net = (net ?? 0n) + amount;
    } else if (pool && t?.account === pool && amount !== null) poolHbar += amount;
  }
  if (net === null) return no('the agent is not in its HBAR transfers');
  const tokens = {};
  const poolTokens = {};
  const nfts = [];
  for (const r of [main, ...own]) {
    for (const t of Array.isArray(r.token_transfers) ? r.token_transfers : []) {
      const amount = whole(t?.amount);
      if (amount === null || typeof t?.token_id !== 'string') {
        if (t?.account === account) return no('a token amount in its records is not a whole number');
        continue;
      }
      if (t.account === account) tokens[t.token_id] = (tokens[t.token_id] ?? 0n) + amount;
      if (pool && t.account === pool) poolTokens[t.token_id] = (poolTokens[t.token_id] ?? 0n) + amount;
    }
    for (const n of Array.isArray(r.nft_transfers) ? r.nft_transfers : []) {
      if (n?.receiver_account_id === account) nfts.push({ token: String(n.token_id), serial: Number(n.serial_number), dir: 'in' });
      else if (n?.sender_account_id === account) nfts.push({ token: String(n.token_id), serial: Number(n.serial_number), dir: 'out' });
    }
  }
  for (const k of Object.keys(tokens)) if (tokens[k] === 0n) delete tokens[k];
  for (const k of Object.keys(poolTokens)) if (poolTokens[k] === 0n) delete poolTokens[k];
  return {
    ok: true,
    effect: {
      name: String(main.name),
      ts: main.consensus_timestamp,
      txId: main.transaction_id,
      fee,
      hbar: net + fee, // HBAR in (+) or out (-) of the account, network fee left out
      tokens,
      nfts,
      pool: pool ? { hbar: poolHbar, tokens: poolTokens } : null,
    },
  };
}

/** The newest consensus time the mirror node has, for the governance rules' clock. */
export async function readHorizon(mirror) {
  const body = await mirror.get('/api/v1/blocks?limit=1&order=desc', { ttlMs: SHORT });
  const to = body?.blocks?.[0]?.timestamp?.to;
  if (typeof to !== 'string' || !/^\d{1,12}\.\d{9}$/.test(to)) throw new MirrorError('the mirror node gave no latest block');
  return to;
}
