// Gathers the public facts a venue's profile is scored from: token keys and who holds them,
// the pool's contract and reserves, trading history, and what the free off-chain sources say.
// Every read goes through the shared Http layer, so it is cached and rate-limited.
import { id as keccakText } from 'ethers';
import { NETWORKS } from '../config.js';
import type { PositionState, VenueRef } from '../types.js';
import { EIP1967_IMPLEMENTATION_SLOT } from '../watch/contracts.js';
import { parseVenueId } from '../watch/discover.js';
import { decodeMirrorKey, type KeyShape } from '../watch/hedera-key.js';
import { toBig, type Http } from '../watch/http.js';
import { idFromLongZero, type Mirror, type MirrorToken } from '../watch/mirror.js';
import { allowedSources, isNegative, itemsAbout, tidy, type OffchainItem, type OffchainSource } from '../watch/offchain.js';
import { isDollarToken, knownToken, SAUCERSWAP_V2 } from '../watch/registry.js';
import type { DayBar, Saucer, SaucerTokenInfo } from '../watch/saucerswap.js';
import { HACKS_URL, hacksFor, networkHacks, PROTOCOLS_URL, protocolsForToken, type DefiLlama, type LlamaHack, type LlamaProtocol } from '../watch/sources/defillama.js';
import { isOpen, readStatus, STATUS_PAGE, type StatusIncident } from '../watch/status.js';
import type { TalkTarget } from '../watch/talk.js';
import { targetFor, type WatchTarget } from '../watch/watcher.js';
import { KEY_ROLES, type ContractFacts, type HeldInput, type HolderFacts, type KeyRole, type PoolFacts, type TalkFacts, type TokenFacts, type TradingPoolFacts, type VenueFacts } from './facts.js';

export interface Readers {
  mirror: Mirror;
  saucer: Saucer;
  llama: DefiLlama;
  feeds: OffchainSource[]; // news and incident feeds; paid ones are skipped unless listed in `paidSources`
  paidSources?: string[];
  positions?: PositionState[]; // the agent's own positions, when the caller knows them
  now?: () => number;
}

const selector = (signature: string): string => keccakText(signature).slice(0, 10);


// A pool keeps two running counters of the fees it has paid per unit of liquidity in range. They
// sit in storage slots 1 and 2, which is where the mirror node can show their value at a past
// moment; the public functions of the same name give their value now, and are used to check
// that the slots are what they are taken for.
const FEE_GROWTH = [
  { slot: '0x1', getter: selector('feeGrowthGlobal0X128()') },
  { slot: '0x2', getter: selector('feeGrowthGlobal1X128()') },
] as const;
const FEE_GROWTH_DAYS = 30;
const DAY_SECONDS = 86_400;

const PAUSE_SELECTORS = ['pause()', 'unpause()'].map(selector);
const UPGRADE_SELECTORS = ['upgradeTo(address)', 'upgradeToAndCall(address,bytes)'].map(selector);

/** True when the runtime bytecode pushes one of the 4-byte selectors (PUSH4 = 0x63). */
export function hasSelector(runtimeBytecode: string | undefined, selectors: string[]): boolean {
  if (!runtimeBytecode) return false;
  const code = runtimeBytecode.toLowerCase();
  return selectors.some((s) => code.includes(`63${s.slice(2).toLowerCase()}`));
}

const word = (result: string, index: number): bigint => BigInt(`0x${result.slice(2 + index * 64, 2 + (index + 1) * 64) || '0'}`);
const signed = (v: bigint, bits: number): bigint => (v >= 1n << BigInt(bits - 1) ? v - (1n << BigInt(bits)) : v);

const TOKEN_KEY_FIELD: Record<KeyRole, keyof MirrorToken> = {
  admin: 'admin_key',
  wipe: 'wipe_key',
  freeze: 'freeze_key',
  pause: 'pause_key',
  kyc: 'kyc_key',
  supply: 'supply_key',
  feeSchedule: 'fee_schedule_key',
};

class Collector {
  private readonly contracts = new Map<string, Promise<ContractFacts>>();
  readonly gaps: string[] = [];
  /** The exchange and price URLs this venue's read asked for, with what each one is in plain words. */
  readonly asked = new Map<string, string>();

  constructor(private readonly r: Readers) {}

  contract(id: string, probeSafe: boolean): Promise<ContractFacts> {
    const key = `${id}:${probeSafe}`;
    let p = this.contracts.get(key);
    if (!p) {
      p = this.readContract(id, probeSafe);
      this.contracts.set(key, p);
    }
    return p;
  }

  private async readContract(id: string, probeSafe: boolean): Promise<ContractFacts> {
    const { mirror } = this.r;
    const url = mirror.contractUrl(id);
    const none: ContractFacts = { id, url, exists: false, deleted: false, adminKey: { kind: 'unknown', raw: '' }, selfAdmin: false, canPause: false, canUpgrade: false };
    if (!/^0\.0\.\d+$/.test(id)) return none;
    let c;
    try {
      c = await mirror.contract(id);
    } catch (err) {
      this.gaps.push(`contract ${id} (${(err as Error).message})`);
      return none;
    }
    if (!c) return none;
    const adminKey = decodeMirrorKey(c.admin_key);
    const facts: ContractFacts = {
      id,
      url,
      exists: true,
      deleted: c.deleted === true,
      adminKey,
      selfAdmin: adminKey.kind === 'contract' && adminKey.id === c.contract_id,
      canPause: hasSelector(c.runtime_bytecode, PAUSE_SELECTORS),
      canUpgrade: hasSelector(c.runtime_bytecode, UPGRADE_SELECTORS),
    };
    // A record without bytecode shows no selectors, which is not the same as having none.
    if (typeof c.runtime_bytecode !== 'string' || c.runtime_bytecode.length <= 2) facts.unread = 'its bytecode was not in the record';
    try {
      const slot = await mirror.slot(id, EIP1967_IMPLEMENTATION_SLOT, 10 * 60_000);
      if (slot && BigInt(slot.value) !== 0n) {
        facts.proxy = { implementation: `0x${slot.value.slice(-40)}`, changedAt: new Date(Number(slot.timestamp.split('.')[0]) * 1000).toISOString(), url: mirror.slotUrl(id, EIP1967_IMPLEMENTATION_SLOT) };
      }
    } catch (err) {
      facts.unread = facts.unread ? `${facts.unread}, and its proxy slot could not be read` : 'its proxy slot could not be read';
      this.gaps.push(`proxy slot of ${id} (${(err as Error).message})`);
    }
    if (probeSafe && !facts.proxy) {
      try {
        const threshold = await mirror.call(c.evm_address, selector('getThreshold()'), 10 * 60_000);
        const owners = threshold ? await mirror.call(c.evm_address, selector('getOwners()'), 10 * 60_000) : undefined;
        if (threshold && owners && owners.length >= 2 + 128) {
          const t = Number(word(threshold, 0));
          const n = Number(word(owners, 1));
          // The whole owner list must be there, and only distinct, non-zero addresses count:
          // a count alone, or one address repeated, does not make a multisig.
          if (t >= 1 && n >= t && n < 1_000 && owners.length >= 2 + 64 * (2 + n)) {
            const distinct = new Set(Array.from({ length: n }, (_, i) => word(owners, 2 + i)).filter((a) => a !== 0n));
            if (distinct.size >= t) facts.safe = { threshold: t, owners: distinct.size };
          }
        }
      } catch (err) {
        this.gaps.push(`multisig check of ${id} (${(err as Error).message})`);
      }
    }
    return facts;
  }

  async holder(key: KeyShape): Promise<HolderFacts> {
    if (key.kind !== 'contract') return { key };
    return { key, contract: await this.contract(key.id, true) };
  }

  async token(id: string, listed: SaucerTokenInfo | undefined, protocols: LlamaProtocol[], wantDaily: boolean): Promise<TokenFacts> {
    const { mirror, saucer, llama } = this.r;
    const network = mirror.network;
    const mt = await mirror.token(id);
    const known = knownToken(network, id);
    const keys = {} as Record<KeyRole, HolderFacts>;
    for (const role of KEY_ROLES) {
      // The mirror node writes a token without a key as `null`. A record that lacks the field
      // altogether was not read properly, and that is "unknown", not "no key".
      const raw = mt[TOKEN_KEY_FIELD[role]] as MirrorToken['admin_key'] | undefined;
      keys[role] = raw === undefined ? { key: { kind: 'unknown', raw: '' } } : await this.holder(decodeMirrorKey(raw));
    }
    const dollar = isDollarToken(network, id);
    // DefiLlama's listings and prices are keyed by mainnet addresses; a testnet id that happens to
    // share a number with a mainnet token must not inherit its issuer or its price.
    const onMainnet = network === 'mainnet';
    const linked = onMainnet ? protocolsForToken(protocols, id, known?.llamaSlugs ?? []) : [];
    const facts: TokenFacts = {
      id,
      symbol: known?.symbol ?? tidy(mt.symbol, 24),
      name: tidy(mt.name, 60),
      decimals: Number(mt.decimals),
      url: mirror.tokenUrl(id),
      apiUrl: mirror.tokenApiUrl(id),
      keys,
      supplyType: mt.supply_type,
      maxSupply: toBig(mt.max_supply),
      totalSupply: toBig(mt.total_supply),
      paused: mt.pause_status === 'PAUSED',
      deleted: mt.deleted === true,
      freezeDefault: mt.freeze_default === true,
      customFees: (mt.custom_fees?.fixed_fees?.length ?? 0) + (mt.custom_fees?.fractional_fees?.length ?? 0) > 0,
      dollar,
      priceUrl: saucer.tokensUrl(),
      daily: [],
      protocols: linked,
      talkWords: known?.talk ?? derivedTalkWords(mt, linked),
    };
    if (listed && Number.isFinite(listed.priceUsd) && listed.priceUsd > 0) facts.priceUsd = listed.priceUsd;
    if (dollar && onMainnet) {
      this.asked.set(llama.priceUrl([id]), `the reference price of ${facts.symbol}`);
      try {
        const ref = (await llama.hederaPrices([id])).get(id);
        if (ref && ref.confidence >= 0.9) facts.refPrice = { priceUsd: ref.price, url: llama.priceUrl([id]), at: ref.at };
      } catch {
        // No outside reference this time. The exchange's own price is used, and the profile says
        // the reference was not read, which is not the same as there being none.
        facts.refPriceUnread = true;
      }
    }
    if (known?.redemption) {
      try {
        const res = await mirror.call(known.redemption.contract, selector(known.redemption.call));
        if (res) facts.redemption = { rate: Number(word(res, 0)) / 10 ** known.redemption.rateDecimals, contract: known.redemption.contract, url: mirror.contractUrl(known.redemption.contract) };
      } catch (err) {
        this.gaps.push(`redemption rate of ${facts.symbol} (${(err as Error).message})`);
      }
    }
    if (wantDaily) {
      // The link is kept even when the read fails, so a factor that says "no history" still shows where it looked.
      facts.dailyUrl = saucer.tokenDailyUrl(id, 32);
      this.asked.set(facts.dailyUrl, `the daily prices of ${facts.symbol}`);
      try {
        facts.daily = await saucer.tokenDaily(id, 32);
      } catch (err) {
        this.gaps.push(`price history of ${facts.symbol} (${(err as Error).message})`);
      }
    }
    return facts;
  }

  /**
   * The growth of the pool's two fee counters over the last 30 whole UTC days. Both ends are
   * midnights, so the figure changes once a day and is the same whenever in the day it is read.
   * Undefined when the pool is younger than that, or when the slots do not agree with the
   * counters' own functions (the storage layout is not a public promise, so it is checked).
   */
  private async feeGrowth(contractId: string, nowMs: number): Promise<PoolFacts['feeGrowth']> {
    const { mirror } = this.r;
    const to = Math.floor(nowMs / 1000 / DAY_SECONDS) * DAY_SECONDS;
    const from = to - FEE_GROWTH_DAYS * DAY_SECONDS;
    const CHECK_TTL = 6 * 60 * 60_000;
    const grown: bigint[] = [];
    for (const { slot, getter } of FEE_GROWTH) {
      // Each read is made only if the one before it gave something: a contract with no such
      // slot or function costs one request, not four.
      const stored = await mirror.slot(contractId, slot, CHECK_TTL);
      const answered = stored ? await mirror.call(contractId, getter, CHECK_TTL) : undefined;
      const then = answered ? await mirror.slotAt(contractId, slot, from) : undefined;
      const until = then ? await mirror.slotAt(contractId, slot, to) : undefined;
      if (!stored || !answered || !then || !until) return undefined;
      const [storedNow, counterNow, a, b] = [BigInt(stored.value), word(answered, 0), BigInt(then.value), BigInt(until.value)];
      // The slot is the counter if it holds what the function answers and it never ran backwards.
      // The slot and the function are read moments apart and each answer may be reused for
      // hours, so either may be the newer one, and both may be older than the last midnight:
      // they may differ by up to a quarter of the 30 days' growth, in either direction. A slot
      // that holds something else differs by far more than that.
      const apart = counterNow > storedNow ? counterNow - storedNow : storedNow - counterNow;
      if (a > b || storedNow < a || apart * 4n > b - a) return undefined;
      grown.push(b - a);
    }
    return {
      from: new Date(from * 1000).toISOString(),
      to: new Date(to * 1000).toISOString(),
      days: FEE_GROWTH_DAYS,
      token0X128: grown[0]!,
      token1X128: grown[1]!,
      url: mirror.slotAtUrl(contractId, FEE_GROWTH[0].slot, to),
    };
  }

  async pool(venue: VenueRef, nowMs: number): Promise<PoolFacts> {
    const { mirror, saucer } = this.r;
    const contractId = venue.contract!;
    const listed = (await saucer.v2Pools()).find((p) => p.contractId === contractId);
    if (!listed) throw new Error(`${contractId} is not in SaucerSwap's V2 pool list`);
    // A V3-style pool orders its tokens by address; for Hedera tokens that is by entity number.
    const [token0, token1] = [...venue.tokens].sort((a, b) => Number(a.split('.')[2]) - Number(b.split('.')[2])) as [string, string];
    // Each token is asked for by id: a pool account that was sent many other tokens must not have
    // its own two pushed past the pages read and reported as a balance of zero.
    const reserves: PoolFacts['reserves'] = [];
    for (const tokenId of [token0, token1]) {
      const rel = await mirror.accountToken(contractId, tokenId);
      reserves.push({ tokenId, amount: rel ? toBig(rel.balance) : 0n, frozen: rel?.freeze_status === 'FROZEN', kycRevoked: rel?.kyc_status === 'REVOKED', associated: rel !== undefined });
    }

    let sqrtPriceX96 = toBig(listed.sqrtRatioX96);
    let tick = listed.tickCurrent;
    let liquidity = toBig(listed.liquidity);
    let lpFeeShare = 1;
    try {
      const slot0 = await mirror.call(contractId, selector('slot0()'));
      const liq = await mirror.call(contractId, selector('liquidity()'));
      if (!slot0 || slot0.length < 2 + 64 * 7 || !liq) throw new Error('the pool did not answer slot0() or liquidity()');
      sqrtPriceX96 = word(slot0, 0);
      tick = Number(signed(word(slot0, 1), 256));
      liquidity = word(liq, 0);
      // feeProtocol packs two denominators: the protocol takes 1/N of fees on each side.
      const packed = Number(word(slot0, 5));
      const take = (n: number): number => (n > 0 ? 1 / n : 0);
      lpFeeShare = 1 - (take(packed & 0xf) + take(packed >> 4)) / 2;
    } catch (err) {
      this.gaps.push(`live pool state of ${contractId} (${(err as Error).message}); the exchange's listed values were used`);
    }

    let daily: DayBar[] = [];
    this.asked.set(saucer.poolDailyUrl(listed.id, 32), 'the pool\'s daily volume and liquidity');
    try {
      daily = await saucer.poolDaily(listed.id, 32);
    } catch (err) {
      this.gaps.push(`volume history of ${contractId} (${(err as Error).message})`);
    }

    let feeGrowth: PoolFacts['feeGrowth'];
    try {
      feeGrowth = await this.feeGrowth(contractId, nowMs);
    } catch (err) {
      this.gaps.push(`fee counters of ${contractId} (${(err as Error).message})`);
    }

    const facts: PoolFacts = {
      contractId,
      url: mirror.contractUrl(contractId),
      feePips: listed.fee,
      lpFeeShare,
      sqrtPriceX96,
      tick,
      liquidity,
      reserves,
      reservesUrl: mirror.accountTokensUrl(contractId),
      daily,
      dailyUrl: saucer.poolDailyUrl(listed.id, 32),
      ...(feeGrowth ? { feeGrowth } : {}),
      contract: await this.contract(contractId, false),
    };

    const factoryId = NETWORKS[mirror.network].saucer.factory;
    try {
      const res = await mirror.call(factoryId, selector('owner()'), 10 * 60_000);
      const address = res ? `0x${res.slice(-40)}` : undefined;
      const account = address ? await mirror.account(idFromLongZero(address) ?? address) : undefined;
      facts.factory = {
        id: factoryId,
        url: mirror.contractUrl(factoryId),
        ownerKey: account ? decodeMirrorKey(account.key) : { kind: 'unknown', raw: '' },
        ...(account ? { owner: account.account, ownerUrl: mirror.accountUrl(account.account) } : {}),
      };
    } catch (err) {
      this.gaps.push(`factory owner (${(err as Error).message})`);
    }
    return facts;
  }
}

// For a token this code has no entry for: the issuer's listed name, and the token's own symbol
// when it is long enough not to be a common word. Used only to find talk, never to identify a token.
function derivedTalkWords(mt: MirrorToken, linked: LlamaProtocol[]): string[] {
  const words = new Set<string>();
  for (const p of linked) {
    const first = p.name.toLowerCase().split(/\s+/)[0] ?? '';
    if (first.length >= 4) words.add(first);
  }
  const sym = mt.symbol.toLowerCase();
  if (/^[a-z0-9]{5,}$/.test(sym)) words.add(sym);
  return [...words];
}

async function readTalk(r: Readers, words: string[], protocols: LlamaProtocol[], hacks: LlamaHack[] | undefined, nowMs: number): Promise<TalkFacts> {
  const sourcesRead: string[] = [];
  const sourcesDown: string[] = [];
  if (hacks) sourcesRead.push('defillama-hacks');
  else sourcesDown.push('defillama-hacks');

  const news: OffchainItem[] = [];
  const seen = new Set<string>();
  await Promise.all(
    allowedSources(r.feeds, r.paidSources).map(async (s) => {
      try {
        const recent = (await s.items()).filter((i) => nowMs - Date.parse(i.at) <= 30 * 86_400_000 && Date.parse(i.at) <= nowMs);
        sourcesRead.push(s.name);
        for (const i of itemsAbout(recent, words).filter(isNegative)) {
          if (seen.has(i.url)) continue;
          seen.add(i.url);
          news.push(i);
        }
      } catch {
        sourcesDown.push(s.name);
      }
    }),
  );
  news.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.url.localeCompare(b.url));

  let incidents: StatusIncident[] = [];
  try {
    let maintenanceUnread = false;
    incidents = (await readStatus(r.mirror.http, r.mirror.network, () => void (maintenanceUnread = true))).filter(isOpen);
    sourcesRead.push('hedera-status');
    // The incident list was read but a maintenance list was not: said, not passed over.
    if (maintenanceUnread) sourcesDown.push('hedera-maintenance');
  } catch {
    sourcesDown.push('hedera-status');
  }
  return {
    hacks: hacks ? hacksFor(hacks, protocols) : [],
    networkHacks: hacks ? networkHacks(hacks, 'Hedera') : [],
    news,
    incidents,
    sourcesRead: sourcesRead.sort(),
    sourcesDown: sourcesDown.sort(),
  };
}

const readersHttp = (r: Readers): Set<Http> => new Set([r.mirror.http, r.saucer.http, r.llama.http]);

const agoWords = (ms: number): string => (ms < 90 * 60_000 ? `${Math.max(1, Math.round(ms / 60_000))} minutes` : `${(ms / 3_600_000).toFixed(1)} hours`);

/**
 * The inputs of this venue's read that are standing in from an earlier answer because their
 * source could not be read. Answers held for other venues (another pool's history) are left out.
 *
 * The URLs this read asked for, and the lists every read uses (DefiLlama's, the status page), are
 * named whenever they are held: the DefiLlama reader may hand a read the rows it parsed for the
 * read before without asking again, so the time an answer was last given out says nothing for
 * them. Any other held answer (a mirror-node record, a news feed) is named only when it was given
 * out during this read, so that what stood in for another venue's read is not reported here.
 */
function heldInputs(r: Readers, asked: Map<string, string>, nowMs: number, began: Map<Http, number>): HeldInput[] {
  const out = new Map<string, HeldInput>();
  for (const http of readersHttp(r)) {
    const since = began.get(http) ?? -Infinity;
    for (const h of http.heldNow()) {
      let what = asked.get(h.url);
      if (what === undefined) {
        if (h.url.startsWith(r.saucer.base) || h.url.startsWith('https://coins.llama.fi/')) continue; // another venue's
        if (h.url === HACKS_URL) what = 'DefiLlama\'s hacks list';
        else if (h.url === PROTOCOLS_URL) what = 'DefiLlama\'s protocol list';
        else if (h.url.startsWith(STATUS_PAGE)) what = 'the status page';
        else if (h.url.startsWith('https://api.llama.fi/')) continue;
        else if (h.servedAt < since) continue; // held for an earlier read, not asked by this one
        else if (h.url.startsWith(r.mirror.base)) what = 'records from the mirror node';
        else what = 'a news feed';
      }
      const before = out.get(what);
      if (!before || h.fetchedAt < Date.parse(before.readAt)) out.set(what, { what: `${what} (read ${agoWords(nowMs - h.fetchedAt)} ago)`, readAt: new Date(h.fetchedAt).toISOString(), why: h.why });
    }
  }
  return [...out.values()].sort((a, b) => a.what.localeCompare(b.what));
}

/** Reads everything a profile of this venue is scored from. */
export async function collectFacts(venue: VenueRef, r: Readers): Promise<VenueFacts> {
  const parsed = parseVenueId(venue.id);
  if (venue.chain !== 'hedera' || !parsed) throw new Error(`cannot profile ${venue.id}: only SaucerSwap V2 pools and tokens on Hedera are read here; use profileExternal for a protocol on another chain`);
  if (parsed.kind === 'pool' && (venue.contract !== parsed.entity || venue.tokens.length !== 2)) throw new Error(`venue ${venue.id} does not match its contract or does not list two tokens`);
  if (parsed.kind === 'token' && (venue.tokens.length !== 1 || venue.tokens[0] !== parsed.entity)) throw new Error(`venue ${venue.id} does not match its token`);
  const trading = parsed.kind === 'token' ? venue.tradingPool : undefined;
  if (trading && (!/^0\.0\.\d+$/.test(trading.contract) || trading.tokens.length !== 2 || !trading.tokens.includes(parsed.entity) || !trading.tokens.every((t) => /^0\.0\.\d+$/.test(t)))) {
    throw new Error(`venue ${venue.id} names a trading pool that is not a pool of its token`);
  }
  // The rest of the reference is checked too, because each field steers the read: the network picks
  // the records, the kind picks what is watched, and the exposure picks the price formula.
  if (venue.network !== r.mirror.network || venue.network !== r.saucer.network) throw new Error(`venue ${venue.id} is on ${venue.network}, but these readers read ${r.mirror.network}`);
  if (venue.kind !== (parsed.kind === 'pool' ? 'saucerswap-v2-pool' : 'token-holding')) throw new Error(`venue ${venue.id} is marked "${venue.kind}", which does not match its id`);
  const steady = venue.tokens.every((id) => isDollarToken(venue.network, id));
  if ((venue.exposure === 'steady') !== steady) throw new Error(`venue ${venue.id} is marked "${venue.exposure}", but its tokens say ${steady ? 'steady' : 'moving'}`);
  const nowMs = (r.now ?? Date.now)();
  const began = new Map([...readersHttp(r)].map((h) => [h, h.clock()] as const));
  const c = new Collector(r);

  let protocols: LlamaProtocol[] = [];
  let hacks: LlamaHack[] | undefined;
  let llamaDown = false;
  try {
    protocols = await r.llama.protocols();
  } catch {
    llamaDown = true;
  }
  try {
    hacks = await r.llama.hacks();
  } catch {
    hacks = undefined;
  }

  const isPool = parsed.kind === 'pool';
  if (isPool) {
    // The venue must name the pool's own two tokens: a profile of the wrong pair would count one
    // reserve twice and never look at the other token's keys.
    const listedPool = (await r.saucer.v2Pools()).find((p) => p.contractId === venue.contract);
    if (!listedPool) throw new Error(`${venue.contract} is not in SaucerSwap's V2 pool list`);
    const pair = new Set([listedPool.tokenA.id, listedPool.tokenB.id]);
    if (pair.size !== 2 || new Set(venue.tokens).size !== 2 || !venue.tokens.every((t) => pair.has(t))) {
      throw new Error(`venue ${venue.id} lists ${venue.tokens.join(' and ')}, but pool ${venue.contract} trades ${listedPool.tokenA.id} and ${listedPool.tokenB.id}`);
    }
  }
  c.asked.set(r.saucer.poolsUrl(), 'the exchange\'s pool list');
  c.asked.set(r.saucer.tokensUrl(), 'the exchange\'s token prices');
  const listed = new Map((await r.saucer.tokens()).map((t) => [t.id, t] as const));
  const tokens: TokenFacts[] = [];
  for (const id of venue.tokens) tokens.push(await c.token(id, listed.get(id), protocols, !isPool || !isDollarToken(venue.network, id)));
  const pool = isPool ? await c.pool(venue, nowMs) : undefined;
  // A held token's way out is its trading pool: a freeze or a KYC revocation of that pool account locks the
  // token in, so its state is read like a pool venue's own. Each token is asked for by id.
  let tradingPool: TradingPoolFacts | undefined;
  if (trading) {
    const rows: TradingPoolFacts['rows'] = [];
    for (const tokenId of trading.tokens) {
      const rel = await r.mirror.accountToken(trading.contract, tokenId);
      rows.push({ tokenId, frozen: rel?.freeze_status === 'FROZEN', kycRevoked: rel?.kyc_status === 'REVOKED', associated: rel !== undefined });
    }
    tradingPool = { contractId: trading.contract, url: r.mirror.contractUrl(trading.contract), rows, rowsUrl: r.mirror.accountTokensUrl(trading.contract) };
  }

  const venueProtocols = isPool && venue.network === 'mainnet' ? protocols.filter((p) => (SAUCERSWAP_V2.llamaSlugs as readonly string[]).includes(p.slug)) : [];
  const allProtocols = [...venueProtocols, ...tokens.flatMap((t) => t.protocols)];
  const words = [...new Set([...(isPool ? SAUCERSWAP_V2.talk : []), ...tokens.flatMap((t) => t.talkWords)])];
  const talk = await readTalk(r, words, allProtocols, hacks, nowMs);
  if (llamaDown) talk.sourcesDown = [...talk.sourcesDown, 'defillama-protocols'].sort();
  const held = heldInputs(r, c.asked, nowMs, began);

  return {
    venue,
    at: new Date(nowMs).toISOString(),
    tokens,
    ...(pool ? { pool } : {}),
    ...(tradingPool ? { tradingPool } : {}),
    protocols: venueProtocols,
    talk,
    // The newest snapshot of this venue decides: an older open position does not outlive a later close.
    hasStake:
      (r.positions ?? [])
        .filter((p) => p.venueId === venue.id)
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]?.open === true,
    ...(r.positions === undefined ? { stakeUnknown: true } : {}),
    gaps: c.gaps,
    ...(held.length ? { held } : {}),
  };
}

/** What the on-chain watchers should follow for a venue, worked out from its facts. */
export function watchTargetFor(f: VenueFacts): WatchTarget {
  const holders = f.tokens.flatMap((t) => KEY_ROLES.map((role) => t.keys[role].contract?.id)).filter((id): id is string => !!id && /^0\.0\.\d+$/.test(id));
  return targetFor(f.venue, [...holders, ...(f.pool?.factory ? [f.pool.factory.id] : [])]);
}

/** What the talk watcher should look for, worked out from a venue's facts. */
export function talkTargetFor(f: VenueFacts): TalkTarget {
  const protocols = [...f.protocols, ...f.tokens.flatMap((t) => t.protocols)];
  return {
    venueId: f.venue.id,
    words: [...new Set([...(f.pool ? SAUCERSWAP_V2.talk : []), ...f.tokens.flatMap((t) => t.talkWords)])],
    protocolIds: [...new Set(protocols.map((p) => String(p.id)))],
  };
}
