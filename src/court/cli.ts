// Small helpers shared by the court scripts: arguments, amounts, and the "say it before sending" printout.
import { formatEther, parseEther } from 'ethers';

export interface Args {
  flags: Set<string>;
  values: Map<string, string[]>;
}

/** Parses `--name value` pairs and bare `--flag`s. Names in `flagNames` take no value. */
export function parseArgs(argv: string[], flagNames: string[]): Args {
  const flags = new Set<string>();
  const values = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const name = arg.slice(2);
    if (flagNames.includes(name)) {
      flags.add(name);
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new Error(`--${name} needs a value`);
    values.set(name, [...(values.get(name) ?? []), value]);
  }
  return { flags, values };
}

export function one(args: Args, name: string): string | undefined {
  const all = args.values.get(name);
  if (all && all.length > 1) throw new Error(`--${name} was given more than once`);
  return all?.[0];
}

export function many(args: Args, name: string): string[] {
  return args.values.get(name) ?? [];
}

/** "0.002" -> wei. Amounts on the command line are in ETH; everything inside is bigint wei. */
export function ethToWei(text: string, name: string): bigint {
  if (!/^\d+(\.\d{1,18})?$/.test(text)) throw new Error(`--${name} must be an amount in ETH such as 0.002, got ${text}`);
  return parseEther(text);
}

export const showEth = (wei: bigint): string => `${formatEther(wei)} ETH (${wei} wei)`;

/** One transaction the script is about to send, in plain words. */
export interface PlannedTx {
  what: string;
  to: string;
  call: string;
  valueWei: bigint;
  gas?: bigint;
  note?: string;
}

export function describePlan(from: string, txs: PlannedTx[], gasPriceWei: bigint): string {
  const lines: string[] = [`From ${from} on Arbitrum Sepolia (chain 421614), ${txs.length} transaction(s):`];
  let total = 0n;
  txs.forEach((tx, i) => {
    lines.push(`  ${i + 1}. ${tx.what}`);
    lines.push(`     to:    ${tx.to}`);
    lines.push(`     call:  ${tx.call}`);
    lines.push(`     value: ${showEth(tx.valueWei)}`);
    if (tx.gas !== undefined) {
      const cost = tx.gas * gasPriceWei;
      lines.push(`     gas:   about ${tx.gas} units, about ${formatEther(cost)} ETH at the current price`);
      total += cost;
    } else {
      lines.push('     gas:   not estimated');
    }
    if (tx.note) lines.push(`     note:  ${tx.note}`);
    total += tx.valueWei;
  });
  lines.push(`  Total leaving the account: about ${formatEther(total)} ETH`);
  return lines.join('\n');
}
