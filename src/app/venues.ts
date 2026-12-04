// The venues the agent reads and acts in. A venue named by the leash is opened once and kept. Only
// SaucerSwap V2 pools are opened here; any other kind of id is reported and left alone.
import { NETWORKS, type Network } from '../config.js';
import type { PositionState, TokenAmount, VenueRef, VenueState } from '../types.js';
import { SaucerV2Adapter } from '../venues/saucer-v2-adapter.js';
import { readWallet } from '../venues/wallet.js';
import { parseVenueId } from '../watch/discover.js';
import { isDollarToken } from '../watch/registry.js';
import type { Parts } from './parts.js';

export interface VenueRead {
  adapters: SaucerV2Adapter[];
  refs: VenueRef[];
  states: VenueState[];
  positions: PositionState[];
  // `unsupported`: a kind of venue this agent cannot open at all, so it holds none of its money.
  unreadable: { venueId: string; why: string; unsupported: boolean }[];
}

const NATIVE = 'HBAR';

export class Venues {
  private readonly open = new Map<string, SaucerV2Adapter>();
  private readonly refused = new Map<string, string>();
  private readonly unsupported = new Set<string>();

  constructor(private readonly parts: Pick<Parts, 'chain' | 'sender' | 'network' | 'now'>) {}

  adapter(venueId: string): SaucerV2Adapter | undefined {
    return this.open.get(venueId);
  }

  all(): SaucerV2Adapter[] {
    return [...this.open.values()];
  }

  /** Opens the adapter for a venue id, once. Returns undefined, with the reason kept, when it cannot. */
  async ensure(venueId: string): Promise<SaucerV2Adapter | undefined> {
    const have = this.open.get(venueId);
    if (have) return have;
    const parsed = parseVenueId(venueId);
    if (!parsed || parsed.kind !== 'pool') {
      this.refused.set(venueId, 'only SaucerSwap V2 pools are wired to the running agent');
      this.unsupported.add(venueId);
      return undefined;
    }
    try {
      const { chain, sender, network } = this.parts;
      // Read-only first, to learn the pool's tokens; a dollar-to-dollar pool is a steady placement.
      const probe = await SaucerV2Adapter.open({ chain, poolId: parsed.entity, venueId });
      const steady = probe.ref.tokens.every((t) => isDollarToken(network, t));
      const now = (): number => this.parts.now().getTime();
      const adapter = await SaucerV2Adapter.open({ chain, poolId: parsed.entity, venueId, exposure: steady ? 'steady' : 'moving', now, ...(sender ? { sender } : {}) });
      this.open.set(venueId, adapter);
      this.refused.delete(venueId);
      return adapter;
    } catch (err) {
      this.refused.set(venueId, err instanceof Error ? err.message : String(err));
      return undefined;
    }
  }

  /** Reads every venue named, and the owner's position in each. A venue that cannot be read is listed, not dropped in silence. */
  async read(venueIds: readonly string[], owner: string | null, at: string): Promise<VenueRead> {
    const out: VenueRead = { adapters: [], refs: [], states: [], positions: [], unreadable: [] };
    for (const id of [...new Set(venueIds)]) {
      const adapter = await this.ensure(id);
      if (!adapter) {
        out.unreadable.push({ venueId: id, why: this.refused.get(id) ?? 'not readable', unsupported: this.unsupported.has(id) });
        continue;
      }
      try {
        const state = await adapter.readVenue();
        const position: PositionState = owner
          ? await adapter.readPosition(owner)
          : { venueId: id, at, open: false, holdings: [], unclaimed: [], valueUsd: 0 };
        out.adapters.push(adapter);
        out.refs.push(adapter.ref);
        out.states.push(state);
        out.positions.push(position);
      } catch (err) {
        out.unreadable.push({ venueId: id, why: err instanceof Error ? err.message : String(err), unsupported: false });
      }
    }
    return out;
  }

  /** What the account holds: HBAR as 'HBAR', and every token of the venues read plus the network's USDC. */
  async wallet(owner: string, refs: readonly VenueRef[]): Promise<TokenAmount[]> {
    const { usdc, whbar } = NETWORKS[this.parts.network].tokens;
    const tokens = new Set<string>([usdc]);
    for (const ref of refs) for (const t of ref.tokens) if (t !== whbar) tokens.add(t);
    return readWallet(this.parts.chain, owner, [...tokens]);
  }
}

/** Dollars per HBAR: from a pool that pairs it, else from the network's own exchange rate. */
export async function hbarUsd(parts: Pick<Parts, 'chain'>, states: readonly VenueState[]): Promise<number> {
  for (const s of states) {
    const p = s.priceUsd[NATIVE];
    if (typeof p === 'number' && Number.isFinite(p) && p > 0) return p;
  }
  const rate = await parts.chain.get<{ current_rate?: { cent_equivalent?: number; hbar_equivalent?: number } }>('/api/v1/network/exchangerate');
  const cents = rate.current_rate?.cent_equivalent;
  const hbars = rate.current_rate?.hbar_equivalent;
  if (!cents || !hbars) throw new Error('no HBAR price: no pool pairs it and the network gave no exchange rate');
  return cents / hbars / 100;
}

/** The dollar price of a token, from whichever venue state carries it. Dollar tokens with no price read count as one dollar. */
export function priceOf(token: string, states: readonly VenueState[], dollar: boolean): number | undefined {
  for (const s of states) {
    const p = s.priceUsd[token];
    if (typeof p === 'number' && Number.isFinite(p) && p > 0) return p;
  }
  return dollar ? 1 : undefined;
}

/**
 * The dollar value of the dollar tokens, other than USDC, that sit idle in the account: what an exit from
 * a dollar-to-dollar pool paid out on its second side. They are the book's money like idle USDC is; left
 * out, the book would seem to shrink by that much after such an exit. A token whose decimals are not known
 * is not counted.
 */
export function idleDollarsUsd(
  network: Network,
  wallet: readonly TokenAmount[],
  decimalsOf: (token: string) => number | undefined,
  states: readonly VenueState[],
): number {
  const { usdc } = NETWORKS[network].tokens;
  let usd = 0;
  for (const held of wallet) {
    if (held.token === usdc || held.token === NATIVE || held.amount <= 0n || !isDollarToken(network, held.token)) continue;
    const decimals = decimalsOf(held.token);
    if (decimals === undefined) continue;
    usd += (Number(held.amount) / 10 ** decimals) * (priceOf(held.token, states, true) ?? 1);
  }
  return usd;
}
