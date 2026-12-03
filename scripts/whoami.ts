// Prints which account each keyring entry controls (address and id only, never the key),
// and with --wake sends one tinybar to itself so a new account gets its key on record.
import { Hbar, TransferTransaction } from '@hiero-ledger/sdk';
import { netFromEnv } from '../src/config.js';
import { signerFromKeyring } from '../src/hedera.js';

const names = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const wake = process.argv.includes('--wake');
const network = netFromEnv();
if (wake && network !== 'testnet') throw new Error('--wake is a testnet setup step');

for (const name of names) {
  const s = await signerFromKeyring(network, name);
  let line = `${name}: ${s.accountId} ${s.evmAddress}`;
  if (wake) {
    const tx = await new TransferTransaction()
      .addHbarTransfer(s.accountId, Hbar.fromTinybars(-1))
      .addHbarTransfer('0.0.98', Hbar.fromTinybars(1))
      .execute(s.native);
    const receipt = await tx.getReceipt(s.native);
    line += ` wake=${receipt.status.toString()} tx=${tx.transactionId.toString()}`;
  }
  console.log(line);
  s.native.close();
}
