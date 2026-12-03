// Watches the contracts a venue depends on, as far as the mirror node shows them:
//  - Hedera-level updates and deletions of the contract entity;
//  - a change of an EIP-1967 proxy's implementation slot (how code is really replaced on Hedera,
//    since a contract entity's own code can never be changed);
//  - control events the contract emits: upgrades, owner changes, pauses, multisig owner changes.
import type { Signal } from '../types.js';
import { CONTROL_EVENTS } from './events.js';
import { cmpTs, isoToTs, tsToIso, type Mirror } from './mirror.js';
import type { Watcher, WatchTarget, WatchWindow } from './watcher.js';

/** keccak256("eip1967.proxy.implementation") - 1 */
export const EIP1967_IMPLEMENTATION_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const ENTITY_TYPES = ['CONTRACTUPDATEINSTANCE', 'CONTRACTDELETEINSTANCE'] as const;

export function contractWatcher(mirror: Mirror, targets: WatchTarget[]): Watcher {
  const name = 'contract-change';
  const byContract = new Map<string, WatchTarget[]>();
  for (const t of targets) for (const id of t.contracts) byContract.set(id, [...(byContract.get(id) ?? []), t]);
  const pools = new Set(targets.map((t) => t.poolAccount).filter((p): p is string => !!p));

  return {
    name,
    async poll(w: WatchWindow): Promise<Signal[]> {
      if (byContract.size === 0) return [];
      const since = isoToTs(w.since);
      const until = isoToTs(w.until);
      const out: Signal[] = [];

      for (const type of ENTITY_TYPES) {
        const page = await mirror.transactionsByType(type, since, until);
        for (const tx of page.rows) {
          if (tx.result !== 'SUCCESS' || !tx.entity_id) continue;
          for (const target of byContract.get(tx.entity_id) ?? []) {
            const deleted = type === 'CONTRACTDELETEINSTANCE';
            out.push({
              id: `${name}:${tx.consensus_timestamp}:${target.venue.id}`,
              at: tsToIso(tx.consensus_timestamp),
              watcher: name,
              venueId: target.venue.id,
              severity: deleted ? 'alarm' : 'unusual',
              summary: deleted
                ? `Contract ${tx.entity_id}, which ${target.venue.name} depends on, was deleted.`
                : `The Hedera settings of contract ${tx.entity_id}, which ${target.venue.name} depends on, were updated by its admin key. This cannot change its code.`,
              evidence: [mirror.txEvidence(`${type} on ${tx.entity_id} (transaction ${tx.transaction_id})`, tx.consensus_timestamp), { what: `Contract ${tx.entity_id} on the explorer`, url: mirror.contractUrl(tx.entity_id) }],
            });
          }
        }
        // More records than one poll reads: say which ones were not checked, never pass over them.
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

      for (const [contractId, holders] of byContract) {
        const slot = await mirror.slot(contractId, EIP1967_IMPLEMENTATION_SLOT, 0);
        if (slot && cmpTs(slot.timestamp, since) > 0 && cmpTs(slot.timestamp, until) <= 0) {
          for (const target of holders) {
            out.push({
              id: `${name}:code:${contractId}:${slot.timestamp}:${target.venue.id}`,
              at: tsToIso(slot.timestamp),
              watcher: name,
              venueId: target.venue.id,
              severity: 'alarm',
              summary: `The code behind proxy contract ${contractId}, which ${target.venue.name} depends on, was replaced: its implementation is now 0x${slot.value.slice(-40)}.`,
              evidence: [
                { what: `Implementation slot of ${contractId}`, url: mirror.slotUrl(contractId, EIP1967_IMPLEMENTATION_SLOT), at: tsToIso(slot.timestamp) },
                { what: `Contract ${contractId} on the explorer`, url: mirror.contractUrl(contractId) },
              ],
            });
          }
        }
        // A pool emits thousands of trade events a day and none of the control events; skip its logs here.
        if (pools.has(contractId)) continue;
        const logs = await mirror.logs(contractId, since, until, 3);
        for (const log of logs.rows) {
          const known = CONTROL_EVENTS[log.topics[0] ?? ''];
          if (!known || cmpTs(log.timestamp, since) <= 0) continue;
          for (const target of holders) {
            out.push({
              id: `${name}:event:${contractId}:${log.timestamp}:${log.index}:${target.venue.id}`,
              at: tsToIso(log.timestamp),
              watcher: name,
              venueId: target.venue.id,
              severity: known.severity,
              summary: `Contract ${contractId}, which ${target.venue.name} depends on: ${known.what}.`,
              evidence: [mirror.txEvidence(`The transaction in which ${contractId} emitted the event`, log.timestamp), { what: `Contract ${contractId} on the explorer`, url: mirror.contractUrl(contractId) }],
            });
          }
        }
        const lastLog = logs.rows[logs.rows.length - 1];
        if (logs.truncated && lastLog) {
          for (const target of holders) {
            out.push({
              id: `${name}:unread:${contractId}:${lastLog.timestamp}:${target.venue.id}`,
              at: tsToIso(lastLog.timestamp),
              watcher: name,
              venueId: target.venue.id,
              severity: 'unusual',
              summary: `Contract ${contractId}, which ${target.venue.name} depends on, emitted more events in this window than one poll reads; those after ${tsToIso(lastLog.timestamp)} were not checked this time.`,
              evidence: [{ what: `Contract ${contractId} on the explorer`, url: mirror.contractUrl(contractId) }],
            });
          }
        }
      }
      return out;
    },
  };
}
