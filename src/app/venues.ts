// The venues the agent reads and acts in. A venue named by the leash is opened once and kept. Two kinds
// are opened here: SaucerSwap V2 pools ("hedera:saucerswap-v2:<pool id>") and protocol tokens bought and
// held in the agent's own account ("hedera:token:<token id>"). Any other kind of id is reported and left alone.
//
// A held token is bought and sold through one SaucerSwap V2 pool that pairs it with the network's USDC or
// with HBAR. Which pool is a fixed rule, so the same token always trades the same way: the pool named for it
// in STAKEOUT_TOKEN_POOLS ("<token id>=<pool id>,..."), else the deepest V2 pool SaucerSwap lists that pairs
// it with USDC or wrapped HBAR (by the dollar value of its two reserves; on a tie, the USDC pool).
import { NETWORKS, type Network } from '../config.js';
import type { PositionState, TokenAmount, VenueRef, VenueState } from '../types.js';
import { SaucerV2Adapter } from '../venues/saucer-v2-adapter.js';
import { TokenHoldingAdapter } from '../venues/token-holding-adapter.js';
import { readWallet } from '../venues/wallet.js';
import { parseVenueId, roughTvlUsd } from '../watch/discover.js';
import { isDollarToken } from '../watch/registry.js';
import type { Parts } from './parts.js';

/** Either kind of venue the running agent can act in. Both read, quote their pool and execute through the action module. */
export type AgentAdapter = SaucerV2Adapter | TokenHoldingAdapter;

/** The token-to-pool table of STAKEOUT_TOKEN_POOLS. A malformed entry is refused, never guessed. */
export function tokenPoolsFromEnv(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of (raw ?? '').split(',').map((e) => e.trim()).filter(Boolean)) {
    const m = /^(0\.0\.\d+)=(0\.0\.\d+)$/.exec(entry);
    if (!m) throw new Error(`STAKEOUT_TOKEN_POOLS: entry ${JSON.stringify(entry.slice(0, 40))} is not <token id>=<pool id>`);
    out[m[1]!] = m[2]!;
  }
  return out;
}

export interface VenueRead {
  adapters: AgentAdapter[];
  refs: VenueRef[];
  states: VenueState[];
  positions: PositionState[];
  // `unsupported`: a kind of venue this agent cannot open at all, so it holds none of its money.
  unreadable: { venueId: string; why: string; unsupported: boolean }[];
}

const NATIVE = 'HBAR';

export class Venues {
  private readonly open = new Map<string, AgentAdapter>();
  private readonly refused = new Map<string, string>();
  private readonly unsupported = new Set<string>();
  private readonly tokenPools: Record<string, string>;

  constructor(private readonly parts: Pick<Parts, 'chain' | 'sender' | 'network' | 'now'> & Partial<Pick<Parts, 'readers' | 'say'>>, tokenPools: Record<string, string> = tokenPoolsFromEnv(process.env.STAKEOUT_TOKEN_POOLS)) {
    this.tokenPools = tokenPools;
  }

  adapter(venueId: string): AgentAdapter | undefined {
    return this.open.get(venueId);
  }

  all(): AgentAdapter[] {
    return [...this.open.values()];
  }

  /** The pool a held token trades through, by the rule at the top of this file. */
  async tradingPool(tokenId: string): Promise<string> {
    const named = this.tokenPools[tokenId];
    if (named) return named;
    const saucer = this.parts.readers?.saucer;
    if (!saucer) throw new Error(`no pool is named for ${tokenId} in STAKEOUT_TOKEN_POOLS and SaucerSwap's list cannot be read here`);
    const { usdc, whbar } = NETWORKS[this.parts.network].tokens;
    const pairs = (await saucer.v2Pools())
      .filter((p) => (p.tokenA.id === tokenId && [usdc, whbar].includes(p.tokenB.id)) || (p.tokenB.id === tokenId && [usdc, whbar].includes(p.tokenA.id)))
      .map((p) => ({ id: p.contractId, usd: roughTvlUsd(p), usdc: p.tokenA.id === usdc || p.tokenB.id === usdc }))
      .sort((a, b) => b.usd - a.usd || Number(b.usdc) - Number(a.usdc));
    const best = pairs[0];
    if (!best) throw new Error(`SaucerSwap lists no V2 pool that pairs ${tokenId} with USDC or HBAR`);
    return best.id;
  }

  /** Opens the adapter for a venue id, once. Returns undefined, with the reason kept, when it cannot. */
  async ensure(venueId: string): Promise<AgentAdapter | undefined> {
    const have = this.open.get(venueId);
    if (have) return have;
    const parsed = parseVenueId(venueId);
    if (!parsed) {
      this.refused.set(venueId, 'only SaucerSwap V2 pools and held Hedera tokens are wired to the running agent');
      this.unsupported.add(venueId);
      return undefined;
    }
    if (parsed.kind === 'token') {
      try {
        const { chain, sender } = this.parts;
        const poolId = await this.tradingPool(parsed.entity);
        const now = (): number => this.parts.now().getTime();
        const adapter = await TokenHoldingAdapter.open({ chain, tokenId: parsed.entity, poolId, venueId, now, ...(sender ? { sender } : {}) });
        this.open.set(venueId, adapter);
        this.refused.delete(venueId);
        return adapter;
      } catch (err) {
        this.refused.set(venueId, err instanceof Error ? err.message : String(err));
        return undefined;
      }
    }
    try {
      const { chain, sender, network, say } = this.parts;
      // Read-only first, to learn the pool's tokens; a dollar-to-dollar pool is a steady placement.
      const probe = await SaucerV2Adapter.open({ chain, poolId: parsed.entity, venueId });
      const steady = probe.ref.tokens.every((t) => isDollarToken(network, t));
      const now = (): number => this.parts.now().getTime();
      const adapter = await SaucerV2Adapter.open({ chain, poolId: parsed.entity, venueId, exposure: steady ? 'steady' : 'moving', now, ...(sender ? { sender } : {}), ...(say ? { log: say } : {}) });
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
