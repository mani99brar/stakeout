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

export function talkWatcher(sources: OffchainSource[], targets: TalkTarget[], paidSources: string[] = []): Watcher {
  const name = 'talk';
  return {
    name,
    async poll(w: WatchWindow): Promise<Signal[]> {
      const since = Date.parse(w.since);
      const until = Date.parse(w.until);
      const out: Signal[] = [];
      const failures: string[] = [];
      for (const source of allowedSources(sources, paidSources)) {
        let items;
        try {
          items = (await source.items()).filter((i) => Date.parse(i.at) > since && Date.parse(i.at) <= until);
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
      return out;
    },
  };
}
