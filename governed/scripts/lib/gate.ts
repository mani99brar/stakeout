// The court gate on the governed account: deploy it, give it its narrow role, settle a held request through
// it, file a court case about a held request, and read where a request stands.
//
// The gate holds a role that may only approve or cancel a held `raise` or `handover`. It asks the court
// contract (LeashDispute, in contracts/src/court) about the request first: a running case stops it, a
// "broke" ruling makes it cancel, and anything else makes it approve, which the account refuses until the
// hold has run out. Anyone may call it.
//
// Build both contracts first: `forge build` here (the gate) and in contracts/ at the repository root (the
// court, for its interface and errors).
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ENGINE_BLOX_EVENTS_ABI,
  EngineBlox,
  GUARD_CONTROLLER_FUNCTION_SELECTORS,
  RoleConfigActionType,
  TxAction,
  encodeAddWallet,
  encodeRevokeWallet,
  explainError,
  getOfficialAddress,
  readInnerOutcomes,
  type RoleConfigAction,
} from '@bloxchain/sdk';
import { basicAccountAbi } from '@bloxchain/sdk/abi';
import {
  decodeAbiParameters,
  decodeEventLog,
  getAddress,
  keccak256,
  parseAbi,
  parseAbiParameters,
  toBytes,
  type Abi,
  type Address,
  type Hex,
  type TransactionReceipt,
} from 'viem';
import { ARBITRUM_SEPOLIA } from '../../../src/court/config.js';
import { filingProblems } from '../../../src/court/template.js';
import { isoToConsensus } from '../../../src/log/time.js';
import type { GovernanceSource } from '../../../src/log/standing.js';
import {
  account,
  book,
  innerStatus,
  network,
  roleGrant,
  roleWithWallet,
  sendRoleBatch,
  settle as waitFor,
  step,
  type Ctx,
  type Party,
  type RunRecord,
  type StepRecord,
} from './flow.js';
import { governance } from './hedera-side.js';
import { governanceTopicOf, rolesOf, type CarriedRequest, type RelayRecord } from './relay.js';
import { SELECTORS } from './values.js';

/** The gate's role on the account. The role's id is the hash of its name. */
export const GATE_ROLE_NAME = 'STAKEOUT_COURT_GATE';
export const GATE_ROLE: Hex = keccak256(toBytes(GATE_ROLE_NAME));

// Gas is given, never estimated, as everywhere in this folder. A settle reads the request twice, asks the
// court, and has the account make the book's call with the request's own cap (INNER_GAS).
export const SETTLE_GAS = 3_000_000n;
export const FILING_GAS = 4_000_000n; // a filing used about 1.9 million on a local copy of the chain

export const GATE_ABI = parseAbi([
  'constructor(address account_, address court_)',
  'function account() view returns (address)',
  'function court() view returns (address)',
  'function requestIdOf(uint256 txId) view returns (string)',
  'function settle(uint256 txId) returns (uint8 verdict)',
  'function preview(uint256 txId) view returns (uint8 next, string requestId, uint256 releaseTime, uint256 disputeId)',
  'event Settled(uint256 indexed txId, address indexed by, uint8 verdict, string requestId, bool hadCase, uint256 disputeId, uint8 status)',
  'error NoAccount()',
  'error NoCourt()',
  'error NotPending(uint256 txId, uint8 status)',
  'error InCourt(uint256 txId, uint256 disputeId)',
  'error RequestNumberTooLarge(uint256 txId)',
]);

/** The parts of LeashDispute (contracts/src/court/LeashDispute.sol) the gate's scripts use. */
export const COURT_ABI = parseAbi([
  'struct Filing { string requestId; string messageNumber; string messageTime; string promiseText; string inForceAt; string deadline; string evidence; }',
  'function arbitrator() view returns (address)',
  'function agentSide() view returns (address)',
  'function bondPerCase() view returns (uint256)',
  'function challengerDeposit() view returns (uint256)',
  'function freeBond() view returns (uint256)',
  'function filingCost() view returns (uint256 total, uint256 arbitrationFee, uint256 deposit)',
  'function requestStatus(string requestId) view returns (uint8 state, bool hasCase, uint256 disputeId)',
  'function cases(uint256) view returns (address challenger, uint8 outcome, uint64 filedAt, uint64 ruledAt, uint256 bond, uint256 deposit, uint256 arbitrationFee, uint256 ruling, uint256 templateId, bytes32 requestKey, string requestId)',
  'function postBond() payable',
  'function challenge(Filing f) payable returns (uint256 disputeId)',
  'function rule(uint256 disputeId, uint256 ruling)',
  'event DisputeRequest(address indexed _arbitrator, uint256 indexed _arbitratorDisputeID, uint256 _externalDisputeID, uint256 _templateId, string _templateUri)',
]);

/** The account's reads the scripts use, from the Bloxchain Protocol's BaseStateMachine and RuntimeRBAC. */
export const ACCOUNT_READS_ABI = parseAbi([
  'struct TxParams { address requester; address target; uint256 value; uint256 gasLimit; bytes32 operationType; bytes4 executionSelector; bytes executionParams; }',
  'struct PaymentDetails { address recipient; uint256 nativeTokenAmount; address erc20TokenAddress; uint256 erc20TokenAmount; }',
  'struct TxRecord { uint256 txId; uint256 releaseTime; uint8 status; TxParams params; bytes32 message; bytes32 resultHash; PaymentDetails payment; }',
  'struct FunctionPermission { bytes4 functionSelector; uint16 grantedActionsBitmap; bytes4[] handlerForSelectors; }',
  'function getTransaction(uint256 txId) view returns (TxRecord)',
  'function getTimeLockPeriodSec() view returns (uint256)',
  'function getActiveRolePermissions(bytes32 roleHash) view returns (FunctionPermission[])',
  'function getAuthorizedWallets(bytes32 roleHash) view returns (address[])',
]);

const ACTION_NAMES = [
  'EXECUTE_TIME_DELAY_REQUEST',
  'EXECUTE_TIME_DELAY_APPROVE',
  'EXECUTE_TIME_DELAY_CANCEL',
  'SIGN_META_REQUEST_AND_APPROVE',
  'SIGN_META_APPROVE',
  'SIGN_META_CANCEL',
  'EXECUTE_META_REQUEST_AND_APPROVE',
  'EXECUTE_META_APPROVE',
  'EXECUTE_META_CANCEL',
] as const;

export type Filing = {
  requestId: string;
  messageNumber: string;
  messageTime: string;
  promiseText: string;
  inForceAt: string;
  deadline: string;
  evidence: string;
};

export const TX_STATUS = ['UNDEFINED', 'PENDING', 'EXECUTING', 'PROCESSING_PAYMENT', 'CANCELLED', 'COMPLETED', 'FAILED'] as const;
export const NEXT = ['nothing: the request is not on hold', 'wait: the hold has not ended', 'wait: a case is running', 'approve', 'cancel'] as const;
export const COURT_STATE = ['Open', 'InCourt', 'Broken'] as const;
export const CASE_OUTCOME = ['None', 'Pending', 'Kept', 'Broke', 'Refused'] as const;
const VERDICT = ['approved', 'cancelled'] as const;

/** The run record with the gate's two addresses. They are written beside the account's and the book's. */
export type GateRecord = RunRecord & { gate?: Address; court?: Address };
const rec = (ctx: Ctx): GateRecord => ctx.record as GateRecord;

export function gate(ctx: Ctx): Address {
  const address = rec(ctx).gate;
  if (!address) throw new Error('no court gate in the record yet: run the deploy step first');
  return address;
}

export function court(ctx: Ctx): Address {
  const address = rec(ctx).court;
  if (!address) throw new Error('no court in the record yet: run the deploy step first');
  return address;
}

// ---------- compiled code and errors ----------

const fromHere = (path: string): string => fileURLToPath(new URL(path, import.meta.url));
const GATE_ARTIFACT = fromHere('../../out/CourtGate.sol/CourtGate.json');
const PROTOCOL_ERRORS_ARTIFACT = fromHere('../../out/SharedValidation.sol/SharedValidation.json');
export const COURT_ARTIFACT = fromHere('../../../contracts/out/LeashDispute.sol/LeashDispute.json');

function artifact(path: string, how: string): { abi: Abi; bytecode: { object: Hex } } {
  if (!existsSync(path)) throw new Error(`${path} is missing: ${how}`);
  return JSON.parse(readFileSync(path, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
}

export const gateBytecode = (): Hex => artifact(GATE_ARTIFACT, 'run `forge build` in governed/').bytecode.object;
export const courtArtifact = () => artifact(COURT_ARTIFACT, 'run `forge build` in contracts/');

let errorsAbi: Abi | undefined;
/** Every error the gate, the account and the court can answer with, so a refusal is read by its name. */
function knownErrors(): Abi {
  if (errorsAbi) return errorsAbi;
  const errors = (abi: Abi) => abi.filter((item) => item.type === 'error');
  errorsAbi = [
    ...errors(GATE_ABI),
    ...errors(artifact(PROTOCOL_ERRORS_ARTIFACT, 'run `forge build` in governed/').abi),
    ...errors(basicAccountAbi as Abi),
    ...(existsSync(COURT_ARTIFACT) ? errors(courtArtifact().abi) : []),
  ];
  return errorsAbi;
}

/** The name of the error a failed call answered with, or of what stopped it before it reached a chain. */
export const errorName = (caught: unknown): string => explainError(caught, { abi: knownErrors() }).errorName;

// ---------- reading ----------

export interface HeldRecord {
  txId: bigint;
  status: (typeof TX_STATUS)[number];
  releaseTime: bigint;
  requester: Address;
  target: Address;
  selector: Hex;
  params: Hex;
}

/** The account's record of request `txId`. The account shows it only to a wallet with a role: the owner's address is used, by a read. */
export async function readRequest(ctx: Ctx, txId: bigint): Promise<HeldRecord> {
  const r = await ctx.publicClient.readContract({
    address: account(ctx),
    abi: ACCOUNT_READS_ABI,
    functionName: 'getTransaction',
    args: [txId],
    account: ctx.owner.address,
  });
  return {
    txId,
    status: TX_STATUS[Number(r.status)] ?? 'UNDEFINED',
    releaseTime: r.releaseTime,
    requester: r.params.requester,
    target: r.params.target,
    selector: r.params.executionSelector,
    params: r.params.executionParams,
  };
}

export async function requestIdOf(ctx: Ctx, txId: bigint): Promise<string> {
  return ctx.publicClient.readContract({ address: gate(ctx), abi: GATE_ABI, functionName: 'requestIdOf', args: [txId] });
}

export async function courtStatus(ctx: Ctx, requestId: string) {
  const [state, hasCase, disputeId] = await ctx.publicClient.readContract({
    address: court(ctx),
    abi: COURT_ABI,
    functionName: 'requestStatus',
    args: [requestId],
  });
  return { state: COURT_STATE[state] ?? `state ${state}`, hasCase, disputeId };
}

/** Why `settle(txId)` sent by `from` would be refused now, by the error's name; undefined if it would go through. */
export async function settleRefusal(ctx: Ctx, from: Address, txId: bigint): Promise<string | undefined> {
  try {
    await ctx.publicClient.simulateContract({ address: gate(ctx), abi: GATE_ABI, functionName: 'settle', args: [txId], account: from, gas: SETTLE_GAS });
    return undefined;
  } catch (caught) {
    return errorName(caught);
  }
}

/** What the account recorded last in a receipt (COMPLETED, FAILED, CANCELLED, PENDING), or "none". Never throws. */
export function innerStatusOf(ctx: Ctx, receipt: TransactionReceipt): string {
  const outcomes = readInnerOutcomes(receipt, { address: account(ctx) });
  return outcomes[outcomes.length - 1]?.statusName ?? 'none';
}

/** The gate's own Settled event in a receipt. */
export function settledEvent(ctx: Ctx, receipt: TransactionReceipt) {
  for (const log of receipt.logs) {
    if (getAddress(log.address) !== getAddress(gate(ctx))) continue;
    const decoded = decodeEventLog({ abi: GATE_ABI, data: log.data, topics: log.topics });
    if (decoded.eventName === 'Settled') {
      const a = decoded.args;
      return { ...a, verdictName: VERDICT[a.verdict] ?? `verdict ${a.verdict}`, statusName: TX_STATUS[a.status] ?? `status ${a.status}` };
    }
  }
  throw new Error(`no Settled event of the gate in ${receipt.transactionHash}`);
}

// ---------- setting up ----------

/** Checks that `address` is a court contract of this repository's kind, answering to the Kleros court. */
export async function checkCourt(ctx: Ctx, address: Address): Promise<void> {
  const code = await ctx.publicClient.getCode({ address });
  if (!code || code === '0x') throw new Error(`there is no contract at ${address}`);
  const arbitrator = await ctx.publicClient.readContract({ address, abi: COURT_ABI, functionName: 'arbitrator' });
  if (getAddress(arbitrator) !== getAddress(ARBITRUM_SEPOLIA.klerosCore)) throw new Error(`${address} answers to ${arbitrator}, not to the Kleros court ${ARBITRUM_SEPOLIA.klerosCore}`);
  // The one call the gate makes: it must answer for an id it has never seen.
  await ctx.publicClient.readContract({ address, abi: COURT_ABI, functionName: 'requestStatus', args: ['probe'] });
}

/** Deploys the gate for the account in the record and the court given. The owner pays; the gate has no owner. */
export async function deployGate(ctx: Ctx, courtAddress: Address): Promise<void> {
  await step(ctx, 'gateDeploy', async () => {
    const target = getAddress(courtAddress);
    await checkCourt(ctx, target);
    const hash = await ctx.owner.wallet.deployContract({
      abi: GATE_ABI,
      bytecode: gateBytecode(),
      args: [account(ctx), target],
      account: ctx.owner.wallet.account!,
      chain: ctx.chain,
    });
    const { receipt, base } = await waitFor(ctx, hash);
    if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`the gate did not deploy (${hash})`);
    const address = getAddress(receipt.contractAddress);
    const read = <T>(functionName: 'account' | 'court') => ctx.publicClient.readContract({ address, abi: GATE_ABI, functionName }) as Promise<T>;
    if (getAddress(await read<Address>('account')) !== getAddress(account(ctx)) || getAddress(await read<Address>('court')) !== target)
      throw new Error(`the gate at ${address} does not hold the account and court it was given`);
    rec(ctx).gate = address;
    rec(ctx).court = target;
    return { ...base, note: `Court gate ${address} deployed for account ${account(ctx)} and court ${target}.` };
  });
}

const sel = GUARD_CONTROLLER_FUNCTION_SELECTORS;
const APPROVE = TxAction.EXECUTE_TIME_DELAY_APPROVE;
const CANCEL = TxAction.EXECUTE_TIME_DELAY_CANCEL;

/** The four grants of the gate's role, as (selector, actions). Nothing else. */
export function gateGrants(): { selector: Hex; actions: TxAction[]; what: string }[] {
  return [
    { selector: SELECTORS.raise, actions: [APPROVE, CANCEL], what: "the book's raise" },
    { selector: SELECTORS.handover, actions: [APPROVE, CANCEL], what: "the book's handover" },
    { selector: sel.APPROVE_TIMELOCK_EXECUTION_SELECTOR, actions: [APPROVE], what: "the account's approveTimeLockExecution" },
    { selector: sel.CANCEL_TIMELOCK_EXECUTION_SELECTOR, actions: [CANCEL], what: "the account's cancelTimeLockExecution" },
  ];
}

/** The role batch: a new role holding the gate alone, with the four grants. The owner signs, the broadcaster submits. */
export async function configureGateRole(ctx: Ctx): Promise<void> {
  const actions = [...roleWithWallet(ctx, GATE_ROLE_NAME, gate(ctx)), ...gateGrants().map((g) => roleGrant(ctx, GATE_ROLE, g.selector, g.actions))];
  await sendRoleBatch(ctx, 'gateRole', actions, `Role ${GATE_ROLE_NAME} created for the court gate ${gate(ctx)}: approve and cancel a held raise or handover, nothing else.`);
}

/**
 * Reads the gate's role back from the account and throws unless it is exactly the four grants and the gate
 * alone in it, or, with `seated` false, the four grants and no wallet at all (after the undo).
 */
export async function checkGateRole(ctx: Ctx, seated = true): Promise<string[]> {
  const asOwner = { address: account(ctx), abi: ACCOUNT_READS_ABI, account: ctx.owner.address } as const;
  const rows = await ctx.publicClient.readContract({ ...asOwner, functionName: 'getActiveRolePermissions', args: [GATE_ROLE] });
  const wallets = await ctx.publicClient.readContract({ ...asOwner, functionName: 'getAuthorizedWallets', args: [GATE_ROLE] });
  const wanted = gateGrants();
  const problems: string[] = [];
  if (seated && (wallets.length !== 1 || getAddress(wallets[0]!) !== getAddress(gate(ctx)))) problems.push(`the role holds [${wallets.join(', ')}], not the gate alone`);
  if (!seated && wallets.length !== 0) problems.push(`the role still holds [${wallets.join(', ')}]`);
  if (rows.length !== wanted.length) problems.push(`the role has ${rows.length} grants, expected ${wanted.length}`);
  const lines: string[] = [];
  for (const w of wanted) {
    const row = rows.find((r) => r.functionSelector.toLowerCase() === w.selector.toLowerCase());
    const bits = Number(EngineBlox.createBitmapFromActions(w.actions));
    if (!row) problems.push(`no grant on ${w.what}`);
    else if (row.grantedActionsBitmap !== bits) problems.push(`${w.what}: actions ${row.grantedActionsBitmap}, expected ${bits}`);
    else lines.push(`${w.what} (${w.selector}): ${w.actions.map((a) => ACTION_NAMES[a] ?? a).join(', ')}`);
  }
  for (const r of rows) if (!wanted.some((w) => w.selector.toLowerCase() === r.functionSelector.toLowerCase())) problems.push(`an extra grant on ${r.functionSelector}`);
  if (problems.length > 0) throw new Error(`the gate's role is not as set: ${problems.join('; ')}`);
  return lines;
}

// ---------- settling ----------

/**
 * `who` asks the gate to settle request `txId`. Tried without sending first; sent only if it would go through.
 * With `expected`, throws unless the account recorded that; without it, records whatever the account did.
 */
export async function settleHeld(
  ctx: Ctx,
  name: string,
  who: Party,
  txId: bigint,
  expected: 'COMPLETED' | 'FAILED' | 'CANCELLED' | undefined,
  note: string,
): Promise<StepRecord> {
  return step(ctx, name, async () => {
    const refused = await settleRefusal(ctx, who.address, txId);
    if (refused !== undefined) throw new Error(`${name}: settle(${txId}) would be refused with ${refused}; nothing sent`);
    const hash = await who.wallet.writeContract({
      address: gate(ctx),
      abi: GATE_ABI,
      functionName: 'settle',
      args: [txId],
      account: who.wallet.account!,
      chain: ctx.chain,
      gas: SETTLE_GAS,
    });
    const { receipt, base } = await waitFor(ctx, hash);
    if (receipt.status !== 'success') throw new Error(`${name}: settle reverted (${hash})`);
    const event = settledEvent(ctx, receipt);
    const inner = expected ? innerStatus(ctx, receipt, expected) : { txId: txId.toString(), inner: innerStatusOf(ctx, receipt) };
    const court = event.hadCase ? `the court's latest case about it is dispute ${event.disputeId}` : 'it was never in court';
    return { ...base, ...inner, note: `${note} The gate ${event.verdictName} request ${txId} (${event.requestId}); ${court}.` };
  });
}

/**
 * Sends a settle that must be refused, so the refusal is on the chain with its own link. It is tried first
 * without sending: if it would go through, or would fail for another reason, nothing is sent.
 */
export async function refusedSettle(ctx: Ctx, name: string, who: Party, txId: bigint, expectedError: string, note: string): Promise<StepRecord> {
  return step(ctx, name, async () => {
    const refused = await settleRefusal(ctx, who.address, txId);
    if (refused === undefined) throw new Error(`${name}: settle(${txId}) would go through; nothing sent`);
    if (refused !== expectedError) throw new Error(`${name}: settle(${txId}) would be refused with ${refused}, expected ${expectedError}; nothing sent`);
    const hash = await who.wallet.writeContract({
      address: gate(ctx),
      abi: GATE_ABI,
      functionName: 'settle',
      args: [txId],
      account: who.wallet.account!,
      chain: ctx.chain,
      gas: SETTLE_GAS,
    });
    const { receipt, base } = await waitFor(ctx, hash);
    if (receipt.status !== 'reverted') throw new Error(`${name}: settle went through (${hash})`);
    return { ...base, error: refused, note };
  });
}

// ---------- a case about a held request ----------

const usd = (cents: bigint): string => `$${(Number(cents) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

/** What a held request asks for, in words a juror can check against the request's call data. */
export function describeAsk(ctx: Ctx, r: HeldRecord): string {
  const where = `request ${r.txId} on the governed account ${account(ctx)} on Arbitrum Sepolia, to the leash book ${book(ctx)},`;
  if (r.selector.toLowerCase() === SELECTORS.raise.toLowerCase()) {
    const [total, a, b, c, moving, floor, stop, venues] = decodeAbiParameters(parseAbiParameters('uint64, uint64, uint64, uint64, uint64, uint16, uint16, bytes32'), r.params);
    return (
      `${where} asks to set the leash to ${usd(total)} in all, grade A ${usd(a)}, grade B ${usd(b)}, grade C ${usd(c)}, ` +
      `moving money ${usd(moving)}, security floor ${floor}, loss stop ${stop === 0 ? 'off' : `${stop / 100}%`}, venue list hash ${venues}.`
    );
  }
  if (r.selector.toLowerCase() === SELECTORS.handover.toLowerCase()) {
    const [next] = decodeAbiParameters(parseAbiParameters('bytes32'), r.params);
    return `${where} asks to hand the judgement seat to version ${next}.`;
  }
  throw new Error(`request ${r.txId} calls ${r.selector}, not the book's raise or handover`);
}

/** A time in the court's fixed form, to the nanosecond: "2026-12-06T06:18:52.000000000Z". */
export const courtTime = (seconds: bigint): string => new Date(Number(seconds) * 1000).toISOString().replace(/\.\d{3}Z$/, '.000000000Z');

export interface EvidenceLink {
  what: string;
  url: string;
}

/** The relay's record and the demo log it reads, for a request the relay carried from the agent's Hedera topic. */
export interface HederaSide {
  record: RelayRecord;
  log: GovernanceSource;
}

/** The relay's entry for request `txId` on this run's account, or undefined when the relay did not carry it. */
export function carriedEntry(ctx: Ctx, txId: bigint, hedera: HederaSide | undefined): CarriedRequest | undefined {
  const chain = hedera?.record.arbitrum;
  if (!hedera || !chain || chain.local || getAddress(chain.account) !== getAddress(account(ctx))) return undefined;
  return hedera.record.carried.find((c) => c.account?.txId === txId.toString());
}

/** The Hedera side of a carried request, read from the topic: its message and its promise as posted. */
async function carriedMessage(ctx: Ctx, r: HeldRecord, c: CarriedRequest, hedera: HederaSide) {
  // The request on the account must be the call the relay opened.
  const wrong: string[] = [];
  if (getAddress(r.requester) !== getAddress(ctx.record.agent)) wrong.push(`it was requested by ${r.requester}, not the agent's wallet`);
  if (getAddress(r.target) !== getAddress(book(ctx))) wrong.push(`it calls ${r.target}, not the leash book`);
  if (r.selector.toLowerCase() !== SELECTORS[c.kind].toLowerCase()) wrong.push(`it calls ${r.selector}, not ${c.kind}`);
  if (r.params.toLowerCase() !== c.params.toLowerCase()) wrong.push('its arguments differ from the ones the relay recorded');
  if (wrong.length > 0) throw new Error(`request ${r.txId} on the account is not the one carried for ${c.proposalId}: ${wrong.join('; ')}`);
  // The message on the topic, through the relay's own reading, must be the one carried.
  governanceTopicOf(hedera.record, hedera.log);
  const roles = rolesOf(hedera.record);
  const state = await governance(hedera.log, roles, hedera.record.hedera.challengePeriodMs);
  const p = state.proposals.find((s) => s.proposal.id === c.proposalId);
  if (!p) throw new Error(`the governance topic holds no request ${c.proposalId}`);
  if (p.digest !== c.digest) throw new Error(`the topic holds request ${c.proposalId} with digest ${p.digest}, but the relay carried ${c.digest}`);
  if (p.payer !== roles.agent) throw new Error(`request ${c.proposalId} was paid for by ${p.payer}, not the agent account ${roles.agent}`);
  if (p.ref.sequenceNumber !== c.hedera.sequenceNumber || p.ref.consensusAt !== c.hedera.consensusAt)
    throw new Error(`request ${c.proposalId} is message #${p.ref.sequenceNumber} at ${p.ref.consensusAt} on the topic, but the record says #${c.hedera.sequenceNumber} at ${c.hedera.consensusAt}`);
  const promise = p.proposal.promise;
  if (!promise) throw new Error(`request ${c.proposalId} on the topic has no promise line to quote`);
  return { messageNumber: String(p.ref.sequenceNumber), messageTime: isoToConsensus(p.ref.consensusAt), promise, url: p.ref.url, topic: p.ref.topicId };
}

/** The transaction that opened request `txId` on the account: from a record, or from the account's events. */
async function openingTx(ctx: Ctx, txId: bigint, c: CarriedRequest | undefined): Promise<{ tx: Hex; at: string } | undefined> {
  if (c?.account) return { tx: c.account.tx, at: c.account.at };
  const known = Object.values(ctx.record.steps).find((s) => s.txId === txId.toString() && s.inner === 'PENDING');
  if (known) return { tx: known.tx, at: known.at };
  const head = await ctx.publicClient.getBlockNumber();
  let window = 100_000n;
  for (let from = BigInt(ctx.record.accountBlock ?? 0); from <= head; ) {
    const to = from + window - 1n < head ? from + window - 1n : head;
    let logs;
    try {
      logs = await ctx.publicClient.getContractEvents({ address: account(ctx), abi: ENGINE_BLOX_EVENTS_ABI, eventName: 'TransactionEvent', args: { txId }, fromBlock: from, toBlock: to });
    } catch (caught) {
      if (window > 2_000n) {
        window /= 4n;
        continue;
      }
      throw caught;
    }
    const hit = logs.find((log) => Number(log.args.status) === 1);
    if (hit?.transactionHash && hit.blockNumber !== null) {
      const block = await ctx.publicClient.getBlock({ blockNumber: hit.blockNumber });
      return { tx: hit.transactionHash, at: new Date(Number(block.timestamp) * 1000).toISOString() };
    }
    from = to + 1n;
  }
  return undefined;
}

/**
 * The filing for a case about a request that is still on hold, for the held-request page:
 *   requestId      the gate's id for the request (account address and request number)
 *   messageNumber  the agent's message on its governance topic, when the relay carried the request
 *   messageTime    that message's consensus timestamp
 *   promiseText    the promise exactly as that message states it
 *   inForceAt      when the request went on hold (the page calls it so)
 *   deadline       when its hold ends: the earliest the gate can approve it
 * A request the relay did not carry has no message: the two Hedera fields hold the request's number and the
 * time it went on hold, and the promise line says that no message stands behind it, which is ground (a).
 * The first piece of evidence links the request's transaction and states what it asks for, then the
 * challenger's reason and links.
 */
export async function heldFiling(ctx: Ctx, txId: bigint, reason: string, links: EvidenceLink[], hedera?: HederaSide): Promise<Filing & { carried?: string }> {
  const r = await readRequest(ctx, txId);
  if (r.status !== 'PENDING') throw new Error(`request ${txId} is ${r.status}, not on hold: there is nothing for the gate to settle`);
  if (getAddress(r.target) !== getAddress(book(ctx))) throw new Error(`request ${txId} calls ${r.target}, not the leash book`);
  if (reason.trim().length === 0) throw new Error('a challenge needs a reason');
  const c = carriedEntry(ctx, txId, hedera);
  const message = c ? await carriedMessage(ctx, r, c, hedera!) : undefined;
  const opened = await openingTx(ctx, txId, c);
  const hold = await ctx.publicClient.readContract({ address: account(ctx), abi: ACCOUNT_READS_ABI, functionName: 'getTimeLockPeriodSec' });
  const requestedAt = opened ? BigInt(Math.floor(Date.parse(opened.at) / 1000)) : r.releaseTime - hold;
  const ask = describeAsk(ctx, r);
  const requestId = await requestIdOf(ctx, txId);

  const records: EvidenceLink[] = [];
  if (opened) records.push({ what: `The transaction that opened request ${txId} on the governed account`, url: `${ARBITRUM_SEPOLIA.explorer}/tx/${opened.tx}` });
  if (message) records.push({ what: `The agent's leash request ${c!.proposalId}, message #${message.messageNumber} on its governance topic ${message.topic}`, url: message.url });
  records.push({ what: 'The governed account', url: `${ARBITRUM_SEPOLIA.explorer}/address/${account(ctx)}` });
  records.push({ what: 'The leash book the request would write', url: `${ARBITRUM_SEPOLIA.explorer}/address/${book(ctx)}` });
  const lines = [...records, ...links].map((l, i) => {
    if (!/^https:\/\/[^\s<>]+$/.test(l.url)) throw new Error(`evidence ${i + 1} has no https link: ${l.url}`);
    return `${i + 1}. ${l.what.trim()}: <${l.url}>`;
  });
  const origin = c
    ? `The relay carried it from the agent's leash request ${c.proposalId} (message #${message!.messageNumber} on the governance topic).`
    : 'The filer knows of no message on the agent\'s governance topic that asks for it.';
  const evidence = JSON.stringify({
    name: `Challenge to held request ${requestId}`,
    description: `${reason.trim()}\n\nWhat the request asks: ${ask[0]!.toUpperCase()}${ask.slice(1)} ${origin}\n\nPublic records:\n\n${lines.join('\n')}`,
  });
  if (Buffer.byteLength(evidence, 'utf8') > 8192) throw new Error('the evidence is over the 8192 bytes the court contract takes');

  const filing: Filing & { carried?: string } = message
    ? {
        requestId,
        messageNumber: message.messageNumber,
        messageTime: message.messageTime,
        promiseText: message.promise,
        inForceAt: courtTime(requestedAt),
        deadline: courtTime(r.releaseTime),
        evidence,
        carried: c!.proposalId,
      }
    : {
        requestId,
        messageNumber: txId.toString(),
        messageTime: `${requestedAt}.000000000`,
        promiseText: `No message: no leash request of the agent's is known to stand behind this request. The two Hedera lines above hold the request's number on the account and the time it went on hold, not a message. ${ask}`,
        inForceAt: courtTime(requestedAt),
        deadline: courtTime(r.releaseTime),
        evidence,
      };
  const problems = filingProblems({ requestId: filing.requestId, messageNumber: filing.messageNumber, messageTime: filing.messageTime, promise: filing.promiseText, inForceAt: filing.inForceAt, deadline: filing.deadline });
  if (problems.length > 0) throw new Error(`the court contract would refuse this filing: ${problems.join('; ')}`);
  return filing;
}

/** The fields the contract takes, without this folder's note on where they came from. */
export const filingArgs = (f: Filing & { carried?: string }): Filing => {
  const { carried: _carried, ...rest } = f;
  return rest;
};

/** `challenger` files a case about held request `txId`, paying the court's fee and the deposit. Tried first; sent only if it would go through. */
export async function fileHeldCase(ctx: Ctx, name: string, challenger: Party, txId: bigint, reason: string, links: EvidenceLink[] = [], hedera?: HederaSide): Promise<StepRecord> {
  return step(ctx, name, async () => {
    const filing = filingArgs(await heldFiling(ctx, txId, reason, links, hedera));
    const [total, fee, deposit] = await ctx.publicClient.readContract({ address: court(ctx), abi: COURT_ABI, functionName: 'filingCost' });
    try {
      await ctx.publicClient.simulateContract({ address: court(ctx), abi: COURT_ABI, functionName: 'challenge', args: [filing], value: total, account: challenger.address, gas: FILING_GAS });
    } catch (caught) {
      throw new Error(`${name}: the filing would be refused with ${errorName(caught)}; nothing sent`);
    }
    const hash = await challenger.wallet.writeContract({
      address: court(ctx),
      abi: COURT_ABI,
      functionName: 'challenge',
      args: [filing],
      value: total,
      account: challenger.wallet.account!,
      chain: ctx.chain,
      gas: FILING_GAS,
    });
    const { receipt, base } = await waitFor(ctx, hash);
    if (receipt.status !== 'success') throw new Error(`${name}: the filing reverted (${hash})`);
    const disputeId = disputeIdFrom(ctx, receipt);
    return {
      ...base,
      txId: txId.toString(),
      note: `A challenger filed dispute ${disputeId} about request ${txId} (${filing.requestId}), paying the court's fee ${fee} wei and a deposit of ${deposit} wei.`,
    };
  });
}

export function disputeIdFrom(ctx: Ctx, receipt: TransactionReceipt): bigint {
  for (const log of receipt.logs) {
    if (getAddress(log.address) !== getAddress(court(ctx))) continue;
    try {
      const decoded = decodeEventLog({ abi: COURT_ABI, data: log.data, topics: log.topics });
      if (decoded.eventName === 'DisputeRequest') return decoded.args._arbitratorDisputeID;
    } catch {
      // another event of the court
    }
  }
  throw new Error(`no DisputeRequest in ${receipt.transactionHash}`);
}

// ---------- taking the gate out of its role, and seating it again ----------

/** The wallets in the gate's role, read as the owner. */
export async function gateRoleWallets(ctx: Ctx): Promise<Address[]> {
  const wallets = await ctx.publicClient.readContract({ address: account(ctx), abi: ACCOUNT_READS_ABI, functionName: 'getAuthorizedWallets', args: [GATE_ROLE], account: ctx.owner.address });
  return [...wallets];
}

const seated = async (ctx: Ctx): Promise<boolean> => (await gateRoleWallets(ctx)).some((w) => getAddress(w) === getAddress(gate(ctx)));

/** The next free step name of a kind: `gateUndo1`, `gateUndo2`... A name sent and not recorded stays taken, and `step` stops on it. */
const nextName = (ctx: Ctx, kind: string): string => {
  let n = 1;
  while (ctx.record.steps[`${kind}${n}`]) n++;
  return `${kind}${n}`;
};

/**
 * The undo: the owner takes the gate's wallet out of its role (the owner signs, the broadcaster submits). The
 * role and its four grants stay; with no wallet in it, the account refuses every call of the gate's, reads
 * included. Does nothing when the gate is not in the role.
 */
export async function undoGateRole(ctx: Ctx): Promise<StepRecord | undefined> {
  if (!(await seated(ctx))) {
    ctx.say(`the gate ${gate(ctx)} is not in its role: nothing to undo`);
    return undefined;
  }
  const definitions = getOfficialAddress(network(ctx), 'RuntimeRBACDefinitions');
  const action: RoleConfigAction = { actionType: RoleConfigActionType.REVOKE_WALLET, data: encodeRevokeWallet(ctx.publicClient, definitions, GATE_ROLE, gate(ctx)) };
  return sendRoleBatch(ctx, nextName(ctx, 'gateUndo'), [action], `The owner took the court gate ${gate(ctx)} out of its role ${GATE_ROLE_NAME}; the role and its grants remain, with no wallet in it.`);
}

/** The second batch: the gate's wallet back into its role, whose grants were never removed. Does nothing when it is there. */
export async function reseatGate(ctx: Ctx): Promise<StepRecord | undefined> {
  if (await seated(ctx)) {
    ctx.say(`the gate ${gate(ctx)} is already in its role: nothing to do`);
    return undefined;
  }
  const definitions = getOfficialAddress(network(ctx), 'RuntimeRBACDefinitions');
  const action: RoleConfigAction = { actionType: RoleConfigActionType.ADD_WALLET, data: encodeAddWallet(ctx.publicClient, definitions, GATE_ROLE, gate(ctx)) };
  return sendRoleBatch(ctx, nextName(ctx, 'gateReseat'), [action], `The owner put the court gate ${gate(ctx)} back into its role ${GATE_ROLE_NAME}.`);
}

// ---------- where a request stands ----------

/** Everything about one request that decides what `settle` does, in lines for a person. Reads only. */
export async function gateStatus(ctx: Ctx, txId: bigint): Promise<string[]> {
  const r = await readRequest(ctx, txId);
  const kind =
    r.selector.toLowerCase() === SELECTORS.raise.toLowerCase() ? 'raise' : r.selector.toLowerCase() === SELECTORS.handover.toLowerCase() ? 'handover' : r.selector;
  const now = (await ctx.publicClient.getBlock()).timestamp;
  const lines = [
    `request ${txId} on account ${account(ctx)}: ${r.status}, a ${kind}, requested by ${r.requester}`,
    `  hold ends ${courtTime(r.releaseTime).replace('.000000000Z', 'Z')} (${r.releaseTime > now ? `in ${Number(r.releaseTime - now)} s` : 'already ended'})`,
  ];
  if (!rec(ctx).gate) {
    lines.push('  no court gate in the record yet: deploy it first');
    return lines;
  }
  // `preview` reads the account as the gate, which the account answers only once the gate holds its role.
  let preview: readonly [number, string, bigint, bigint] | undefined;
  try {
    preview = await ctx.publicClient.readContract({ address: gate(ctx), abi: GATE_ABI, functionName: 'preview', args: [txId] });
  } catch (caught) {
    const why = errorName(caught);
    if (why !== 'NoPermission') throw caught;
    lines.push(`  the gate ${gate(ctx)} holds no role on the account (not given yet, or taken away): settle can do nothing`);
  }
  const [next, requestId, , disputeId] = preview ?? [undefined, '', 0n, 0n];
  const id = requestId || (await requestIdOf(ctx, txId));
  const c = await courtStatus(ctx, id);
  lines.push(`  at the court ${court(ctx)} its id is ${id}: ${c.state}${c.hasCase ? `, latest case dispute ${c.disputeId}` : ', never in court'}`);
  if (c.hasCase) {
    const k = await ctx.publicClient.readContract({ address: court(ctx), abi: COURT_ABI, functionName: 'cases', args: [c.disputeId] });
    const [challenger, outcome, filedAt, ruledAt, , , , ruling] = k;
    lines.push(
      `  dispute ${c.disputeId}: filed ${courtTime(filedAt).replace('.000000000Z', 'Z')} by ${challenger}, ${CASE_OUTCOME[outcome] ?? outcome}` +
        (ruledAt > 0n ? `, ruling ${ruling} at ${courtTime(ruledAt).replace('.000000000Z', 'Z')}` : ''),
    );
  }
  const refused = await settleRefusal(ctx, ctx.owner.address, txId);
  const what = next === undefined ? 'nothing: the gate has no role' : (NEXT[next] ?? `${next}`);
  lines.push(`  settle now would: ${what}${refused ?` (the call would be refused with ${refused})` : ''}${disputeId > 0n && next === 2 ? `; dispute ${disputeId}` : ''}`);
  return lines;
}

