// profile(venue): the read anyone can ask for. It collects public facts, scores them with plain
// arithmetic and returns a RiskProfile whose every factor links to a record a reader can open.
import type { Network } from '../config.js';
import type { Thresholds, VenueRef } from '../types.js';
import { Http, type HttpOptions } from '../watch/http.js';
import { Mirror } from '../watch/mirror.js';
import { Saucer } from '../watch/saucerswap.js';
import { DefiLlama } from '../watch/sources/defillama.js';
import { defaultFeeds } from '../watch/sources/feed.js';
import { collectFacts, type Readers } from './collect.js';
import { scoreVenue, type GradedProfile } from './score.js';
import { DEFAULT_THRESHOLDS } from './thresholds.js';

/** Builds the readers for one network. Everything is read-only; no key is loaded anywhere here. */
export function makeReaders(network: Network, opts: HttpOptions & { http?: Http } = {}): Readers {
  const http = opts.http ?? new Http(opts);
  return {
    mirror: new Mirror(http, network),
    saucer: new Saucer(http, network, opts.now),
    llama: new DefiLlama(http),
    feeds: defaultFeeds(http),
    ...(opts.now ? { now: opts.now } : {}),
  };
}

/** A venue's risk profile: four scores, the factors behind them with evidence, and a grade. */
export async function profile(venue: VenueRef, readers: Readers, thresholds: Thresholds = DEFAULT_THRESHOLDS): Promise<GradedProfile> {
  return scoreVenue(await collectFacts(venue, readers), thresholds);
}
