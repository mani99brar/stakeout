// The whole demo as steps: mint a governed account through the official factory, give it the leash book as
// its only target, give the agent its narrow role, then run the actions that show the rules holding.
//
// Every step writes what it did to a record (addresses, transaction hashes, block times). A step that is
// already in the record is skipped, so a run that stopped halfway can be started again.
//
// Who may do what, once the two configuration batches are in:
//   agent        signs a `cut` (the broadcaster submits it and it runs at once)
//                requests a `raise` or a `handover` (they wait on hold)
//   owner        cancels a held request, approves it after the hold, or signs an early approval
//   broadcaster  submits what the owner or the agent signed; it can start nothing by itself
//   nobody       can run a `raise` or a `handover` at once: their schemas do not carry that action
import official from '@bloxchain/contracts/official-deployed-addresses.json' with { type: 'json' };
import {
  BasicFactory,
  ENGINE_BLOX_EVENTS_ABI,
  EngineBlox,
  GUARD_CONTROLLER_FUNCTION_SELECTORS,
  GUARD_CONTROLLER_OPERATION_TYPES,
  GuardConfigActionType,
  GuardController,
  MetaTransactionSigner,
  RUNTIME_RBAC_FUNCTION_SELECTORS,
  RUNTIME_RBAC_OPERATION_TYPES,
  RoleConfigActionType,
  RuntimeRBAC,
  TxAction,
  assertNetworkIsOfficial,
  assertOwnedAccount,
  basicFactorySendGasLimit,
  encodeAddFunctionToRole,
  encodeAddTargetToWhitelist,
  encodeAddWallet,
  encodeCreateRole,
  encodeRegisterFunction,
  explainError,
  getOfficialAddress,
  getOfficialBasicMint,
  guardConfigBatchExecutionParams,
  readInnerOutcomes,
  resolveOfficialNetwork,
  roleConfigBatchExecutionParams,
  txIdFromReceipt,
  type GuardConfigAction,
  type MetaTransaction,
  type OfficialAddressesFile,
  type RoleConfigAction,
} from '@bloxchain/sdk';
import { basicAccountAbi } from '@bloxchain/sdk/abi';
import { decodeErrorResult, hexToString, keccak256, parseEventLogs, toBytes, type Address, type Chain, type Hex, type PublicClient, type TransactionReceipt, type WalletClient } from 'viem';
import { BOOK_ABI, bookBytecode, cutParams, handoverParams, leashStruct, raiseParams } from './book.js';
import {
  AGENT_ROLE,
  AGENT_ROLE_NAME,
  HOLD_SECONDS,
  JUDGEMENT_FIRST,
  JUDGEMENT_HEIR,
  OPERATIONS,
  SELECTORS,
  SIGNATURES,
  TIER_1,
  TIER_1_HALVED,
  TIER_2,
  operationType,
  type LeashValues,
} from './values.js';

export interface Party {
  address: Address;
  wallet: WalletClient;
}

export interface StepRecord {
  tx: Hex;
  block: number;
  at: string; // the block's time
  status: 'success' | 'reverted';
  gasUsed: number;
  txId?: string; // the account's own number for the request
  inner?: string; // what the account recorded for the call it made: COMPLETED, FAILED, CANCELLED, PENDING
  error?: string; // the named error of a rejected call
  note: string;
}

export interface RunRecord {
  network: string;
  chainId: number;
  explorer: string;
  holdSeconds: number;
  owner: Address;
  agent: Address;
  broadcaster: Address;
  recovery: Address;
  agentRole: Hex;
  factory?: Address;
  account?: Address;
  accountBlock?: number;
  book?: Address;
  steps: Record<string, StepRecord>;
  /** A step whose transaction was sent and whose result is not in `steps` yet: its name and the hash. */
  sent?: Record<string, Hex>;
}

export interface Ctx {
  chain: Chain;
  publicClient: PublicClient;
  owner: Party;
  agent: Party;
  broadcaster: Party;
  recovery: Address;
  record: RunRecord;
  save: () => void;
  say: (line: string) => void;
  /** The step that is running, set by `step`. */
  current?: string;
}

// Gas is always given, never estimated. The account catches a failed inner call and records it as FAILED,
// so an estimate finds the smallest gas at which the outer call survives, which can starve the inner one.
export const INNER_GAS = 400_000n; // the cap the account puts on a call to the leash book
export const BOOK_CALL_GAS = 2_500_000n; // a transaction that makes one such call
export const CONFIG_GAS = 12_000_000n; // a configuration batch
const SIGNATURE_VALID_FOR = 3_600n; // seconds

const sel = GUARD_CONTROLLER_FUNCTION_SELECTORS;
const bitmap = (actions: TxAction[]): number => Number(EngineBlox.createBitmapFromActions(actions));

export function network(ctx: Ctx) {
  const resolved = resolveOfficialNetwork(official as unknown as OfficialAddressesFile, ctx.record.chainId);
  assertNetworkIsOfficial(resolved);
  return resolved;
}

export function account(ctx: Ctx): Address {
  if (!ctx.record.account) throw new Error('no account in the record yet: run the mint step first');
  return ctx.record.account;
}

export function book(ctx: Ctx): Address {
  if (!ctx.record.book) throw new Error('no leash book in the record yet');
  return ctx.record.book;
}

export const guardAs = (ctx: Ctx, who: Party) => new GuardController(ctx.publicClient, who.wallet, account(ctx), ctx.chain);

export async function settle(ctx: Ctx, hash: Hex): Promise<{ receipt: TransactionReceipt; base: Omit<StepRecord, 'note'> }> {
  // The hash goes into the record before the wait. If the wait fails (a lost connection, a rate limit),
  // the next run finds it and stops, and nobody sends the same step twice.
  if (ctx.current !== undefined) {
    ctx.record.sent = { ...ctx.record.sent, [ctx.current]: hash };
    ctx.save();
  }
  const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 });
  const block = await ctx.publicClient.getBlock({ blockNumber: receipt.blockNumber });
  return {
    receipt,
    base: {
      tx: hash,
      block: Number(receipt.blockNumber),
      at: new Date(Number(block.timestamp) * 1000).toISOString(),
      status: receipt.status,
      gasUsed: Number(receipt.gasUsed),
    },
  };
}

/**
 * Runs one step unless the record already holds it. A step sends one transaction. If an earlier run sent
 * it and stopped before its result was recorded, this stops and names the hash: a person looks the
 * transaction up, then either removes the entry under `sent` (it never landed) or settles it by hand.
 * Sending it again could mint a second account or open a second request.
 */
export async function step(ctx: Ctx, name: string, run: () => Promise<StepRecord>): Promise<StepRecord> {
  const done = ctx.record.steps[name];
  if (done) {
    ctx.say(`${name}: already done (${done.tx})`);
    return done;
  }
  const lost = ctx.record.sent?.[name];
  if (lost) throw new Error(`step ${name} was sent as ${lost} and its result was never recorded: look that transaction up before running this again`);
  ctx.current = name;
  let result: StepRecord;
  try {
    result = await run();
  } finally {
    delete ctx.current;
  }
  ctx.record.steps[name] = result;
  if (ctx.record.sent) {
    delete ctx.record.sent[name];
    if (Object.keys(ctx.record.sent).length === 0) delete ctx.record.sent;
  }
  ctx.save();
  ctx.say(`${name}: ${result.status}${result.inner ? `, the account recorded ${result.inner}` : ''}${result.error ? `, rejected with ${result.error}` : ''} (${result.tx})`);
  return result;
}

/** What the account recorded for the request in this receipt. Throws unless it is the expected word. */
export function innerStatus(ctx: Ctx, receipt: TransactionReceipt, expected: string): { txId: string; inner: string } {
  const outcomes = readInnerOutcomes(receipt, { address: account(ctx) });
  const last = outcomes[outcomes.length - 1];
  const txId = last?.txId ?? txIdFromReceipt(receipt, { address: account(ctx) });
  const inner = last?.statusName ?? 'PENDING';
  if (txId === undefined) throw new Error(`no request number in the receipt of ${receipt.transactionHash}`);
  if (inner !== expected) throw new Error(`the account recorded ${inner}, expected ${expected} (${receipt.transactionHash})`);
  return { txId: txId.toString(), inner };
}

/** A signed request-and-approve for a new call: `signer` signs, somebody else submits. */
export async function signNew(
  ctx: Ctx,
  signer: Party,
  handlerSelector: Hex,
  target: Address,
  innerGas: bigint,
  operation: Hex,
  executionSelector: Hex,
  executionParams: Hex,
): Promise<MetaTransaction> {
  const guard = guardAs(ctx, signer);
  const params = await guard.createMetaTxParams(
    account(ctx),
    handlerSelector,
    TxAction.SIGN_META_REQUEST_AND_APPROVE,
    SIGNATURE_VALID_FOR,
    0n,
    signer.address,
  );
  const unsigned = await guard.generateUnsignedMetaTransactionForNew(
    signer.address,
    target,
    0n,
    innerGas,
    operation,
    executionSelector,
    executionParams,
    params,
  );
  return new MetaTransactionSigner(ctx.publicClient, signer.wallet, account(ctx), ctx.chain).signMetaTransactionWithWallet(unsigned);
}

// ---------- setting up ----------

/** The owner tops up the two wallets that send transactions, when one holds less than `floor`. */
export async function fund(ctx: Ctx, floor: bigint, amount: bigint): Promise<void> {
  const wallets = [
    ['fundAgent', ctx.agent, 'the agent'],
    ['fundBroadcaster', ctx.broadcaster, 'the broadcaster'],
  ] as const;
  for (const [name, who, label] of wallets) {
    if ((await ctx.publicClient.getBalance({ address: who.address })) >= floor) continue;
    await step(ctx, name, async () => {
      const hash = await ctx.owner.wallet.sendTransaction({
        to: who.address,
        value: amount,
        account: ctx.owner.wallet.account!,
        chain: ctx.chain,
      });
      const { receipt, base } = await settle(ctx, hash);
      if (receipt.status !== 'success') throw new Error(`the transfer to ${label} reverted (${hash})`);
      return { ...base, note: `The owner sent test ETH to ${label} for its transaction fees.` };
    });
  }
}

/** Mints a BasicAccount through the official BasicFactory, at the addresses the package declares. */
export async function mint(ctx: Ctx): Promise<void> {
  await step(ctx, 'mint', async () => {
    const net = network(ctx);
    const { factory: factoryAddress } = getOfficialBasicMint(net);
    const factory = new BasicFactory(ctx.publicClient, ctx.owner.wallet, factoryAddress, ctx.chain, basicFactorySendGasLimit(net));
    const sent = await factory.cloneBlox(
      {
        initialOwner: ctx.owner.address,
        broadcaster: ctx.broadcaster.address,
        recovery: ctx.recovery,
        timeLockPeriodSec: HOLD_SECONDS,
      },
      { from: ctx.owner.address },
    );
    const { receipt, base } = await settle(ctx, sent.hash);
    if (receipt.status !== 'success') throw new Error(`the mint reverted (${sent.hash})`);
    const minted = factory.cloneAddressFromReceipt(receipt);
    if (!minted) throw new Error('no BloxCloned event in the mint receipt');
    await assertOwnedAccount(ctx.publicClient, minted, ctx.owner.address);
    if (!(await factory.isClone(minted))) throw new Error('the new address is not a clone of the official factory');
    ctx.record.factory = factoryAddress;
    ctx.record.account = minted;
    ctx.record.accountBlock = Number(receipt.blockNumber);
    return { ...base, note: `Governed account ${minted} minted by the official factory, hold ${HOLD_SECONDS} seconds.` };
  });
}

/** Deploys the leash book with the starting leash and the first judgement version; only the account may write it. */
export async function deployBook(ctx: Ctx): Promise<void> {
  await step(ctx, 'book', async () => {
    const hash = await ctx.owner.wallet.deployContract({
      abi: BOOK_ABI,
      bytecode: bookBytecode(),
      args: [account(ctx), leashStruct(TIER_1), JUDGEMENT_FIRST],
      account: ctx.owner.wallet.account!,
      chain: ctx.chain,
    });
    const { receipt, base } = await settle(ctx, hash);
    if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`the leash book did not deploy (${hash})`);
    ctx.record.book = receipt.contractAddress;
    return { ...base, note: `Leash book ${receipt.contractAddress} deployed with the tier 1 leash.` };
  });
}

/** The allowlist: registers the book's three functions on the account and lists the book as their only target. */
export async function configureGuard(ctx: Ctx): Promise<void> {
  await step(ctx, 'guard', async () => {
    const definitions = getOfficialAddress(network(ctx), 'GuardControllerDefinitions');
    const held = [
      TxAction.EXECUTE_TIME_DELAY_REQUEST,
      TxAction.EXECUTE_TIME_DELAY_APPROVE,
      TxAction.EXECUTE_TIME_DELAY_CANCEL,
      TxAction.SIGN_META_APPROVE,
      TxAction.EXECUTE_META_APPROVE,
    ];
    const atOnce = [TxAction.SIGN_META_REQUEST_AND_APPROVE, TxAction.EXECUTE_META_REQUEST_AND_APPROVE];
    const register = (signature: string, operation: string, actions: TxAction[]): GuardConfigAction => ({
      actionType: GuardConfigActionType.REGISTER_FUNCTION,
      data: encodeRegisterFunction(ctx.publicClient, definitions, signature, operation, actions),
    });
    const allow = (selector: Hex): GuardConfigAction => ({
      actionType: GuardConfigActionType.ADD_TARGET_TO_WHITELIST,
      data: encodeAddTargetToWhitelist(ctx.publicClient, definitions, selector, book(ctx)),
    });
    const actions: GuardConfigAction[] = [
      register(SIGNATURES.cut, OPERATIONS.cut, atOnce),
      register(SIGNATURES.raise, OPERATIONS.raise, held),
      register(SIGNATURES.handover, OPERATIONS.handover, held),
      allow(SELECTORS.cut),
      allow(SELECTORS.raise),
      allow(SELECTORS.handover),
    ];
    const signed = await signNew(
      ctx,
      ctx.owner,
      sel.GUARD_CONFIG_BATCH_META_SELECTOR,
      account(ctx),
      0n,
      GUARD_CONTROLLER_OPERATION_TYPES.CONTROLLER_CONFIG_BATCH,
      sel.GUARD_CONFIG_BATCH_EXECUTE_SELECTOR,
      guardConfigBatchExecutionParams(ctx.publicClient, definitions, actions),
    );
    const sent = await guardAs(ctx, ctx.broadcaster).guardConfigBatchRequestAndApprove(signed, {
      from: ctx.broadcaster.address,
      gas: CONFIG_GAS,
    });
    const { receipt, base } = await settle(ctx, sent.hash);
    if (receipt.status !== 'success') throw new Error(`the allowlist batch reverted (${sent.hash})`);
    return { ...base, ...innerStatus(ctx, receipt, 'COMPLETED'), note: 'Allowlist set: cut, raise and handover, on the leash book only.' };
  });
}

/** One grant: `role` may take `actions` on `functionSelector`. */
export function roleGrant(ctx: Ctx, role: Hex, functionSelector: Hex, actions: TxAction[]): RoleConfigAction {
  return {
    actionType: RoleConfigActionType.ADD_FUNCTION_TO_ROLE,
    // A selector names itself as its handler: required for the book's functions, and what the
    // account's own entry points use too.
    data: encodeAddFunctionToRole(ctx.publicClient, getOfficialAddress(network(ctx), 'RuntimeRBACDefinitions'), role, {
      functionSelector,
      grantedActionsBitmap: bitmap(actions),
      handlerForSelectors: [functionSelector],
    }),
  };
}

/** A new role with one wallet in it. The role's id is the hash of its name. */
export function roleWithWallet(ctx: Ctx, roleName: string, wallet: Address): RoleConfigAction[] {
  const definitions = getOfficialAddress(network(ctx), 'RuntimeRBACDefinitions');
  return [
    { actionType: RoleConfigActionType.CREATE_ROLE, data: encodeCreateRole(ctx.publicClient, definitions, roleName, 1n) },
    { actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(ctx.publicClient, definitions, keccak256(toBytes(roleName)), wallet) },
  ];
}

/** Sends one batch of role changes: the owner signs it, the broadcaster submits it, it takes effect at once. */
export async function sendRoleBatch(ctx: Ctx, name: string, actions: RoleConfigAction[], note: string): Promise<StepRecord> {
  return step(ctx, name, async () => {
    const definitions = getOfficialAddress(network(ctx), 'RuntimeRBACDefinitions');
    const signed = await signNew(
      ctx,
      ctx.owner,
      RUNTIME_RBAC_FUNCTION_SELECTORS.ROLE_CONFIG_BATCH_META_SELECTOR,
      account(ctx),
      0n,
      RUNTIME_RBAC_OPERATION_TYPES.ROLE_CONFIG_BATCH,
      RUNTIME_RBAC_FUNCTION_SELECTORS.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR,
      roleConfigBatchExecutionParams(ctx.publicClient, definitions, actions),
    );
    const rbac = new RuntimeRBAC(ctx.publicClient, ctx.broadcaster.wallet, account(ctx), ctx.chain);
    const sent = await rbac.roleConfigBatchRequestAndApprove(signed, { from: ctx.broadcaster.address, gas: CONFIG_GAS });
    const { receipt, base } = await settle(ctx, sent.hash);
    if (receipt.status !== 'success') throw new Error(`the role batch reverted (${sent.hash})`);
    return { ...base, ...innerStatus(ctx, receipt, 'COMPLETED'), note };
  });
}

/** The roles: creates the agent's role and grants each role exactly its steps on the book's three functions. */
export async function configureRoles(ctx: Ctx): Promise<void> {
  const grant = (role: Hex, functionSelector: Hex, actions: TxAction[]) => roleGrant(ctx, role, functionSelector, actions);
  const ownerReview = [TxAction.EXECUTE_TIME_DELAY_APPROVE, TxAction.EXECUTE_TIME_DELAY_CANCEL, TxAction.SIGN_META_APPROVE];
  const actions: RoleConfigAction[] = [
    ...roleWithWallet(ctx, AGENT_ROLE_NAME, ctx.agent.address),
    // The agent: sign a cut, request a raise or a handover. Each needs the grant on the book's function
    // and on the account's entry point it arrives through.
    grant(AGENT_ROLE, SELECTORS.cut, [TxAction.SIGN_META_REQUEST_AND_APPROVE]),
    grant(AGENT_ROLE, sel.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, [TxAction.SIGN_META_REQUEST_AND_APPROVE]),
    grant(AGENT_ROLE, SELECTORS.raise, [TxAction.EXECUTE_TIME_DELAY_REQUEST]),
    grant(AGENT_ROLE, SELECTORS.handover, [TxAction.EXECUTE_TIME_DELAY_REQUEST]),
    grant(AGENT_ROLE, sel.EXECUTE_WITH_TIMELOCK_SELECTOR, [TxAction.EXECUTE_TIME_DELAY_REQUEST]),
    // The broadcaster: submit a signed cut, submit the owner's signed early approval.
    grant(EngineBlox.BROADCASTER_ROLE, SELECTORS.cut, [TxAction.EXECUTE_META_REQUEST_AND_APPROVE]),
    grant(EngineBlox.BROADCASTER_ROLE, SELECTORS.raise, [TxAction.EXECUTE_META_APPROVE]),
    grant(EngineBlox.BROADCASTER_ROLE, SELECTORS.handover, [TxAction.EXECUTE_META_APPROVE]),
    // The owner: cancel, approve after the hold, or sign an early approval.
    grant(EngineBlox.OWNER_ROLE, SELECTORS.raise, ownerReview),
    grant(EngineBlox.OWNER_ROLE, SELECTORS.handover, ownerReview),
  ];
  await sendRoleBatch(ctx, 'roles', actions, 'Roles set: the agent may sign a cut and request a raise or a handover.');
}

// ---------- the actions ----------

/** The agent asks for something that must wait: the request goes on hold. */
export async function request(ctx: Ctx, name: string, what: 'raise' | 'handover', params: Hex, note: string): Promise<StepRecord> {
  return step(ctx, name, async () => {
    const sent = await guardAs(ctx, ctx.agent).executeWithTimeLock(
      book(ctx),
      0n,
      SELECTORS[what],
      params,
      INNER_GAS,
      operationType(OPERATIONS[what]),
      { from: ctx.agent.address, gas: BOOK_CALL_GAS },
    );
    const { receipt, base } = await settle(ctx, sent.hash);
    if (receipt.status !== 'success') throw new Error(`the request reverted (${sent.hash})`);
    return { ...base, ...innerStatus(ctx, receipt, 'PENDING'), note };
  });
}

export function txIdOf(ctx: Ctx, name: string): bigint {
  const id = ctx.record.steps[name]?.txId;
  if (id === undefined) throw new Error(`step ${name} has no request number`);
  return BigInt(id);
}

/** The owner cancels a held request. */
export async function cancelHeld(ctx: Ctx, name: string, txId: bigint, note: string): Promise<StepRecord> {
  return step(ctx, name, async () => {
    const sent = await guardAs(ctx, ctx.owner).cancelTimeLockExecution(txId, { from: ctx.owner.address, gas: BOOK_CALL_GAS });
    const { receipt, base } = await settle(ctx, sent.hash);
    if (receipt.status !== 'success') throw new Error(`the cancel reverted (${sent.hash})`);
    return { ...base, ...innerStatus(ctx, receipt, 'CANCELLED'), note };
  });
}

/** The owner signs an early approval of a held request; the broadcaster submits it and the call runs. */
export async function approveEarly(ctx: Ctx, name: string, txId: bigint, note: string): Promise<StepRecord> {
  return step(ctx, name, async () => {
    const asOwner = guardAs(ctx, ctx.owner);
    // Read the request back first: the owner signs for a held call to the leash book and for nothing else.
    const held = await asOwner.getTransaction(txId);
    if (Number(held.status) !== 1) throw new Error(`request ${txId} is not on hold`);
    if (held.params.target.toLowerCase() !== book(ctx).toLowerCase()) throw new Error(`request ${txId} does not call the leash book`);
    const wanted: string[] = [SELECTORS.raise, SELECTORS.handover];
    if (!wanted.includes(held.params.executionSelector.toLowerCase())) throw new Error(`request ${txId} is neither a raise nor a handover`);
    const params = await asOwner.createMetaTxParams(
      account(ctx),
      sel.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR,
      TxAction.SIGN_META_APPROVE,
      SIGNATURE_VALID_FOR,
      0n,
      ctx.owner.address,
    );
    const unsigned = await asOwner.generateUnsignedMetaTransactionForExisting(txId, params);
    const signed = await new MetaTransactionSigner(ctx.publicClient, ctx.owner.wallet, account(ctx), ctx.chain).signMetaTransactionWithWallet(unsigned);
    const sent = await guardAs(ctx, ctx.broadcaster).approveTimeLockExecutionWithMetaTx(signed, {
      from: ctx.broadcaster.address,
      gas: BOOK_CALL_GAS,
    });
    const { receipt, base } = await settle(ctx, sent.hash);
    if (receipt.status !== 'success') throw new Error(`the early approval reverted (${sent.hash})`);
    return { ...base, ...innerStatus(ctx, receipt, 'COMPLETED'), note };
  });
}

/** The agent's request for tier 2, on hold, and the owner's cancel during the hold. */
export async function raiseAndCancel(ctx: Ctx): Promise<void> {
  await request(ctx, 'raiseRequested', 'raise', raiseParams(TIER_2), 'The agent asked for tier 2 ($1,000). The request went on hold.');
  await cancelHeld(ctx, 'raiseCancelled', txIdOf(ctx, 'raiseRequested'), 'The owner cancelled the request for tier 2 while it was on hold.');
}

/** The agent's handover proposal, on hold, and the owner's signed early approval, submitted by the broadcaster. */
export async function handoverAndApprove(ctx: Ctx): Promise<void> {
  await request(ctx, 'handoverRequested', 'handover', handoverParams(JUDGEMENT_HEIR), 'The agent proposed a new judgement version. The proposal went on hold.');
  await approveEarly(ctx, 'handoverApproved', txIdOf(ctx, 'handoverRequested'), 'The owner signed an early approval; the broadcaster submitted it and the handover ran.');
}

/** The agent signs a cut; the broadcaster submits it; it runs in the same transaction. */
export async function signedCut(ctx: Ctx, name: string, values: LeashValues, expected: 'COMPLETED' | 'FAILED', note: string): Promise<void> {
  await step(ctx, name, async () => {
    const signed = await signNew(
      ctx,
      ctx.agent,
      sel.REQUEST_AND_APPROVE_EXECUTION_SELECTOR,
      book(ctx),
      INNER_GAS,
      operationType(OPERATIONS.cut),
      SELECTORS.cut,
      cutParams(values),
    );
    const sent = await guardAs(ctx, ctx.broadcaster).requestAndApproveExecution(signed, {
      from: ctx.broadcaster.address,
      gas: BOOK_CALL_GAS,
      // A cut the book refuses is recorded by the account as FAILED; the SDK's check would stop there.
      simulationMode: expected === 'FAILED' ? 'skip' : 'strict',
    });
    const { receipt, base } = await settle(ctx, sent.hash);
    if (receipt.status !== 'success') throw new Error(`the signed cut reverted (${sent.hash})`);
    const inner = innerStatus(ctx, receipt, expected);
    if (expected === 'COMPLETED') return { ...base, ...inner, note };
    // The account kept the book's own error. It has to be the refusal of a raise, not any failure.
    const error = bookRefusal(ctx, receipt);
    if (!error.startsWith('RaisesALimit(')) throw new Error(`the book refused the cut with ${error}, expected RaisesALimit (${sent.hash})`);
    return { ...base, ...inner, error, note };
  });
}

/** The leash book's error inside a call the account recorded as failed, as text: `RaisesALimit(maxTotal)`. */
export function bookRefusal(ctx: Ctx, receipt: TransactionReceipt): string {
  const results = parseEventLogs({ abi: ENGINE_BLOX_EVENTS_ABI, logs: receipt.logs, eventName: 'TxExecutionResult' }).filter(
    (log) => log.address.toLowerCase() === account(ctx).toLowerCase(),
  );
  const data = (results[results.length - 1]?.args as { result?: Hex } | undefined)?.result;
  if (!data || data === '0x') return 'no error data';
  try {
    const decoded = decodeErrorResult({ abi: BOOK_ABI, data });
    const args = (decoded.args ?? []).map((arg) => (typeof arg === 'string' && /^0x[0-9a-f]{64}$/i.test(arg) ? hexToString(arg as Hex, { size: 32 }) : String(arg)));
    return `${decoded.errorName}(${args.join(', ')})`;
  } catch {
    return `unknown error ${data.slice(0, 10)}`;
  }
}

export async function cut(ctx: Ctx): Promise<void> {
  await signedCut(ctx, 'cut', TIER_1_HALVED, 'COMPLETED', 'The agent cut its own leash: every cap halved, at once, with no hold.');
}

/** A "cut" that asks for more: the account lets the agent try, and the book refuses it. */
export async function cutThatRaises(ctx: Ctx): Promise<void> {
  await signedCut(ctx, 'cutThatRaises', TIER_2, 'FAILED', 'The agent signed a cut that asks for tier 2. The leash book refused it and the account recorded the call as failed.');
}

/**
 * Sends a call that the account must reject, so the rejection is on the chain with its own link. The call
 * is tried first without sending: if it would go through, or fails for another reason, nothing is sent.
 */
async function rejected(
  ctx: Ctx,
  name: string,
  expectedError: string,
  note: string,
  functionName: 'executeWithTimeLock' | 'approveTimeLockExecution',
  args: readonly unknown[],
  send: () => Promise<{ hash: Hex }>,
): Promise<void> {
  await step(ctx, name, async () => {
    let error: string | undefined;
    try {
      await ctx.publicClient.simulateContract({
        address: account(ctx),
        abi: basicAccountAbi,
        functionName,
        args: args as never,
        account: ctx.agent.address,
      });
    } catch (caught) {
      error = explainError(caught).errorName;
    }
    if (error === undefined) throw new Error(`${name}: the call would go through; nothing sent`);
    if (error !== expectedError) throw new Error(`${name}: rejected with ${error}, expected ${expectedError}; nothing sent`);
    const sent = await send();
    const { receipt, base } = await settle(ctx, sent.hash);
    if (receipt.status !== 'reverted') throw new Error(`${name}: the call went through (${sent.hash})`);
    return { ...base, error, note };
  });
}

/** The agent asks the account to call an address that is not on the allowlist. */
export async function rejectedTarget(ctx: Ctx): Promise<void> {
  const args = [ctx.agent.address, 0n, SELECTORS.raise, raiseParams(TIER_2), INNER_GAS, operationType(OPERATIONS.raise)] as const;
  await rejected(
    ctx,
    'rejectedTarget',
    'TargetNotWhitelisted',
    'The agent asked the account to send a raise to an address that is not on the allowlist (its own wallet). The account rejected the call.',
    'executeWithTimeLock',
    args,
    () => guardAs(ctx, ctx.agent).executeWithTimeLock(...args, { from: ctx.agent.address, gas: 800_000n, simulationMode: 'skip' }),
  );
}

/** The request that is left on hold for the page, and the agent's try at approving it itself. */
export async function leaveOnHold(ctx: Ctx): Promise<void> {
  await request(ctx, 'raiseOnHold', 'raise', raiseParams(TIER_1), 'The agent asked for tier 1 ($500) back. The request is on hold.');
  const txId = txIdOf(ctx, 'raiseOnHold');
  await rejected(
    ctx,
    'rejectedSelfApprove',
    'NoPermission',
    'The agent tried to approve its own held request. The account rejected the call.',
    'approveTimeLockExecution',
    [txId],
    () => guardAs(ctx, ctx.agent).approveTimeLockExecution(txId, { from: ctx.agent.address, gas: 800_000n, simulationMode: 'skip' }),
  );
}

/** Reads the book and the account back and checks the state the first run leaves. Later steps change it. */
export async function verify(ctx: Ctx): Promise<void> {
  const read = <T>(functionName: string) =>
    ctx.publicClient.readContract({ address: book(ctx), abi: BOOK_ABI, functionName: functionName as never }) as Promise<T>;
  const leash = await read<ReturnType<typeof leashStruct>>('leash');
  const judgement = await read<Hex>('judgement');
  const pending = await guardAs(ctx, ctx.owner).getPendingTransactions();
  const problems: string[] = [];
  const expected = leashStruct(TIER_1_HALVED);
  for (const field of Object.keys(expected) as (keyof typeof expected)[]) {
    if (String(leash[field]).toLowerCase() !== String(expected[field]).toLowerCase()) problems.push(`the leash's ${field} is ${leash[field]}, expected ${expected[field]}`);
  }
  if ((await read<bigint>('leashVersion')) !== 2n) problems.push('the leash is not at version 2');
  if ((await read<bigint>('judgementVersion')) !== 2n) problems.push('the judgement is not at version 2');
  if ((await read<Address>('account')).toLowerCase() !== account(ctx).toLowerCase()) problems.push('the book answers to another account');
  if (judgement.toLowerCase() !== JUDGEMENT_HEIR.toLowerCase()) problems.push(`the judgement in the seat is ${judgement}`);
  const held = txIdOf(ctx, 'raiseOnHold');
  if (pending.length !== 1 || pending[0] !== held) problems.push(`on hold: [${pending.join(', ')}], expected only ${held}`);
  if (problems.length > 0) throw new Error(`end state is wrong: ${problems.join('; ')}`);
  ctx.say(`end state: leash total $${Number(leash.maxTotalCents) / 100}, judgement ${judgement.slice(0, 10)}…, one request on hold (number ${held})`);
}

/** Every step of the first run, in order. Call `verify` after it to check the state it leaves. */
export async function runAll(ctx: Ctx): Promise<void> {
  await mint(ctx);
  await deployBook(ctx);
  await configureGuard(ctx);
  await configureRoles(ctx);
  await raiseAndCancel(ctx);
  await handoverAndApprove(ctx);
  await cut(ctx);
  await cutThatRaises(ctx);
  await rejectedTarget(ctx);
  await leaveOnHold(ctx);
}
