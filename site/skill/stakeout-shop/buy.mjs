#!/usr/bin/env node
// buy.mjs: asks the Stakeout shop over x402 on Hedera, and pays for one answer when asked to.
// Node 20 or later. Install: npm install --ignore-scripts (see package.json). Read SKILL.md first.
//
//   node buy.mjs list                          the shop's discovery document (free)
//   node buy.mjs xray <accountId>              an account's SaucerSwap positions (free)
//   node buy.mjs read <venueId>                a venue's risk read (paid)
//   node buy.mjs check <venueId> <amountUsd>   go or no-go on a deposit of that many dollars (paid)
//   node buy.mjs scan <tokenId>                a Hedera token's key scan (paid)
//   node buy.mjs external <protocol>           risk reads for a protocol on another chain (paid)
//
// Options: --network testnet|mainnet (default testnet), --max <smallest units>, --dry-run,
// --account 0.0.N, --key-type ecdsa|ed25519, --timeout <seconds>, --shop <https address>.
//
// It prints one JSON object. Exit 0: done. 1: the shop or the network said no; nothing was paid.
// 2: this client refused before anything was signed. 3: a signed payment was sent and no clean
// answer came back; look at the account on HashScan before paying again.
//
// The payer's key never passes through an argument: the client reads it itself from the OS
// keyring (secret-tool) or from HEDERA_PRIVATE_KEY, holds it in memory only and never prints it.
// An argument that looks like a key is refused without being echoed or sent.
//
// It pays only the account, asset and amount that the shop's GET / lists and every entry of the 402
// terms on the chosen network repeats, never more than --max, and on mainnet only in USDC.
import { execFileSync } from 'node:child_process';
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { createClientHederaSigner, PrivateKey } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';

const SHOPS = {
  testnet: 'https://stakeout-rho.vercel.app/x402-testnet',
  mainnet: 'https://stakeout-rho.vercel.app/x402',
};
const HASHSCAN = { testnet: 'https://hashscan.io/testnet', mainnet: 'https://hashscan.io/mainnet' };
const MIRROR = { testnet: 'https://testnet.mirrornode.hedera.com', mainnet: 'https://mainnet-public.mirrornode.hedera.com' };

const ENTITY_ID = /^0\.0\.[1-9]\d*$/;
const VENUE_ID = /^[A-Za-z0-9:._-]{1,200}$/;
const PROTOCOL = /^[A-Za-z0-9._-]{1,100}$/;
const WHOLE = /^\d+$/;
// The mainnet shop sells for USDC. --max on mainnet is counted in USDC's smallest unit, so no other asset is paid there.
const MAINNET_USDC = '0.0.456858';
// 64 hex digits in a row: a private key's length. No venue, account or option value has one.
const KEY_SHAPED = /[0-9a-fA-F]{64}/;
const PAID = new Set(['read', 'check', 'scan', 'external']);
const FREE = new Set(['list', 'xray']);
// Set once a request carrying a payment proof has left this process.
const run = { signedSent: false };

// ---------- output: one JSON object, then an exit code ----------

class Stop extends Error {
  constructor(code, reason, extra = {}) {
    super(reason);
    this.code = code;
    this.extra = extra;
  }
}
const refuse = (reason, extra) => new Stop(2, reason, { paid: 'no', ...extra });
const shopSaidNo = (reason, extra) => new Stop(1, reason, { paid: 'no', ...extra });
const maybePaid = (reason, extra) => new Stop(3, reason, { paid: 'unknown', ...extra });

function print(value) {
  process.stdout.write(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n');
}

// ---------- arguments ----------

function parseArgs(argv) {
  const flags = {};
  const words = [];
  const takesValue = new Set(['network', 'max', 'account', 'key-type', 'timeout', 'shop']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      words.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = a.slice(2, eq > 0 ? eq : undefined);
    if (name === 'dry-run' || name === 'help') {
      flags[name] = true;
    } else if (takesValue.has(name)) {
      const value = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (value === undefined || value === '') throw refuse(`--${name} needs a value`);
      flags[name] = value;
    } else {
      throw refuse(`unknown option --${name}`);
    }
  }
  return { flags, words };
}

const HELP = {
  usage: 'node buy.mjs <command> [arguments] [options]',
  commands: {
    list: 'the discovery document: price, asset, account to pay, venues, field meanings (free)',
    'xray <accountId>': "an account's SaucerSwap positions and who can freeze, wipe or mint their tokens (free)",
    'read <venueId>': "a venue's risk read: grade, four scores, evidence, standing alarms (paid)",
    'check <venueId> <amountUsd>': 'go (yes) or no-go (no) on depositing that many dollars, with the reasons (paid)',
    'scan <tokenId>': "a Hedera token's key scan: who can freeze, wipe, mint, pause it (paid)",
    'external <protocol>': 'risk reads for one protocol on a chain other than Hedera (paid)',
  },
  options: {
    '--network testnet|mainnet': 'which shop; testnet by default. Mainnet charges real USDC, and this client pays nothing else there',
    '--max <whole number>': "the most one call may cost, in the asset's smallest units. Required on mainnet, where it counts USDC's smallest unit (20000 is 0.02 USDC). Left out on testnet, the cap is the price the shop lists",
    '--dry-run': 'ask without paying: print the terms and what would be paid, sign nothing',
    '--account 0.0.N': 'the paying account (else HEDERA_ACCOUNT_ID)',
    '--key-type ecdsa|ed25519': 'only for a raw 64-hex key when the mirror node cannot say its type',
    '--timeout <seconds>': 'per request, 30 by default',
    '--shop <https address>': 'only if the shop has moved; its GET / must name the network you chose',
  },
  key: 'read by this client itself: from the OS keyring (secret-tool lookup service $STAKEOUT_KEYRING_SERVICE key $STAKEOUT_BUYER_KEY) when both are set, else from HEDERA_PRIVATE_KEY. Never pass a key as an argument.',
  exitCodes: { 0: 'done', 1: 'the shop or network said no; nothing was paid', 2: 'refused by this client before signing', 3: 'a payment was sent and no clean answer came back: check the account before paying again' },
};

// ---------- small helpers ----------

function formatUnits(amount, decimals, token) {
  const base = 10n ** BigInt(decimals);
  const frac = (amount % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${amount / base}${frac ? '.' + frac : ''} ${token}`;
}

function txExplorer(network, txId) {
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(String(txId));
  return m ? `${HASHSCAN[network]}/transactionsById/${m[1]}-${m[2]}-${m[3]}` : undefined;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function decodeTerms(header) {
  try {
    return JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
}

/** The terms without resource.url: it can name an internal address. Always call the shop's own address. */
function publicTerms(terms) {
  if (!terms || typeof terms !== 'object') return terms;
  const { resource, ...rest } = terms;
  return resource ? { ...rest, resource: { description: resource.description, mimeType: resource.mimeType } } : rest;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One request with a timeout. Free and unpaid requests get one retry after a network failure. */
async function send(request, timeoutMs, { retry }) {
  const spare = retry ? request.clone() : undefined;
  try {
    return await fetch(request, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  } catch (err) {
    if (!spare) throw err;
    await sleep(2000);
    return fetch(spare, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
  }
}

function networkReason(err) {
  const name = err?.name === 'TimeoutError' ? 'no answer within the timeout' : err?.cause?.code ?? err?.message ?? String(err);
  return String(name);
}

// ---------- the key and the account ----------

/** Reads the payer's key. The value is returned to the caller only, never printed or put in an error. */
function readKey() {
  const service = process.env.STAKEOUT_KEYRING_SERVICE;
  const entry = process.env.STAKEOUT_BUYER_KEY;
  if (service || entry) {
    if (!service || !entry) throw refuse('set both STAKEOUT_KEYRING_SERVICE and STAKEOUT_BUYER_KEY, or neither');
    let out = '';
    try {
      out = execFileSync('secret-tool', ['lookup', 'service', service, 'key', entry], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      throw refuse('the keyring entry named by STAKEOUT_KEYRING_SERVICE and STAKEOUT_BUYER_KEY could not be read: is secret-tool installed, the keyring unlocked and the entry there?');
    }
    if (!out.trim()) throw refuse('the keyring entry named by STAKEOUT_KEYRING_SERVICE and STAKEOUT_BUYER_KEY is empty');
    return out.trim();
  }
  const fromEnv = process.env.HEDERA_PRIVATE_KEY;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  throw refuse('no key: set STAKEOUT_KEYRING_SERVICE and STAKEOUT_BUYER_KEY (the keyring service and entry), or HEDERA_PRIVATE_KEY. Never pass a key as an argument.');
}

/** Turns the key text into a key object. A raw 64-hex key is ECDSA unless the account says ED25519. */
function parseKey(text, keyType) {
  const hex = text.replace(/^0x/i, '');
  try {
    if (/^[0-9a-fA-F]{64}$/.test(hex)) return keyType === 'ED25519' ? PrivateKey.fromStringED25519(hex) : PrivateKey.fromStringECDSA(hex);
    if (/^30[0-9a-fA-F]+$/.test(hex)) return PrivateKey.fromStringDer(hex);
  } catch {
    // The library's message could quote the key: say nothing of it.
  }
  throw refuse('the key could not be read as a Hedera private key (32 bytes of hex, or DER-encoded hex)');
}

/** What the mirror node says about the paying account: its key, its balance of the asset, whether it holds that token. */
async function lookAtAccount(network, account, asset, timeoutMs) {
  const get = async (path) => {
    const res = await send(new Request(`${MIRROR[network]}${path}`), timeoutMs, { retry: true });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`mirror node answered ${res.status}`);
    return res.json();
  };
  try {
    const info = await get(`/api/v1/accounts/${account}`);
    if (info === null) return { found: false };
    const seen = { found: true, deleted: info.deleted === true, keyType: info.key?._type, publicKey: info.key?.key };
    if (asset === '0.0.0') {
      seen.balance = BigInt(info.balance?.balance ?? 0);
      seen.holdsAsset = true;
    } else {
      const tokens = await get(`/api/v1/accounts/${account}/tokens?token.id=${asset}`);
      const row = tokens?.tokens?.find((t) => t.token_id === asset);
      seen.holdsAsset = Boolean(row);
      seen.balance = row ? BigInt(row.balance ?? 0) : 0n;
    }
    return seen;
  } catch (err) {
    return { unreachable: true, why: networkReason(err) };
  }
}

/** The account problems that would make the payment fail, in plain words; [] when none is seen. */
function accountProblems(seen, account, terms, display) {
  if (seen.unreachable || !seen.found) return seen.unreachable ? [] : [`the mirror node has no account ${account} on this network`];
  const out = [];
  if (seen.deleted) out.push(`account ${account} is deleted`);
  if (!seen.holdsAsset) out.push(`account ${account} is not associated with token ${terms.asset}: associate it and fund it first`);
  else if (seen.balance < terms.amount) out.push(`account ${account} holds ${seen.balance} of ${terms.asset}, less than the ${terms.amount} (${display}) a call costs`);
  return out;
}

// ---------- the shop's terms ----------

/** Reads GET / and the price it names. Refuses a shop that sells on another network than the one chosen. */
async function readShop(shop, network, timeoutMs) {
  let res;
  try {
    res = await send(new Request(`${shop}/`), timeoutMs, { retry: true });
  } catch (err) {
    throw shopSaidNo(`the shop could not be reached (${networkReason(err)}); nothing was paid. Try again in a few seconds.`);
  }
  const doc = parseJson(await res.text());
  if (res.status !== 200 || !doc || typeof doc !== 'object') throw shopSaidNo(`the shop's GET / answered ${res.status}; nothing was paid`, { status: res.status, shopAnswer: doc });
  return doc;
}

function priceOf(doc, network) {
  const caip = `hedera:${network}`;
  if (doc.network !== caip) {
    throw refuse(`this shop sells on ${doc.network}, but the network chosen is ${caip} (--network, testnet by default). The mainnet shop needs --network mainnet and --max. Nothing was signed.`, { shopNetwork: doc.network });
  }
  const p = doc.price ?? {};
  if (network === 'mainnet' && p.asset !== MAINNET_USDC) {
    throw refuse(`the mainnet shop's GET / asks for asset ${p.asset}, not USDC (${MAINNET_USDC}); this client pays USDC only on mainnet, so --max keeps its meaning. Nothing was signed.`);
  }
  const ok = doc.x402Version === 2 && ENTITY_ID.test(String(doc.payTo)) && (p.asset === '0.0.0' || ENTITY_ID.test(String(p.asset)))
    && WHOLE.test(String(p.amount)) && BigInt(p.amount) > 0n && Number.isInteger(p.decimals) && p.decimals >= 0 && p.decimals <= 18 && typeof p.token === 'string';
  if (!ok) throw refuse("the shop's GET / does not give a usable price (x402Version 2, payTo, price.asset, price.amount, price.decimals); nothing was signed");
  return { network: caip, payTo: doc.payTo, asset: p.asset, amount: BigInt(p.amount), decimals: p.decimals, token: p.token, display: formatUnits(BigInt(p.amount), p.decimals, p.token) };
}

/** Why these terms may not be paid, or undefined when they match GET / and the cap. */
function termsProblem(r, price, max, account) {
  if (!r || typeof r !== 'object') return 'the 402 answer carries no payment terms';
  if (r.scheme !== 'exact') return `the terms use scheme ${r.scheme}, not exact`;
  if (r.network !== price.network) return `the terms ask for payment on ${r.network}, but GET / names ${price.network}`;
  if (r.payTo !== price.payTo) return `the terms ask to pay ${r.payTo}, but GET / names ${price.payTo}`;
  if (r.asset !== price.asset) return `the terms ask for asset ${r.asset}, but GET / names ${price.asset}`;
  if (!WHOLE.test(String(r.amount))) return `the terms' amount is not a whole number: ${r.amount}`;
  if (BigInt(r.amount) !== price.amount) return `the terms ask for ${r.amount}, but GET / lists ${price.amount}`;
  if (BigInt(r.amount) > max) return `the shop asks ${r.amount} (${price.display}), more than --max ${max}`;
  // The fee payer becomes the transaction's payer. Only a plain 0.0.N id is compared, so the buyer's own
  // account cannot come back in another spelling (a checksum, a leading zero) and pay the network fee too.
  if (typeof r.extra?.feePayer !== 'string' || !ENTITY_ID.test(r.extra.feePayer)) return 'the terms name no fee payer as a plain Hedera id (0.0.N)';
  if (account && r.extra.feePayer === account) return 'the terms make the buyer pay the network fee as well';
  if (r.extra?.assetTransferMethod !== undefined && r.extra.assetTransferMethod !== 'cryptoTransfer') return `the terms ask for transfer method ${r.extra.assetTransferMethod}; this client signs a plain transfer only`;
  return undefined;
}

/**
 * The entry of the 402's `accepts` this client may pay, or why none may be paid. Every entry on the chosen
 * network must match: the payment library may pick any of them, so the dry run and the paid run refuse alike.
 */
function checkAccepts(accepts, price, max, account) {
  if (!Array.isArray(accepts) || accepts.length === 0) return { why: 'the 402 answer carries no payment terms' };
  const mine = accepts.filter((a) => a?.network === price.network);
  if (mine.length === 0) return { why: termsProblem(accepts[0], price, max, account) ?? `the terms offer no payment on ${price.network}` };
  for (const a of mine) {
    const why = termsProblem(a, price, max, account);
    if (why) return { why };
  }
  return { entry: mine[0] };
}

/** Wraps a signer so it signs nothing outside the limits, whatever the terms say. Same checks as the shop's own buyer. */
function limitSigner(signer, price, max) {
  return {
    accountId: signer.accountId,
    createPartiallySignedTransferTransaction: async (r) => {
      const why = termsProblem(r, price, max, signer.accountId);
      if (why) throw new Error(`refusing to sign: ${why}`);
      return signer.createPartiallySignedTransferTransaction(r);
    },
  };
}

// ---------- the calls ----------

function requestFor(command, words, shop) {
  const need = (n) => {
    if (words.length - 1 !== n) throw refuse(`${command} takes ${n} argument${n === 1 ? '' : 's'}; run node buy.mjs --help`);
  };
  switch (command) {
    case 'list':
      need(0);
      return { method: 'GET', path: '/' };
    case 'xray':
      need(1);
      if (!ENTITY_ID.test(words[1])) throw refuse(`xray takes a Hedera account id such as 0.0.1234, not ${JSON.stringify(words[1])}`);
      return { method: 'GET', path: `/xray/${words[1]}` };
    case 'read':
      need(1);
      if (!VENUE_ID.test(words[1])) throw refuse(`read takes a venue id from venues[] of GET /, such as hedera:saucerswap-v2:0.0.1234, not ${JSON.stringify(words[1])}`);
      return { method: 'GET', path: `/read/${words[1]}` };
    case 'check': {
      need(2);
      if (!VENUE_ID.test(words[1])) throw refuse(`check takes a venue id from venues[] of GET /, not ${JSON.stringify(words[1])}`);
      const amountUsd = Number(words[2]);
      if (!/^\d+(\.\d+)?$/.test(words[2]) || !Number.isFinite(amountUsd) || amountUsd <= 0) throw refuse(`check takes the deposit in dollars, a number above 0, not ${JSON.stringify(words[2])}`);
      return { method: 'POST', path: '/check', body: { venueId: words[1], amountUsd } };
    }
    case 'scan':
      need(1);
      if (!ENTITY_ID.test(words[1])) throw refuse(`scan takes a Hedera token id such as 0.0.1234, not ${JSON.stringify(words[1])}`);
      return { method: 'GET', path: `/scan/token/${words[1]}` };
    case 'external':
      need(1);
      if (!PROTOCOL.test(words[1])) throw refuse(`external takes a protocol name such as aave-v3, not ${JSON.stringify(words[1])}`);
      return { method: 'GET', path: `/read/external/${words[1]}` };
    default:
      throw refuse(`unknown command ${JSON.stringify(command)}; run node buy.mjs --help`);
  }
}

function toRequest(shop, call) {
  const init = { method: call.method };
  if (call.body) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(call.body);
  }
  return new Request(`${shop}${call.path}`, init);
}

/** The shop's answer to a request that was not paid, as an error with the reason in plain words. */
function unpaidRefusal(status, body, call, doc) {
  const code = body && typeof body === 'object' ? body.error : undefined;
  const extra = { status, shopAnswer: body };
  if (status === 429) return shopSaidNo('the free-lookup limit is reached (30 a minute, shared by every caller); wait 60 seconds and ask again. Nothing was paid.', extra);
  if (code === 'unknown_venue' && doc?.venues) extra.venuesListed = doc.venues.map((v) => v.id);
  return shopSaidNo(`the shop answered ${status}${code ? ` ${code}` : ''} before any payment; nothing was paid`, extra);
}

async function free(call, shop, network, timeoutMs) {
  let res;
  try {
    res = await send(toRequest(shop, call), timeoutMs, { retry: true });
  } catch (err) {
    throw shopSaidNo(`the shop could not be reached (${networkReason(err)}); try again in a few seconds`);
  }
  const body = parseJson(await res.text());
  if (res.status !== 200) throw unpaidRefusal(res.status, body, call);
  return { ok: true, command: call.command, shop, network: `hedera:${network}`, request: { method: call.method, path: call.path }, answer: body };
}

async function dryRun(call, shop, network, price, max, account, timeoutMs, doc) {
  let res;
  try {
    res = await send(toRequest(shop, call), timeoutMs, { retry: true });
  } catch (err) {
    throw shopSaidNo(`the shop could not be reached (${networkReason(err)}); nothing was paid. Try again in a few seconds.`);
  }
  const body = parseJson(await res.text());
  if (res.status !== 402) {
    if (res.status === 200) return { ok: true, command: call.command, dryRun: true, shop, network: price.network, note: 'the shop answered without asking for payment', answer: body };
    throw unpaidRefusal(res.status, body, call, doc);
  }
  const header = res.headers.get('payment-required');
  const terms = header ? decodeTerms(header) : undefined;
  const { entry: accepted, why } = checkAccepts(terms?.accepts, price, max, account);
  if (why) throw refuse(`a real run would refuse to pay: ${why}`, { terms: publicTerms(terms) });
  const out = {
    ok: true,
    command: call.command,
    dryRun: true,
    signed: false,
    shop,
    network: price.network,
    request: { method: call.method, path: call.path, ...(call.body ? { body: call.body } : {}) },
    wouldPay: { amount: price.amount, display: price.display, asset: price.asset, token: price.token, to: price.payTo, feePayer: accepted.extra.feePayer, max },
    terms: publicTerms(terms),
  };
  if (account) {
    const seen = await lookAtAccount(network, account, price.asset, timeoutMs);
    out.account = { id: account, ...(seen.unreachable ? { checked: false, why: seen.why } : { checked: true, problems: accountProblems(seen, account, price, price.display) }) };
  }
  return out;
}

async function paid(call, shop, network, price, max, account, keyTypeFlag, timeoutMs, doc) {
  // The key is read only now, after GET / named a price this run accepts.
  const keyText = readKey();
  const seen = await lookAtAccount(network, account, price.asset, timeoutMs);
  const problems = accountProblems(seen, account, price, price.display);
  if (problems.length > 0) throw refuse(`${problems.join('; ')}. Nothing was signed.`);
  const keyType = keyTypeFlag ?? (seen.keyType === 'ED25519' ? 'ED25519' : 'ECDSA');
  const key = parseKey(keyText, keyType);
  if (seen.found && (seen.keyType === 'ED25519' || seen.keyType === 'ECDSA_SECP256K1') && typeof seen.publicKey === 'string') {
    if (key.publicKey.toStringRaw().toLowerCase() !== seen.publicKey.toLowerCase()) {
      throw refuse(`the key does not belong to account ${account} (the mirror node shows another public key); nothing was signed`);
    }
  }

  const state = { refused: undefined };
  const signer = limitSigner(createClientHederaSigner(account, key, { network: price.network }), price, max);
  const client = x402Client.fromConfig({
    schemes: [{ network: price.network, client: new ExactHederaScheme(signer) }],
    // The client library pays only its known dollar tokens unless told otherwise; HBAR has to be named.
    spendControls: { allowedAssets: [{ network: price.network, asset: price.asset, maxAmountPerPayment: max.toString() }] },
  });
  client.onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements }) => {
    const why = checkAccepts(paymentRequired?.accepts, price, max, account).why ?? termsProblem(selectedRequirements, price, max, account);
    if (why) {
      state.refused = why;
      return { abort: true, reason: why };
    }
    return undefined;
  });
  // The paid retry goes to the address this client asked, whatever address the terms name.
  // A second signed request is refused here, so one run never pays twice.
  const guarded = async (input, init) => {
    const request = input instanceof Request && init === undefined ? input : new Request(input, init);
    const signed = request.headers.has('payment-signature') || request.headers.has('x-payment');
    if (!signed) return send(request, timeoutMs, { retry: true });
    if (run.signedSent) throw new Error('a second signed request was refused');
    run.signedSent = true;
    return send(request, timeoutMs, { retry: false });
  };
  const pay = wrapFetchWithPayment(guarded, client);

  let res;
  try {
    res = await pay(toRequest(shop, call));
  } catch (err) {
    if (run.signedSent) {
      throw maybePaid(`a signed payment was sent and no answer came back (${networkReason(err)}). It may have been charged: look at ${HASHSCAN[network]}/account/${account} before paying again.`);
    }
    if (state.refused || /refusing to sign/.test(String(err?.message))) throw refuse(`refused to pay: ${state.refused ?? String(err.message).replace(/^.*refusing to sign: /, '')}. Nothing was signed.`);
    if (/Failed to create payment payload|Failed to parse payment requirements/.test(String(err?.message))) throw refuse(`the payment could not be made: ${String(err.message).replace(/\.+$/, '')}. Nothing was sent.`);
    throw shopSaidNo(`the shop could not be reached (${networkReason(err)}); nothing was paid. Try again in a few seconds.`);
  }

  const body = parseJson(await res.text());
  if (!run.signedSent) {
    if (res.status === 200) return { ok: true, command: call.command, shop, network: price.network, paid: null, note: 'the shop answered without asking for payment', answer: body };
    throw unpaidRefusal(res.status, body, call, doc);
  }

  const receipt = res.headers.get('payment-response');
  let settle;
  try {
    settle = receipt ? decodePaymentResponseHeader(receipt) : undefined;
  } catch {
    settle = undefined;
  }
  if (res.status !== 200 && settle?.success === false && !settle.transaction) {
    // The shop's own settlement answer says the transfer was refused and nothing settled.
    throw shopSaidNo(`the shop refused the payment: ${settle.errorMessage ?? settle.errorReason ?? 'no reason given'}. It reports that nothing settled, so nothing was paid.`, { status: res.status, shopAnswer: body, settlement: settle });
  }
  if (res.status !== 200 || !body || typeof body !== 'object') {
    const terms = res.status === 402 ? decodeTerms(res.headers.get('payment-required') ?? '') : undefined;
    throw maybePaid(
      `a signed payment was sent and the shop answered ${res.status}${body?.error ? ` ${body.error}` : ''}. It may have been charged: look at ${HASHSCAN[network]}/account/${account} before paying again.`,
      { status: res.status, shopAnswer: body, ...(terms?.error ? { termsError: terms.error } : {}), ...(settle ? { settlement: settle } : {}) },
    );
  }
  const txId = settle?.transaction ?? body.payment?.transaction;
  return {
    ok: true,
    command: call.command,
    shop,
    network: price.network,
    request: { method: call.method, path: call.path, ...(call.body ? { body: call.body } : {}) },
    paid: {
      amount: price.amount,
      display: price.display,
      asset: price.asset,
      token: price.token,
      to: price.payTo,
      from: settle?.payer ?? body.payment?.payer ?? account,
      transaction: txId ?? null,
      explorer: txId ? txExplorer(network, txId) : `${HASHSCAN[network]}/account/${account}`,
      ...(settle ? {} : { note: 'the answer carried no payment-response header; the transaction id is from the answer itself' }),
    },
    answer: body,
  };
}

// ---------- main ----------

async function main() {
  const { flags, words } = parseArgs(process.argv.slice(2));
  // A key never goes on the command line. One put there by mistake is refused here, never echoed or sent.
  if ([...words, ...Object.values(flags)].some((v) => typeof v === 'string' && KEY_SHAPED.test(v))) {
    throw refuse('an argument looks like a private key (64 hex digits). Never pass a key as an argument: buy.mjs reads it from the keyring or HEDERA_PRIVATE_KEY. Nothing was sent.');
  }
  if (flags.help || words.length === 0) return { ok: true, help: HELP };
  const command = words[0];
  const network = flags.network ?? 'testnet';
  if (network !== 'testnet' && network !== 'mainnet') throw refuse('--network is testnet or mainnet');
  let shop = SHOPS[network];
  if (flags.shop !== undefined) {
    let u;
    try {
      u = new URL(flags.shop);
    } catch {
      throw refuse('--shop must be a full https address');
    }
    if (u.protocol !== 'https:' || u.search || u.hash || u.username) throw refuse('--shop must be a plain https address');
    shop = u.href.replace(/\/+$/, '');
  }
  const timeoutMs = flags.timeout === undefined ? 30000 : Number(flags.timeout) * 1000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000) throw refuse('--timeout is a number of seconds from 1 to 600');
  const call = { command, ...requestFor(command, words, shop) };

  if (FREE.has(command)) {
    if (command === 'list') {
      const doc = await readShop(shop, network, timeoutMs);
      return { ok: true, command, shop, network: doc.network, request: { method: 'GET', path: '/' }, answer: doc };
    }
    return free(call, shop, network, timeoutMs);
  }
  if (!PAID.has(command)) throw refuse(`unknown command ${JSON.stringify(command)}`);

  // Mainnet moves real money: it needs --network mainnet and --max, both, before anything else happens.
  if (flags.max !== undefined && (!WHOLE.test(flags.max) || BigInt(flags.max) <= 0n)) throw refuse("--max is a whole number above 0, in the asset's smallest units (0.02 USDC is 20000, 0.4 HBAR is 40000000)");
  if (network === 'mainnet' && flags.max === undefined) {
    throw refuse("the mainnet shop charges real USDC: pass --max with the most one call may cost, in the asset's smallest units (0.02 USDC is 20000). Nothing was signed.");
  }
  const account = flags.account ?? process.env.HEDERA_ACCOUNT_ID;
  if (account !== undefined && !ENTITY_ID.test(account)) {
    throw refuse(`the paying account must be a Hedera id such as 0.0.1234, not ${KEY_SHAPED.test(account) ? 'a value that looks like a key (not shown)' : JSON.stringify(account)}`);
  }
  if (!flags['dry-run'] && account === undefined) throw refuse('no paying account: pass --account 0.0.N or set HEDERA_ACCOUNT_ID');
  const keyType = flags['key-type'] === undefined ? undefined : { ecdsa: 'ECDSA', ed25519: 'ED25519' }[flags['key-type'].toLowerCase()];
  if (flags['key-type'] !== undefined && !keyType) throw refuse('--key-type is ecdsa or ed25519');

  const doc = await readShop(shop, network, timeoutMs);
  const price = priceOf(doc, network);
  const max = flags.max === undefined ? price.amount : BigInt(flags.max);
  if (price.amount > max) throw refuse(`the shop asks ${price.amount} (${price.display}), more than --max ${max}; nothing was signed`);

  if (flags['dry-run']) return dryRun(call, shop, network, price, max, account, timeoutMs, doc);
  return paid(call, shop, network, price, max, account, keyType, timeoutMs, doc);
}

try {
  print(await main());
} catch (err) {
  if (err instanceof Stop) {
    print({ ok: false, error: err.message, ...err.extra });
    process.exitCode = err.code;
  } else {
    const sent = run.signedSent;
    print({ ok: false, error: `unexpected failure: ${err?.message ?? String(err)}`, paid: sent ? 'unknown' : 'no' });
    process.exitCode = sent ? 3 : 1;
  }
}
