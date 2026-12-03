// Prints the state of the Aave V3 USDC reserve on Base mainnet. A read only: it holds no key and sends nothing.
// Usage: tsx scripts/base-read.ts            (tries STAKEOUT_BASE_RPC, then the free public endpoints in turn)
import { AaveBaseUsdcAdapter } from '../src/chains/base/aave-usdc.js';
import { BASE } from '../src/chains/base/addresses.js';
import { baseProvider } from '../src/chains/base/provider.js';

const endpoints = [process.env.STAKEOUT_BASE_RPC, ...BASE.rpc].filter((u): u is string => !!u);
const printable = (_key: string, value: unknown): unknown => (typeof value === 'bigint' ? value.toString() : value);

/**
 * One line about a failed endpoint that is safe to print. A paid endpoint carries its access key in the URL,
 * and a library error may quote the URL it called, so only the error's code and short text are used and
 * anything that still looks like a URL is replaced by the host.
 */
function failure(err: unknown, host: string): string {
  const e = err as { code?: unknown; shortMessage?: unknown } | null;
  const text = typeof e?.shortMessage === 'string' ? e.shortMessage : err instanceof Error ? (err.message.split('\n')[0] ?? '') : String(err);
  const code = typeof e?.code === 'string' ? `${e.code}: ` : '';
  return `${code}${text}`.replace(/\b(?:https?|wss?):\/\/[^\s"'),]+/gi, host);
}

let done = false;
for (const url of endpoints) {
  const provider = baseProvider(url);
  const host = new URL(url).host;
  try {
    const adapter = new AaveBaseUsdcAdapter({ provider }); // no signer and not enabled: it can only read
    await adapter.verifyDeployment();
    const venue = await adapter.readVenue();
    console.log(`endpoint: ${host} (every hard-coded address checked against the chain)`);
    console.log(JSON.stringify({ ref: adapter.ref, state: venue }, printable, 2));
    done = true;
  } catch (err) {
    console.error(`${host}: ${failure(err, host)}`);
  } finally {
    provider.destroy();
  }
  if (done) break;
}
if (!done) {
  console.error('no endpoint answered');
  process.exitCode = 1;
}
