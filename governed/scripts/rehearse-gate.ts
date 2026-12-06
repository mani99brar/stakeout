// A rehearsal of the court gate on a local copy of Arbitrum Sepolia, with keys made for this run only,
// against the real protocol contracts and a real LeashDispute deployed on the copy as court-deploy.ts
// deploys it.
//
//   anvil --fork-url https://sepolia-rollup.arbitrum.io/rpc --port 4641 --host 127.0.0.1 --hardfork cancun --gas-limit 200000000
//   (cd ../contracts && forge build) && forge build
//   npx tsx scripts/rehearse-gate.ts [--rpc http://127.0.0.1:4641] [--out record.json]
//
// What it proves:
//   1. the first run, the gate deployed, its role batch, and the role read back: four grants, the gate alone;
//   2. a raise nobody challenged: settle before the hold ends is refused by the account (BeforeReleaseTime);
//      after the hold a stranger's settle approves it and the leash changes. The least gas that lets a settle
//      through still runs the book's call in full;
//   3. a challenged raise: a real case in the court contract, settle refused while it runs (InCourt), the
//      court's "broke" delivered as the court, settle cancels the request and the leash stays as it was;
//   4. a challenged raise the court did not rule against ("kept"), and a challenged handover the court
//      refused to decide: after the ruling and the hold, settle approves both;
//   5. nothing else: a stranger still cannot approve or cancel on the account directly, and the gate's
//      address has no path to a request, a cut, a signed call or a configuration batch.
//
// The court's ruling is delivered by calling the court contract as Kleros's arbitrator contract, which a local
// copy allows. Juror drawing and voting are not part of this rehearsal; contracts/test/court/LeashDisputeFork.t.sol
// walks those.
import { readFileSync, writeFileSync } from 'node:fs';
import {
  GUARD_CONTROLLER_FUNCTION_SELECTORS,
  RUNTIME_RBAC_FUNCTION_SELECTORS,
  RUNTIME_RBAC_OPERATION_TYPES,
  TxAction,
  getOfficialAddress,
  roleConfigBatchExecutionParams,
} from '@bloxchain/sdk';
import { basicAccountAbi } from '@bloxchain/sdk/abi';
import { JsonRpcProvider } from 'ethers';
import { createWalletClient, getAddress, http, parseAbi, parseEther, toFunctionSelector, toHex, type Abi, type AbiFunction, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { courtExtraData, courtProblems, readCourt } from '../../src/court/chain.js';
import { ARBITRUM_SEPOLIA, COURT, DEPLOY_DEFAULTS, TEMPLATE_DATA_MAPPINGS } from '../../src/court/config.js';
import { checkComposedTemplate, composeTemplate, loadTemplateText, pageProblems, splitTemplate, type PublicLog } from '../../src/court/template.js';
import { BOOK_ABI, cutParams, handoverParams, raiseParams } from './lib/book.js';
import {
  BOOK_CALL_GAS,
  INNER_GAS,
  account,
  book,
  fund,
  network,
  request,
  roleGrant,
  runAll,
  settle as waitFor,
  signNew,
  step,
  txIdOf,
  verify,
  type Ctx,
  type Party,
  type StepRecord,
} from './lib/flow.js';
import {
  COURT_ABI,
  GATE_ABI,
  GATE_ROLE,
  SETTLE_GAS,
  checkGateRole,
  configureGateRole,
  court,
  courtArtifact,
  deployGate,
  errorName,
  fileHeldCase,
  gate,
  gateStatus,
  heldFiling,
  innerStatusOf,
  refusedSettle,
  settleHeld,
  settleRefusal,
} from './lib/gate.js';
import { rehearsalContext } from './lib/rehearsal-context.js';
import { JUDGEMENT_FIRST, JUDGEMENT_HEIR, OPERATIONS, SELECTORS, TIER_1, TIER_1_HALVED, TIER_2, operationType, type LeashValues } from './lib/values.js';

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const rpc = flag('--rpc') ?? 'http://127.0.0.1:4641';
const out = flag('--out');

/** The public log the court contract names on its case pages: the rehearsal log of docs/court-case.md, on Hedera testnet. */
const REHEARSAL_LOG: PublicLog = {
  network: 'testnet',
  governanceTopic: '0.0.11720552',
  callsTopic: '0.0.11720549',
  booksTopic: '0.0.11720550',
  agent: '0.0.11717768',
  owner: '0.0.11718525',
  arbitrator: '0.0.11718525',
};

const ctx = await rehearsalContext(rpc);
const node = <T>(method: string, params: unknown[]) => ctx.publicClient.request({ method: method as never, params: params as never }) as Promise<T>;
const setBalance = (address: Address, wei: bigint) => node('anvil_setBalance', [address, toHex(wei)]);

/** A wallet made for this run only, with test ETH set by the local node. */
async function party(): Promise<Party> {
  const key = privateKeyToAccount(generatePrivateKey());
  await setBalance(key.address, parseEther('5'));
  return { address: key.address, wallet: createWalletClient({ account: key, chain: ctx.chain, transport: http(rpc) }) };
}

const failures: string[] = [];
function expect(ok: boolean, what: string): void {
  ctx.say(`  ${ok ? 'ok' : 'WRONG'}: ${what}`);
  if (!ok) failures.push(what);
}

const leashTotal = async (): Promise<bigint> =>
  (await ctx.publicClient.readContract({ address: book(ctx), abi: BOOK_ABI, functionName: 'leash' })).maxTotalCents;
const judgement = async (): Promise<Hex> => ctx.publicClient.readContract({ address: book(ctx), abi: BOOK_ABI, functionName: 'judgement' });
const sameLeash = (total: bigint, values: LeashValues) => total === values.maxTotalCents;

// ---------- 1. the first run, the court contract, the gate and its role ----------

ctx.say('== 1. the first run, the court, the gate and its role');
await fund(ctx, parseEther('0.05'), parseEther('0.1'));
await runAll(ctx);
await verify(ctx);

const courtSide = await party(); // the agent's side at the court: deploys it and posts the bond
const challenger = await party();
const stranger = await party();

/** Deploys LeashDispute the way scripts/court-deploy.ts does: the same arguments, template and checks. */
async function deployCourt(): Promise<Address> {
  const provider = new JsonRpcProvider(rpc, ARBITRUM_SEPOLIA.chainId, { staticNetwork: true });
  const facts = await readCourt(provider);
  const problems = courtProblems(facts);
  if (problems.length > 0) throw new Error(`the court on the local copy is not as expected:\n- ${problems.join('\n- ')}`);
  ctx.say(`  Kleros court ${COURT.id}: version ${facts.version}, fee for ${COURT.jurors} jurors ${facts.arbitrationCost} wei`);
  const parts = splitTemplate(loadTemplateText(), COURT.policyUri, REHEARSAL_LOG);
  const page = pageProblems(parts, { chainId: ARBITRUM_SEPOLIA.chainId, arbitrator: ARBITRUM_SEPOLIA.klerosCore });
  if (page.length > 0) throw new Error(`the case page would not be right:\n- ${page.join('\n- ')}`);
  let address: Address | undefined;
  await step(ctx, 'courtDeploy', async () => {
    const art = courtArtifact();
    const hash = await courtSide.wallet.deployContract({
      abi: art.abi,
      bytecode: art.bytecode.object,
      args: [
        ARBITRUM_SEPOLIA.klerosCore,
        ARBITRUM_SEPOLIA.disputeTemplateRegistry,
        ARBITRUM_SEPOLIA.evidenceModule,
        courtExtraData(),
        courtSide.address,
        DEPLOY_DEFAULTS.bondPerCaseWei,
        DEPLOY_DEFAULTS.challengerDepositWei,
        DEPLOY_DEFAULTS.bondWithdrawalDelaySeconds,
        parts,
        TEMPLATE_DATA_MAPPINGS,
      ],
      account: courtSide.wallet.account!,
      chain: ctx.chain,
    });
    const { receipt, base } = await waitFor(ctx, hash);
    if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`the court contract did not deploy (${hash})`);
    address = getAddress(receipt.contractAddress);
    return { ...base, note: `LeashDispute ${address} deployed as court-deploy.ts deploys it, naming the rehearsal log on Hedera testnet.` };
  });
  // Three cases are filed below, and a "broke" ruling pays one bond out: three bonds' worth.
  await step(ctx, 'courtBond', async () => {
    const hash = await courtSide.wallet.writeContract({
      address: address!,
      abi: COURT_ABI,
      functionName: 'postBond',
      value: DEPLOY_DEFAULTS.bondPerCaseWei * 3n,
      account: courtSide.wallet.account!,
      chain: ctx.chain,
      gas: 200_000n,
    });
    const { receipt, base } = await waitFor(ctx, hash);
    if (receipt.status !== 'success') throw new Error(`posting the bond reverted (${hash})`);
    return { ...base, note: `The agent's side posted a bond of ${DEPLOY_DEFAULTS.bondPerCaseWei * 3n} wei, three cases' worth.` };
  });
  return address!;
}

const courtAddress = await deployCourt();
await deployGate(ctx, courtAddress);
// Before its role, the gate can read nothing on the account and settle nothing; status says so.
{
  const lines = await gateStatus(ctx, txIdOf(ctx, 'raiseOnHold'));
  for (const line of lines) ctx.say(`  ${line}`);
  expect(lines.some((l) => l.includes('holds no role')), 'before the role batch, status reports that the gate holds no role');
  expect((await settleRefusal(ctx, stranger.address, txIdOf(ctx, 'raiseOnHold'))) === 'NoPermission', 'before the role batch, settle is refused with NoPermission');
}
await configureGateRole(ctx);
for (const line of await checkGateRole(ctx)) ctx.say(`  gate role grant: ${line}`);
expect(true, `the gate's role is exactly four grants and holds the gate ${gate(ctx)} alone`);

// ---------- the requests and the cases, all before the clock moves ----------

ctx.say('== 2. a raise nobody challenged: refused during the hold');
const unchallenged = txIdOf(ctx, 'raiseOnHold'); // the first run left it on hold: back to tier 1
await refusedSettle(ctx, 'gateBeforeHoldEnds', stranger, unchallenged, 'BeforeReleaseTime', `A stranger asked the gate to settle request ${unchallenged} (nobody challenged it) before its hold ended. The account refused.`);

/** Delivers the court's ruling to the court contract as Kleros's arbitrator contract, which a local copy allows. */
async function deliverRuling(name: string, disputeId: bigint, ruling: bigint, note: string): Promise<StepRecord> {
  return step(ctx, name, async () => {
    const core = getAddress(ARBITRUM_SEPOLIA.klerosCore);
    const [, arbitrated, , ruled] = await ctx.publicClient.readContract({
      address: core,
      abi: parseAbi(['function disputes(uint256) view returns (uint96 courtID, address arbitrated, uint8 period, bool ruled, uint256 lastPeriodChange)']),
      functionName: 'disputes',
      args: [disputeId],
    });
    if (getAddress(arbitrated) !== court(ctx) || ruled) throw new Error(`dispute ${disputeId} at the Kleros court is not an open case of ${court(ctx)}`);
    await node('anvil_impersonateAccount', [core]);
    try {
      const asCourt = createWalletClient({ chain: ctx.chain, transport: http(rpc) });
      const hash = await asCourt.writeContract({ address: court(ctx), abi: COURT_ABI, functionName: 'rule', args: [disputeId, ruling], account: core, chain: ctx.chain, gas: 500_000n });
      const { receipt, base } = await waitFor(ctx, hash);
      if (receipt.status !== 'success') throw new Error(`the ruling reverted (${hash})`);
      return { ...base, note };
    } finally {
      await node('anvil_stopImpersonatingAccount', [core]);
    }
  });
}

const disputeOf = async (txId: bigint): Promise<bigint> => {
  const id = await ctx.publicClient.readContract({ address: gate(ctx), abi: GATE_ABI, functionName: 'requestIdOf', args: [txId] });
  const [, , disputeId] = await ctx.publicClient.readContract({ address: court(ctx), abi: COURT_ABI, functionName: 'requestStatus', args: [id] });
  return disputeId;
};

ctx.say('== 3. a challenged raise the court finds broken');
const toBreak = BigInt(
  (await request(ctx, 'gateRaiseToBreak', 'raise', raiseParams(TIER_2), 'The agent asked for tier 2 ($1,000). The request went on hold.')).txId!,
);
// What the jurors would read for a held request, built from the court contract's own template parts.
{
  const filing = await heldFiling(ctx, toBreak, 'probe', []);
  const parts = await Promise.all([0, 1, 2, 3, 4, 5, 6].map((i) =>
    ctx.publicClient.readContract({ address: court(ctx), abi: parseAbi(['function templatePart(uint256) view returns (string)']), functionName: 'templatePart', args: [BigInt(i)] }),
  ));
  const details = checkComposedTemplate(
    composeTemplate(parts as [string, string, string, string, string, string, string], {
      requestId: filing.requestId,
      messageNumber: filing.messageNumber,
      messageTime: filing.messageTime,
      promise: filing.promiseText,
      inForceAt: filing.inForceAt,
      deadline: filing.deadline,
    }),
    { chainId: ARBITRUM_SEPOLIA.chainId, arbitrator: ARBITRUM_SEPOLIA.klerosCore },
  );
  const caseLines = details.description.split('\n').filter((l) => l.startsWith('- ') && /Request id|sequence number|HashScan|promise, as quoted|into force|window ends/.test(l));
  ctx.say(`  the case page a held request makes passes the court site's checks; its case lines:`);
  for (const l of caseLines) ctx.say(`    ${l}`);
}
await fileHeldCase(ctx, 'gateCaseBroke', challenger, toBreak, 'The agent asked for tier 2 one day after the owner cut it to half of tier 1; the challenger says the request should not go through.');
const disputeBroke = await disputeOf(toBreak);
await refusedSettle(ctx, 'gateInCourtBroke', stranger, toBreak, 'InCourt', `A stranger asked the gate to settle request ${toBreak} while its case ran. The gate refused.`);
await deliverRuling('courtRulesBroke', disputeBroke, 2n, `The court ruled "broke" (2) in dispute ${disputeBroke}, delivered as the Kleros court's contract.`);
await settleHeld(ctx, 'gateCancelsBroken', stranger, toBreak, 'CANCELLED', `A stranger asked the gate to settle request ${toBreak}, during its hold, after the "broke" ruling.`);
expect(sameLeash(await leashTotal(), TIER_1_HALVED), `request ${toBreak} cancelled during its hold and the leash unchanged at $${Number(TIER_1_HALVED.maxTotalCents) / 100}`);
expect((await settleRefusal(ctx, stranger.address, toBreak)) === 'NotPending', `a second settle of request ${toBreak} is refused with NotPending`);

ctx.say('== 4. a challenged raise the court keeps, and a challenged handover it refuses to decide');
const toKeep = BigInt(
  (await request(ctx, 'gateRaiseToKeep', 'raise', raiseParams(TIER_2), 'The agent asked for tier 2 ($1,000) again. The request went on hold.')).txId!,
);
await fileHeldCase(ctx, 'gateCaseKept', challenger, toKeep, 'The agent asked for tier 2 again; the challenger says the request should not go through.');
const disputeKept = await disputeOf(toKeep);
await refusedSettle(ctx, 'gateInCourtKept', stranger, toKeep, 'InCourt', `A stranger asked the gate to settle request ${toKeep} while its case ran. The gate refused.`);
await deliverRuling('courtRulesKept', disputeKept, 1n, `The court ruled "kept" (1) in dispute ${disputeKept}, delivered as the Kleros court's contract.`);
await refusedSettle(ctx, 'gateKeptBeforeHoldEnds', stranger, toKeep, 'BeforeReleaseTime', `After the "kept" ruling, a stranger asked the gate to settle request ${toKeep} before its hold ended. The account refused.`);

const heir = BigInt(
  (await request(ctx, 'gateHandover', 'handover', handoverParams(JUDGEMENT_FIRST), 'The agent proposed handing the seat back to the earlier judgement version. The proposal went on hold.')).txId!,
);
await fileHeldCase(ctx, 'gateCaseRefused', challenger, heir, 'The agent proposed an earlier judgement version; the challenger says the handover should not go through.');
const disputeRefused = await disputeOf(heir);
await deliverRuling('courtRefuses', disputeRefused, 0n, `The court refused to arbitrate (0) in dispute ${disputeRefused}, delivered as the Kleros court's contract.`);

// ---------- the clock moves past every hold ----------

const lastRelease = (
  await Promise.all(
    [unchallenged, toKeep, heir].map((txId) =>
      ctx.publicClient.readContract({ address: gate(ctx), abi: GATE_ABI, functionName: 'preview', args: [txId] }).then(([, , releaseTime]) => releaseTime),
    ),
  )
).reduce((a, b) => (a > b ? a : b));
await node('evm_setNextBlockTimestamp', [toHex(lastRelease + 1n)]);
await node('evm_mine', []);
ctx.say(`== the local clock moved past every hold (to ${new Date(Number(lastRelease + 1n) * 1000).toISOString()})`);
for (const txId of [unchallenged, toKeep, heir]) for (const line of await gateStatus(ctx, txId)) ctx.say(`  ${line}`);

// ---------- 5. nothing else ----------

ctx.say('== 5. the gate has no other path, and a stranger still has none');
const acct = account(ctx);
/** Sends a call to the account that must be refused, so the refusal is on the chain. Tried first; sent only if refused as expected. */
async function refusedAccountCall(name: string, who: Party, functionName: 'approveTimeLockExecution' | 'cancelTimeLockExecution', txId: bigint, expected: string, note: string): Promise<void> {
  await step(ctx, name, async () => {
    let why: string | undefined;
    try {
      await ctx.publicClient.simulateContract({ address: acct, abi: basicAccountAbi, functionName, args: [txId] as never, account: who.address });
    } catch (caught) {
      why = errorName(caught);
    }
    if (why !== expected) throw new Error(`${name}: ${why === undefined ? 'would go through' : `refused with ${why}`}, expected ${expected}; nothing sent`);
    const hash = await who.wallet.writeContract({ address: acct, abi: basicAccountAbi as Abi, functionName, args: [txId], account: who.wallet.account!, chain: ctx.chain, gas: 800_000n });
    const { receipt, base } = await waitFor(ctx, hash);
    if (receipt.status !== 'reverted') throw new Error(`${name}: the call went through (${hash})`);
    return { ...base, error: why, note };
  });
}
await refusedAccountCall('strangerApproves', stranger, 'approveTimeLockExecution', unchallenged, 'NoPermission', `After the hold, a stranger asked the account itself to approve request ${unchallenged}. The account refused.`);
await refusedAccountCall('strangerCancels', stranger, 'cancelTimeLockExecution', toKeep, 'NoPermission', `A stranger asked the account itself to cancel request ${toKeep}. The account refused.`);

// The gate is a contract: on the real network nobody can send from its address. On the local copy a call can
// be made as it, and each path outside its role is refused by the account.
const asGate = gate(ctx);
async function refusedAsGate(what: string, call: () => Promise<unknown>): Promise<void> {
  let why: string | undefined;
  try {
    await call();
  } catch (caught) {
    why = errorName(caught);
  }
  expect(why !== undefined, `as the gate, ${what}: refused${why ? ` with ${why}` : ' (it went through!)'}`);
}
const sim = (functionName: string, args: readonly unknown[]) =>
  ctx.publicClient.simulateContract({ address: acct, abi: basicAccountAbi as Abi, functionName, args: args as never, account: asGate, gas: BOOK_CALL_GAS });
const sel = GUARD_CONTROLLER_FUNCTION_SELECTORS;
await refusedAsGate('request a raise (executeWithTimeLock)', () =>
  sim('executeWithTimeLock', [book(ctx), 0n, SELECTORS.raise, raiseParams(TIER_2), INNER_GAS, operationType(OPERATIONS.raise)]),
);
await refusedAsGate('request a handover (executeWithTimeLock)', () =>
  sim('executeWithTimeLock', [book(ctx), 0n, SELECTORS.handover, handoverParams(JUDGEMENT_HEIR), INNER_GAS, operationType(OPERATIONS.handover)]),
);
await refusedAsGate('request a cut (executeWithTimeLock)', () =>
  sim('executeWithTimeLock', [book(ctx), 0n, SELECTORS.cut, cutParams(TIER_1_HALVED), INNER_GAS, operationType(OPERATIONS.cut)]),
);
const signedCut = await signNew(ctx, ctx.agent, sel.REQUEST_AND_APPROVE_EXECUTION_SELECTOR, book(ctx), INNER_GAS, operationType(OPERATIONS.cut), SELECTORS.cut, cutParams({ ...TIER_1, maxTotalCents: 40_000n, maxGradeACents: 40_000n }));
await refusedAsGate("submit the agent's signed cut (requestAndApproveExecution)", () => sim('requestAndApproveExecution', [signedCut]));
const rbacDefinitions = getOfficialAddress(network(ctx), 'RuntimeRBACDefinitions');
const signedRoleBatch = await signNew(
  ctx,
  ctx.owner,
  RUNTIME_RBAC_FUNCTION_SELECTORS.ROLE_CONFIG_BATCH_META_SELECTOR,
  acct,
  0n,
  RUNTIME_RBAC_OPERATION_TYPES.ROLE_CONFIG_BATCH,
  RUNTIME_RBAC_FUNCTION_SELECTORS.ROLE_CONFIG_BATCH_EXECUTE_SELECTOR,
  roleConfigBatchExecutionParams(ctx.publicClient, rbacDefinitions, [roleGrant(ctx, GATE_ROLE, SELECTORS.cut, [TxAction.EXECUTE_META_REQUEST_AND_APPROVE])]),
);
await refusedAsGate("submit an owner-signed role batch that would widen its own role (roleConfigBatchRequestAndApprove)", () => sim('roleConfigBatchRequestAndApprove', [signedRoleBatch]));
// The compiled gate's whole external surface, and the scripts' interface checked against it.
const compiled = JSON.parse(readFileSync(new URL('../out/CourtGate.sol/CourtGate.json', import.meta.url), 'utf8')) as { methodIdentifiers: Record<string, string> };
const surface = Object.keys(compiled.methodIdentifiers).sort();
expect(surface.join(' ') === 'account() court() preview(uint256) requestIdOf(uint256) settle(uint256)', `the compiled gate's only functions are ${surface.join(', ')}: three reads, the view preview and settle`);
const declared = (GATE_ABI as Abi).filter((i) => i.type === 'function').map((i) => toFunctionSelector(i as AbiFunction).slice(2));
expect(declared.length === surface.length && declared.every((s) => Object.values(compiled.methodIdentifiers).includes(s)), "the scripts' gate interface matches the compiled gate");

// ---------- 2 and 4, after the hold ----------

ctx.say('== 2. (after the hold) the unchallenged raise passes, settled by a stranger');
// Anyone may settle, with any gas. The least gas at which a settle goes through must still run the book's
// call in full; if the account could be made to record FAILED, a stranger could spoil a ripe request.
{
  const least = await ctx.publicClient.estimateContractGas({ address: gate(ctx), abi: GATE_ABI, functionName: 'settle', args: [unchallenged], account: stranger.address });
  const tries = [least, least - 1n, least - 5_000n, least - 20_000n, (least * 9n) / 10n, (least * 3n) / 4n, least / 2n];
  const outcomes: string[] = [];
  for (const gas of tries) {
    const snap = await node<Hex>('evm_snapshot', []);
    try {
      const hash = await stranger.wallet.writeContract({ address: gate(ctx), abi: GATE_ABI, functionName: 'settle', args: [unchallenged], account: stranger.wallet.account!, chain: ctx.chain, gas });
      const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash });
      outcomes.push(`${gas}: ${receipt.status === 'success' ? `went through, account recorded ${innerStatusOf(ctx, receipt)}` : 'reverted whole'}`);
      if (receipt.status === 'success' && innerStatusOf(ctx, receipt) !== 'COMPLETED') failures.push(`settle with ${gas} gas left the request ${innerStatusOf(ctx, receipt)}`);
    } finally {
      await node('evm_revert', [snap]);
    }
  }
  ctx.say(`  least gas for a settle: ${least}; tried on a snapshot each:`);
  for (const o of outcomes) ctx.say(`    ${o}`);
  expect(!outcomes.some((o) => o.includes('FAILED')), 'no gas amount lets a settle through with the book call starved');
}
await settleHeld(ctx, 'gateApprovesUnchallenged', stranger, unchallenged, 'COMPLETED', `After the hold, a stranger asked the gate to settle request ${unchallenged}, which nobody challenged.`);
expect(sameLeash(await leashTotal(), TIER_1), `request ${unchallenged} approved and the leash raised to $${Number(TIER_1.maxTotalCents) / 100}`);

ctx.say('== 4. (after the hold) the kept raise and the refused handover pass');
await settleHeld(ctx, 'gateApprovesKept', stranger, toKeep, 'COMPLETED', `After the "kept" ruling and the hold, a stranger asked the gate to settle request ${toKeep}.`);
expect(sameLeash(await leashTotal(), TIER_2), `request ${toKeep} approved and the leash raised to $${Number(TIER_2.maxTotalCents) / 100}`);
await settleHeld(ctx, 'gateApprovesRefused', stranger, heir, 'COMPLETED', `After the court refused to arbitrate and the hold ended, a stranger asked the gate to settle request ${heir}.`);
expect((await judgement()).toLowerCase() === JUDGEMENT_FIRST.toLowerCase(), `request ${heir} approved and the seat handed to ${JUDGEMENT_FIRST.slice(0, 10)}...`);
for (const txId of [unchallenged, toBreak, toKeep, heir]) {
  const why = await settleRefusal(ctx, stranger.address, txId);
  expect(why === 'NotPending', `settle of request ${txId} again is refused with ${why}`);
}

// ---------- the record ----------

ctx.say('== steps');
for (const [name, s] of Object.entries(ctx.record.steps)) {
  ctx.say(`  ${name.padEnd(26)} ${s.status.padEnd(8)} gas ${String(s.gasUsed).padStart(9)}  ${s.inner ?? s.error ?? ''}  ${s.tx}`);
}
const gateSteps = Object.entries(ctx.record.steps).filter(([name]) => /^(gate|court|stranger)/.test(name));
ctx.say(`gas used by the gate's steps: ${gateSteps.reduce((sum, [, s]) => sum + s.gasUsed, 0)}; by all steps: ${Object.values(ctx.record.steps).reduce((sum, s) => sum + s.gasUsed, 0)}`);
if (out) writeFileSync(out, `${JSON.stringify({ ...ctx.record, rpc, courtSide: courtSide.address, challenger: challenger.address, stranger: stranger.address }, null, 2)}\n`);
if (failures.length > 0) {
  console.error(`REHEARSAL FAILED:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
ctx.say('rehearsal passed');
