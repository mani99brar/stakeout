// Owner command: prints the address that belongs to a key in the keyring, so the owner knows where
// to send the first HBAR. It prints the address and nothing else about the key. No network is used,
// so it works before the account exists.
//
//   STAKEOUT_KEYRING_SERVICE=<service> npx tsx scripts/owner-address.ts <keyring entry>
import { Wallet } from 'ethers';
import { loadKey } from '../src/keys.js';

const name = process.argv[2];
if (!name) throw new Error('usage: owner-address.ts <keyring entry>');
console.log(`${name}: ${new Wallet(loadKey(name)).address}`);
console.log('Send HBAR to this address from your own wallet. Hedera creates the account on the first transfer.');
