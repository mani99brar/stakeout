// Read-only lookups on Hedera's mirror node: ids, addresses, balances and explorer links.
// The mirror trails consensus by a few seconds, so the lookups that follow a fresh transaction retry.
import { NETWORKS, type Network } from '../config.js';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function getJson(network: Network, path: string): Promise<Record<string, unknown> | null> {
  const res = await fetch(`${NETWORKS[network].mirror}/api/v1/${path}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`mirror node answered ${res.status} for ${path}`);
  return (await res.json()) as Record<string, unknown>;
}

/** Tries a lookup until it returns something or the time runs out. Server errors count as "not yet". */
async function poll<T>(what: string, read: () => Promise<T | null>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await read();
      if (value !== null) return value;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() >= deadline) {
      throw new Error(`${what}: not on the mirror node after ${timeoutMs / 1000}s${lastError ? ` (${String(lastError)})` : ''}`);
    }
    await sleep(2000);
  }
}

export interface ResolvedAccount {
  accountId: string; // 0.0.N
  evmAddress: string; // what a contract sees as msg.sender for this account
  kind: 'account' | 'contract';
  keyType?: string; // accounts only, e.g. ECDSA_SECP256K1
}

/**
 * Resolves an account or contract, given as 0.0.N or as a 0x address, to both of its forms.
 * A role written into a contract must be the EVM address the account really sends from: for an
 * account with an ECDSA key that is its alias, not the "long-zero" form of its id.
 */
export async function resolveAccount(network: Network, idOrAddress: string, timeoutMs = 0): Promise<ResolvedAccount> {
  const wanted = idOrAddress.trim();
  if (!/^0\.0\.\d+$/.test(wanted) && !/^0x[0-9a-fA-F]{40}$/.test(wanted)) {
    throw new Error(`not a 0.0.N id or a 0x address: ${idOrAddress}`);
  }
  const read = async (): Promise<ResolvedAccount | null> => {
    // Contracts first: the accounts endpoint answers for contracts as well.
    const contract = await getJson(network, `contracts/${wanted}`);
    if (contract && typeof contract.contract_id === 'string' && typeof contract.evm_address === 'string') {
      return { accountId: contract.contract_id, evmAddress: contract.evm_address, kind: 'contract' };
    }
    const account = await getJson(network, `accounts/${wanted}`);
    if (account && typeof account.account === 'string' && typeof account.evm_address === 'string') {
      const key = account.key as { _type?: string } | null | undefined;
      return { accountId: account.account, evmAddress: account.evm_address, kind: 'account', keyType: key?._type };
    }
    return null;
  };
  if (timeoutMs > 0) return poll(`account ${wanted}`, read, timeoutMs);
  const found = await read();
  if (!found) throw new Error(`no account or contract ${wanted} on ${network}`);
  return found;
}

/** A contract's Hedera entity, read from the mirror node once the deployment has reached it. */
export async function contractEntity(
  network: Network,
  address: string,
  timeoutMs = 60_000,
): Promise<{ contractId: string; adminKey: unknown; createdAt: string | null }> {
  return poll(
    `contract ${address}`,
    async () => {
      const c = await getJson(network, `contracts/${address}`);
      if (!c || typeof c.contract_id !== 'string') return null;
      return {
        contractId: c.contract_id,
        adminKey: c.admin_key ?? null,
        createdAt: typeof c.created_timestamp === 'string' ? c.created_timestamp : null,
      };
    },
    timeoutMs,
  );
}

/** An account's HBAR balance in tinybars, as the mirror node has it. */
export async function balanceTinybar(network: Network, idOrAddress: string): Promise<bigint> {
  const account = await getJson(network, `accounts/${idOrAddress}`);
  const balance = (account?.balance as { balance?: number | string } | undefined)?.balance;
  if (balance === undefined) throw new Error(`no balance for ${idOrAddress} on ${network}`);
  return BigInt(balance);
}

/** What one EVM transaction did, read from the mirror node: its place in consensus and what it was charged. */
export async function txRecord(
  network: Network,
  hash: string,
  timeoutMs = 60_000,
): Promise<{ consensusAt: string; gasUsed: bigint; result: string; url: string }> {
  return poll(
    `transaction ${hash}`,
    async () => {
      const r = await getJson(network, `contracts/results/${hash}`);
      if (!r || typeof r.timestamp !== 'string') return null;
      return {
        consensusAt: r.timestamp,
        gasUsed: BigInt((r.gas_used as number | string | undefined) ?? 0),
        result: String(r.result ?? ''),
        url: `${NETWORKS[network].hashscan}/transaction/${r.timestamp}`,
      };
    },
    timeoutMs,
  );
}

/**
 * What one native (non-EVM) transaction did. `transactionId` is the SDK's form, 0.0.N@seconds.nanos.
 */
export async function nativeTxRecord(
  network: Network,
  transactionId: string,
  timeoutMs = 60_000,
): Promise<{ consensusAt: string; feeTinybar: bigint; result: string; url: string }> {
  const m = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/.exec(transactionId);
  if (!m) throw new Error(`not a transaction id: ${transactionId}`);
  const path = `transactions/${m[1]}-${m[2]}-${m[3]}`;
  return poll(
    `transaction ${transactionId}`,
    async () => {
      const body = await getJson(network, path);
      const tx = (body?.transactions as Record<string, unknown>[] | undefined)?.[0];
      if (!tx || typeof tx.consensus_timestamp !== 'string') return null;
      return {
        consensusAt: tx.consensus_timestamp,
        feeTinybar: BigInt((tx.charged_tx_fee as number | string | undefined) ?? 0),
        result: String(tx.result ?? ''),
        url: `${NETWORKS[network].hashscan}/transaction/${tx.consensus_timestamp}`,
      };
    },
    timeoutMs,
  );
}

export const contractUrl = (network: Network, contractId: string): string =>
  `${NETWORKS[network].hashscan}/contract/${contractId}`;
