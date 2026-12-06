// A court instance for requests that are still on hold: the same compiled LeashDispute as the main project,
// deployed with a case page written for this use (court/held-request-template.json). The question on the
// page is whether a held request should be stopped before it takes effect; answer 2 ("Stop it") is the
// contract's "broke", which makes the court gate cancel, and answer 1 ("Let it pass") is "kept".
//
// The agent's wallet is the agent's side at this court: it deploys the contract and posts the bond. The page
// names the demo log on Hedera testnet (its topics and its accounts, from the relay record), never the main
// project's logs.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeDeployData, formatEther, formatGwei, getAddress, parseAbi, type Address, type Hex } from 'viem';
import { KLEROS_CORE_ABI } from '../../../src/court/abi.js';
import { courtExtraData, courtProblems, type CourtFacts } from '../../../src/court/chain.js';
import { ARBITRUM_SEPOLIA, COURT, DEPLOY_DEFAULTS, TEMPLATE_DATA_MAPPINGS } from '../../../src/court/config.js';
import {
  checkPublicLog,
  composeTemplate,
  LONGEST_FIELDS,
  PAGE_LIMITS,
  pageProblems,
  splitTemplate,
  type PublicLog,
  type TemplateParts,
} from '../../../src/court/template.js';
import { account, book, settle as waitFor, step, type Ctx } from './flow.js';
import { COURT_ABI, courtArtifact, type GateRecord } from './gate.js';
import { NETWORK, topicsOf } from './hedera-side.js';
import { rolesOf, type RelayRecord } from './relay.js';

export const HELD_TEMPLATE_FILE = fileURLToPath(new URL('../../court/held-request-template.json', import.meta.url));
export const POLICY_PAGE = 'https://github.com/mani99brar/stakeout/blob/main/POLICY.md';

/** Where the real run records the court instance. A rehearsal passes a file of its own. */
export const HELD_COURT_FILE = fileURLToPath(new URL('../../deployments/held-court.arbitrum-sepolia.json', import.meta.url));

/** postBond() is one storage write and one event. Not a live estimate before the contract exists. */
export const POST_BOND_GAS = 120_000n;

const READS_ABI = parseAbi([
  'function templatePart(uint256) view returns (string)',
  'function arbitratorExtraData() view returns (bytes)',
  'function templateRegistry() view returns (address)',
  'function evidenceModule() view returns (address)',
  'function bondWithdrawalDelay() view returns (uint256)',
  'function templateDataMappings() view returns (string)',
]);
const CORE_ABI = parseAbi(KLEROS_CORE_ABI);

// ---------- the page ----------

/** The demo log as the relay record names it, checked against the demo log's own topic file. */
export function demoPublicLog(relay: RelayRecord): PublicLog {
  const roles = rolesOf(relay);
  const topics = relay.hedera.topics;
  if (!topics) throw new Error('the relay record names no topics yet');
  const files = topicsOf('demo');
  if (files.approvals !== topics.approvals || files.calls !== topics.calls || files.books !== topics.books)
    throw new Error("the relay record and the demo log's topic file name different topics");
  return checkPublicLog({
    network: NETWORK,
    agent: roles.agent,
    owner: roles.owner,
    arbitrator: roles.arbitrator,
    governanceTopic: topics.approvals,
    callsTopic: topics.calls,
    booksTopic: topics.books,
  });
}

export interface HeldPage {
  log: PublicLog;
  account: Address;
  book: Address;
  bondPerCase: bigint;
  deposit: bigint;
  policyUri: string;
}

/** The page cut into the seven parts the contract stores: this folder's names filled in first, then the log's. */
export function heldPageParts(page: HeldPage): TemplateParts {
  let text = JSON.stringify(JSON.parse(readFileSync(HELD_TEMPLATE_FILE, 'utf8')));
  const own: [string, string][] = [
    ['%ACCOUNT%', getAddress(page.account)],
    ['%BOOK%', getAddress(page.book)],
    ['%ARBISCAN%', ARBITRUM_SEPOLIA.explorer],
    ['%POLICY_PAGE%', POLICY_PAGE],
    ['%BOND%', formatEther(page.bondPerCase)],
    ['%DEPOSIT%', formatEther(page.deposit)],
  ];
  for (const [mark, value] of own) {
    if (!text.includes(mark)) throw new Error(`the held-request page must hold ${mark}`);
    text = text.split(mark).join(value);
  }
  return splitTemplate(text, page.policyUri, page.log);
}

const COURT_SITE = { chainId: ARBITRUM_SEPOLIA.chainId, arbitrator: ARBITRUM_SEPOLIA.klerosCore };

/** The checks court-deploy.ts runs on a page, plus this page's own two answers. Empty means it is right. */
export function heldPageProblems(parts: TemplateParts): string[] {
  const problems = pageProblems(parts, COURT_SITE);
  const longest = JSON.parse(composeTemplate(parts, LONGEST_FIELDS)) as { answers: { title: string }[]; question: string };
  const titles = longest.answers.map((a) => a.title).join(' / ');
  if (titles !== 'Let it pass / Stop it') problems.push(`the answers are ${titles}, expected Let it pass / Stop it`);
  return problems;
}

export const pageDigest = (parts: TemplateParts): string => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// ---------- the Kleros court, read with this run's client ----------

export async function readKlerosCourt(ctx: Ctx): Promise<CourtFacts> {
  const read = <T>(functionName: 'version' | 'paused' | 'courts' | 'isSupported' | 'arbitrationCost', args: readonly unknown[] = []) =>
    ctx.publicClient.readContract({ address: ARBITRUM_SEPOLIA.klerosCore, abi: CORE_ABI, functionName, args: args as never }) as Promise<T>;
  const [version, paused, court, kitSupported, arbitrationCost] = await Promise.all([
    read<string>('version'),
    read<boolean>('paused'),
    read<readonly [bigint, boolean, bigint, bigint, bigint, bigint, boolean]>('courts', [COURT.id]),
    read<boolean>('isSupported', [COURT.id, COURT.disputeKit]),
    read<bigint>('arbitrationCost', [courtExtraData()]),
  ]);
  return { version, paused, feeForJuror: court[4], disabled: court[6], kitSupported, arbitrationCost };
}

// ---------- deploying ----------

export interface HeldCourtOptions {
  send: boolean;
  /** How many cases' worth of bond the agent's side posts right after the deployment. */
  cases: bigint;
  bondPerCase?: bigint;
  deposit?: bigint;
  delaySeconds?: bigint;
  relay: RelayRecord;
  /** The file the court instance is written to: HELD_COURT_FILE in the real run. */
  recordFile: string;
}

export interface HeldCourtRecord {
  chainId: number;
  court: Address;
  deployTx: Hex;
  bondTxs: Hex[];
  agentSide: Address;
  bondPerCaseWei: string;
  challengerDepositWei: string;
  bondWithdrawalDelaySeconds: string;
  policyUri: string;
  policyPage: string;
  account: Address;
  book: Address;
  publicLog: PublicLog;
  templateFile: string;
  pageSha256: string;
  deployedAt: string;
}

export type HeldGateRecord = GateRecord & { heldCourt?: Address };
const rec = (ctx: Ctx): HeldGateRecord => ctx.record as HeldGateRecord;

export interface HeldCourtPlan {
  parts: TemplateParts;
  data: Hex;
  initcodeBytes: number;
  agentSide: Address;
  bondPerCase: bigint;
  deposit: bigint;
  delaySeconds: bigint;
  arbitrationCost: bigint;
  deployGas: bigint;
  gasPrice: bigint;
  balance: bigint;
  /** What the agent's wallet spends for the deployment and a bond for `cases` cases, at the gas price read now. */
  costFor: (cases: bigint) => bigint;
  lines: string[];
}

/** Reads the court, builds the page and the creation data, and prices them. Sends nothing. */
export async function planHeldCourt(ctx: Ctx, opts: HeldCourtOptions): Promise<HeldCourtPlan> {
  const bondPerCase = opts.bondPerCase ?? DEPLOY_DEFAULTS.bondPerCaseWei;
  const deposit = opts.deposit ?? DEPLOY_DEFAULTS.challengerDepositWei;
  const delaySeconds = opts.delaySeconds ?? DEPLOY_DEFAULTS.bondWithdrawalDelaySeconds;
  if (bondPerCase === 0n || deposit === 0n) throw new Error('the bond per case and the deposit must be above zero');
  if (opts.cases < 1n) throw new Error('post a bond for at least one case');
  const lines: string[] = [];

  const facts = await readKlerosCourt(ctx);
  lines.push(`Kleros court ${COURT.id} on Arbitrum Sepolia: core ${ARBITRUM_SEPOLIA.klerosCore} version ${facts.version}; fee for ${COURT.jurors} jurors ${formatEther(facts.arbitrationCost)} ETH`);
  const problems = courtProblems(facts);
  if (problems.length > 0) throw new Error(`not deploying:\n- ${problems.join('\n- ')}`);
  if (facts.version !== '0.10.0') lines.push(`WARNING: written against court version 0.10.0; the court reports ${facts.version}`);
  if (bondPerCase <= facts.arbitrationCost) lines.push('WARNING: the bond per case does not exceed the court fee, so a winning challenger would not be made whole');

  const log = demoPublicLog(opts.relay);
  const agentSide = getAddress(ctx.agent.address);
  const parts = heldPageParts({ log, account: account(ctx), book: book(ctx), bondPerCase, deposit, policyUri: COURT.policyUri });
  const pageTrouble = heldPageProblems(parts);
  if (pageTrouble.length > 0) throw new Error(`not deploying: the case page would not be right:\n- ${pageTrouble.join('\n- ')}`);
  const longest = Buffer.byteLength(composeTemplate(parts, LONGEST_FIELDS), 'utf8');
  lines.push(`case page: ${parts.join('').length} characters of fixed text; at most ${longest} bytes with the longest filing (limit ${PAGE_LIMITS.templateBytes})`);

  const artifact = courtArtifact();
  const data = encodeDeployData({
    abi: artifact.abi,
    bytecode: artifact.bytecode.object,
    args: [
      ARBITRUM_SEPOLIA.klerosCore,
      ARBITRUM_SEPOLIA.disputeTemplateRegistry,
      ARBITRUM_SEPOLIA.evidenceModule,
      courtExtraData(),
      agentSide,
      bondPerCase,
      deposit,
      delaySeconds,
      parts,
      TEMPLATE_DATA_MAPPINGS,
    ],
  });
  const initcodeBytes = (data.length - 2) / 2;
  if (initcodeBytes > PAGE_LIMITS.initcodeBytes) throw new Error(`not deploying: the creation data is ${initcodeBytes} bytes, over the ${PAGE_LIMITS.initcodeBytes} a chain accepts`);
  lines.push(`creation data: ${initcodeBytes} bytes (limit ${PAGE_LIMITS.initcodeBytes})`);
  lines.push(
    `constructor: arbitrator ${ARBITRUM_SEPOLIA.klerosCore}, registry ${ARBITRUM_SEPOLIA.disputeTemplateRegistry}, evidence ${ARBITRUM_SEPOLIA.evidenceModule}, ` +
      `court ${COURT.id} / ${COURT.jurors} jurors / kit ${COURT.disputeKit}, agent's side ${agentSide} (the agent's wallet), bond per case ${formatEther(bondPerCase)} ETH, ` +
      `deposit ${formatEther(deposit)} ETH, withdrawal wait ${delaySeconds} s, policy ${COURT.policyUri}`,
  );
  lines.push(
    `the page names Hedera ${log.network}: agent ${log.agent}, owner ${log.owner}, arbitrator ${log.arbitrator}, governance topic ${log.governanceTopic}, ` +
      `calls topic ${log.callsTopic}, books topic ${log.booksTopic}; the governed account ${account(ctx)} and the leash book ${book(ctx)}`,
  );

  const [deployGas, gasPrice, balance] = await Promise.all([
    ctx.publicClient.estimateGas({ account: agentSide, data }),
    ctx.publicClient.getGasPrice(),
    ctx.publicClient.getBalance({ address: agentSide }),
  ]);
  const costFor = (cases: bigint): bigint => (deployGas + POST_BOND_GAS) * gasPrice + bondPerCase * cases;
  lines.push(`gas: deployment ${deployGas} (estimated now), bond ${POST_BOND_GAS} (not a live estimate), at ${formatGwei(gasPrice)} gwei`);
  for (const n of [1n, 2n]) {
    const need = costFor(n);
    lines.push(`${n} case${n === 1n ? '' : 's'}: ${formatEther(need)} ETH (bond ${formatEther(bondPerCase * n)}, gas ${formatEther(need - bondPerCase * n)}); the agent's wallet ${agentSide} holds ${formatEther(balance)}: ${balance >= need ? 'enough' : `short by ${formatEther(need - balance)}`}`);
  }
  return { parts, data, initcodeBytes, agentSide, bondPerCase, deposit, delaySeconds, arbitrationCost: facts.arbitrationCost, deployGas, gasPrice, balance, costFor, lines };
}

const readParts = (ctx: Ctx, address: Address): Promise<string[]> =>
  Promise.all([0n, 1n, 2n, 3n, 4n, 5n, 6n].map((i) => ctx.publicClient.readContract({ address, abi: READS_ABI, functionName: 'templatePart', args: [i] })));

/**
 * The court instance: a dry run unless `send`. With `send`, the agent's wallet deploys it, the contract is read
 * back, and only then the bond is posted. Each is a step of the run record; the instance goes to `recordFile`.
 */
export async function deployHeldCourt(ctx: Ctx, opts: HeldCourtOptions): Promise<{ plan: HeldCourtPlan; court?: Address; record?: HeldCourtRecord }> {
  const plan = await planHeldCourt(ctx, opts);
  for (const line of plan.lines) ctx.say(line);
  if (!opts.send) {
    ctx.say('dry run: nothing was sent');
    return { plan };
  }
  const bond = plan.bondPerCase * opts.cases;
  if (!ctx.record.steps.heldCourtDeploy && plan.balance < plan.costFor(opts.cases))
    throw new Error(`the agent's wallet holds ${formatEther(plan.balance)} ETH, and the deployment and a bond for ${opts.cases} case(s) need ${formatEther(plan.costFor(opts.cases))}`);

  await step(ctx, 'heldCourtDeploy', async () => {
    // Estimated with a margin: on Arbitrum the estimate includes posting the data to Ethereum, which moves with its fees.
    const hash = await ctx.agent.wallet.sendTransaction({ data: plan.data, gas: (plan.deployGas * 5n) / 4n, account: ctx.agent.wallet.account!, chain: ctx.chain });
    const { receipt, base } = await waitFor(ctx, hash);
    if (receipt.status !== 'success' || !receipt.contractAddress) throw new Error(`the court did not deploy (${hash})`);
    rec(ctx).heldCourt = getAddress(receipt.contractAddress);
    return { ...base, note: `Court for held requests ${receipt.contractAddress} deployed by the agent's wallet (the agent's side), page ${pageDigest(plan.parts).slice(0, 16)}.` };
  });
  const court = rec(ctx).heldCourt;
  if (!court) throw new Error('the deployment step is recorded but the court address is not');
  await checkHeldCourt(ctx, court, opts.relay, plan.parts);

  const bondSteps: Hex[] = [];
  await step(ctx, 'heldCourtBond', async () => {
    const hash = await ctx.agent.wallet.writeContract({ address: court, abi: COURT_ABI, functionName: 'postBond', value: bond, account: ctx.agent.wallet.account!, chain: ctx.chain, gas: POST_BOND_GAS * 2n });
    const { receipt, base } = await waitFor(ctx, hash);
    if (receipt.status !== 'success') throw new Error(`posting the bond reverted (${hash})`);
    return { ...base, note: `The agent's side posted a bond of ${formatEther(bond)} ETH (${opts.cases} case(s) at ${formatEther(plan.bondPerCase)}).` };
  });
  bondSteps.push(ctx.record.steps.heldCourtBond!.tx);
  const freeBond = await ctx.publicClient.readContract({ address: court, abi: COURT_ABI, functionName: 'freeBond' });
  ctx.say(`court ${court}: free bond ${formatEther(freeBond)} ETH, enough for ${freeBond / plan.bondPerCase} case(s)`);

  const record: HeldCourtRecord = {
    chainId: ARBITRUM_SEPOLIA.chainId,
    court,
    deployTx: ctx.record.steps.heldCourtDeploy!.tx,
    bondTxs: bondSteps,
    agentSide: plan.agentSide,
    bondPerCaseWei: plan.bondPerCase.toString(),
    challengerDepositWei: plan.deposit.toString(),
    bondWithdrawalDelaySeconds: plan.delaySeconds.toString(),
    policyUri: COURT.policyUri,
    policyPage: POLICY_PAGE,
    account: account(ctx),
    book: book(ctx),
    publicLog: demoPublicLog(opts.relay),
    templateFile: 'governed/court/held-request-template.json',
    pageSha256: pageDigest(plan.parts),
    deployedAt: ctx.record.steps.heldCourtDeploy!.at,
  };
  writeFileSync(opts.recordFile, `${JSON.stringify(record, null, 2)}\n`);
  return { plan, court, record };
}

/** The court instance recorded in `file`. */
export function readHeldCourtRecord(file: string): HeldCourtRecord {
  return JSON.parse(readFileSync(file, 'utf8')) as HeldCourtRecord;
}

/**
 * Checks that `address` is a court instance for held requests on this account: the Kleros court and the
 * registry and evidence module the project uses, court 8 with three jurors, and the held-request page for
 * this account, book and demo log, part by part. The gate is immutable, so it is deployed only for such a court.
 */
export async function checkHeldCourt(ctx: Ctx, address: Address, relay: RelayRecord, expected?: TemplateParts): Promise<void> {
  const code = await ctx.publicClient.getCode({ address });
  if (!code || code === '0x') throw new Error(`there is no contract at ${address}`);
  const read = <T>(abi: typeof COURT_ABI | typeof READS_ABI, functionName: string) =>
    ctx.publicClient.readContract({ address, abi, functionName: functionName as never }) as Promise<T>;
  const [arbitrator, registry, evidence, extra, bondPerCase, deposit, mappings] = await Promise.all([
    read<Address>(COURT_ABI, 'arbitrator'),
    read<Address>(READS_ABI, 'templateRegistry'),
    read<Address>(READS_ABI, 'evidenceModule'),
    read<Hex>(READS_ABI, 'arbitratorExtraData'),
    read<bigint>(COURT_ABI, 'bondPerCase'),
    read<bigint>(COURT_ABI, 'challengerDeposit'),
    read<string>(READS_ABI, 'templateDataMappings'),
  ]);
  const problems: string[] = [];
  if (getAddress(arbitrator) !== getAddress(ARBITRUM_SEPOLIA.klerosCore)) problems.push(`it answers to ${arbitrator}`);
  if (getAddress(registry) !== getAddress(ARBITRUM_SEPOLIA.disputeTemplateRegistry)) problems.push(`its template registry is ${registry}`);
  if (getAddress(evidence) !== getAddress(ARBITRUM_SEPOLIA.evidenceModule)) problems.push(`its evidence module is ${evidence}`);
  if (extra.toLowerCase() !== courtExtraData().toLowerCase()) problems.push('its extra data does not name court 8 with three jurors');
  if (mappings !== TEMPLATE_DATA_MAPPINGS) problems.push('it runs data mappings');
  const parts = expected ?? heldPageParts({ log: demoPublicLog(relay), account: account(ctx), book: book(ctx), bondPerCase, deposit, policyUri: COURT.policyUri });
  const stored = await readParts(ctx, address);
  const differs = stored.findIndex((p, i) => p !== parts[i]);
  if (differs >= 0) problems.push(`its case page differs from the held-request page for this account from part ${differs} on`);
  if (problems.length > 0) throw new Error(`${address} is not the court for held requests on account ${account(ctx)}: ${problems.join('; ')}`);
}

/** The seven parts the court instance stores. */
export async function storedPage(ctx: Ctx, address: Address): Promise<TemplateParts> {
  return (await readParts(ctx, address)) as TemplateParts;
}

