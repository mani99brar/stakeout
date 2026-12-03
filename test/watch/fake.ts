// A stand-in for the public APIs. Like the real services it answers 404 for anything it does
// not know, and it counts every request so tests can check that the cache and the limiter work.
import { Http } from '../../src/watch/http.js';

export type Route = (url: URL, body: string | undefined) => unknown | undefined;

export interface FakeNet {
  http: Http;
  calls: { url: string; body?: string; at: number }[];
  clock: { now: number };
}

/** Routes are tried in order; the first that returns something other than undefined answers. */
export function fakeNet(routes: Route[], opts: { cacheDir?: string; startAt?: number } = {}): FakeNet {
  const clock = { now: opts.startAt ?? Date.parse('2026-12-03T12:00:00Z') };
  const calls: FakeNet['calls'] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === 'string' ? init.body : undefined;
    calls.push({ url: url.toString(), ...(body ? { body } : {}), at: clock.now });
    for (const route of routes) {
      const answer = route(url, body);
      if (answer === undefined) continue;
      if (answer instanceof Response) return answer;
      const text = typeof answer === 'string' ? answer : JSON.stringify(answer, (_k, v) => (typeof v === 'bigint' ? `@@big:${v}@@` : v)).replace(/"@@big:(-?\d+)@@"/g, '$1');
      return new Response(text, { status: 200 });
    }
    return new Response(JSON.stringify({ _status: { messages: [{ message: 'Not found' }] } }), { status: 404 });
  }) as typeof fetch;
  const http = new Http({
    fetch: fetchFn,
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
    cacheDir: opts.cacheDir ?? null,
  });
  return { http, calls, clock };
}

/** A route that answers when the URL's path and query contain every given piece. */
export type Answer = ((url: URL, body: string | undefined) => unknown) | Record<string, unknown> | unknown[] | string;

export function when(pieces: string[], answer: Answer): Route {
  return (url, body) => {
    const full = `${url.hostname}${url.pathname}${decodeURIComponent(url.search)}`;
    if (!pieces.every((p) => full.includes(p))) return undefined;
    return typeof answer === 'function' ? answer(url, body) : answer;
  };
}

// Real key encodings read from the mainnet mirror node on 3 Dec 2026.
export const KEYS = {
  /** USDC's admin key: 2-of-4 ED25519 keys. */
  twoOfFour: {
    _type: 'ProtobufEncoded',
    key: '2a950108021290010a22122024699ed6c6ac0abfeefd95e88fe2b732a37caf3f59f56320032b858c0846269e0a2212204d95175813c29f7809dd6fb9f1aff61d2a06a885ff621328396127be3b950be30a2212204ec5418592161c95993c8813da6d6218d667b85fb61353c383db1edf1bac4f990a221220ca472a2af0203efd04484c2738ac002202fc35f338b70187f45437162549ca81',
  },
  /** HBARX's admin key: 3-of-5 ED25519 keys. */
  threeOfFive: {
    _type: 'ProtobufEncoded',
    key: '2ab901080312b4010a221220c4a523370254e7afd07c930f272cab04a8d3a664e461d83d185295c8855d2c4b0a2212208d3729bcf9d2783d576387528af76b3b7f48bd0339932b40ad841bd00b6a972b0a2212209818f5f68bdc783b00b81533b639f409f8685a5762801b63f5dd9511944f15c00a221220063e0d519c6a5ec59a6b091fe4c792b8515783abfed3fdd16b6869c9b4e248cd0a221220c8b2671cb92b6ec2964ee5d4b78bd587e68cc0781f413ce21bd88eae2f109103',
  },
  /** USDT0's admin, freeze and wipe key: contract 0.0.9938995. */
  safeContract: { _type: 'ProtobufEncoded', key: '0a0518b3d0de04' },
  /** The USDC/HBAR pool's own admin key: contract 0.0.3964804 (itself). */
  poolSelf: { _type: 'ProtobufEncoded', key: '0a051884fff101' },
  /** WHBAR's supply key: contract 0.0.1456985. */
  whbarContract: { _type: 'ProtobufEncoded', key: '0a0418d9f658' },
  /** SAUCE's admin key: one ED25519 key. */
  single: { _type: 'ED25519', key: '0636cfc5037af7d2a7d4f17228a36bb6946ff011b12c1bd970963c6b4266b1ef' },
} as const;

export const MIRROR = 'mainnet-public.mirrornode.hedera.com';

export function tokenRecord(id: string, symbol: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    token_id: id,
    name: symbol,
    symbol,
    decimals: '6',
    type: 'FUNGIBLE_COMMON',
    deleted: false,
    freeze_default: false,
    pause_status: 'NOT_APPLICABLE',
    supply_type: 'INFINITE',
    max_supply: '0',
    total_supply: '1000000000000',
    treasury_account_id: '0.0.2',
    modified_timestamp: '1700000000.000000000',
    admin_key: null,
    supply_key: null,
    freeze_key: null,
    wipe_key: null,
    pause_key: null,
    kyc_key: null,
    fee_schedule_key: null,
    custom_fees: { fixed_fees: [], fractional_fees: [] },
    ...over,
  };
}

export function txRecord(name: string, ts: string, entity: string | null, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    consensus_timestamp: ts,
    parent_consensus_timestamp: null,
    transaction_id: `0.0.1001-${ts.split('.')[0]}-000000001`,
    name,
    nonce: 0,
    result: 'SUCCESS',
    scheduled: false,
    entity_id: entity,
    transfers: [],
    token_transfers: [],
    ...over,
  };
}

/** The mirror node's encoding of "this key is contract 0.0.N": a Key message holding a ContractID. */
export function contractKeyOf(id: string): { _type: 'ProtobufEncoded'; key: string } {
  let n = BigInt(id.split('.')[2]!);
  const bytes: number[] = [];
  do {
    const b = Number(n & 0x7fn);
    n >>= 7n;
    bytes.push(n > 0n ? b | 0x80 : b);
  } while (n > 0n);
  const inner = [0x18, ...bytes];
  return { _type: 'ProtobufEncoded', key: Buffer.from([0x0a, inner.length, ...inner]).toString('hex') };
}
