import type { PaymentRequirements } from '@x402/core/types';
import { describe, expect, it } from 'vitest';
import { limitSigner, makeBuyer } from '../../src/shop/buyer.js';
import { SELLER, newWallet } from './helpers.js';
import type { ClientHederaSigner } from './sdk.js';

const quote = (over: Partial<PaymentRequirements> = {}): PaymentRequirements => ({
  scheme: 'exact',
  network: 'hedera:testnet',
  asset: '0.0.0',
  amount: '40000000',
  payTo: SELLER,
  maxTimeoutSeconds: 180,
  extra: { feePayer: '0.0.7001' },
  ...over,
});

function spy(): { signer: ClientHederaSigner; signed: PaymentRequirements[] } {
  const signed: PaymentRequirements[] = [];
  return {
    signed,
    signer: {
      accountId: '0.0.6001',
      createPartiallySignedTransferTransaction: async (req) => {
        signed.push(req);
        return 'signed';
      },
    },
  };
}

const limits = { network: 'testnet' as const, seller: SELLER, asset: '0.0.0', maxAmount: 40_000_000n };

describe('the buyer\'s limits', () => {
  it('signs a quote that is inside them', async () => {
    const s = spy();
    expect(await limitSigner(s.signer, limits).createPartiallySignedTransferTransaction(quote())).toBe('signed');
    expect(s.signed).toHaveLength(1);
  });

  it('signs nothing outside them', async () => {
    const s = spy();
    const guarded = limitSigner(s.signer, limits);
    const refused: [Partial<PaymentRequirements>, RegExp][] = [
      [{ network: 'hedera:mainnet' }, /expected hedera:testnet/],
      [{ payTo: '0.0.6666' }, /expected 0\.0\.5001/],
      [{ asset: '0.0.429274' }, /expected 0\.0\.0/],
      [{ amount: '40000001' }, /cap is 40000000/],
      [{ amount: '0' }, /cap is/],
      [{ amount: '-5' }, /not a whole number/],
      [{ amount: '1e3' }, /not a whole number/],
      [{ extra: { feePayer: '0.0.6001' } }, /network fee/],
    ];
    for (const [over, why] of refused) {
      await expect(guarded.createPartiallySignedTransferTransaction(quote(over)), JSON.stringify(over)).rejects.toThrow(why);
    }
    expect(s.signed).toHaveLength(0);
  });

  it('never signs on mainnet, whatever the quote says', async () => {
    const s = spy();
    const guarded = limitSigner(s.signer, { ...limits, network: 'mainnet' });
    await expect(guarded.createPartiallySignedTransferTransaction(quote({ network: 'hedera:mainnet' }))).rejects.toThrow(/testnet only/);
    expect(s.signed).toHaveLength(0);
    const wallet = newWallet('0.0.6001');
    expect(() => makeBuyer({ ...limits, network: 'mainnet', accountId: wallet.accountId, privateKey: wallet.key })).toThrow(/testnet only/);
  });
});
