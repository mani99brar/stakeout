// The watchers, in one place. All of them are read-only.
import type { Network } from '../config.js';
import { contractWatcher } from './contracts.js';
import type { Http } from './http.js';
import { Mirror } from './mirror.js';
import type { OffchainSource } from './offchain.js';
import { reservesWatcher } from './reserves.js';
import { statusWatcher } from './status.js';
import { supplyWatcher, type SupplyMemory } from './supply.js';
import { talkWatcher, type TalkTarget } from './talk.js';
import { tokenAdminWatcher } from './token-admin.js';
import type { Watcher, WatchTarget } from './watcher.js';

export * from './watcher.js';
export { contractWatcher, reservesWatcher, statusWatcher, supplyWatcher, talkWatcher, tokenAdminWatcher };
export type { TalkTarget, SupplyMemory };
export { discoverVenues, findVenue, parseVenueId, poolVenueId, tokenVenueId } from './discover.js';
export { allowedSources, type OffchainItem, type OffchainSource } from './offchain.js';

export interface WatcherSetup {
  http: Http;
  network: Network;
  targets: WatchTarget[];
  sources?: OffchainSource[]; // off-chain sources; leave out to watch public records only
  talk?: TalkTarget[];
  paidSources?: string[]; // from the owner's leash; paid sources not named here are skipped
  ownAccounts?: string[];
  supplyMemory?: SupplyMemory;
}

/** Every watcher for a set of venues. */
export function allWatchers(s: WatcherSetup): Watcher[] {
  const mirror = new Mirror(s.http, s.network);
  const watchers: Watcher[] = [
    tokenAdminWatcher(mirror, s.targets, s.ownAccounts ? { ownAccounts: s.ownAccounts } : {}),
    supplyWatcher(mirror, s.targets, s.supplyMemory ? { memory: s.supplyMemory } : {}),
    reservesWatcher(mirror, s.targets),
    contractWatcher(mirror, s.targets),
    statusWatcher(s.http, s.network),
  ];
  if (s.sources?.length && s.talk?.length) watchers.push(talkWatcher(s.sources, s.talk, s.paidSources ?? []));
  return watchers;
}
