// Event signatures the watchers look for, hashed once from their text so there are no hand-typed hashes.
import { id } from 'ethers';

/** Events a Uniswap-V3-style pool emits when tokens move in or out. */
export const POOL_EVENTS = {
  swap: id('Swap(address,address,int256,int256,uint160,uint128,int24)'),
  mint: id('Mint(address,address,int24,int24,uint128,uint256,uint256)'),
  burn: id('Burn(address,int24,int24,uint128,uint256,uint256)'),
  collect: id('Collect(address,address,int24,int24,uint128,uint128)'),
  collectProtocol: id('CollectProtocol(address,address,uint128,uint128)'),
  flash: id('Flash(address,address,uint256,uint256,uint256,uint256)'),
} as const;

/** Events that mean someone changed who controls a contract, or its code. */
export const CONTROL_EVENTS: Record<string, { what: string; severity: 'routine' | 'unusual' | 'alarm' }> = {
  [id('Upgraded(address)')]: { what: 'its code was upgraded to a new implementation', severity: 'alarm' },
  [id('AdminChanged(address,address)')]: { what: 'its proxy admin changed', severity: 'unusual' },
  [id('OwnershipTransferred(address,address)')]: { what: 'its owner changed', severity: 'unusual' },
  [id('OwnerChanged(address,address)')]: { what: 'its owner changed', severity: 'unusual' },
  [id('Paused(address)')]: { what: 'it was paused', severity: 'alarm' },
  [id('Unpaused(address)')]: { what: 'it was unpaused', severity: 'unusual' },
  [id('AddedOwner(address)')]: { what: 'an owner was added to the multisig', severity: 'unusual' },
  [id('RemovedOwner(address)')]: { what: 'an owner was removed from the multisig', severity: 'unusual' },
  [id('ChangedThreshold(uint256)')]: { what: 'the number of owners the multisig needs was changed', severity: 'unusual' },
  [id('ExecutionSuccess(bytes32,uint256)')]: { what: 'the multisig executed a transaction', severity: 'routine' },
};

/** Reads the n-th 32-byte word of a log's data as an unsigned number. */
export function dataWord(data: string, n: number): bigint {
  const hex = data.slice(2 + n * 64, 2 + (n + 1) * 64);
  return hex.length === 64 ? BigInt(`0x${hex}`) : 0n;
}

/** The same word read as a signed 256-bit number. */
export function dataInt(data: string, n: number): bigint {
  const v = dataWord(data, n);
  return v >= 1n << 255n ? v - (1n << 256n) : v;
}
