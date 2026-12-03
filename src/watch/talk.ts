// Turns items from the off-chain sources into signals. Talk never raises an alarm by itself:
// a negative item that names a venue is "unusual", and only a hack-list entry recorded against
// the venue's own protocol (joined by id) is an alarm.
import type { Signal } from '../types.js';
import { allowedSources, isNegative, itemEvidence, itemsAbout, type OffchainSource } from './offchain.js';
import type { Watcher, WatchWindow } from './watcher.js';

export interface TalkTarget {
  venueId?: string; // absent for network-wide talk
  words: string[]; // lower-case names to look for
  protocolIds?: string[]; // DefiLlama ids of the venue's protocol and its token issuers
}

export interface TalkMemory {
  has(key: string): boolean;
  add(key: string): void;
}

/**
 * Sources stamp items with odd times: a hack list dates an entry at midnight of the day it
 * happened, days before the entry appears. So an item is reported when it is first seen, not when
 * it is dated. The first look at a source only takes note of what is already there (older than
 * the window); after that, anything not seen before is new, whatever date it carries.
 */
export function talkWatcher(sources: OffchainSource[], targets: TalkTarget[], paidSources: string[] = [], memory?: TalkMemory): Watcher {
  const name = 'talk';
  const store = new Set<string>();
  const seen: TalkMemory = memory ?? { has: (k) => store.has(k), add: (k) => void store.add(k) };
  const baselined = new Set<string>();
  return {
    name,
    async poll(w: WatchWindow, unread?: (what: string) => void): Promise<Signal[]> {
      const since = Date.parse(w.since);
      const until = Date.parse(w.until);
      const out: Signal[] = [];
      const failures: string[] = [];
      for (const source of allowedSources(sources, paidSources)) {
        let items;
        try {
          const all = (await source.items()).filter((i) => Date.parse(i.at) <= until);
          const first = !baselined.has(source.name);
          baselined.add(source.name);
          items = all.filter((i) => {
            const key = `${source.name}:${i.id}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return !first || Date.parse(i.at) > since;
          });
        } catch (err) {
          failures.push(`${source.name}: ${(err as Error).message}`);
          continue;
        }
        for (const target of targets) {
          const direct = items.filter((i) => i.protocolId !== undefined && (target.protocolIds ?? []).includes(i.protocolId));
          const named = itemsAbout(items, target.words).filter(isNegative);
          for (const item of new Set([...direct, ...named])) {
            const isDirect = direct.includes(item);
            out.push({
              id: `${name}:${source.name}:${item.id}${target.venueId ? `:${target.venueId}` : ''}`,
              at: item.at,
              watcher: name,
              ...(target.venueId ? { venueId: target.venueId } : {}),
              severity: isDirect ? 'alarm' : 'unusual',
              summary: isDirect ? `${source.name} records an exploit against this venue's protocol: ${item.title}.` : `${source.name}: "${item.title}" names ${target.words.find((x) => itemsAbout([item], [x]).length) ?? 'this venue'}.`,
              evidence: [itemEvidence(item)],
            });
          }
        }
      }
      // If every source failed the caller should know the watcher was blind, not quiet.
      if (failures.length && failures.length === allowedSources(sources, paidSources).length) throw new Error(`no off-chain source could be read (${failures.join('; ')})`);
      // If only some failed, the others' signals stand and the unread sources are named.
      for (const f of failures) unread?.(f);
      return out;
    },
  };
}
