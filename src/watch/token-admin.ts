// Watches the use of token keys on the tokens a venue holds: freezes, wipes, pauses, deletions,
// key changes, fee-schedule changes and KYC changes.
//
// The mirror node cannot filter transactions by token, so each poll asks for the newest records
// of each admin type (they are rare network-wide) and matches them itself. Most records name the
// token in `entity_id`. A freeze, unfreeze or KYC record is different: its `entity_id` is the
// ACCOUNT the key was used on, and the record names no token anywhere. Those are matched against
// the accounts that matter (each venue's pool account and the agent's own), and the watcher then
// reads that account's state for each token the venue holds. A key-update record does not say
// which key changed, so the watcher compares the token's keys before and after.
import type { Signal } from '../types.js';
import { decodeMirrorKey, describeKey, sameKey, signersNeeded } from './hedera-key.js';
import { toBig } from './http.js';
import { isoToTs, tsToIso, type Mirror, type MirrorToken, type MirrorTokenRelationship, type MirrorTransaction } from './mirror.js';
import { poolWords, type Watcher, type WatchTarget, type WatchWindow } from './watcher.js';

export const TOKEN_ADMIN_TYPES = [
  'TOKENUPDATE',
  'TOKENDELETION',
  'TOKENFREEZE',
  'TOKENUNFREEZE',
  'TOKENWIPE',
  'TOKENPAUSE',
  'TOKENUNPAUSE',
  'TOKENFEESCHEDULEUPDATE',
  'TOKENREVOKEKYC',
  'TOKENGRANTKYC',
] as const;

/** Record types whose `entity_id` is the account the key was used on, not a token. */
export const ACCOUNT_RECORD_TYPES: ReadonlySet<string> = new Set(['TOKENFREEZE', 'TOKENUNFREEZE', 'TOKENREVOKEKYC', 'TOKENGRANTKYC']);

const KEY_FIELDS = ['admin_key', 'wipe_key', 'freeze_key', 'pause_key', 'kyc_key', 'supply_key', 'fee_schedule_key'] as const;
const KEY_NAMES: Record<(typeof KEY_FIELDS)[number], string> = {
  admin_key: 'admin',
  wipe_key: 'wipe',
  freeze_key: 'freeze',
  pause_key: 'pause',
  kyc_key: 'KYC',
  supply_key: 'supply',
  fee_schedule_key: 'fee-schedule',
};

/** One nanosecond earlier, to read a record's state just before a transaction. */
export function justBefore(ts: string): string {
  const [s = '0', n = '0'] = ts.split('.');
  const total = BigInt(s) * 1_000_000_000n + BigInt(n.padEnd(9, '0')) - 1n;
  return `${total / 1_000_000_000n}.${String(total % 1_000_000_000n).padStart(9, '0')}`;
}

export interface KeyChange {
  key: string;
  before: string;
  after: string;
  weaker: boolean; // fewer signers are needed than before, or the key now exists in a single hand
}

/** Compares a token's keys in two mirror-node records. */
export function keyChanges(before: MirrorToken, after: MirrorToken): KeyChange[] {
  const out: KeyChange[] = [];
  for (const field of KEY_FIELDS) {
    const a = decodeMirrorKey(before[field]);
    const b = decodeMirrorKey(after[field]);
    if (sameKey(a, b)) continue;
    const weaker = b.kind !== 'none' && (a.kind === 'none' || signersNeeded(b) < signersNeeded(a) || (b.kind !== 'contract' && a.kind === 'contract'));
    out.push({ key: KEY_NAMES[field], before: describeKey(a), after: describeKey(b), weaker });
  }
  return out;
}

export interface TokenAdminOptions {
  /** The agent's own accounts: a wipe or freeze that hits one of them is an alarm for a held token. */
  ownAccounts?: string[];
}

export function tokenAdminWatcher(mirror: Mirror, targets: WatchTarget[], opts: TokenAdminOptions = {}): Watcher {
  const name = 'token-admin';
  const byToken = new Map<string, WatchTarget[]>();
  for (const t of targets) for (const id of t.tokens) byToken.set(id, [...(byToken.get(id) ?? []), t]);
  const own = new Set(opts.ownAccounts ?? []);
  const byPoolAccount = new Map<string, WatchTarget[]>();
  for (const t of targets) if (t.poolAccount) byPoolAccount.set(t.poolAccount, [...(byPoolAccount.get(t.poolAccount) ?? []), t]);
  // A wipe of either token of the pool a held token trades through takes from the way out of the holding, so
  // a wipe is also matched by the pool's other token. Only wipes: the judge below checks the pool account.
  const byPoolToken = new Map<string, WatchTarget[]>();
  for (const t of targets) for (const id of t.poolTokens ?? []) if (!t.tokens.includes(id)) byPoolToken.set(id, [...(byPoolToken.get(id) ?? []), t]);

  /**
   * A freeze, unfreeze or KYC record on one account. `whose` says whether the account is the
   * venue's pool account or the agent's own. The record names no token, so the account's state
   * is read for each token that matters there: what the pool holds, or what the venue holds.
   */
  async function judgeAccount(tx: MirrorTransaction, target: WatchTarget, whose: 'pool' | 'own', rel: (account: string, token: string) => Promise<MirrorTokenRelationship | undefined>): Promise<Pick<Signal, 'severity' | 'summary'> & { locked: string[] }> {
    const account = tx.entity_id!;
    const where = target.venue.name;
    const who = whose === 'own' ? `the agent's own account ${account}` : poolWords(target);
    if (tx.name === 'TOKENUNFREEZE') return { severity: 'routine', summary: `The freeze key of a token was used to unfreeze ${who}.`, locked: [] };
    if (tx.name === 'TOKENGRANTKYC') return { severity: 'routine', summary: `The KYC key of a token was used to grant KYC to ${who}.`, locked: [] };
    const freeze = tx.name === 'TOKENFREEZE';
    const what = freeze ? 'freeze' : 'KYC';
    // A pool account is read for both tokens of its pool: for a held token, a freeze of the money side
    // blocks the sale too.
    const tokens = whose === 'pool' ? [...new Set([...target.tokens, ...(target.poolTokens ?? [])])] : target.tokens;
    const locked: string[] = [];
    const unknown: string[] = [];
    for (const token of tokens) {
      const r = await rel(account, token);
      if (!r) unknown.push(token);
      else if (freeze ? r.freeze_status === 'FROZEN' : r.kyc_status === 'REVOKED') locked.push(token);
    }
    const state = freeze ? 'frozen' : 'without KYC';
    if (locked.length > 0) {
      const list = locked.join(' and ');
      // The record names the account and no token, so the signal does not say which token's key this record
      // used: only that such a key was used on the account, and what the account is locked for now.
      return whose === 'own'
        ? { severity: 'alarm', summary: `A ${what} key was used, and the agent's own account ${account} is now locked: it is ${state} for ${list} and cannot move it.`, locked }
        : { severity: 'alarm', summary: `A ${what} key was used on ${who}: it is now ${state} for ${list}, so nothing can be withdrawn in that token.`, locked };
    }
    // An account the agent owns need not hold every token; a pool account always holds its own.
    if (whose === 'pool' && unknown.length > 0) {
      return { severity: 'unusual', summary: `The ${what} key of a token was used on ${who}, and no relationship between that account and ${unknown.join(' and ')} could be read, so whether it is locked for that token is unknown.`, locked };
    }
    return { severity: 'routine', summary: `The ${what} key of a token was used on ${who}, which is not ${state} now for any token of ${where}: it was another token's key, or it was undone.`, locked };
  }

  async function judge(tx: MirrorTransaction, target: WatchTarget): Promise<Pick<Signal, 'severity' | 'summary'>> {
    const token = tx.entity_id!;
    const where = target.venue.name;
    const pool = target.poolAccount;
    switch (tx.name) {
      case 'TOKENPAUSE':
        return { severity: 'alarm', summary: `Token ${token} was paused: every transfer of it is stopped, in ${where} too.` };
      case 'TOKENUNPAUSE':
        return { severity: 'unusual', summary: `Token ${token} was unpaused: transfers work again.` };
      case 'TOKENDELETION':
        return { severity: 'alarm', summary: `Token ${token} was deleted: it can no longer be transferred, so ${where} is locked in that token.` };
      case 'TOKENFEESCHEDULEUPDATE':
        return { severity: 'unusual', summary: `The fee schedule of token ${token} was changed: its issuer can charge a fee on transfers.` };
      case 'TOKENWIPE': {
        const hit = tx.token_transfers.filter((t) => t.token_id === token && toBig(t.amount) < 0n).map((t) => t.account);
        if (pool && hit.includes(pool)) return { severity: 'alarm', summary: `Token ${token} was wiped from ${poolWords(target)}.` };
        // The pool's other token is not what the venue holds: only a wipe from the pool account matters there.
        const mine = target.tokens.includes(token) ? hit.find((a) => own.has(a)) : undefined;
        if (mine) return { severity: 'alarm', summary: `Token ${token} was wiped from the agent's own account ${mine}.` };
        if (hit.length === 0) return { severity: 'unusual', summary: `Token ${token} was wiped, but the record shows no account it was taken from, so who it hit is unknown.` };
        return { severity: 'routine', summary: `Token ${token} was wiped from ${hit.join(', ')}, not from this venue.` };
      }
      case 'TOKENUPDATE': {
        try {
          const before = await mirror.token(token, justBefore(tx.consensus_timestamp), 60 * 60_000);
          const after = await mirror.token(token, tx.consensus_timestamp, 60 * 60_000);
          const changes = keyChanges(before, after);
          if (changes.length === 0) return { severity: 'routine', summary: `Token ${token} was updated; none of its keys changed.` };
          const list = changes.map((c) => `${c.key}: ${c.before} -> ${c.after}`).join('; ');
          return changes.some((c) => c.weaker)
            ? { severity: 'alarm', summary: `Keys of token ${token} changed and fewer signers now control it (${list}).` }
            : { severity: 'unusual', summary: `Keys of token ${token} changed (${list}).` };
        } catch {
          return { severity: 'unusual', summary: `Token ${token} was updated by its admin key; its keys before and after could not be compared.` };
        }
      }
      default:
        return { severity: 'unusual', summary: `${tx.name} on token ${token}.` };
    }
  }

  return {
    name,
    async poll(w: WatchWindow): Promise<Signal[]> {
      if (byToken.size === 0 && byPoolAccount.size === 0) return [];
      const since = isoToTs(w.since);
      const until = isoToTs(w.until);
      const out: Signal[] = [];
      // Account rows read in this poll, so a record on the agent's own account that touches many
      // venues reads each row once.
      const rows = new Map<string, Promise<MirrorTokenRelationship | undefined>>();
      const rel = (account: string, token: string): Promise<MirrorTokenRelationship | undefined> => {
        const key = `${account}:${token}`;
        let p = rows.get(key);
        if (!p) rows.set(key, (p = mirror.accountToken(account, token, 0)));
        return p;
      };
      for (const type of TOKEN_ADMIN_TYPES) {
        const page = await mirror.transactionsByType(type, since, until);
        for (const tx of page.rows) {
          if (tx.result !== 'SUCCESS' || !tx.entity_id) continue;
          if (ACCOUNT_RECORD_TYPES.has(tx.name)) {
            const account = tx.entity_id;
            const hits: [WatchTarget, 'pool' | 'own'][] = [
              ...(byPoolAccount.get(account) ?? []).map((t) => [t, 'pool'] as [WatchTarget, 'pool']),
              ...(own.has(account) ? targets.map((t) => [t, 'own'] as [WatchTarget, 'own']) : []),
            ];
            for (const [target, whose] of hits) {
              const { locked, ...verdict } = await judgeAccount(tx, target, whose, rel);
              out.push({
                id: `${name}:${tx.consensus_timestamp}:${target.venue.id}`,
                at: tsToIso(tx.consensus_timestamp),
                watcher: name,
                venueId: target.venue.id,
                ...verdict,
                evidence: [
                  mirror.txEvidence(`${tx.name} on account ${account} (transaction ${tx.transaction_id})`, tx.consensus_timestamp),
                  ...locked.map((token) => ({ what: `Account ${account}'s relationship with token ${token}`, url: mirror.accountTokensUrl(account, token) })),
                  { what: `Account ${account} on the explorer`, url: mirror.accountUrl(account) },
                ],
              });
            }
            continue;
          }
          const wipedPools = tx.name === 'TOKENWIPE' ? (byPoolToken.get(tx.entity_id) ?? []) : [];
          for (const target of [...(byToken.get(tx.entity_id) ?? []), ...wipedPools]) {
            const verdict = await judge(tx, target);
            out.push({
              id: `${name}:${tx.consensus_timestamp}:${target.venue.id}`,
              at: tsToIso(tx.consensus_timestamp),
              watcher: name,
              venueId: target.venue.id,
              ...verdict,
              evidence: [
                mirror.txEvidence(`${tx.name} on token ${tx.entity_id} (transaction ${tx.transaction_id})`, tx.consensus_timestamp),
                { what: `Token ${tx.entity_id} on the explorer`, url: mirror.tokenUrl(tx.entity_id) },
              ],
            });
          }
        }
        const last = page.rows[page.rows.length - 1];
        if (page.truncated && last) {
          out.push({
            id: `${name}:unread:${type}:${last.consensus_timestamp}`,
            at: tsToIso(last.consensus_timestamp),
            watcher: name,
            severity: 'unusual',
            summary: `More ${type} records exist after ${tsToIso(last.consensus_timestamp)} than one poll reads; the later ones were not checked this time.`,
            evidence: [mirror.txEvidence(`The last ${type} record read`, last.consensus_timestamp)],
          });
        }
      }
      return out;
    },
  };
}
