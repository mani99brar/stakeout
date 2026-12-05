// The shop inside the agent's own process: paid risk reads over x402, sold from the profiles the
// agent itself graded this round, with the leash's floor behind the pre-deposit check and every
// sale going into the same books. It holds no key: payments land in the agent's account and the
// facilitator settles them.
import { createServer, type Server } from 'node:http';
import { HTTPFacilitatorClient } from '@x402/core/server';
import type { FacilitatorClient } from '@x402/core/server';
import type { TeamWallets } from '../log/team-wallets.js';
import { mirrorConfirmer, networkHbarUsd } from '../shop/confirm.js';
import { x402Network } from '../shop/pricing.js';
import { DEFAULT_CHECK_RULES, type ProfileSource } from '../shop/reads.js';
import { FACILITATOR_URL, createShop, type Shop, type ShopDeps } from '../shop/server.js';
import { makeTokenScan } from '../shop/token-scan.js';
import { makeXray } from '../shop/xray.js';
import type { RiskProfile, VenueState } from '../types.js';
import type { Agent } from './agent.js';

/** What the shop sells: the profiles and venue states of the agent's latest round. */
export class LiveProfiles implements ProfileSource {
  private profiles: RiskProfile[] = [];
  private states: VenueState[] = [];
  securityFloor: number | null = null;

  update(profiles: RiskProfile[], states: VenueState[], securityFloor: number | null): void {
    this.profiles = profiles;
    this.states = states;
    this.securityFloor = securityFloor;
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
