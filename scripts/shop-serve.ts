// Runs the shop: paid risk reads over x402, the free X-ray and the discovery document.
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_SHOP_PAYTO=0.0.N STAKEOUT_TEAM_WALLETS=0.0.A,0xB npx tsx scripts/shop-serve.ts
//
// The shop only receives, so it needs the agent's account id and no key.
//   STAKEOUT_SHOP_PAYTO     the agent's account; every payment lands there
//   STAKEOUT_TEAM_WALLETS   payers booked as tests, never revenue: account ids and EVM addresses,
//                           comma separated ("none" for no list; a blank value is refused)
//   STAKEOUT_SHOP_PROFILES  a JSON file with an array of risk profiles (needed on mainnet;
//                           testnet falls back to one labelled sample)
//   STAKEOUT_SHOP_PORT      default 4410        STAKEOUT_SHOP_HOST   default 127.0.0.1
//   STAKEOUT_SHOP_BOOK      the books file each sale is added to; default data/books.jsonl, the
//                           file scripts/log-books.ts publishes from
import { createServer } from 'node:http';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { NETWORKS, netFromEnv } from '../src/config.js';
import { Books, DEFAULT_BOOKS_FILE } from '../src/log/books.js';
import { Mirror } from '../src/log/mirror.js';
import { mirrorAccountLookup, teamWalletsFromEnv } from '../src/log/team-wallets.js';
import { bookEntryToJson } from '../src/shop/book.js';
import { mirrorConfirmer, networkHbarUsd } from '../src/shop/confirm.js';
import { asArray, field, httpGetJson } from '../src/shop/http.js';
import { HBAR_ASSET, formatPrice, isEntityId, priceFor, x402Network } from '../src/shop/pricing.js';
import { fileProfiles, sampleProfiles } from '../src/shop/profile-file.js';
import { FACILITATOR_URL, createShop } from '../src/shop/server.js';
import { makeTokenScan } from '../src/shop/token-scan.js';
import { makeXray } from '../src/shop/xray.js';

const log = (line: string): void => console.log(`${new Date().toISOString()} ${line}`);

const network = netFromEnv();
const payTo = process.env.STAKEOUT_SHOP_PAYTO ?? '';
if (!isEntityId(payTo)) throw new Error('set STAKEOUT_SHOP_PAYTO to the agent account id, e.g. 0.0.1234');

// The one team list, read the one way. The books below are given the same reader.
const team = teamWalletsFromEnv({ lookup: mirrorAccountLookup(new Mirror(NETWORKS[network].mirror)) });

const port = Number(process.env.STAKEOUT_SHOP_PORT ?? 4410);
const host = process.env.STAKEOUT_SHOP_HOST ?? '127.0.0.1';
const books = new Books({ file: process.env.STAKEOUT_SHOP_BOOK?.trim() || DEFAULT_BOOKS_FILE, team });
books.all(); // a books file with a line that cannot be read stops the shop here, before the first sale
const profilesPath = process.env.STAKEOUT_SHOP_PROFILES;
if (!profilesPath && network === 'mainnet') throw new Error('on mainnet set STAKEOUT_SHOP_PROFILES: the shop sells real grades only');
const profiles = profilesPath ? fileProfiles(profilesPath, log, network) : sampleProfiles(new Date().toISOString());
if (!profilesPath) log('no STAKEOUT_SHOP_PROFILES: selling one labelled SAMPLE profile of the testnet pool');

const price = priceFor(network);
const getJson = httpGetJson();

// The account that is paid must exist, and for a token price it must be able to receive that token.
const account = await getJson(`${NETWORKS[network].mirror}/api/v1/accounts/${payTo}?transactions=false`);
if (account.status !== 200 || field(account.json, 'deleted') === true) throw new Error(`${payTo} is not a live account on ${network}`);
// The shop holds no key, so it cannot countersign an incoming transfer.
if (field(account.json, 'receiver_sig_required') === true) throw new Error(`${payTo} requires its own signature to receive a transfer, so no payment to it can settle`);
if (price.asset !== HBAR_ASSET) {
  const held = asArray(field(field(account.json, 'balance'), 'tokens')).some((t) => field(t, 'token_id') === price.asset);
  const slots = field(account.json, 'max_automatic_token_associations');
  if (!held && slots === 0) throw new Error(`${payTo} cannot receive ${price.asset}: associate the token first`);
  if (!held) log(`${payTo} does not hold ${price.asset} yet; the first payment will use an automatic association slot`);
}

// The facilitator must settle for this network before the first buyer arrives.
const facilitator = new HTTPFacilitatorClient({ url: FACILITATOR_URL[network] });
const supported = await facilitator.getSupported();
const kind = supported.kinds.find((k) => k.x402Version === 2 && k.scheme === 'exact' && k.network === x402Network(network));
if (!kind) throw new Error(`${FACILITATOR_URL[network]} does not settle exact payments on ${x402Network(network)}`);

const shop = createShop({
  network,
  payTo,
  profiles,
  facilitator,
  team,
  // Each sale goes into the books, which put the payer to the team list once more before writing.
  books: async (entry) => {
    const stored = await books.add(entry);
    log(`BOOK ${bookEntryToJson(stored)}`);
  },
  xray: makeXray({ network }),
  scan: makeTokenScan({ network }),
  // A sale is revenue only once its record is seen, so the books wait a full minute for the mirror node.
  confirm: mirrorConfirmer(network, { waitMs: 60_000 }),
  hbarUsd: () => networkHbarUsd(network),
  log,
});

const server = createServer(shop.app);
server.listen(port, host, () => {
  log(`shop on http://${host}:${port} | ${x402Network(network)} | ${formatPrice(price)} a call to ${payTo}`);
  log(`facilitator ${FACILITATOR_URL[network]} (fee payer ${String(kind.extra?.feePayer ?? 'unknown')}) | team wallets: ${team.listed.join(', ') || 'none'} | books: ${books.file}`);
});

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    log('stopping: no new requests; waiting for open sales to reach the books');
    // Requests already under way finish first: one of them may be waiting for its payment to
    // settle, and its book line does not exist until it has.
    server.close(() => void shop.idle().then(() => process.exit(0)));
    // A connection that never ends must not keep the process alive for good.
    setTimeout(() => {
      log('stopping: gave up waiting after 3 minutes; look in this log for a "settled" line with no BOOK line after it');
      process.exit(1);
    }, 180_000).unref();
  });
}
