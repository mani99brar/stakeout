// Writes the first version of the agent's judgement to brains/ and makes it active. The first version is
// made from src/brain/prompt.md, src/profile/thresholds.default.json and the default model (src/heir/genesis.ts).
// It refuses to run on a store that already holds a version: from then on, versions change only through the heir.
// Usage: tsx scripts/heir-init.ts [store-folder]
import { resolve } from 'node:path';
import { GENESIS } from '../src/heir/genesis.js';
import { BrainStore } from '../src/heir/store.js';

const root = resolve(process.argv[2] ?? 'brains');
const store = new BrainStore(root);
const first = store.putFirst(GENESIS, {
  createdAt: new Date().toISOString(),
  writtenBy: 'the owner',
  note: 'The first version, written before the agent went live.',
});
store.activate(first.hash);
console.log(`first version ${first.hash}`);
console.log(`  model       ${first.config.model}`);
console.log(`  promptHash  ${first.config.promptHash}`);
console.log(`  thresholds  ${first.config.thresholdsHash}`);
console.log(`active pointer written in ${root}`);
