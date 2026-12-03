// Testnet only: sends HBAR from one keyring account to others, creating them if they are new.
// Usage: tsx scripts/testnet-fund.ts <from-key-name> <to-key-name>=<hbar> [...]
import { AccountId, Hbar, TransferTransaction } from '@hiero-ledger/sdk';
import { Wallet } from 'ethers';
import { signerFromKeyring } from '../src/hedera.js';
import { loadKey } from '../src/keys.js';

const [fromName, ...rest] = process.argv.slice(2);
if (!fromName || rest.length === 0) throw new Error('usage: testnet-fund.ts <from> <to>=<hbar> ...');
const from = await signerFromKeyring('testnet', fromName);

for (const pair of rest) {
  const [toName, amount] = pair.split('=');
  if (!toName || !amount) throw new Error(`bad pair: ${pair}`);
  const address = new Wallet(loadKey(toName)).address;
  const tx = await new TransferTransaction()
    .addHbarTransfer(from.accountId, new Hbar(-Number(amount)))
    .addHbarTransfer(AccountId.fromEvmAddress(0, 0, address), new Hbar(Number(amount)))
    .execute(from.native);
  const receipt = await tx.getReceipt(from.native);
  console.log(`${toName} ${address} +${amount} HBAR ${receipt.status.toString()}`);
}
from.native.close();
