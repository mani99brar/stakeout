// What an account holds right now: its HBAR and the tokens asked for. The planner takes this as an argument.
import { erc20Abi } from './abis.js';
import { longZero } from '../config.js';
import type { TokenAmount } from '../types.js';
import { HBAR } from './pool.js';
import type { ChainReader } from './ports.js';

/**
 * Reads the account's HBAR (as 'HBAR', in tinybars) and its balance of each token id given. A token the
 * account does not hold is listed with zero. Token balances come from the token itself, as exact integers.
 */
export async function readWallet(chain: ChainReader, accountId: string, tokenIds: readonly string[]): Promise<TokenAmount[]> {
  const account = await chain.get<{ evm_address?: string; balance?: { balance?: number | string } }>(
    `/api/v1/accounts/${accountId}?transactions=false`,
  );
  const raw = account.balance?.balance;
  if (!account.evm_address || raw === undefined || raw === null) throw new Error(`mirror node gave no balance for account ${accountId}`);
  const hbar = BigInt(raw);
  const owner = account.evm_address;
  const wanted = [...new Set(tokenIds)].filter((id) => id !== HBAR);
  const balances = await Promise.all(
    wanted.map(async (tokenId) => {
      const result = await chain.call({ to: longZero(tokenId), data: erc20Abi.encodeFunctionData('balanceOf', [owner]) });
      return BigInt(erc20Abi.decodeFunctionResult('balanceOf', result)[0]);
    }),
  );
  return [{ token: HBAR, amount: hbar }, ...wanted.map((token, i) => ({ token, amount: balances[i]! }))];
}
