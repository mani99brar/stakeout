// The team's own wallets: one list, read in one place, asked by both the shop and the books.
//
// A payment from a team wallet is a test, never revenue. The difficulty is that one Hedera account
// has two names: its account id (0.0.1234) and, for an account with an ECDSA key, an EVM address
// (0x...) that cannot be worked out from the id. A list that names a wallet one way would miss a
// payment recorded the other way. So the list accepts both forms, and where the two sides of a
// comparison are in different forms the missing one is looked up on the mirror node.
//
// Three answers, not two. "outsider" is only given when the comparison was complete. If a lookup
// that the comparison needed did not answer, the payer is "unidentified", and an unidentified payer
// is never revenue: the books would rather undercount a sale than count the team as a customer.
//
//   const team = teamWalletsFromEnv({ lookup: mirrorAccountLookup(new Mirror(NETWORKS[network].mirror)) });
//   await team.classify('0.0.1234');   // 'team' | 'outsider' | 'unidentified'
import type { Mirror } from './mirror.js';

export type PayerKind = 'team' | 'outsider' | 'unidentified';

/** One account under both of its names. `evmAddress` is the account's own address, as the mirror node reports it. */
export interface AccountForms {
  accountId: string; // 0.0.N
  evmAddress?: string; // 0x + 40 hex digits
}

/**
 * Finds an account by either name. Resolves with undefined when no such account exists, and throws
 * when the answer could not be read; both leave the payer unidentified.
 */
export type AccountLookup = (idOrAddress: string) => Promise<AccountForms | undefined>;

export interface TeamWallets {
  /** The list as given, trimmed, addresses in lower case. */
  readonly listed: readonly string[];
  /** Whose payment this is. An account that cannot be told from the team is 'unidentified', never 'outsider'. */
  classify(payer: string | undefined): Promise<PayerKind>;
  /** True only when the payer is known to be a team wallet. To decide revenue use classify(): 'unidentified' is not revenue either. */
  isTeam(payer: string | undefined): Promise<boolean>;
}

/** The setting that holds the list. */
export const TEAM_WALLETS_ENV = 'STAKEOUT_TEAM_WALLETS';

const ACCOUNT_ID = /^0\.0\.([1-9]\d*)$/;
const EVM_ADDRESS = /^0x[0-9a-f]{40}$/;
const LONG_ZERO = /^0x0{24}([0-9a-f]{16})$/;

type Named = { kind: 'id'; id: string } | { kind: 'address'; address: string };

/**
 * Reads one account name. An address made of zeros followed by a number is just another spelling of
 * the account id, so it is turned into the id here and needs no lookup.
 */
function nameOf(value: unknown): Named | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim().toLowerCase();
  if (ACCOUNT_ID.test(text)) return { kind: 'id', id: text };
  if (!EVM_ADDRESS.test(text)) return undefined;
  const longZero = LONG_ZERO.exec(text);
  if (longZero) {
    const num = BigInt(`0x${longZero[1]!}`);
    return num > 0n ? { kind: 'id', id: `0.0.${num}` } : undefined;
  }
  return { kind: 'address', address: text };
}

/**
 * Reads the list from its setting: account ids (0.0.N) and EVM addresses (0x..., any letter case)
 * separated by commas, or the word "none" for no list. An unset or blank value is refused, because
 * an empty list by accident would book the team's own test payments as revenue.
 */
export function parseTeamList(raw: string | undefined): string[] {
  const help = `set ${TEAM_WALLETS_ENV} to the team's account ids (0.0.N) and EVM addresses (0x...), separated by commas, or to "none"`;
  if (raw === undefined || raw.trim() === '') throw new Error(help);
  if (raw.trim() === 'none') return [];
  const entries = raw.split(',').map((entry) => entry.trim());
  entries.forEach((entry, i) => {
    // The entry itself is not repeated: a secret pasted into this setting by mistake must not reach a log.
    if (!nameOf(entry)) throw new Error(`entry ${i + 1} of ${TEAM_WALLETS_ENV} is not an account id or an EVM address; ${help}`);
  });
  return entries.map((entry) => entry.toLowerCase());
}

/**
 * The one reader of the team list. `list` is the setting's text (see parseTeamList) or the entries
 * already split. `lookup` finds an account's other name; without one, a comparison across the two
 * forms cannot be completed and gives 'unidentified'.
 */
export function teamWallets(opts: { list: string | readonly string[] | undefined; lookup?: AccountLookup }): TeamWallets {
  const given = opts.list;
  const text = typeof given === 'string' || given === undefined ? given : given.length === 0 ? 'none' : given.join(',');
  const listed = parseTeamList(text);
  const lookup = opts.lookup;

  const ids = new Set<string>(); // team accounts whose id is known
  const addresses = new Set<string>(); // team addresses as listed
  const unresolved = new Set<string>(); // listed addresses whose account id is not known yet
  for (const entry of listed) {
    const name = nameOf(entry)!;
    if (name.kind === 'id') ids.add(name.id);
    else {
      addresses.add(name.address);
      unresolved.add(name.address);
    }
  }

  const known = new Map<string, AccountForms>(); // lookups that answered; a miss is asked again next time

  async function resolve(name: string): Promise<AccountForms | undefined> {
    const hit = known.get(name);
    if (hit) return hit;
    if (!lookup) return undefined;
    let found: AccountForms | undefined;
    try {
      found = await lookup(name);
    } catch {
      return undefined;
    }
    const id = nameOf(found?.accountId);
    if (!found || id?.kind !== 'id') return undefined;
    const address = found.evmAddress === undefined ? undefined : found.evmAddress.trim().toLowerCase();
    const forms: AccountForms = { accountId: id.id, ...(address !== undefined && EVM_ADDRESS.test(address) ? { evmAddress: address } : {}) };
    known.set(name, forms);
    return forms;
  }

  /** Learns the account id behind each listed address. One that does not answer stays open and is tried again. */
  let resolving: Promise<void> | undefined;
  function resolveList(): Promise<void> {
    if (unresolved.size === 0) return Promise.resolve();
    resolving ??= (async () => {
      try {
        for (const address of [...unresolved]) {
          const forms = await resolve(address);
          if (!forms) continue;
          ids.add(forms.accountId);
          unresolved.delete(address);
        }
      } finally {
        resolving = undefined;
      }
    })();
    return resolving;
  }

  async function classify(payer: string | undefined): Promise<PayerKind> {
    const name = nameOf(payer);
    if (!name) return 'unidentified';
    if (name.kind === 'id' ? ids.has(name.id) : addresses.has(name.address)) return 'team';
    await resolveList();

    if (name.kind === 'id') {
      if (ids.has(name.id)) return 'team';
      // Every team wallet's account id is known and this is none of them.
      if (unresolved.size === 0) return 'outsider';
      // A listed address still has no known account. The payer may be that account, so its own
      // address has to be read before it can be called an outsider.
      const forms = await resolve(name.id);
      if (!forms?.evmAddress) return 'unidentified';
      return addresses.has(forms.evmAddress) ? 'team' : 'outsider';
    }

    // An address that is not on the list word for word. The account behind it may be listed by id.
    const forms = await resolve(name.address);
    if (!forms) return 'unidentified';
    return ids.has(forms.accountId) ? 'team' : 'outsider';
  }

  return {
    listed,
    classify,
    isTeam: async (payer) => (await classify(payer)) === 'team',
  };
}

/** The team list from STAKEOUT_TEAM_WALLETS. Throws when the setting is missing or blank. */
export function teamWalletsFromEnv(opts: { lookup?: AccountLookup; env?: Record<string, string | undefined> } = {}): TeamWallets {
  return teamWallets({ list: (opts.env ?? process.env)[TEAM_WALLETS_ENV], ...(opts.lookup ? { lookup: opts.lookup } : {}) });
}

/** An AccountLookup on the mirror node's public REST API. A read only; it needs no key. */
export function mirrorAccountLookup(mirror: Pick<Mirror, 'get'>): AccountLookup {
  return async (idOrAddress) => {
    const name = nameOf(idOrAddress);
    if (!name) return undefined;
    let body: unknown;
    try {
      body = await mirror.get(`/api/v1/accounts/${name.kind === 'id' ? name.id : name.address}?transactions=false`);
    } catch (err) {
      // 404 is the mirror node saying that no account has this name. Anything else is "could not read".
      if (typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 404) return undefined;
      throw err;
    }
    const record = (typeof body === 'object' && body !== null ? body : {}) as { account?: unknown; evm_address?: unknown };
    if (typeof record.account !== 'string') return undefined;
    return { accountId: record.account, ...(typeof record.evm_address === 'string' ? { evmAddress: record.evm_address } : {}) };
  };
}
