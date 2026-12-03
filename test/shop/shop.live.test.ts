// Against a running shop on Hedera testnet and its real facilitator. Costs one paid call.
//
//   STAKEOUT_LIVE=1 STAKEOUT_NETWORK=testnet STAKEOUT_KEYRING_SERVICE=<service> STAKEOUT_AGENT_KEY=<entry> \
//     STAKEOUT_SHOP_SELLER=0.0.N [STAKEOUT_SHOP_URL=http://127.0.0.1:4410] npx vitest run test/shop/shop.live.test.ts
import { x402Client, x402HTTPClient } from '@x402/core/client';
import { decodePaymentResponseHeader } from '@x402/core/http';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { describe, expect, it } from 'vitest';
import { netFromEnv } from '../../src/config.js';
import { signerFromKeyring } from '../../src/hedera.js';
import { KEY_NAMES, loadKey } from '../../src/keys.js';
import { limitSigner } from '../../src/shop/buyer.js';
import { priceFor, x402Network } from '../../src/shop/pricing.js';
import { PrivateKey, createClientHederaSigner } from './sdk.js';

const shop = (process.env.STAKEOUT_SHOP_URL ?? 'http://127.0.0.1:4410').replace(/\/+$/, '');
const seller = process.env.STAKEOUT_SHOP_SELLER ?? '';

describe('a running shop on testnet', () => {
  it('sells one pre-deposit check, then refuses the same payment a second time', async () => {
    const network = netFromEnv();
    expect(network).toBe('testnet');
    const caip = x402Network(network);
    const price = priceFor(network);

    const discovery = (await (await fetch(`${shop}/`)).json()) as { payTo: string; venues: { id: string }[] };
    expect(discovery.payTo).toBe(seller);
    const venueId = discovery.venues[0]!.id;

    const account = await signerFromKeyring(network, KEY_NAMES.agent);
    account.native.close();
    account.evm.provider?.destroy();
    const signer = limitSigner(createClientHederaSigner(account.accountId, PrivateKey.fromStringECDSA(loadKey(KEY_NAMES.agent)), { network: caip }), {
      network,
      seller,
      asset: price.asset,
      maxAmount: price.amount,
    });
    const http = new x402HTTPClient(
      x402Client.fromConfig({
        schemes: [{ network: caip, client: new ExactHederaScheme(signer) }],
        spendControls: { allowedAssets: [{ network: caip, asset: price.asset, maxAmountPerPayment: price.amount.toString() }] },
      }),
    );

    const request = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ venueId, amountUsd: 250 }) };
    const quote = await fetch(`${shop}/check`, request);
    expect(quote.status).toBe(402);
    const required = http.getPaymentRequiredResponse((name) => quote.headers.get(name), await quote.json());
    const paid = { ...request, headers: { ...request.headers, ...http.encodePaymentSignatureHeader(await http.createPaymentPayload(required)) } };

    const first = await fetch(`${shop}/check`, paid);
    expect(first.status).toBe(200);
    const body = (await first.json()) as { kind: string; answer: string; payment: { transaction: string; payer: string } };
    const receipt = decodePaymentResponseHeader(first.headers.get('payment-response')!);
    console.log(JSON.stringify({ transaction: receipt.transaction, payer: receipt.payer, answer: body.answer }));
    expect(body.kind).toBe('pre-deposit-check');
    expect(['yes', 'no']).toContain(body.answer);
    expect(body.payment).toMatchObject({ transaction: receipt.transaction, payer: account.accountId });
    expect(receipt.transaction).toMatch(/^0\.0\.\d+@\d+\.\d+$/);

    const again = await fetch(`${shop}/check`, paid);
    console.log(JSON.stringify({ replayStatus: again.status }));
    expect(again.status).toBe(402);
    expect(await again.text()).not.toContain('pre-deposit-check');
  }, 120_000);
});
