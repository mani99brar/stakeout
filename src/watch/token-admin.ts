// Watches the use of token keys on the tokens a venue holds: freezes, wipes, pauses, deletions,
// key changes, fee-schedule changes and KYC revocations.
//
// The mirror node cannot filter transactions by token, so each poll asks for the newest records
// of each admin type (they are rare network-wide) and matches the token id itself. A freeze or
// key-update record does not say which account was frozen or which key changed, so the watcher
// looks at the effect: the pool account's freeze status, or the token's keys before and after.
import type { Signal } from '../types.js';
import { decodeMirrorKey, describeKey, sameKey, signersNeeded } from './hedera-key.js';
import { toBig } from './http.js';
import { isoToTs, tsToIso, type Mirror, type MirrorToken, type MirrorTransaction } from './mirror.js';
import type { Watcher, WatchTarget, WatchWindow } from './watcher.js';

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
] as const;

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
      case 'TOKENFREEZE':
      case 'TOKENREVOKEKYC': {
        const what = tx.name === 'TOKENFREEZE' ? 'freeze' : 'KYC';
        // The record does not name the account, so the watcher reads the state of the accounts
        // it cares about: true = locked now, false = not locked now, undefined = no relationship found.
        const lockedNow = async (account: string): Promise<boolean | undefined> => {
          const rel = await mirror.accountToken(account, token, 0);
          if (!rel) return undefined;
          return tx.name === 'TOKENFREEZE' ? rel.freeze_status === 'FROZEN' : rel.kyc_status === 'REVOKED';
        };
        for (const mine of own) {
          if ((await lockedNow(mine)) === true) return { severity: 'alarm', summary: `The ${what} key of token ${token} was used and the agent's own account ${mine} is now locked for that token: it cannot move it.` };
        }
        const ownNote = own.size ? ' None of the agent\'s own accounts is locked for it now.' : '';
        if (!pool) return { severity: 'unusual', summary: `The ${what} key of token ${token} was used. The record does not name the account it was used on.${ownNote}` };
        const locked = await lockedNow(pool);
        if (locked === true) return { severity: 'alarm', summary: `The ${what} key of token ${token} was used and the pool account ${pool} of ${where} is now locked for that token: nothing can be withdrawn in it.` };
        if (locked === undefined) return { severity: 'unusual', summary: `The ${what} key of token ${token} was used. The record does not name the account it was used on, and no relationship between the pool account ${pool} and that token could be read, so whether the pool is locked is unknown.` };
        return { severity: 'routine', summary: `The ${what} key of token ${token} was used. The record does not name the account it was used on; the pool account ${pool} is not locked for that token now.${ownNote}` };
      }
      case 'TOKENUNFREEZE':
        return { severity: 'routine', summary: `An account was unfrozen for token ${token}.` };
      case 'TOKENWIPE': {
        const hit = tx.token_transfers.filter((t) => t.token_id === token && toBig(t.amount) < 0n).map((t) => t.account);
        if (pool && hit.includes(pool)) return { severity: 'alarm', summary: `Token ${token} was wiped from the pool account ${pool} of ${where}.` };
        const mine = hit.find((a) => own.has(a));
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
      if (byToken.size === 0) return [];
      const since = isoToTs(w.since);
      const until = isoToTs(w.until);
      const out: Signal[] = [];
      for (const type of TOKEN_ADMIN_TYPES) {
        const page = await mirror.transactionsByType(type, since, until);
        for (const tx of page.rows) {
          if (tx.result !== 'SUCCESS' || !tx.entity_id) continue;
          for (const target of byToken.get(tx.entity_id) ?? []) {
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
