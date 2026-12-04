// The market contract over Hedera's JSON-RPC relay.
//
// Three habits keep transactions from failing on Hedera before they are even sent:
//  - Legacy (type 0) transactions at the relay's own gas price. The relay refuses a transaction unless
//    the balance covers value + price x gas limit, so a padded fee offer can sink a small account.
//  - An explicit gas limit on every call. Estimating runs against mirror-node state that trails
//    consensus by a few seconds and can report a revert for a call that would succeed. Unused gas
//    is not charged.
//  - One transaction per key at a time: the next is sent only after the node's view of the nonce
//    has moved past the last one.
import { Contract, type Provider, type TransactionReceipt, type TransactionRequest, type Wallet } from 'ethers';
import { netFromEnv, NETWORKS } from '../config.js';
import { TxFailed } from '../venues/ports.js';
import { relayPrecheckRefusal } from '../venues/precheck.js';
import { answerFromCode, MARKET_ABI, phaseFromCode } from './abi.js';
import type { MarketPort, OnChainQuestion } from './client.js';

/** Gas limits per call: about twice what each uses at most in the contract's tests. */
export const GAS_LIMIT = {
  open: 300_000n,
  bet: 200_000n,
  proposeAnswer: 150_000n,
  challenge: 150_000n,
  rule: 150_000n,
  finalize: 150_000n,
  bypass: 150_000n,
  expire: 150_000n,
  claim: 250_000n,
  transfer: 30_000n, // a plain HBAR transfer to an existing account
} as const;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Retries a read a few times: the public relay sometimes answers with a bare 5xx page. */
export async function retryRead<T>(read: () => Promise<T>, attempts = 4): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await read();
    } catch (err) {
      lastError = err;
      await sleep(1000 * (i + 1));
    }
  }
  throw lastError;
}

function providerOf(wallet: Wallet): Provider {
  if (!wallet.provider) throw new Error('the wallet has no provider');
  return wallet.provider;
}

/** The relay's gas price in weibars per gas. */
export async function relayGasPrice(provider: Provider): Promise<bigint> {
  const fee = await retryRead(() => provider.getFeeData());
  if (fee.gasPrice === null) throw new Error('the relay returned no gas price');
  return fee.gasPrice;
}

/**
 * Refuses a chain that is not the network selected with STAKEOUT_NETWORK (testnet unless mainnet is
 * named). A wallet connected to mainnet can therefore sign only when mainnet was chosen on purpose.
 */
export function requireSelectedNetwork(chainId: bigint): void {
  const selected = NETWORKS[netFromEnv()];
  if (chainId !== BigInt(selected.chainId)) {
    throw new Error(
      `refusing to sign: the wallet is connected to chain ${chainId}, but the selected network is ${selected.network} (chain ${selected.chainId})`,
    );
  }
}

/**
 * Signs and sends one transaction, waits for its receipt, then waits until the node has caught up
 * with it. Throws if the transaction reverted. Signs only for the selected network, and writes that
 * network's chain id into the transaction, so the signature is good on no other chain.
 *
 * Once a transaction has been sent, every error names its hash: look it up before sending again.
 */
export async function sendAndWait(
  wallet: Wallet,
  request: TransactionRequest & { gasLimit: bigint },
): Promise<TransactionReceipt> {
  const provider = providerOf(wallet);
  const { chainId } = await provider.getNetwork();
  requireSelectedNetwork(chainId);
  const gasPrice = await relayGasPrice(provider);
  const nonce = await retryRead(() => provider.getTransactionCount(wallet.address, 'latest'));
  let tx: Awaited<ReturnType<Wallet['sendTransaction']>>;
  try {
    tx = await wallet.sendTransaction({ ...request, type: 0, gasPrice, nonce, chainId });
  } catch (err) {
    // The relay or the node refused it before it ran: said as such, so a caller knows nothing moved.
    // Any other failure here (a timeout, a lost connection) leaves its fate unknown and goes up as it came.
    const refused = relayPrecheckRefusal(err);
    if (refused) throw new TxFailed(refused, 'refused by the relay before it ran', null, true);
    throw err;
  }
  let receipt: TransactionReceipt | null;
  try {
    receipt = await tx.wait(1, 180_000);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new Error(`transaction ${tx.hash} was sent, and waiting for it failed: ${why}`, { cause: err });
  }
  if (!receipt) throw new Error(`no receipt for transaction ${tx.hash}`);
  if (receipt.status !== 1) throw new Error(`transaction ${tx.hash} reverted`);
  // The node reads nonces from the mirror, which trails consensus. Wait for it before the next send.
  // The receipt is already in hand, so nothing here may turn a confirmed transaction into an error:
  // a caller told "failed" would send it again. If the node is still behind when the time runs out,
  // the next send carries a used nonce and the relay refuses it, which is the safe way to fail.
  const deadline = Date.now() + 60_000;
  try {
    while ((await retryRead(() => provider.getTransactionCount(wallet.address, 'latest'))) <= nonce) {
      if (Date.now() > deadline) break;
      await sleep(1500);
    }
  } catch {
    // The transaction is confirmed; a failed nonce read changes nothing about that.
  }
  return receipt;
}

/** The market contract with `wallet` as the signer. */
export function marketContract(wallet: Wallet, address: string): Contract {
  providerOf(wallet);
  return new Contract(address, MARKET_ABI, wallet);
}

/**
 * The market contract for reading only. Its calls name no sender: Hedera's relay refuses to
 * simulate a call from an address that has no account, even a view call.
 */
export function marketReader(provider: Provider, address: string): Contract {
  return new Contract(address, MARKET_ABI, provider);
}

/** Sends one call to the market contract and returns its receipt. Amounts in `args` are tinybars; `valueWei` is weibars. */
export async function sendMarketCall(
  wallet: Wallet,
  address: string,
  fn: Exclude<keyof typeof GAS_LIMIT, 'transfer'>,
  args: readonly unknown[],
  valueWei = 0n,
): Promise<TransactionReceipt> {
  const data = marketContract(wallet, address).interface.encodeFunctionData(fn, args);
  return sendAndWait(wallet, { to: address, data, value: valueWei, gasLimit: GAS_LIMIT[fn] });
}

/** Finds one of the market's events in a receipt and returns its arguments. */
export function eventArgs(wallet: Wallet, address: string, receipt: TransactionReceipt, name: string): Record<string, unknown> {
  const iface = marketContract(wallet, address).interface;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== address.toLowerCase()) continue;
    const parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
    if (parsed?.name === name) return parsed.args.toObject();
  }
  throw new Error(`transaction ${receipt.hash} has no ${name} event from ${address}`);
}

/** The real port: the contract as seen by `wallet`, through the relay the wallet is connected to. */
export function ethersMarketPort(wallet: Wallet, address: string): MarketPort {
  const provider = providerOf(wallet);
  const reader = marketReader(provider, address);
  const read = <T>(fn: string, ...args: unknown[]): Promise<T> =>
    retryRead(() => reader.getFunction(fn).staticCall(...args) as Promise<T>);
  const chainHead = async (): Promise<{ block: bigint; time: bigint }> => {
    const block = await retryRead(() => provider.getBlock('latest'));
    if (!block) throw new Error('the relay returned no latest block');
    return { block: BigInt(block.number), time: BigInt(block.timestamp) };
  };

  return {
    address,
    sender: wallet.address,

    async roles() {
      return {
        agent: await read<string>('agent'),
        arbitrator: await read<string>('arbitrator'),
        owner: await read<string>('owner'),
      };
    },

    chainHead,

    async chainTime() {
      return (await chainHead()).time;
    },

    async question(questionId, atBlock): Promise<OnChainQuestion> {
      // With a block given, the relay answers from the state at the end of that block.
      const at = atBlock === undefined ? [] : [{ blockTag: atBlock }];
      const q = await read<{
        closesAt: bigint;
        challengePeriod: bigint;
        challengeEndsAt: bigint;
        challengedAt: bigint;
        phase: bigint;
        answer: bigint;
        refunded: boolean;
        maxBet: bigint;
        reward: bigint;
        yesPot: bigint;
        noPot: bigint;
        paidOut: bigint;
      }>('questions', questionId, ...at);
      // Read second: the smallest bet is written once, in the transaction that opens the question,
      // so a question seen as open already has it.
      const minBet = await read<bigint>('minBetOf', questionId, ...at);
      return {
        closesAt: q.closesAt,
        challengePeriod: q.challengePeriod,
        challengeEndsAt: q.challengeEndsAt,
        challengedAt: q.challengedAt,
        phase: phaseFromCode(q.phase),
        answer: answerFromCode(q.answer),
        refunded: q.refunded,
        minBet,
        maxBet: q.maxBet,
        reward: q.reward,
        yesPot: q.yesPot,
        noPot: q.noPot,
        paidOut: q.paidOut,
      };
    },

    claimable(questionId, account) {
      return read<bigint>('claimable', questionId, account);
    },

    async open({ questionId, closesAt, challengePeriod, minBet, maxBet, valueWei }) {
      const receipt = await sendMarketCall(wallet, address, 'open', [questionId, closesAt, challengePeriod, minBet, maxBet], valueWei);
      return { hash: receipt.hash };
    },

    async proposeAnswer(questionId, answer) {
      const receipt = await sendMarketCall(wallet, address, 'proposeAnswer', [questionId, answer]);
      const args = eventArgs(wallet, address, receipt, 'AnswerProposed');
      return { hash: receipt.hash, challengeEndsAt: BigInt(args.challengeEndsAt as bigint) };
    },

    async finalize(questionId) {
      const receipt = await sendMarketCall(wallet, address, 'finalize', [questionId]);
      return { hash: receipt.hash };
    },

    async claim(questionId) {
      const receipt = await sendMarketCall(wallet, address, 'claim', [questionId]);
      const args = eventArgs(wallet, address, receipt, 'Claimed');
      return { hash: receipt.hash, amount: BigInt(args.amount as bigint) };
    },
  };
}
