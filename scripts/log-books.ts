// Builds a books snapshot from the JSON lines under data/ and publishes its hash and totals to the
// books topic. With --dry-run it only prints them, and needs no key.
//
//   STAKEOUT_NETWORK=testnet STAKEOUT_AGENT_KEY=<keyring entry> STAKEOUT_TEAM_WALLETS=0.0.A,0xB \
//     npx tsx scripts/log-books.ts --capital capital.json [--since <ISO time>] [--file data/books.jsonl] [--dry-run]
//
// capital.json holds the five capital figures: startUsd, nowUsd, holdUsd, ghostUsd, twinUsd.
// STAKEOUT_TEAM_WALLETS lists the team's account ids and EVM addresses ("none" for no list). Where a
// payer is recorded under its other name, the mirror node is asked which account it is.
import { readFileSync } from 'node:fs';
import { NETWORKS, netFromEnv } from '../src/config.js';
import type { BooksSnapshot } from '../src/types.js';
import { Books, DEFAULT_BOOKS_FILE, booksMessage, publishBooks, totalsByLine } from '../src/log/books.js';
import { openWriter } from '../src/log/cli.js';
import { Mirror } from '../src/log/mirror.js';
import { LogMessageSchema } from '../src/log/schema.js';
import { mirrorAccountLookup, teamWalletsFromEnv } from '../src/log/team-wallets.js';

const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const capitalFile = flag('capital');
if (!capitalFile) throw new Error('usage: log-books.ts --capital capital.json [--since <ISO time>] [--file data/books.jsonl] [--dry-run]');

const team = teamWalletsFromEnv({ lookup: mirrorAccountLookup(new Mirror(NETWORKS[netFromEnv()].mirror)) });

const books = new Books({ file: flag('file') ?? DEFAULT_BOOKS_FILE, team });
const at = new Date().toISOString();
const snapshot = await books.snapshot({
  at,
  periodStart: flag('since') ?? new Date(Date.now() - 3_600_000).toISOString(),
  capital: JSON.parse(readFileSync(capitalFile, 'utf8')) as BooksSnapshot['capital'],
});
const message = LogMessageSchema.parse(booksMessage(snapshot)); // also checks the capital figures
console.log(`${snapshot.entries.length} lines from ${snapshot.periodStart} to ${snapshot.at}`);
for (const [label, sum] of Object.entries(totalsByLine(snapshot.entries))) {
  console.log(`  ${label.padEnd(36)} ${String(sum.lines).padStart(4)} lines  $${sum.usd}`);
}
console.log(`revenue $${snapshot.totals.revenueUsd}  cost $${snapshot.totals.costUsd}  operating profit $${snapshot.totals.operatingProfitUsd}`);
console.log(`hash ${message.type === 'books' ? message.hash : ''}`);

if (args.includes('--dry-run')) console.log('dry run: nothing published');
else {
  const { log, signer } = await openWriter('agent');
  try {
    const { ref } = await publishBooks(log, snapshot);
    console.log(`published as message #${ref.sequenceNumber} at ${ref.consensusAt}`);
    console.log(ref.url);
  } finally {
    signer.native.close();
  }
}
