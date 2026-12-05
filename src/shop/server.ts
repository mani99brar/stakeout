// The shop: what the agent sells over x402, and the free routes beside it.
//
// Paid:  GET  /read/:venueId            a venue's risk read, with the agent's alarms that stand for it
//        POST /check                    a pre-deposit check: { venueId, amountUsd } in, yes or no out;
//                                       no while an alarm of the agent's stands for the venue
//        GET  /read/external/:protocol  reads on a protocol on another chain
//        GET  /scan/token/:tokenId      who holds a Hedera token's keys, its fees, and what changed in 7 days
// Free:  GET  /xray/:accountId          an account's SaucerSwap positions and who controls their tokens
//        GET  /                         the discovery document
//
// Each paid route runs three steps in order: look the request up (so a bad request costs
// nothing), take payment, serve. Payment uses x402's "upfront" flow: the facilitator settles the
// transfer on Hedera before the handler runs, so nothing is served unpaid.
import { ExpressAdapter, paymentMiddlewareFromHTTPServer, x402HTTPResourceServer, x402ResourceServer } from '@x402/express';
import type { FacilitatorClient, HTTPTransportContext, RoutesConfig } from '@x402/core/server';
import { ExactHederaScheme } from '@x402/hedera/exact/server';
import express, { type Express, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import type { Network } from '../config.js';
import type { RiskProfile, VenueState } from '../types.js';
import type { PayerKind, TeamWallets } from '../log/team-wallets.js';
import { bookEntryFor, bookEntryToJson, payersOf, txUrl, type BookSink, type Sale } from './book.js';
import type { PaymentConfirmer } from './confirm.js';
import { formatPrice, isEntityId, priceFor, x402Network, type ShopPrice } from './pricing.js';
import { DEFAULT_CHECK_RULES, externalProfiles, externalRead, preDepositCheck, venueRead, type CheckRules, type ProfileSource, type ReadContext } from './reads.js';
import type { TokenScan } from './token-scan.js';
import { XrayError, type XrayReport } from './xray.js';

/** The facilitator that settles Hedera payments for the shop. */
export const FACILITATOR_URL: Record<Network, string> = {
  testnet: 'https://api.testnet.blocky402.com',
  mainnet: 'https://api.blocky402.com',
};

export interface ShopDeps {
  network: Network;
  payTo: string; // the agent's own account, 0.0.N; payments land here and nowhere else
  profiles: ProfileSource;
  facilitator: FacilitatorClient;
  books: BookSink; // receives one line per paid call; wire it to the books' `add`
  team: Pick<TeamWallets, 'classify'>; // the one team-wallet reader, the same one the books are given
  xray: (accountId: string) => Promise<XrayReport>;
  confirm: PaymentConfirmer; // looks a payment up on the public record
  hbarUsd?: () => Promise<number | undefined>; // dollars per HBAR, for the dollar column of an HBAR sale
  price?: ShopPrice;
  checkRules?: () => Promise<CheckRules>; // the floor and size limit the pre-deposit check uses
  venueState?: (venueId: string) => Promise<VenueState | undefined>; // the venue's size, for the check
  // What the agent knows of a venue beside its profile: the alarms that stand at `now`, and whether its grade
  // is stated for a rehearsal. Leave out for a shop that runs apart from the agent: its answers then say
  // nothing about alarms either way, and the check says it could not look.
  context?: (venueId: string, now: Date) => Promise<ReadContext>;
  now?: () => Date;
  log?: (line: string) => void;
  xrayPerMinute?: number; // free calls allowed per client address per minute; the token scan's lookups have the same limit
  scan?: (tokenId: string) => Promise<TokenScan>; // the token key scan; without it the route answers 503 and charges nothing
}

export interface Shop {
  app: Express;
  /** Resolves when every sale settled so far has reached the books. */
  idle(): Promise<void>;
}

const PAID = {
  external: 'GET /read/external/:protocol',
  read: 'GET /read/:venueId',
  check: 'POST /check',
  scan: 'GET /scan/token/:tokenId',
} as const;

const SETTLED_KEEP_MS = 5 * 60_000;
// How many sold transaction ids are remembered. The list is bounded by count and never by time:
// a facilitator can repeat an old "settled" answer long after the transfer itself has expired.
const SOLD_KEEP = 200_000;

export function createShop(deps: ShopDeps): Shop {
  const { network, payTo, profiles } = deps;
  // An alias or EVM address as payTo can make a facilitator create an account; only a plain id is safe.
  if (!isEntityId(payTo)) throw new Error(`payTo must be a Hedera account id such as 0.0.1234, got ${payTo}`);
  const price = deps.price ?? priceFor(network);
  if (price.amount <= 0n) throw new Error('the price must be greater than zero');
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  const caip = x402Network(network);

  // ---------- payment ----------

  const accepts = {
    scheme: 'exact',
    network: caip,
    payTo,
    price: { asset: price.asset, amount: price.amount.toString() },
    // The signed transfer is valid for about two minutes; the facilitator settles it straight away.
    maxTimeoutSeconds: 180,
    extra: { paymentFlow: 'upfront' },
  };
  const describe: Record<string, string> = {
    [PAID.external]: 'Risk reads for one protocol on a chain other than Hedera.',
    [PAID.read]: deps.context
      ? "A venue's risk read: grade, four scores, evidence, the alarms of the agent's watchers that stand for the venue, and whether the agent's own money is there."
      : "A venue's risk read: grade, four scores, evidence, and whether the agent's own money is there.",
    [PAID.check]: deps.context
      ? "A second opinion on another agent's move: send the venue and the dollar amount as { venueId, amountUsd }, get go (answer yes) or no-go (answer no) with the venue's grade and the reasons. While an alarm stands for the venue the answer is no."
      : "A second opinion on another agent's move: send the venue and the dollar amount as { venueId, amountUsd }, get go (answer yes) or no-go (answer no) with the venue's grade and the reasons.",
    [PAID.scan]:
      "A Hedera token's key scan: who holds its admin, supply, wipe, freeze, pause, KYC and fee-schedule keys, the fees it charges, and which keys or supply changed in the last 7 days, with plain findings.",
  };
  // The fields of a read and a check that come from the agent beside the profile, for the discovery document.
  const fields = deps.context
    ? {
        alarms: {
          holds:
            "Every signal of the agent's watchers that is not routine, names this venue and still stands, the latest first: watcher, severity, reportedAt (the agent's round that reported it), standsUntil, summary and evidence as the watcher wrote them, with its id and its own time (at). An empty list when none stands.",
          standsFor:
            "From reportedAt for as long as the agent's own wait after an alarm before money goes back in (reenterAfterHours of its active judgement). A later report by the same watcher is a new alarm and stands from its own round.",
          leftOut: 'Routine signals, and network-wide signals, which name no venue.',
          check: 'While one stands the pre-deposit check says no, and its reasons name each with its time and summary; its evidence carries their records.',
        },
        ...(network === 'testnet'
          ? { drill: "Present only when the venue's grade and scores are stated for a labelled rehearsal on this test network, not earned on its record: the rehearsal's note. The check says so among its reasons." }
          : {}),
      }
    : { alarms: { holds: "This shop runs apart from the agent's watchers: its reads and checks carry no alarms, and the check says it could not look." } };
  const routes: RoutesConfig = Object.fromEntries(
    Object.values(PAID).map((pattern) => [pattern, { accepts, description: describe[pattern]!, mimeType: 'application/json' }]),
  );

  const resourceServer = new x402ResourceServer(deps.facilitator).register(caip, new ExactHederaScheme());
  const httpServer = new x402HTTPResourceServer(resourceServer, routes);

  // Sales the facilitator has settled, keyed by the exact payment header that paid for them.
  // A paid handler serves only if it finds its request here, and takes the entry out when it does.
  const settled = new Map<string, { sale: Sale; at: number }>();
  // Transactions already sold against. One transfer buys one answer, even if a facilitator reports it twice.
  const soldTx = new Set<string>();
  const pending = new Set<Promise<void>>();

  async function book(sale: Sale): Promise<void> {
    let confirmation;
    try {
      confirmation = await deps.confirm(sale);
    } catch {
      confirmation = undefined;
    }
    let hbarUsd: number | undefined;
    if (price.token === 'HBAR' && deps.hbarUsd) {
      try {
        hbarUsd = await deps.hbarUsd();
      } catch {
        hbarUsd = undefined;
      }
    }
    // Every account that may have paid is put to the team list before the line is built. A reader
    // that fails leaves the account unidentified, which keeps the sale out of revenue.
    const kinds = new Map<string, PayerKind>();
    for (const account of payersOf(sale, confirmation)) {
      kinds.set(account, await deps.team.classify(account).catch((): PayerKind => 'unidentified'));
    }
    const entry = bookEntryFor(sale, { network, payerKind: (account) => kinds.get(account) ?? 'unidentified', hbarUsd, confirmation });
    try {
      await deps.books(entry);
    } catch (err) {
      // The whole line goes into the error, so a line the books refused can be entered by hand.
      throw new Error(`${err instanceof Error ? err.message : String(err)}; the line was ${bookEntryToJson(entry)}`);
    }
  }

  resourceServer.onAfterSettle(async (ctx) => {
    if (!ctx.result.success || ctx.phase !== 'before-handler') return;
    const request = (ctx.transportContext as HTTPTransportContext | undefined)?.request;
    const txId = ctx.result.transaction;
    if (!/^\d+\.\d+\.\d+@\d+\.\d+$/.test(txId)) {
      // "Settled" with no transaction to point at is not something the books can stand behind.
      log(`settle reported success without a Hedera transaction id (${JSON.stringify(txId)}); nothing was served`);
      return;
    }
    const at = now().getTime();
    for (const [key, entry] of settled) if (at - entry.at > SETTLED_KEEP_MS) settled.delete(key);
    if (soldTx.has(txId)) {
      log(`settle reported ${txId} a second time; it was sold against once and is not served again`);
      return;
    }
    soldTx.add(txId);
    if (soldTx.size > SOLD_KEEP) soldTx.delete(soldTx.values().next().value!); // the oldest id leaves first

    const sale: Sale = {
      route: `${request?.method ?? ''} ${request?.routePattern ?? ''}`.trim(),
      path: request?.path ?? '',
      txId,
      ...(ctx.result.payer ? { payer: ctx.result.payer } : {}),
      payTo,
      price,
      settledAt: now().toISOString(),
    };
    log(`settled ${sale.txId} for ${sale.route} ${sale.path}`);

    if (request?.paymentHeader) settled.set(request.paymentHeader, { sale, at });

    // The book line is written off the request path: the mirror node shows a payment seconds after consensus.
    const job = book(sale)
      .catch((err: unknown) => log(`book line for ${sale.txId} was not written: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => pending.delete(job));
    pending.add(job);
  });

  const pay = paymentMiddlewareFromHTTPServer(httpServer);

  const paymentHeaderOf = (adapter: ExpressAdapter): string | undefined => adapter.getHeader('payment-signature') || adapter.getHeader('x-payment');

  /** Takes payment, and refuses outright if the payment layer does not see this request as a paid one. */
  const mustPay: RequestHandler = (req, res, next) => {
    const adapter = new ExpressAdapter(req);
    let decodedPath = req.path;
    try {
      decodedPath = decodeURIComponent(req.path);
    } catch {
      // keep the raw path
    }
    const paymentHeader = paymentHeaderOf(adapter);
    const payable = httpServer.requiresPayment({ adapter, path: req.path, decodedPath, method: req.method, ...(paymentHeader ? { paymentHeader } : {}) });
    if (!payable) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    pay(req, res, next).catch(next);
  };

  /** Serves a paid body, but only for a request whose payment is on the settled list. */
  const serve =
    (build: (res: Response, servedAt: string) => object): RequestHandler =>
    (req, res) => {
      const header = paymentHeaderOf(new ExpressAdapter(req));
      const entry = header ? settled.get(header) : undefined;
      if (!header || !entry) {
        res.status(402).json({ error: 'payment_not_settled' });
        return;
      }
      settled.delete(header);
      const { sale } = entry;
      // A paid answer belongs to the request that paid for it; no cache in between may hand it on.
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ...build(res, now().toISOString()),
        payment: { transaction: sale.txId, payer: sale.payer ?? null, network: caip, url: txUrl(network, sale.txId) },
      });
    };

  // ---------- the app ----------

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  // Browsers calling from another origin need these named: a wildcard does not cover them.
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, PAYMENT-SIGNATURE');
    res.setHeader('Access-Control-Expose-Headers', 'PAYMENT-REQUIRED, PAYMENT-RESPONSE');
    if (req.method === 'OPTIONS') {
      // A preflight is answered here and goes no further, so it can never reach a paid handler.
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.status(204).end();
      return;
    }
    next();
  });

  const guard =
    (fn: (req: Request, res: Response, next: NextFunction) => Promise<void>): RequestHandler =>
    (req, res, next) => {
      fn(req, res, next).catch(next);
    };

  /**
   * What the agent knows of each venue beside its profile, read before payment and kept for the paid answer.
   * A source that cannot answer stops the sale here: nothing was charged. Null when it has answered the request.
   */
  async function contextsFor(venueIds: string[], res: Response): Promise<Map<string, ReadContext> | null> {
    const out = new Map<string, ReadContext>();
    if (!deps.context) return out;
    try {
      for (const id of venueIds) out.set(id, await deps.context(id, now()));
    } catch {
      res.status(503).json({ error: 'alarms_unavailable', why: "the agent's alarms could not be read just now; nothing was charged" });
      return null;
    }
    return out;
  }

  /** Counts a client's calls in a one-minute window; answers 429 and returns false past the limit. */
  function perClientLimit(): (req: Request, res: Response) => boolean {
    const perMinute = deps.xrayPerMinute ?? 30;
    const calls = new Map<string, { windowStart: number; count: number }>();
    return (req, res) => {
      const client = req.ip ?? 'unknown';
      const at = now().getTime();
      if (calls.size > 10_000) calls.clear();
      const seen = calls.get(client);
      if (!seen || at - seen.windowStart >= 60_000) calls.set(client, { windowStart: at, count: 1 });
      else if (++seen.count > perMinute) {
        res.status(429).json({ error: 'too_many_requests', retryAfterSeconds: 60 });
        return false;
      }
      return true;
    };
  }

  // -- paid: a token key scan. The lookup runs before the price is quoted, so it is limited and cached like the X-ray.
  const scanLimit = perClientLimit();
  app.get(
    '/scan/token/:tokenId',
    guard(async (req, res, next) => {
      if (!scanLimit(req, res)) return;
      if (!deps.scan) {
        res.status(503).json({ error: 'scan_unavailable', why: 'the token scan is not set up on this shop; nothing was charged' });
        return;
      }
      try {
        res.locals.scan = await deps.scan(String(req.params.tokenId ?? '')); // the whole answer, before payment
      } catch (err) {
        if (!(err instanceof XrayError)) throw err;
        const status = err.status === 400 || err.status === 404 ? err.status : 503;
        res.status(status).json({ error: status === 400 ? 'bad_request' : status === 404 ? 'unknown_token' : 'mirror_unavailable', why: err.message });
        return;
      }
      next();
    }),
    mustPay,
    serve((res) => res.locals.scan as TokenScan),
  );

  // -- paid: reads on other chains (declared before /read/:venueId so "external" is never taken for a venue id)
  app.get(
    '/read/external/:protocol',
    guard(async (req, res, next) => {
      const protocol = String(req.params.protocol ?? '');
      const found = externalProfiles(await profiles.list(), protocol);
      if (found.length === 0) {
        res.status(404).json({ error: 'unknown_protocol', protocol });
        return;
      }
      const contexts = await contextsFor(found.map((p) => p.venue.id), res);
      if (!contexts) return;
      externalRead(protocol, found, now().toISOString(), contexts); // built once before payment: see the note on /check
      res.locals.protocol = protocol;
      res.locals.profiles = found;
      res.locals.contexts = contexts;
      next();
    }),
    mustPay,
    serve((res, servedAt) => externalRead(res.locals.protocol as string, res.locals.profiles as RiskProfile[], servedAt, res.locals.contexts as Map<string, ReadContext>)),
  );

  // -- paid: a venue's risk read
  app.get(
    '/read/:venueId',
    guard(async (req, res, next) => {
      const venueId = String(req.params.venueId ?? '');
      const profile = await profiles.get(venueId);
      if (!profile) {
        res.status(404).json({ error: 'unknown_venue', venueId });
        return;
      }
      const contexts = await contextsFor([venueId], res);
      if (!contexts) return;
      const context = contexts.get(venueId);
      venueRead(profile, now().toISOString(), context); // built once before payment: see the note on /check
      res.locals.profile = profile;
      res.locals.context = context;
      next();
    }),
    mustPay,
    serve((res, servedAt) => venueRead(res.locals.profile as RiskProfile, servedAt, res.locals.context as ReadContext | undefined)),
  );

  // -- paid: the pre-deposit check
  app.post(
    '/check',
    guard(async (req, res, next) => {
      const body: unknown = req.body;
      const venueId = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).venueId : undefined;
      const amountUsd = typeof body === 'object' && body !== null ? (body as Record<string, unknown>).amountUsd : undefined;
      if (typeof venueId !== 'string' || typeof amountUsd !== 'number' || !Number.isFinite(amountUsd) || amountUsd <= 0) {
        res.status(400).json({ error: 'bad_request', expected: { venueId: 'string', amountUsd: 'a number of dollars above 0' } });
        return;
      }
      const profile = await profiles.get(venueId);
      if (!profile) {
        res.status(404).json({ error: 'unknown_venue', venueId });
        return;
      }
      // For real money the check is sold only with the owner's limits and a venue size reader wired
      // in: the built-in limits are placeholders, and a yes without a size check is not a full answer.
      if (network === 'mainnet' && (!deps.checkRules || !deps.venueState)) {
        res.status(503).json({ error: 'check_unavailable', why: 'the pre-deposit check is not set up on this shop; nothing was charged' });
        return;
      }
      // Everything the answer needs is gathered before payment, so a paid check cannot fail on a lookup.
      const rules = deps.checkRules ? await deps.checkRules() : DEFAULT_CHECK_RULES;
      let state: VenueState | undefined;
      if (deps.venueState) {
        try {
          state = await deps.venueState(venueId);
        } catch {
          state = undefined;
        }
        // A size reader that is wired in but has no answer for this venue stops the sale before payment.
        if (!state || state.venueId !== venueId) {
          res.status(503).json({ error: 'check_unavailable', why: "the venue's size could not be read just now; nothing was charged" });
          return;
        }
      }
      const contexts = await contextsFor([venueId], res);
      if (!contexts) return;
      const check = { profile, amountUsd, rules, ...(state ? { state } : {}), ...contexts.get(venueId) };
      // The answer is built once here, before any money is asked for. If the profile cannot be
      // read into an answer, the request fails now and the buyer has paid nothing.
      preDepositCheck({ ...check, servedAt: now().toISOString() });
      res.locals.check = check;
      next();
    }),
    mustPay,
    serve((res, servedAt) => preDepositCheck({ ...(res.locals.check as Omit<Parameters<typeof preDepositCheck>[0], 'servedAt'>), servedAt })),
  );

  // -- free: the X-ray
  const xrayLimit = perClientLimit();
  app.get(
    '/xray/:accountId',
    guard(async (req, res) => {
      if (!xrayLimit(req, res)) return;
      try {
        res.json(await deps.xray(String(req.params.accountId ?? '')));
      } catch (err) {
        if (err instanceof XrayError) res.status(err.status).json({ error: err.message });
        else throw err;
      }
    }),
  );

  // -- free: discovery
  app.get(
    '/',
    guard(async (_req, res) => {
      const display = formatPrice(price);
      const venues = (await profiles.list()).map((p) => ({ id: p.venue.id, name: p.venue.name, chain: p.venue.chain, kind: p.venue.kind }));
      res.json({
        name: 'Stakeout shop',
        about: 'Risk reads from an agent that puts its own money into venues it grades. Each read says whether its money is in that venue now.',
        x402Version: 2,
        network: caip,
        payTo,
        paymentFlow: 'upfront',
        price: { asset: price.asset, token: price.token, amount: price.amount.toString(), decimals: price.decimals, display },
        paid: [
          { method: 'GET', path: '/read/:venueId', price: display, description: describe[PAID.read] },
          { method: 'POST', path: '/check', price: display, description: describe[PAID.check], body: { venueId: 'string', amountUsd: 'number' } },
          { method: 'GET', path: '/read/external/:protocol', price: display, description: describe[PAID.external] },
          { method: 'GET', path: '/scan/token/:tokenId', price: display, description: describe[PAID.scan] },
        ],
        fields,
        free: [
          { method: 'GET', path: '/xray/:accountId', description: "An account's SaucerSwap positions and who can freeze, wipe or mint the tokens in them." },
          { method: 'GET', path: '/', description: 'This document.' },
        ],
        venues,
      });
    }),
  );

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number' ? err.status : 500;
    if (status >= 500) log(`request failed: ${err instanceof Error ? err.message : String(err)}`);
    if (res.headersSent) return;
    res.status(status >= 400 && status < 600 ? status : 500).json({ error: status === 400 ? 'bad_request' : status < 500 ? 'request_refused' : 'internal_error' });
  });

  return {
    app,
    async idle() {
      while (pending.size > 0) await Promise.all([...pending]);
    },
  };
}
