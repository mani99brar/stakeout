// A full rehearsal of the first run on a local copy of Arbitrum Sepolia, with keys made for this run only.
//
//   anvil --fork-url https://sepolia-rollup.arbitrum.io/rpc --port 4640 --hardfork cancun --gas-limit 200000000
//   npx tsx scripts/rehearse.ts [--rpc http://127.0.0.1:4640] [--out record.json]
//
// It mints through the official factory as it stands on the network, so it proves the same calls the real
// run makes.
import { writeFileSync } from 'node:fs';
import { parseEther } from 'viem';
import { fund, runAll, verify } from './lib/flow.js';
import { rehearsalContext } from './lib/rehearsal-context.js';

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const rpc = flag('--rpc') ?? 'http://127.0.0.1:4640';
const out = flag('--out');

const ctx = await rehearsalContext(rpc);
await fund(ctx, parseEther('0.05'), parseEther('0.1'));
await runAll(ctx);
await verify(ctx);
const gas = Object.values(ctx.record.steps).reduce((sum, s) => sum + s.gasUsed, 0);
console.log(`gas used by all steps: ${gas}`);
if (out) writeFileSync(out, `${JSON.stringify({ ...ctx.record, rpc }, null, 2)}\n`);
else console.log(JSON.stringify(ctx.record, null, 2));
