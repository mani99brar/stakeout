// A rehearsal of the relay on a local copy of Arbitrum Sepolia, with wallets made for this run only.
//
//   anvil --fork-url https://sepolia-rollup.arbitrum.io/rpc --port 4640 --hardfork cancun --gas-limit 200000000
//   npx tsx scripts/rehearse-relay.ts [--rpc http://127.0.0.1:4640]
//
// It runs the first run on the local copy (a new governed account and leash book), then feeds the relay a
// governance topic of the repository's own fake Hedera (the same log code, over a fake mirror node and a fake
// network that refuse what the real ones refuse). It checks the mapping by assertion, then three requests end
// to end: one the owner approves (the bypass must put the raise in force on the topic), one the owner cancels
// (the challenge must keep it out of force for good), and an heir.
//
// With --hedera-testnet it uses the rehearsal log on Hedera testnet instead of the fake (the demo's own keys,
// from the keyring, as for hedera-demo.ts): it carries the request waiting there onto the local account,
// approves it, publishes the real bypass, then posts, carries, cancels and challenges one more. The account side
// stays on the local copy; nothing is sent to Arbitrum Sepolia itself.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEther } from 'viem';
import { signerFromKeyring } from '../../src/hedera.js';
import { configOf, versionHashOf } from '../../src/heir/version.js';
import { DEFAULT_CHALLENGE_PERIOD_MS, reduceGovernance, type GovernanceEntry } from '../../src/log/governance.js';
import { HcsLog } from '../../src/log/hcs-log.js';
import { Mirror } from '../../src/log/mirror.js';
import { ProposalSchema } from '../../src/log/schema.js';
import type { Roles } from '../../src/log/standing.js';
import { consensusToIso } from '../../src/log/time.js';
import type { Leash, Proposal, Thresholds } from '../../src/types.js';
import { FakeHedera } from '../../test/log/fake-hedera.js';
import { raiseParams } from './lib/book.js';
import { approveEarly, cancelHeld, fund, runAll, verify, type Ctx } from './lib/flow.js';
import {
  DEMO_CHALLENGE_PERIOD_MS,
  governance,
  openLog,
  publishFirstLeash,
  publishProposal,
  publisherOf,
  recordFileOf,
  testLeashRequest,
  topicsOf,
  type Publisher,
} from './lib/hedera-side.js';
import { rehearsalContext } from './lib/rehearsal-context.js';
import {
  accountView,
  decisionsPass,
  leashFromBook,
  loadRecord,
  mapHeirRequest,
  mapLeashRequest,
  readBook,
  requestsPass,
  sameLeash,
  saveRecord,
  stateLines,
  type BookState,
  type RelayRecord,
} from './lib/relay.js';
import { JUDGEMENT_HEIR, SELECTORS, TIER_1, TIER_1_HALVED, TIER_2, VENUES, VENUES_HASH } from './lib/values.js';

const flag = (name: string): string | undefined => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const rpc = flag('--rpc') ?? 'http://127.0.0.1:4640';
const onTestnet = process.argv.includes('--hedera-testnet');

let checks = 0;
function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`FAILED: ${what}`);
  checks += 1;
  console.log(`ok   ${what}`);
}

// ---------- the mapping, by assertion ----------

function mappingChecks(): void {
  const book: BookState = { leash: { ...TIER_1_HALVED, venuesHash: VENUES_HASH }, version: 2n, since: 0n, judgement: JUDGEMENT_HEIR };
  const first = leashFromBook(book, VENUES);
  check(first.maxTotalUsd === 250 && first.maxUsdByGrade.B === 150 && first.lossStopPct === 6 && first.version === 2, 'the first leash is the book\'s, in dollars');
  check(sameLeash(first, book), 'the first leash and the book agree');
  const now = new Date('2026-12-06T12:00:00Z');
  const ask = (leash: Partial<Leash>): ReturnType<typeof mapLeashRequest> => {
    const p = testLeashRequest(first, 2, now);
    const body = p.body.kind === 'leash' ? p.body : null;
    return mapLeashRequest({ ...p, body: { ...body!, leash: { ...body!.leash, ...leash } } }, first, book);
  };
  const tier1 = mapLeashRequest(testLeashRequest(first, 1, now), first, book);
  check(tier1.ok && tier1.params === raiseParams(TIER_1), 'a request for tier 1 maps to the book\'s tier 1 raise, cent for cent');
  const tier2 = mapLeashRequest(testLeashRequest(first, 2, now), first, book);
  check(tier2.ok && tier2.params === raiseParams(TIER_2) && tier2.raises?.join(',') === 'total,grade A,grade B,grade C,moving', 'a request for tier 2 maps to the tier 2 raise and names the five caps');
  const refused = (result: ReturnType<typeof mapLeashRequest>, words: string): boolean => !result.ok && result.why.includes(words);
  check(refused(ask({ ...first, version: 3 }), 'exactly the leash the book holds'), 'a request for the leash the book holds is not carried');
  check(refused(ask({ ...first, version: 3, maxTotalUsd: 200, maxUsdByGrade: { A: 200, B: 150, C: 50, D: 0 } }), 'raises no limit'), 'a request that raises nothing is not carried');
  check(refused(ask({ dataBudgetUsdPerDay: 5 }), 'the data budget'), 'a request that raises the data budget is not carried (the book does not hold it)');
  check(refused(ask({ paidSources: ['x'] }), 'the paid sources'), 'a request that adds a paid source is not carried');
  check(refused(ask({ tools: { review: ['search'], writer: [] } }), 'the lookup tools'), 'a request that adds a lookup tool is not carried');
  check(refused(ask({ maxTotalUsd: 1000.005 }), 'whole number of cents'), 'a cap that is not a whole number of cents is not carried');
  check(refused(ask({ securityFloor: 55.5 }), 'security floor'), 'a security floor that is not a whole number is not carried');
  check(refused(ask({ maxUsdByGrade: { A: 1000, B: 1000.01, C: 200, D: 0 } }), 'grade B cap above grade A'), 'a leash the book would refuse (grade B above grade A) is not carried');
  check(refused(ask({ network: 'mainnet' }), 'for mainnet'), 'a request for another network is not carried');
  const stopOff = ask({ ...first, version: 3, lossStopPct: null });
  check(stopOff.ok && stopOff.values?.lossStopBps === 0 && stopOff.raises?.join(',') === 'loss stop', 'switching the loss stop off is a raise, sent as 0 basis points');
  const venue = ask({ ...first, version: 3, allowedVenues: [...first.allowedVenues, 'hedera:saucerswap-v2:0.0.1'] });
  check(venue.ok && venue.raises?.join(',') === 'venues' && venue.values?.venuesHash !== VENUES_HASH, 'a new venue is a raise, with the new list\'s hash');
  const fewer = ask({ ...first, version: 3, allowedVenues: [first.allowedVenues[0]!] });
  check(refused(fewer, 'raises no limit'), 'dropping a venue alone raises nothing');
}

// ---------- the heir's version id ----------

const BRAINS = fileURLToPath(new URL('../../brains/', import.meta.url));

function seatConfig(hash: string) {
  const dir = `${BRAINS}${hash}/`;
  return configOf({
    model: readFileSync(`${dir}model.txt`, 'utf8').trim(),
    promptTemplate: readFileSync(`${dir}prompt.md`, 'utf8'),
    thresholds: JSON.parse(readFileSync(`${dir}thresholds.json`, 'utf8')) as Thresholds,
  });
}

function heirRequest(at: string, from = seatConfig(JUDGEMENT_HEIR.slice(2))): Proposal {
  const to = { ...from, promptHash: 'a'.repeat(64) }; // a version that exists only in this rehearsal
  return ProposalSchema.parse({
    id: `rehearsal-heir-${versionHashOf(from).slice(0, 8)}`,
    kind: 'heir',
    at,
    challengeEndsAt: new Date(Date.parse(at) + DEMO_CHALLENGE_PERIOD_MS).toISOString(),
    body: { kind: 'heir', handover: { at, from, to, proposedBy: 'the agent', trial: { casesHash: 'rehearsal', scoreFrom: 0.5, scoreTo: 0.6 }, approvedBy: 'owner' } },
  });
}

// ---------- silence on the topic ----------

/** The judgement call in numbers: under the policy's four hours silence would approve; under the demo's period it does not. */
function silenceChecks(first: Leash, roles: Roles): void {
  const at = '2026-12-06T12:00:00.000Z';
  const request = testLeashRequest({ ...first }, 2, new Date(at), DEFAULT_CHALLENGE_PERIOD_MS); // states four hours, as the live agent does
  const ref = (n: number, when: string) => ({ topicId: '0.0.9', sequenceNumber: n, consensusAt: when, url: '' });
  const entries: GovernanceEntry[] = [
    { msg: { v: 1, type: 'leash', leash: first }, ref: ref(1, '2026-12-06T11:00:00.000Z'), payer: roles.owner },
    { msg: { v: 1, type: 'proposal', proposal: request }, ref: ref(2, at), payer: roles.agent },
  ];
  const fiveHoursOn = new Date(Date.parse(at) + 5 * 3_600_000).toISOString();
  const read = (periodMs: number) => reduceGovernance(entries, { ...roles, network: 'testnet', now: fiveHoursOn, challengePeriodMs: periodMs }).proposals[0]?.state;
  check(read(DEFAULT_CHALLENGE_PERIOD_MS) === 'in-force', 'under the default four hours, an unchallenged request is in force five hours on (silence approves)');
  check(read(DEMO_CHALLENGE_PERIOD_MS) === 'waiting', 'under the demo\'s 30 days, the same request is still waiting');
}

// ---------- the scenario ----------

interface Side {
  reader: Pick<HcsLog, 'horizon' | 'read' | 'network' | 'topics'>;
  owner: Publisher;
  agent: Publisher;
  record: RelayRecord;
  save: () => void;
  now: () => Date;
}

async function approvedRequest(ctx: Ctx, side: Side, tierN: number, expected: typeof TIER_2 | null): Promise<void> {
  const roles = side.record.hedera.accounts!;
  const opts = { record: side.record, save: side.save };
  let state = await governance(side.reader, roles);
  const waiting = state.proposals.find((p) => p.state === 'waiting' && p.proposal.kind === 'leash' && !side.record.carried.some((c) => c.proposalId === p.proposal.id));
  if (!waiting) await publishProposal(side.agent, roles, testLeashRequest(state.leash!.leash, tierN, side.now()));
  const opened = await requestsPass(ctx, side.reader, opts);
  check(opened.length === 1 && opened[0]!.kind === 'raise', 'the requests pass opens one raise on the account');
  const carried = opened[0]!;
  const view = await accountView(ctx.publicClient, ctx.chain, ctx.record.account!, ctx.record.owner, BigInt(carried.account!.txId), BigInt(carried.account!.block));
  check(view.status === 'PENDING', `request ${carried.account!.txId} is on hold on the account`);
  const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
  check(same(view.requester, ctx.agent.address) && same(view.target, ctx.record.book!) && same(view.executionSelector, SELECTORS.raise), 'it was opened by the agent\'s wallet, on the book\'s raise');
  if (expected) check(same(view.executionParams, raiseParams(expected)), 'its arguments are the tier\'s caps in cents');
  check((await requestsPass(ctx, side.reader, opts)).length === 0, 'a second requests pass opens nothing');
  check((await decisionsPass(ctx, side.reader, side.owner, opts)).length === 0, 'while it is on hold the decisions pass publishes nothing');

  await approveEarly(ctx, `approve-${carried.proposalId}`, BigInt(carried.account!.txId), 'The owner approved the carried request early.');
  const published = await decisionsPass(ctx, side.reader, side.owner, opts);
  check(published.length === 1 && published[0]!.type === 'bypass', `the decisions pass publishes the owner's bypass (${published[0]?.ref.url})`);
  state = await governance(side.reader, roles);
  const p = state.proposals.find((s) => s.proposal.id === carried.proposalId);
  check(p?.state === 'in-force' && p.how === 'bypass', 'reduceGovernance reports the request in force, by the bypass');
  const book = await readBook(ctx.publicClient, ctx.record.book!);
  check(state.leash?.proposalId === carried.proposalId && sameLeash(state.leash.leash, book), `the leash in force on the topic ($${state.leash?.leash.maxTotalUsd}) is the leash in the book`);
  check(p?.bypass?.note.includes(carried.decision!.tx) === true, 'the bypass names the approving transaction on the account');
  check((await decisionsPass(ctx, side.reader, side.owner, opts)).length === 0, 'a second decisions pass publishes nothing');
}

async function cancelledRequest(ctx: Ctx, side: Side, tierN: number): Promise<void> {
  const roles = side.record.hedera.accounts!;
  const opts = { record: side.record, save: side.save };
  const before = await governance(side.reader, roles);
  const bookBefore = await readBook(ctx.publicClient, ctx.record.book!);
  await publishProposal(side.agent, roles, testLeashRequest(before.leash!.leash, tierN, side.now()));
  const opened = await requestsPass(ctx, side.reader, opts);
  check(opened.length === 1, `the requests pass opens the request for tier ${tierN}`);
  const carried = opened[0]!;
  await cancelHeld(ctx, `cancel-${carried.proposalId}`, BigInt(carried.account!.txId), 'The owner cancelled the carried request.');
  const published = await decisionsPass(ctx, side.reader, side.owner, opts);
  check(published.length === 1 && published[0]!.type === 'challenge', `the decisions pass publishes the owner's challenge (${published[0]?.ref.url})`);
  const state = await governance(side.reader, roles);
  const p = state.proposals.find((s) => s.proposal.id === carried.proposalId);
  check(p?.state === 'challenged' && p.challenges.some((c) => c.payer === roles.owner && c.reason.includes(carried.decision!.tx)), 'reduceGovernance reports it challenged by the owner, naming the cancel');
  check(state.leash?.leash.maxTotalUsd === before.leash?.leash.maxTotalUsd, 'the leash in force on the topic is unchanged');
  const book = await readBook(ctx.publicClient, ctx.record.book!);
  check(book.leash.maxTotalCents === bookBefore.leash.maxTotalCents && sameLeash(state.leash!.leash, book), 'the book is unchanged and both sides still agree');
  // A challenged request never comes into force by silence: only the arbitrator's ruling or the owner's bypass could.
  const entries = await side.reader.read('approvals');
  const muchLater = new Date(side.now().getTime() + 2 * DEMO_CHALLENGE_PERIOD_MS).toISOString();
  const later = reduceGovernance(entries, { ...roles, network: 'testnet', topicId: side.reader.topics.approvals, now: muchLater, challengePeriodMs: DEMO_CHALLENGE_PERIOD_MS });
  check(later.proposals.find((s) => s.proposal.id === carried.proposalId)?.state === 'challenged', 'sixty days on it is still challenged, not in force');
}

async function heirRequestFlow(ctx: Ctx, side: Side): Promise<void> {
  const roles = side.record.hedera.accounts!;
  const opts = { record: side.record, save: side.save };
  const seat = seatConfig(JUDGEMENT_HEIR.slice(2));
  check(`0x${versionHashOf(seat)}` === JUDGEMENT_HEIR, 'the files of the version in the seat hash to its folder name under brains/ (versionHashOf)');
  const proposal = heirRequest(side.now().toISOString());
  const book = await readBook(ctx.publicClient, ctx.record.book!);
  const elsewhere = heirRequest(side.now().toISOString(), { ...seat, thresholdsHash: 'b'.repeat(64) });
  check(!mapHeirRequest(elsewhere, book).ok, 'an heir that does not replace the version in the book\'s seat is not carried');
  await publishProposal(side.agent, roles, proposal);
  const opened = await requestsPass(ctx, side.reader, opts);
  check(opened.length === 1 && opened[0]!.kind === 'handover', 'the requests pass opens the heir as a handover');
  await approveEarly(ctx, `approve-${proposal.id}`, BigInt(opened[0]!.account!.txId), 'The owner approved the carried handover early.');
  const published = await decisionsPass(ctx, side.reader, side.owner, opts);
  check(published.length === 1 && published[0]!.type === 'bypass', 'the decisions pass publishes the bypass for the heir');
  const state = await governance(side.reader, roles);
  const after = await readBook(ctx.publicClient, ctx.record.book!);
  const version = proposal.body.kind === 'heir' ? `0x${versionHashOf(proposal.body.handover.to)}` : '';
  check(state.handovers.at(-1)?.proposalId === proposal.id && after.judgement === version, 'the heir is in force on the topic and in the book\'s seat');
}

// ---------- run ----------

const ctx = await rehearsalContext(rpc);
await fund(ctx, parseEther('0.05'), parseEther('0.1'));
await runAll(ctx);
await verify(ctx);
const chainSide = { chainId: ctx.record.chainId, account: ctx.record.account!, book: ctx.record.book!, explorer: '', local: true };

if (!onTestnet) {
  mappingChecks();
  const fake = new FakeHedera();
  const roles: Roles = { owner: '0.0.1001', agent: '0.0.1002', arbitrator: '0.0.1003' };
  const topics = { calls: '0.0.5001', books: '0.0.5002', approvals: '0.0.5003' };
  fake.createTopic(topics.calls, roles.agent);
  fake.createTopic(topics.books, roles.agent);
  fake.createTopic(topics.approvals);
  const mirror = new Mirror('https://mirror.invalid', { fetch: fake.fetch });
  const logAs = (accountId?: string) => new HcsLog({ network: 'testnet', topics, mirror, ...(accountId ? { submitter: fake.submitter(accountId) } : {}) });
  const record: RelayRecord = {
    hedera: { network: 'testnet', challengePeriodMs: DEMO_CHALLENGE_PERIOD_MS, accounts: roles, topics: { ...topics, createdBy: roles.agent, governanceUrl: '' } },
    arbitrum: chainSide,
    steps: {},
    carried: [],
  };
  const side: Side = { reader: logAs(), owner: publisherOf(logAs(roles.owner)), agent: publisherOf(logAs(roles.agent)), record, save: () => {}, now: () => new Date(consensusToIso(fake.now)) };
  const first = leashFromBook(await readBook(ctx.publicClient, ctx.record.book!), VENUES);
  silenceChecks(first, roles);
  check((await publisherOf(logAs('0.0.4242')).publish({ v: 1, type: 'leash', leash: first }).then(() => governance(side.reader, roles))).leash === null, 'a first leash from a stranger puts nothing in force');
  await publishFirstLeash(side.reader, side.owner, roles, first);
  check(sameLeash((await governance(side.reader, roles)).leash!.leash, await readBook(ctx.publicClient, ctx.record.book!)), 'the owner\'s first leash on the topic equals the book');
  await approvedRequest(ctx, side, 2, TIER_2);
  await cancelledRequest(ctx, side, 3);
  await heirRequestFlow(ctx, side);
  for (const line of await stateLines(ctx.publicClient, ctx.chain, ctx.record, side.reader, record)) console.log(line);
} else {
  // The rehearsal log on Hedera testnet, with the demo's keys; the account side is the local copy.
  const ownerKey = process.env.GOVERNED_OWNER_KEY;
  const agentKey = process.env.GOVERNED_AGENT_KEY;
  if (!ownerKey || !agentKey) throw new Error('set GOVERNED_OWNER_KEY and GOVERNED_AGENT_KEY to the keyring entries');
  const file = recordFileOf('rehearsal');
  const record = loadRecord(file);
  topicsOf('rehearsal');
  if (record.carried.length > 0 && record.arbitrum?.account !== chainSide.account) {
    throw new Error(`the rehearsal record already holds requests carried to another local account; move ${file} aside to start again`);
  }
  record.arbitrum = chainSide;
  const save = (): void => saveRecord(file, record);
  save();
  const ownerSigner = await signerFromKeyring('testnet', ownerKey);
  const agentSigner = await signerFromKeyring('testnet', agentKey);
  try {
    const roles = record.hedera.accounts!;
    const reader = openLog('rehearsal');
    const side: Side = { reader, owner: publisherOf(openLog('rehearsal', ownerSigner)), agent: publisherOf(openLog('rehearsal', agentSigner)), record, save, now: () => new Date() };
    const book = await readBook(ctx.publicClient, ctx.record.book!);
    const state = await governance(reader, roles);
    if (!state.leash) await publishFirstLeash(reader, side.owner, roles, leashFromBook(book, VENUES));
    check(sameLeash((await governance(reader, roles)).leash!.leash, book), 'the first leash on the rehearsal topic equals the local book');
    await approvedRequest(ctx, side, 2, null);
    await cancelledRequest(ctx, side, 3);
    for (const line of await stateLines(ctx.publicClient, ctx.chain, ctx.record, reader, record)) console.log(line);
  } finally {
    ownerSigner.native.close();
    agentSigner.native.close();
  }
}
console.log(`rehearsal passed: ${checks} checks`);
