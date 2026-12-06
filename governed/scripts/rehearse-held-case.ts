// A rehearsal of the real sequence for a court case about a held request, on a local copy of Arbitrum
// Sepolia with keys made for this run only. The Hedera side is the real demo log, read from the testnet
// mirror node; nothing is written to it.
//
//   anvil --fork-url https://sepolia-rollup.arbitrum.io/rpc --port 4641 --host 127.0.0.1 --hardfork cancun --gas-limit 200000000
//   (cd ../contracts && forge build) && forge build
//   npx tsx scripts/rehearse-held-case.ts [--rpc http://127.0.0.1:4641] [--out record.json] [--page page.json]
//
// In the order of the real run:
//   1. the first run; then what the real account went through after it: request 7 cancelled by the owner,
//      request 8 (the relay's tier 2 raise, its exact arguments) approved early, and request 9 opened with the
//      exact arguments the relay recorded for the agent's tier 3 request (Hedera message #4). The local
//      account gets the same request numbers as the real one;
//   2. the court instance for held requests: a dry run that sends nothing, then the deployment by the agent's
//      wallet, read back, and its bond; the gate deployed for it, and its role batch;
//   3. the filing about request 9: a dry run, then the real filing. The Hedera fields come from the agent's
//      message on the demo topic, read through the relay's functions, its digest checked against the relay's;
//      a record whose digest or arguments do not match is refused. While the case runs, settle is refused (InCourt);
//   4. both endings, from one snapshot, the ruling delivered as the Kleros court's contract: "Stop it" (2), and
//      the gate cancels at once; "Let it pass" (1), and settle is refused (BeforeReleaseTime) until the hold
//      ends, then approves;
//   5. the undo: the gate taken out of its role, every settle refused (NoPermission), and a second batch that
//      seats it again, after which it settles.
//
// The relay's record is copied in memory and pointed at the local account; the copy is never written.
import { writeFileSync } from 'node:fs';
import { createWalletClient, decodeEventLog, formatEther, getAddress, http, parseAbi, parseEther, toHex, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ARBITRUM_SEPOLIA } from '../../src/court/config.js';
import { checkComposedTemplate, composeTemplate } from '../../src/court/template.js';
import { BOOK_ABI, handoverParams } from './lib/book.js';
import { account, approveEarly, book, cancelHeld, fund, request, runAll, settle as waitFor, step, txIdOf, verify, type Ctx, type Party, type StepRecord } from './lib/flow.js';
import {
  COURT_ABI,
  checkGateRole,
  configureGateRole,
  court,
  deployGate,
  errorName,
  fileHeldCase,
  filingArgs,
  gate,
  gateRoleWallets,
  gateStatus,
  heldFiling,
  refusedSettle,
  reseatGate,
  settleHeld,
  settleRefusal,
  undoGateRole,
  FILING_GAS,
  type HederaSide,
} from './lib/gate.js';
import { checkHeldCourt, deployHeldCourt, storedPage } from './lib/held-court.js';
import { openLog, recordFileOf } from './lib/hedera-side.js';
import { loadRecord, type RelayRecord } from './lib/relay.js';
import { rehearsalContext } from './lib/rehearsal-context.js';
import { JUDGEMENT_FIRST } from './lib/values.js';

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const rpc = flag('--rpc') ?? 'http://127.0.0.1:4641';
const out = flag('--out');
const pageOut = flag('--page');

const ctx: Ctx = await rehearsalContext(rpc);
const node = <T>(method: string, params: unknown[]) => ctx.publicClient.request({ method: method as never, params: params as never }) as Promise<T>;

async function party(): Promise<Party> {
  const key = privateKeyToAccount(generatePrivateKey());
  await node('anvil_setBalance', [key.address, toHex(parseEther('5'))]);
  return { address: key.address, wallet: createWalletClient({ account: key, chain: ctx.chain, transport: http(rpc) }) };
}

const failures: string[] = [];
function expect(ok: boolean, what: string): void {
  ctx.say(`  ${ok ? 'ok' : 'WRONG'}: ${what}`);
  if (!ok) failures.push(what);
}
async function expectThrow(run: () => Promise<unknown>, pattern: RegExp, what: string): Promise<void> {
  try {
    await run();
    expect(false, `${what} (it went through)`);
  } catch (caught) {
    const text = caught instanceof Error ? caught.message : String(caught);
    expect(pattern.test(text), `${what}: ${text.split('\n')[0]}`);
  }
}
const nonceOf = (address: Address) => ctx.publicClient.getTransactionCount({ address });
const bookLeash = async () => {
  const [leash, version] = await Promise.all([
    ctx.publicClient.readContract({ address: book(ctx), abi: BOOK_ABI, functionName: 'leash' }),
    ctx.publicClient.readContract({ address: book(ctx), abi: BOOK_ABI, functionName: 'leashVersion' }),
  ]);
  return { total: leash.maxTotalCents, version };
};
const readCourt = <T>(functionName: string, args: readonly unknown[] = []) =>
  ctx.publicClient.readContract({ address: court(ctx), abi: [...COURT_ABI, ...parseAbi(['function owed(address) view returns (uint256)'])], functionName: functionName as never, args: args as never }) as Promise<T>;
const status = async (txId: bigint): Promise<void> => {
  for (const line of await gateStatus(ctx, txId)) ctx.say(`  | ${line}`);
};

// ---------- 1. the first run and the requests after it ----------

ctx.say('== 1. the first run, and requests 7, 8 and 9 as on the real account');
await fund(ctx, parseEther('0.05'), parseEther('0.1'));
await runAll(ctx);
await verify(ctx);

const real: RelayRecord = loadRecord(recordFileOf('demo'));
const tier2 = real.carried.find((c) => c.account?.txId === '8');
const tier3 = real.carried.find((c) => c.account?.txId === '9');
if (!tier2 || !tier3) throw new Error("the relay's record holds no requests 8 and 9");

await cancelHeld(ctx, 'cancelled-7', txIdOf(ctx, 'raiseOnHold'), 'Stand-in for request 7: the owner cancelled the tier 1 request left on hold.');
await request(ctx, 'standIn8', 'raise', tier2.params, `Stand-in for request 8: the relay's tier 2 raise (${tier2.proposalId}), its exact arguments.`);
await approveEarly(ctx, 'standIn8Approved', txIdOf(ctx, 'standIn8'), 'Stand-in for request 8: the owner approved it early.');
const before9 = await bookLeash();
expect(before9.total === 100_000n && before9.version === 3n, `the book holds $1,000, version 3, before request 9 (holds $${Number(before9.total) / 100}, version ${before9.version})`);
await request(ctx, 'standIn9', 'raise', tier3.params, `Stand-in for request 9: the relay's tier 3 raise (${tier3.proposalId}, Hedera message #4), its exact arguments.`);
const held = txIdOf(ctx, 'standIn9');
expect(txIdOf(ctx, 'cancelled-7') === 7n && txIdOf(ctx, 'standIn8') === 8n && held === 9n, `the local requests are numbered 7, 8 and 9 as on the real account (got ${txIdOf(ctx, 'cancelled-7')}, ${txIdOf(ctx, 'standIn8')}, ${held})`);

// The relay's record, copied in memory and pointed at the local account: the Hedera side stays the real one.
const stand = (n: '8' | '9', name: string) => {
  const s = ctx.record.steps[name]!;
  return { txId: n, tx: s.tx, block: s.block, at: s.at, url: `${ARBITRUM_SEPOLIA.explorer}/tx/${s.tx}` };
};
const copy = JSON.parse(JSON.stringify(real)) as RelayRecord;
copy.arbitrum = { chainId: ARBITRUM_SEPOLIA.chainId, account: account(ctx), book: book(ctx), explorer: ARBITRUM_SEPOLIA.explorer, local: false };
copy.carried.find((c) => c.proposalId === tier2.proposalId)!.account = stand('8', 'standIn8');
copy.carried.find((c) => c.proposalId === tier3.proposalId)!.account = stand('9', 'standIn9');
const hedera: HederaSide = { record: copy, log: openLog('demo') };

// ---------- 2. the court instance, its bond, the gate and its role ----------

ctx.say('== 2. the court for held requests, its bond, the gate and its role');
const agentNonce = await nonceOf(ctx.agent.address);
const dry = await deployHeldCourt(ctx, { send: false, cases: 1n, relay: copy, recordFile: '/dev/null' });
expect(dry.court === undefined && (await nonceOf(ctx.agent.address)) === agentNonce, 'the dry run sent nothing');
const courtFile = out ? out.replace(/\.json$/, '') + '.court.json' : '/dev/null';
const sent = await deployHeldCourt(ctx, { send: true, cases: 1n, relay: copy, recordFile: courtFile });
const heldCourt = sent.court!;
expect((await nonceOf(ctx.agent.address)) === agentNonce + 2, "the agent's wallet sent two transactions: the deployment and the bond");
const again = await deployHeldCourt(ctx, { send: true, cases: 1n, relay: copy, recordFile: '/dev/null' });
expect(again.court === heldCourt && (await nonceOf(ctx.agent.address)) === agentNonce + 2, 'running it again sends nothing: both steps are in the record');

const challenger = await party();
const stranger = await party();
await deployGate(ctx, heldCourt);
await checkHeldCourt(ctx, court(ctx), copy);
expect(true, 'the gate was deployed for a court whose stored page is the held-request page');
await expectThrow(() => checkHeldCourt(ctx, ARBITRUM_SEPOLIA.klerosCore as Address, copy), /is not the court for held requests|returned no data|reverted/, 'a contract that is not this court is refused');
await configureGateRole(ctx);
for (const line of await checkGateRole(ctx)) ctx.say(`  grant: ${line}`);

// ---------- 3. the filing ----------

ctx.say('== 3. the filing about request 9: dry run, then the real one');
const reason = 'Rehearsal: request 9 is the agent\'s second leash request within six hours, and its books topic holds no books for the six hours before it.';
const evidence = [{ what: 'The demo governance topic: messages #2 and #4 are two leash requests 98 seconds apart', url: 'https://hashscan.io/testnet/topic/0.0.11758218' }];
const shown = await heldFiling(ctx, held, reason, evidence, hedera);
for (const [k, v] of Object.entries(shown)) if (k !== 'evidence') ctx.say(`  ${k}: ${v}`);
ctx.say(`  evidence: ${JSON.parse(shown.evidence).description.split('\n').join('\n  | ')}`);
expect(shown.carried === tier3.proposalId, `the filing knows request 9 as the relay's ${tier3.proposalId}`);
expect(shown.messageNumber === '4' && shown.messageTime === '1796540239.304889168', `the Hedera fields are message #4 at 1796540239.304889168 (got #${shown.messageNumber} at ${shown.messageTime}; the record says #${tier3.hedera.sequenceNumber} at ${tier3.hedera.consensusAt})`);
expect(shown.promiseText.startsWith('Test request for the governed-account demo'), 'the promise is the one the message states');
expect(shown.requestId === `${account(ctx).toLowerCase()}-9`, `the request id is the gate's: ${shown.requestId}`);

const tampered = JSON.parse(JSON.stringify(copy)) as RelayRecord;
tampered.carried.find((c) => c.proposalId === tier3.proposalId)!.digest = '0'.repeat(64);
await expectThrow(() => heldFiling(ctx, held, reason, [], { record: tampered, log: hedera.log }), /digest/, "a record whose digest is not the topic's is refused");
const otherArgs = JSON.parse(JSON.stringify(copy)) as RelayRecord;
otherArgs.carried.find((c) => c.proposalId === tier3.proposalId)!.params = tier2.params;
await expectThrow(() => heldFiling(ctx, held, reason, [], { record: otherArgs, log: hedera.log }), /not the one carried/, 'a record whose arguments are not the request\'s is refused');
const plain = await heldFiling(ctx, held, reason, [], undefined);
expect(plain.carried === undefined && plain.promiseText.startsWith('No message:'), `without the relay's record the filing says no message stands behind it (${plain.promiseText.slice(0, 60)}...)`);

const [total, fee, deposit] = await readCourt<readonly [bigint, bigint, bigint]>('filingCost');
const challengerNonce = await nonceOf(challenger.address);
await ctx.publicClient.simulateContract({ address: court(ctx), abi: COURT_ABI, functionName: 'challenge', args: [filingArgs(shown)], value: total, account: challenger.address, gas: FILING_GAS });
expect((await nonceOf(challenger.address)) === challengerNonce, `dry run of the filing: it would go through, nothing sent (cost ${formatEther(total)} ETH: fee ${formatEther(fee)}, deposit ${formatEther(deposit)})`);

const filed = await fileHeldCase(ctx, 'heldCase9', challenger, held, reason, evidence, hedera);
const receipt = await ctx.publicClient.getTransactionReceipt({ hash: filed.tx });
const parts = await storedPage(ctx, court(ctx));
const fields = filingArgs(shown);
const composed = composeTemplate(parts, { requestId: fields.requestId, messageNumber: fields.messageNumber, messageTime: fields.messageTime, promise: fields.promiseText, inForceAt: fields.inForceAt, deadline: fields.deadline });
const REGISTRY_EVENTS = parseAbi(['event DisputeTemplate(uint256 indexed _templateId, string indexed _templateTag, string _templateData, string _templateDataMappings)']);
let registered: string | undefined;
for (const log of receipt.logs) {
  if (getAddress(log.address) !== getAddress(ARBITRUM_SEPOLIA.disputeTemplateRegistry)) continue;
  try {
    registered = decodeEventLog({ abi: REGISTRY_EVENTS, data: log.data, topics: log.topics }).args._templateData;
  } catch {
    // another event of the registry
  }
}
expect(registered === composed, 'the registry holds exactly the stored page with the filing\'s fields');
const details = checkComposedTemplate(registered ?? composed, { chainId: ARBITRUM_SEPOLIA.chainId, arbitrator: ARBITRUM_SEPOLIA.klerosCore });
expect(details.answers.map((a) => a.title).join(' / ') === 'Let it pass / Stop it', `the page asks "${details.question}" with answers ${details.answers.map((a) => `${a.id} ${a.title}`).join(', ')}`);
if (pageOut) writeFileSync(pageOut, `${JSON.stringify(JSON.parse(registered ?? composed), null, 2)}\n`);
const [, , disputeId] = await readCourt<readonly [number, boolean, bigint]>('requestStatus', [shown.requestId]);
ctx.say(`  dispute ${disputeId}; filing gas ${filed.gasUsed}`);
await status(held);
await refusedSettle(ctx, 'settle9InCourt', stranger, held, 'InCourt', 'While the case runs, a stranger asked the gate to settle request 9. The gate refused.');
expect(ctx.record.steps.settle9InCourt?.error === 'InCourt', 'settle is refused while the case runs (InCourt)');

// ---------- 4. both endings ----------

async function deliverRuling(name: string, ruling: bigint, note: string): Promise<StepRecord> {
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
      const { receipt: r, base } = await waitFor(ctx, hash);
      if (r.status !== 'success') throw new Error(`the ruling reverted (${hash})`);
      return { ...base, note };
    } finally {
      await node('anvil_stopImpersonatingAccount', [core]);
    }
  });
}

const bond = await readCourt<bigint>('bondPerCase');
const snapshot = await node<Hex>('evm_snapshot', []);

ctx.say('== 4a. "Stop it" (2): the gate cancels at once');
await deliverRuling('rulingStop', 2n, `The court answered "Stop it" (2) in dispute ${disputeId}, delivered as the Kleros court's contract.`);
await status(held);
await settleHeld(ctx, 'settle9Stop', stranger, held, 'CANCELLED', 'After "Stop it", a stranger asked the gate to settle request 9 during its hold.');
const afterStop = await bookLeash();
expect(afterStop.total === 100_000n && afterStop.version === 3n, `the leash stays $1,000, version 3 (holds $${Number(afterStop.total) / 100}, version ${afterStop.version})`);
expect((await readCourt<bigint>('owed', [challenger.address])) === bond + deposit, `the challenger is owed the bond and the deposit: ${formatEther(bond + deposit)} ETH`);
const [stateStop] = await readCourt<readonly [number, boolean, bigint]>('requestStatus', [shown.requestId]);
expect(stateStop === 2, 'the court holds the request as Broken');
try {
  await ctx.publicClient.simulateContract({ address: court(ctx), abi: COURT_ABI, functionName: 'challenge', args: [fields], value: total, account: stranger.address, gas: FILING_GAS });
  expect(false, 'a new case about request 9 is refused');
} catch (caught) {
  expect(errorName(caught) === 'RequestAlreadyBroken', `a new case about request 9 is refused (${errorName(caught)})`);
}
const stopGas = ctx.record.steps.settle9Stop!.gasUsed;

await node('evm_revert', [snapshot]);
ctx.say('== 4b. "Let it pass" (1): refused until the hold ends, then approved');
await deliverRuling('rulingPass', 1n, `The court answered "Let it pass" (1) in dispute ${disputeId}, delivered as the Kleros court's contract.`);
await status(held);
expect((await readCourt<bigint>('owed', [ctx.agent.address])) === deposit, `the agent's side is owed the deposit: ${formatEther(deposit)} ETH`);
expect((await readCourt<bigint>('freeBond')) === bond, `the bond is free again: ${formatEther(bond)} ETH`);
await refusedSettle(ctx, 'settle9Early', stranger, held, 'BeforeReleaseTime', 'After "Let it pass", a stranger asked the gate to settle request 9 before its hold ended. The account refused.');
expect(ctx.record.steps.settle9Early?.error === 'BeforeReleaseTime', 'settle is refused before the hold ends (BeforeReleaseTime)');
const release = BigInt(Date.parse(shown.deadline.replace(/\.\d{9}Z$/, 'Z')) / 1000);
await node('evm_setNextBlockTimestamp', [toHex(release + 1n)]);
await node('evm_mine', []);
await settleHeld(ctx, 'settle9Pass', stranger, held, 'COMPLETED', 'After the hold, a stranger asked the gate to settle request 9.');
const afterPass = await bookLeash();
expect(afterPass.total === 250_000n && afterPass.version === 4n, `the leash is $2,500, version 4 (holds $${Number(afterPass.total) / 100}, version ${afterPass.version})`);

// ---------- 5. the undo ----------

ctx.say('== 5. the undo, and a second batch that seats the gate again');
await request(ctx, 'standIn10', 'handover', handoverParams(JUDGEMENT_FIRST), 'A request to settle after the undo: the agent proposed judgement version first. On hold.');
const later = txIdOf(ctx, 'standIn10'); // the gate's role batch took number 10 on the account
expect(txIdOf(ctx, 'gateRole') === 10n, `the gate's role batch took request number ${txIdOf(ctx, 'gateRole')} on the account, as it will on the real one`);
await undoGateRole(ctx);
for (const line of await checkGateRole(ctx, false)) ctx.say(`  grant kept: ${line}`);
expect((await gateRoleWallets(ctx)).length === 0, 'the role holds no wallet');
expect((await undoGateRole(ctx)) === undefined, 'a second undo sends nothing');
await status(later);
await refusedSettle(ctx, 'settle10Undone', stranger, later, 'NoPermission', `After the undo, a stranger asked the gate to settle request ${later}. The account refused the gate.`);
expect(ctx.record.steps.settle10Undone?.error === 'NoPermission', 'settle is refused after the undo (NoPermission)');
expect((await settleRefusal(ctx, stranger.address, held)) === 'NoPermission', 'and for any request, request 9 included (NoPermission)');
await reseatGate(ctx);
for (const line of await checkGateRole(ctx)) ctx.say(`  grant: ${line}`);
expect((await reseatGate(ctx)) === undefined, 'a second re-seat sends nothing');
expect((await settleRefusal(ctx, stranger.address, later)) === 'BeforeReleaseTime', `seated again, the gate reaches the account: request ${later} waits for its hold (BeforeReleaseTime)`);
const release10 = (await ctx.publicClient.getBlock()).timestamp + 86_400n;
await node('evm_setNextBlockTimestamp', [toHex(release10 + 1n)]);
await node('evm_mine', []);
await settleHeld(ctx, 'settle10', stranger, later, 'COMPLETED', `After the re-seat and the hold, a stranger asked the gate to settle request ${later}.`);
const seat = await ctx.publicClient.readContract({ address: book(ctx), abi: BOOK_ABI, functionName: 'judgement' });
expect(seat.toLowerCase() === JUDGEMENT_FIRST.toLowerCase(), 'the handover ran: the seat holds version first');

// ---------- the costs ----------

ctx.say('== gas used (a local copy: no charge for posting data to Ethereum)');
const gasOf = (name: string) => ctx.record.steps[name]?.gasUsed ?? 0;
for (const [label, name] of [
  ['court deployment (agent)', 'heldCourtDeploy'],
  ['bond (agent)', 'heldCourtBond'],
  ['gate deployment (owner)', 'gateDeploy'],
  ['role batch (broadcaster)', 'gateRole'],
  ['filing (challenger)', 'heldCase9'],
  ['settle refused, InCourt', 'settle9InCourt'],
  ['settle refused, BeforeReleaseTime', 'settle9Early'],
  ['settle that approves', 'settle9Pass'],
  ['undo (broadcaster)', 'gateUndo1'],
  ['re-seat (broadcaster)', 'gateReseat1'],
] as const)
  ctx.say(`  ${label}: ${gasOf(name)}`);
ctx.say(`  settle that cancels (branch rolled back): ${stopGas}`);

if (out) writeFileSync(out, `${JSON.stringify(ctx.record, null, 2)}\n`);
if (failures.length > 0) {
  ctx.say(`\n${failures.length} check(s) WRONG:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
ctx.say('\nAll checks passed.');
