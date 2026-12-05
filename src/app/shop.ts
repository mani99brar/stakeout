// The shop inside the agent's own process: paid risk reads over x402, sold from the profiles the
// agent itself graded this round and the alarms of its watchers that still stand, with the leash's
// floor behind the pre-deposit check and every sale going into the same books. It holds no key: payments land in the agent's account and the
// facilitator settles them.
import { createServer, type Server } from 'node:http';
import { HTTPFacilitatorClient } from '@x402/core/server';
import type { FacilitatorClient } from '@x402/core/server';
import type { TeamWallets } from '../log/team-wallets.js';
import { standingFor, type KeptAlarm } from '../shop/alarms.js';
import { mirrorConfirmer, networkHbarUsd } from '../shop/confirm.js';
import { x402Network } from '../shop/pricing.js';
import { DEFAULT_CHECK_RULES, type ProfileSource, type ReadContext } from '../shop/reads.js';
import { FACILITATOR_URL, createShop, type Shop, type ShopDeps } from '../shop/server.js';
import { makeTokenScan } from '../shop/token-scan.js';
import { makeXray } from '../shop/xray.js';
import type { RiskProfile, VenueState } from '../types.js';
import type { Agent } from './agent.js';

/** What the agent hands the shop beside its profiles each round (Agent.forShop). */
export interface ShopNotes {
  alarms: readonly KeptAlarm[]; // the alarms it keeps for the shop, on disk between rounds and restarts
  alarmHours: number; // how long one stands: the active judgement's reenterAfterHours
  drill: { note: string; venues: readonly string[] } | null; // the venues whose grade a drill stated this round
}

/** What the shop sells: the profiles and venue states of the agent's latest round, and its alarms that stand. */
export class LiveProfiles implements ProfileSource {
  private profiles: RiskProfile[] = [];
  private states: VenueState[] = [];
  private notes: ShopNotes = { alarms: [], alarmHours: 0, drill: null };
  securityFloor: number | null = null;

  update(profiles: RiskProfile[], states: VenueState[], securityFloor: number | null, notes: ShopNotes): void {
    this.profiles = profiles;
    this.states = states;
    this.securityFloor = securityFloor;
    this.notes = { alarms: [...notes.alarms], alarmHours: notes.alarmHours, drill: notes.drill };
  }
  /** The alarms that stand for a venue at `now`, and the drill's note where its grade is stated. */
  context(venueId: string, now: Date): ReadContext {
    const { alarms, alarmHours, drill } = this.notes;
    return { alarms: standingFor(alarms, venueId, now, alarmHours), ...(drill?.venues.includes(venueId) ? { drill: drill.note } : {}) };
  }
  async get(venueId: string): Promise<RiskProfile | undefined> {
    return this.profiles.find((p) => p.venue.id === venueId);
  }
  async list(): Promise<RiskProfile[]> {
    return [...this.profiles];
  }
  state(venueId: string): VenueState | undefined {
    return this.states.find((s) => s.venueId === venueId);
  }
}

export interface ShopOptions {
  agent: Agent;
  team: Pick<TeamWallets, 'classify'>;
  live: LiveProfiles;
  facilitator?: FacilitatorClient; // tests pass a stand-in; the real one is the network's facilitator
  overrides?: Partial<ShopDeps>;
}

/** Builds the shop on the agent's own parts. Throws when the facilitator does not settle on this network. */
export async function buildShop(opts: ShopOptions): Promise<Shop> {
  const { agent, live } = opts;
  const { parts } = agent;
  if (!parts.agentAccount) throw new Error('the shop needs the agent account its payments land in');
  if (!parts.books) throw new Error('the shop needs the books its sales go into');
  const facilitator = opts.facilitator ?? new HTTPFacilitatorClient({ url: FACILITATOR_URL[parts.network] });
  // Asked before the shop is built: the payment library ends the whole process if it finds this out later.
  const supported = await facilitator.getSupported();
  const kind = supported.kinds.find((k) => k.x402Version === 2 && k.scheme === 'exact' && k.network === x402Network(parts.network));
  if (!kind) throw new Error(`the facilitator does not settle exact payments on ${x402Network(parts.network)}`);
  const books = parts.books;
  return createShop({
    network: parts.network,
    payTo: parts.agentAccount,
    profiles: live,
    facilitator,
    team: opts.team,
    books: async (entry) => {
      const stored = await books.add(entry);
      parts.say(`SHOP sale booked as ${stored.side}/${stored.source}: ${stored.txId ?? ''}`);
    },
    xray: makeXray({ network: parts.network }),
    scan: makeTokenScan({ network: parts.network }),
    confirm: mirrorConfirmer(parts.network, { waitMs: 60_000 }),
    hbarUsd: () => networkHbarUsd(parts.network),
    // The pre-deposit check uses the floor of the leash in force; with none in force, the shop's own default.
    checkRules: async () => ({ ...DEFAULT_CHECK_RULES, ...(live.securityFloor === null ? {} : { securityFloor: live.securityFloor }) }),
    venueState: async (venueId) => live.state(venueId),
    context: async (venueId, now) => live.context(venueId, now),
    log: parts.say,
    ...opts.overrides,
  });
}

/** Serves the shop over HTTP. Returns the server and a stop that waits for open sales to reach the books. */
export async function serveShop(shop: Shop, port: number, host: string): Promise<{ server: Server; stop(): Promise<void> }> {
  const server = createServer(shop.app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  return {
    server,
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => void shop.idle().then(() => resolve()));
        server.closeAllConnections?.();
      }),
  };
}
