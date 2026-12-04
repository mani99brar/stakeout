// Owner command: creates the agent's three public-log topics (calls, books, governance) and writes
// their ids to data/log-topics.<network>.json. It is signed with the AGENT's key, because the agent
// alone may write calls and books. Run it once: it refuses when the record already exists.
//
//   STAKEOUT_NETWORK=mainnet STAKEOUT_CONFIRM_MAINNET=yes STAKEOUT_KEYRING_SERVICE=<service> \
//     STAKEOUT_AGENT_KEY=<keyring entry> npx tsx scripts/owner-topics.ts
//
// Cost: three topic creations, about $0.01 each, paid by the agent's account.
import { NETWORKS } from '../src/config.js';
import { signerFromKeyring } from '../src/hedera.js';
import { KEY_NAMES } from '../src/keys.js';
import { createTopics, topicsFile } from '../src/log/topics.js';
import { dataDir, networkConfirmed, refuseOptions } from './owner-lib.js';

if (process.argv.length > 2) {
  refuseOptions(process.argv.slice(2));
  throw new Error('usage: owner-topics.ts (no arguments)');
}
const { network, mainnet } = networkConfirmed();
const signer = await signerFromKeyring(network, KEY_NAMES.agent);
try {
  const record = await createTopics(signer, dataDir(), { allowMainnet: mainnet });
  const link = (id: string): string => `${NETWORKS[network].hashscan}/topic/${id}`;
  console.log(`created by ${record.createdBy} on ${network}; ids saved to ${topicsFile(network, dataDir())}`);
  console.log(`calls       ${record.calls}  agent only   ${link(record.calls)}`);
  console.log(`books       ${record.books}  agent only   ${link(record.books)}`);
  console.log(`governance  ${record.approvals}  open to all  ${link(record.approvals)}`);
  console.log('Keep that file: the agent reads its topic ids from it.');
} finally {
  signer.native.close();
  signer.evm.provider?.destroy();
}
