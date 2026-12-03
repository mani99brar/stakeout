// The buying side: a fetch that pays an x402 quote on Hedera.
//
// It signs only on testnet, only for the seller it was told to expect, only in the asset it was
// given, and never above its cap. The checks sit on the signer itself, so no quote can talk it
// past them.
import { wrapFetchWithPayment, x402Client } from '@x402/fetch';
import { createClientHederaSigner, type ClientHederaSigner, type PrivateKey } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import type { Network } from '../config.js';
import { x402Network } from './pricing.js';

export interface BuyerOptions {
  network: Network;
  accountId: string; // the paying account, 0.0.N
  privateKey: PrivateKey; // its key, held in memory only
  seller: string; // the only payTo this buyer will sign for
  asset: string; // the only asset it pays in ('0.0.0' is HBAR)
  maxAmount: bigint; // the most one payment may be, in the asset's smallest unit
}

/** Wraps a signer so it refuses any quote outside the buyer's limits before a signature exists. */
export function limitSigner(signer: ClientHederaSigner, limits: Pick<BuyerOptions, 'network' | 'seller' | 'asset' | 'maxAmount'>): ClientHederaSigner {
  const caip = x402Network(limits.network);
  return {
    accountId: signer.accountId,
    createPartiallySignedTransferTransaction: async (requirements) => {
      if (limits.network !== 'testnet') throw new Error('this buyer signs on testnet only');
      if (requirements.network !== caip) throw new Error(`refusing to pay on ${requirements.network}: expected ${caip}`);
      if (requirements.payTo !== limits.seller) throw new Error(`refusing to pay ${requirements.payTo}: expected ${limits.seller}`);
      if (requirements.asset !== limits.asset) throw new Error(`refusing to pay in ${requirements.asset}: expected ${limits.asset}`);
      if (!/^\d+$/.test(requirements.amount)) throw new Error(`refusing a quote whose amount is not a whole number: ${requirements.amount}`);
      const amount = BigInt(requirements.amount);
      if (amount <= 0n || amount > limits.maxAmount) throw new Error(`refusing to pay ${amount}: the cap is ${limits.maxAmount}`);
      // The network fee belongs to the facilitator. A quote naming the buyer as fee payer would add
      // that fee to what leaves the buyer's account, on top of the capped amount.
      if (requirements.extra?.feePayer === signer.accountId) throw new Error('refusing a quote that makes the buyer pay the network fee as well');
      return signer.createPartiallySignedTransferTransaction(requirements);
    },
  };
}

/** A fetch that answers a 402 from the expected seller by paying it, once, within the limits. */
export function makeBuyer(opts: BuyerOptions): typeof fetch {
  if (opts.network !== 'testnet') throw new Error('this buyer signs on testnet only');
  const caip = x402Network(opts.network);
  const signer = limitSigner(createClientHederaSigner(opts.accountId, opts.privateKey, { network: caip }), opts);
  const client = x402Client.fromConfig({
    schemes: [{ network: caip, client: new ExactHederaScheme(signer) }],
    // The client library pays only its known dollar tokens unless told otherwise; HBAR has to be named.
    spendControls: { allowedAssets: [{ network: caip, asset: opts.asset, maxAmountPerPayment: opts.maxAmount.toString() }] },
  });
  return wrapFetchWithPayment(fetch, client) as typeof fetch;
}
