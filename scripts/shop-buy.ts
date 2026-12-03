// Buys one risk read from a shop over x402, on Hedera testnet.
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_KEYRING_SERVICE=<service> STAKEOUT_AGENT_KEY=<entry> \
//     npx tsx scripts/shop-buy.ts --seller 0.0.N [--shop http://127.0.0.1:4410] [--venue <id>] [--max <smallest units>]
//
// The buyer's key is the keyring entry named by STAKEOUT_AGENT_KEY. It pays only the account
// given as --seller, only the asset and amount the shop's price list shows for this network,
// and never more than --max.
import { decodePaymentResponseHeader } from '@x402/fetch';
import { PrivateKey } from '@x402/hedera';
import { netFromEnv } from '../src/config.js';
import { signerFromKeyring } from '../src/hedera.js';
import { KEY_NAMES, loadKey } from '../src/keys.js';
import { txUrl } from '../src/shop/book.js';
import { makeBuyer } from '../src/shop/buyer.js';
import { mirrorConfirmer } from '../src/shop/confirm.js';
import { asArray, asString, field } from '../src/shop/http.js';
import { formatPrice, isEntityId, priceFor } from '../src/shop/pricing.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const network = netFromEnv();
if (network !== 'testnet') throw new Error('shop-buy signs on testnet only');

const seller = arg('seller') ?? '';
if (!isEntityId(seller)) throw new Error('pass --seller with the account id you mean to pay, e.g. --seller 0.0.1234');
const shopUrl = (arg('shop') ?? 'http://127.0.0.1:4410').replace(/\/+$/, '');
const price = priceFor(network);
const maxAmount = BigInt(arg('max') ?? price.amount.toString());

// What the shop says it sells, read before any money is involved.
const discovery: unknown = await (await fetch(`${shopUrl}/`)).json();
const quotedPayTo = asString(field(discovery, 'payTo'));
if (quotedPayTo !== seller) throw new Error(`the shop asks to be paid at ${quotedPayTo}, not ${seller}`);
const venue = arg('venue') ?? asString(field(asArray(field(discovery, 'venues'))[0], 'id'));
if (!venue) throw new Error('the shop lists no venue; pass --venue');
// The id becomes one segment of the URL that is paid for, so it may not carry a character that changes the path.
if (!/^[A-Za-z0-9:._-]+$/.test(venue)) throw new Error(`refusing venue id ${JSON.stringify(venue)}: only letters, digits and : . _ - are allowed`);

// The signer gives the account id that belongs to the key; its network clients are not needed here.
const signer = await signerFromKeyring(network, KEY_NAMES.agent);
signer.native.close();
signer.evm.provider?.destroy();
const pay = makeBuyer({
  network,
  accountId: signer.accountId,
  privateKey: PrivateKey.fromStringECDSA(loadKey(KEY_NAMES.agent)),
  seller,
  asset: price.asset,
  maxAmount,
});

const url = `${shopUrl}/read/${venue}`;
console.log(`buyer   ${signer.accountId}`);
console.log(`seller  ${seller}`);
console.log(`buying  GET ${url} for at most ${formatPrice({ ...price, amount: maxAmount })}`);

const res = await pay(url);
const bodyText = await res.text();
console.log(`status  ${res.status}`);
const receipt = res.headers.get('payment-response');
if (receipt) {
  const settle = decodePaymentResponseHeader(receipt);
  console.log(`paid    transaction ${settle.transaction} (payer ${settle.payer ?? 'unknown'}, ${settle.network})`);
  // The mirror node shows the transfer a few seconds after consensus; its record is the proof.
  const record = await mirrorConfirmer(network)({ route: 'GET /read/:venueId', path: `/read/${venue}`, txId: settle.transaction, payTo: seller, price, settledAt: new Date().toISOString() });
  if (record) {
    console.log(`record  consensus ${record.consensusAt}: ${record.credited} of ${price.asset} reached ${seller} from ${record.payers.join(', ')}`);
    console.log(`link    ${txUrl(network, settle.transaction, record.consensusTimestamp)}`);
  } else {
    console.log(`link    ${txUrl(network, settle.transaction)} (the mirror node had not shown it yet)`);
  }
} else {
  // No receipt is not proof that nothing was paid: a settlement can go through and its answer be lost.
  console.log(`paid    unknown: the response carries no payment receipt; look at ${signer.accountId} on HashScan before buying again`);
}
console.log('body');
try {
  console.log(JSON.stringify(JSON.parse(bodyText), null, 2));
} catch {
  console.log(bodyText);
}
if (res.status !== 200) process.exitCode = 1;
