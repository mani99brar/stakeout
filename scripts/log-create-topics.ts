// Creates the three public-log topics on testnet and records their ids in the agent's data folder
// (STAKEOUT_DATA_DIR, else data/). Run once per data folder: it refuses when the record already exists,
// because a second set of topics would split the log in two.
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_AGENT_KEY=<keyring entry> npx tsx scripts/log-create-topics.ts
import { signerFromKeyring } from '../src/hedera.js';
import { KEY_NAMES } from '../src/keys.js';
import { logDataDir, testnetOnly, topicUrl, txUrl } from '../src/log/cli.js';
import { createTopics, topicsFile } from '../src/log/topics.js';

const network = testnetOnly();
const signer = await signerFromKeyring(network, KEY_NAMES.agent);
try {
  const record = await createTopics(signer, logDataDir());
  console.log(`created by ${record.createdBy} on ${network}; ids saved to ${topicsFile(network, logDataDir())}`);
  console.log(`calls       ${record.calls}  agent only   ${topicUrl(network, record.calls)}  tx ${txUrl(network, record.transactions.calls)}`);
  console.log(`books       ${record.books}  agent only   ${topicUrl(network, record.books)}  tx ${txUrl(network, record.transactions.books)}`);
  console.log(`governance  ${record.approvals}  open to all  ${topicUrl(network, record.approvals)}  tx ${txUrl(network, record.transactions.approvals)}`);
} finally {
  signer.native.close();
}
