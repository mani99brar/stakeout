// The watchers, in one place. All of them are read-only.
import type { Network } from '../config.js';
import { swapActivityWatcher, type ActivityMemory, type ActivityTally } from './activity.js';
import { contractWatcher } from './contracts.js';
import type { Http } from './http.js';
import { liquidityWatcher, type OwnMove, type PoolLookMemory } from './liquidity.js';
import { Mirror } from './mirror.js';
import { priceWatcher, type PriceLook, type PriceMemory } from './price.js';
import type { OffchainSource } from './offchain.js';
import { reservesWatcher } from './reserves.js';
import { statusWatcher } from './status.js';
import { supplyWatcher, type SupplyMemory } from './supply.js';
import { talkWatcher, type TalkTarget } from './talk.js';
import { tokenAdminWatcher } from './token-admin.js';
import type { Watcher, WatchTarget } from './watcher.js';

export * from './watcher.js';
export { contractWatcher, liquidityWatcher, priceWatcher, reservesWatcher, statusWatcher, supplyWatcher, swapActivityWatcher, talkWatcher, tokenAdminWatcher };
export type { TalkTarget, SupplyMemory, PoolLookMemory, OwnMove, PriceLook, PriceMemory, ActivityMemory, ActivityTally };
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
  poolMemory?: PoolLookMemory; // the liquidity watcher's last look at each pool; leave out and each set of watchers starts afresh
  ownMoves?: OwnMove[]; // the agent's own moves, so the liquidity and price watchers do not report them
  prices?: PriceLook[]; // this round's read of each venue whose price is watched; leave out to watch no price
  priceMemory?: PriceMemory;
  activityMemory?: ActivityMemory; // the swap-activity watcher's tally of each pool's last hour; leave out and each look reads the hour afresh
}

/** Every watcher for a set of venues. */
export function allWatchers(s: WatcherSetup): Watcher[] {
  const mirror = new Mirror(s.http, s.network);
  const watchers: Watcher[] = [
    tokenAdminWatcher(mirror, s.targets, s.ownAccounts ? { ownAccounts: s.ownAccounts } : {}),
    supplyWatcher(mirror, s.targets, s.supplyMemory ? { memory: s.supplyMemory } : {}),
    reservesWatcher(mirror, s.targets),
    swapActivityWatcher(mirror, s.targets, { ...(s.activityMemory ? { memory: s.activityMemory } : {}), ...(s.ownAccounts ? { ownAccounts: s.ownAccounts } : {}) }),
    liquidityWatcher(mirror, s.targets, { ...(s.poolMemory ? { memory: s.poolMemory } : {}), ...(s.ownMoves ? { ownMoves: s.ownMoves } : {}) }),
    contractWatcher(mirror, s.targets),
    statusWatcher(s.http, s.network),
  ];
  if (s.prices) watchers.push(priceWatcher(mirror, s.prices, { ...(s.priceMemory ? { memory: s.priceMemory } : {}), ...(s.ownMoves ? { ownMoves: s.ownMoves } : {}) }));
  if (s.sources?.length && s.talk?.length) watchers.push(talkWatcher(s.sources, s.talk, s.paidSources ?? []));
  return watchers;
}
