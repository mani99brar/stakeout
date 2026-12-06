// The relay between Stakeout's governance topic on Hedera and the governed account on Arbitrum Sepolia.
//
// It changes nothing in the agent. The agent posts a leash request (a `proposal`) on its topic as always, and
// its own rules (`reduceGovernance`) decide what is in force. The relay carries each request one way and the
// owner's decision back:
//
//   requests   a waiting request of the agent's that the leash book can hold is opened on the governed
//              account by the agent's wallet, where it goes on hold (one day) for the owner
//   decisions  the account approved it: the owner's `bypass` on the topic brings it into force there too;
//              the account cancelled it, or ran it and the book refused it: the owner's `challenge` keeps it
//              out of force (a challenged request never comes into force by silence); still on hold: nothing
//
// The account never approves by silence, and the topic does after its challenge period. The demo log is read
// with a period far longer than the account's hold (see DEMO_CHALLENGE_PERIOD_MS), so in the demo a request
// comes into force on Hedera only through the owner's decision on the account.
import { ENGINE_BLOX_EVENTS_ABI, GuardController, TX_STATUS_NAMES } from '@bloxchain/sdk';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { keccak256, toBytes, type Address, type Chain, type Hex, type PublicClient } from 'viem';
import { versionHashOf } from '../../../src/heir/version.js';
import { canonicalJson } from '../../../src/log/codec.js';
import type { GovernanceState } from '../../../src/log/governance.js';
import type { GovernanceSource, Roles } from '../../../src/log/standing.js';
import type { Leash, LogRef, Proposal } from '../../../src/types.js';
import { BOOK_ABI, handoverParams, raiseParams } from './book.js';
import { request, type Ctx, type RunRecord, type StepRecord } from './flow.js';
import { DEMO_CHALLENGE_PERIOD_MS, governance, publishBypass, publishChallenge, type Publisher } from './hedera-side.js';
import { SELECTORS, type LeashValues } from './values.js';

// ---------- the record ----------

export interface CarriedRequest {
  proposalId: string;
  kind: 'raise' | 'handover';
  digest: string; // proposalDigest() of the request as it reads on the topic
  hedera: { sequenceNumber: number; consensusAt: string; url: string };
  step: string; // the name of the account call under `steps`
  params: Hex; // the call's arguments, ABI-encoded, as sent to the account
  args: Record<string, string>; // the same arguments in words
  account?: { txId: string; tx: Hex; block: number; at: string; url: string };
  decision?: { status: 'COMPLETED' | 'CANCELLED' | 'FAILED'; tx: Hex; at: string; url: string };
  published?: { type: 'bypass' | 'challenge'; sequenceNumber: number; consensusAt: string; url: string } | { type: 'none'; why: string };
}

export interface RelayRecord {
  hedera: {
    network: 'testnet';
    challengePeriodMs: number;
    accounts?: Roles;
    topics?: { calls: string; books: string; approvals: string; createdBy: string; governanceUrl: string };
    firstLeash?: { sequenceNumber: number; consensusAt: string; url: string; maxTotalUsd: number };
    proposals?: { proposalId: string; tier: number; sequenceNumber: number; consensusAt: string; url: string }[];
  };
  arbitrum?: { chainId: number; account: Address; book: Address; explorer: string; local: boolean };
  steps: Record<string, StepRecord>; // the account calls the relay made, as flow.ts records them
  sent?: Record<string, Hex>; // a call sent whose result is not recorded yet (see `step` in flow.ts)
  carried: CarriedRequest[];
}

export function loadRecord(file: string): RelayRecord {
  if (!existsSync(file)) return { hedera: { network: 'testnet', challengePeriodMs: DEMO_CHALLENGE_PERIOD_MS }, steps: {}, carried: [] };
  const record = JSON.parse(readFileSync(file, 'utf8')) as RelayRecord;
  if (record.hedera?.network !== 'testnet') throw new Error(`${file} is not a record of the testnet demo`);
  return record;
}

export const saveRecord = (file: string, record: RelayRecord): void => writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);

/** The three accounts the topic's rules need, from the record. */
export function rolesOf(record: RelayRecord): Roles {
  const roles = record.hedera.accounts;
  if (!roles) throw new Error('the record names no Hedera accounts yet: run hedera-demo.ts accounts');
  return roles;
}

/** The governance topic of the record, checked against the topics of the log in use. */
export function governanceTopicOf(record: RelayRecord, log: GovernanceSource): string {
  const id = record.hedera.topics?.approvals;
  if (!id) throw new Error('the record names no governance topic yet: run hedera-demo.ts topics');
  if (id !== log.topics.approvals) throw new Error(`the record's governance topic is ${id}, the log's is ${log.topics.approvals}`);
  return id;
}

/**
 * The context flow.ts runs the account calls in, writing to the relay's own record. The record of the first
 * run (arbitrum-sepolia.json) is never written by the relay.
 */
export function relayCtx(ctx: Ctx, record: RelayRecord, save: () => void): Ctx {
  const run: RunRecord = { ...ctx.record, steps: record.steps };
  if (record.sent) run.sent = record.sent;
  else delete run.sent;
  return {
    ...ctx,
    record: run,
    save: () => {
      if (run.sent) record.sent = run.sent;
      else delete record.sent;
      save();
    },
  };
}

/** A link for a transaction on the account's chain. A local copy has no explorer, so it is named as one. */
export function txLink(record: RelayRecord, hash: Hex): string {
  const chain = record.arbitrum;
  if (!chain || chain.local) return `transaction ${hash} on a local copy of Arbitrum Sepolia (a rehearsal)`;
  return `${chain.explorer}/tx/${hash}`;
}

// ---------- the book ----------

export type BookLeash = LeashValues & { venuesHash: Hex };

export interface BookState {
  leash: BookLeash;
  version: bigint;
  since: bigint;
  judgement: Hex;
}

export async function readBook(publicClient: PublicClient, address: Address): Promise<BookState> {
  const read = <T>(functionName: 'leash' | 'leashVersion' | 'leashSince' | 'judgement') =>
    publicClient.readContract({ address, abi: BOOK_ABI, functionName }) as Promise<T>;
  const [leash, version, since, judgement] = await Promise.all([read<BookLeash>('leash'), read<bigint>('leashVersion'), read<bigint>('leashSince'), read<Hex>('judgement')]);
  return { leash: { ...leash }, version, since, judgement };
}

/** How the book names a venue list: the ids sorted, joined by a line feed, hashed. */
export const venuesHashOf = (venues: readonly string[]): Hex => keccak256(toBytes([...venues].sort().join('\n')));

const usd = (cents: bigint): number => Number(cents) / 100;

/** The leash the book holds, in the topic's words (dollars), for a venue list whose hash the book holds. */
export function leashFromBook(book: BookState, venues: readonly string[]): Leash {
  if (venuesHashOf(venues) !== book.leash.venuesHash) throw new Error('these venues do not hash to the venue list the book holds');
  const l = book.leash;
  return {
    version: Number(book.version),
    network: 'testnet',
    allowedVenues: [...venues].sort(),
    maxTotalUsd: usd(l.maxTotalCents),
    maxUsdByGrade: { A: usd(l.maxGradeACents), B: usd(l.maxGradeBCents), C: usd(l.maxGradeCCents), D: 0 },
    maxMovingUsd: usd(l.maxMovingCents),
    securityFloor: l.securityFloor,
    dataBudgetUsdPerDay: 0,
    paidSources: [],
    lossStopPct: l.lossStopBps === 0 ? null : l.lossStopBps / 100,
    exitOnly: false,
  };
}

// ---------- the mapping ----------

export type Mapping =
  | { ok: true; kind: 'raise' | 'handover'; params: Hex; args: Record<string, string>; values?: BookLeash; version?: Hex; raises?: string[] }
  | { ok: false; why: string };

const UINT64_MAX = 2n ** 64n - 1n;

/** Dollars to whole cents, only when the amount is a whole number of cents. */
function cents(value: number, what: string): bigint | string {
  const scaled = value * 100;
  const whole = Math.round(scaled);
  if (!Number.isFinite(value) || value < 0 || Math.abs(scaled - whole) > 1e-6) return `${what} ($${value}) is not a whole number of cents`;
  const result = BigInt(whole);
  return result > UINT64_MAX ? `${what} is too large for the book` : result;
}

const sortedTools = (l: Leash): string => canonicalJson(l.tools ? { review: [...l.tools.review].sort(), writer: [...l.tools.writer].sort() } : null);

/**
 * A leash request as the book's `raise`. The book holds the money caps, the security floor, the loss stop and
 * a hash of the venue list, and nothing else. A bypass on the topic puts the whole requested leash in force, so
 * a request that also changes what the book does not hold (the data budget, paid sources, lookup tools, the
 * exit-only switch) is not carried: the owner's approval on the account would not have covered it.
 */
export function mapLeashRequest(proposal: Proposal, inForce: Leash | null, book: BookState): Mapping {
  const no = (why: string): Mapping => ({ ok: false, why });
  if (proposal.body.kind !== 'leash') return no('not a leash request');
  const next = proposal.body.leash;
  if (next.network !== 'testnet') return no(`the requested leash is for ${next.network}; the relay carries testnet requests only`);
  if (!inForce) return no('there is no leash in force on the topic');

  const beyond: string[] = [];
  if (next.dataBudgetUsdPerDay !== inForce.dataBudgetUsdPerDay) beyond.push('the data budget');
  if (canonicalJson([...next.paidSources].sort()) !== canonicalJson([...inForce.paidSources].sort())) beyond.push('the paid sources');
  if (sortedTools(next) !== sortedTools(inForce)) beyond.push('the lookup tools');
  if (next.exitOnly !== inForce.exitOnly) beyond.push('the exit-only switch');
  if (beyond.length > 0) return no(`it changes ${beyond.join(', ')}, which the leash book does not hold`);

  const money = {
    maxTotalCents: cents(next.maxTotalUsd, 'the total cap'),
    maxGradeACents: cents(next.maxUsdByGrade.A, 'the grade A cap'),
    maxGradeBCents: cents(next.maxUsdByGrade.B, 'the grade B cap'),
    maxGradeCCents: cents(next.maxUsdByGrade.C, 'the grade C cap'),
    maxMovingCents: cents(next.maxMovingUsd, 'the moving cap'),
  };
  for (const value of Object.values(money)) if (typeof value === 'string') return no(value);
  if (!Number.isInteger(next.securityFloor) || next.securityFloor < 0 || next.securityFloor > 100) {
    return no(`the security floor ${next.securityFloor} is not a whole number from 0 to 100`);
  }
  const stopBps = next.lossStopPct === null ? 0 : next.lossStopPct * 100;
  if (!Number.isInteger(stopBps) || stopBps < 0 || stopBps > 10_000) return no(`the loss stop ${next.lossStopPct}% is not a whole number of hundredths of a percent`);
  if (next.lossStopPct !== null && stopBps === 0) return no('the loss stop is on but rounds to zero, which the book reads as off');

  const values: BookLeash = {
    maxTotalCents: money.maxTotalCents as bigint,
    maxGradeACents: money.maxGradeACents as bigint,
    maxGradeBCents: money.maxGradeBCents as bigint,
    maxGradeCCents: money.maxGradeCCents as bigint,
    maxMovingCents: money.maxMovingCents as bigint,
    securityFloor: next.securityFloor,
    lossStopBps: stopBps,
    venuesHash: venuesHashOf(next.allowedVenues),
  };
  // The book's own checks, so a request it would refuse is never put on hold.
  if (values.maxGradeACents > values.maxTotalCents) return no('the book refuses a grade A cap above the total');
  if (values.maxGradeBCents > values.maxGradeACents) return no('the book refuses a grade B cap above grade A');
  if (values.maxGradeCCents > values.maxGradeBCents) return no('the book refuses a grade C cap above grade B');
  if (values.maxMovingCents > values.maxTotalCents) return no('the book refuses a moving cap above the total');

  const now = book.leash;
  const raises: string[] = [];
  if (values.maxTotalCents > now.maxTotalCents) raises.push('total');
  if (values.maxGradeACents > now.maxGradeACents) raises.push('grade A');
  if (values.maxGradeBCents > now.maxGradeBCents) raises.push('grade B');
  if (values.maxGradeCCents > now.maxGradeCCents) raises.push('grade C');
  if (values.maxMovingCents > now.maxMovingCents) raises.push('moving');
  if (values.securityFloor < now.securityFloor) raises.push('security floor');
  if (now.lossStopBps !== 0 && (values.lossStopBps === 0 || values.lossStopBps > now.lossStopBps)) raises.push('loss stop');
  if (values.venuesHash !== now.venuesHash) {
    // The book holds a hash only. When the leash in force on the topic hashes to it, its list is the book's.
    const known = venuesHashOf(inForce.allowedVenues) === now.venuesHash ? inForce.allowedVenues : null;
    if (!known || next.allowedVenues.some((venue) => !known.includes(venue))) raises.push('venues');
  }
  const same = (Object.keys(values) as (keyof BookLeash)[]).every((key) => values[key] === now[key]);
  if (same) return no('it asks for exactly the leash the book holds');
  if (raises.length === 0) return no('it raises no limit compared with the leash the book holds now');

  return {
    ok: true,
    kind: 'raise',
    params: raiseParams(values, values.venuesHash),
    values,
    raises,
    args: {
      maxTotalCents: values.maxTotalCents.toString(),
      maxGradeACents: values.maxGradeACents.toString(),
      maxGradeBCents: values.maxGradeBCents.toString(),
      maxGradeCCents: values.maxGradeCCents.toString(),
      maxMovingCents: values.maxMovingCents.toString(),
      securityFloor: String(values.securityFloor),
      lossStopBps: String(values.lossStopBps),
      venuesHash: values.venuesHash,
    },
  };
}

/**
 * An heir request as the book's `handover`. A version is named by the hash the repository gives its folder
 * under brains/ (`versionHashOf` of its model and two fingerprints), and the book names it by the same 32 bytes.
 */
export function mapHeirRequest(proposal: Proposal, book: BookState): Mapping {
  if (proposal.body.kind !== 'heir') return { ok: false, why: 'not an heir request' };
  const { from, to } = proposal.body.handover;
  const fromHash = `0x${versionHashOf(from)}` as Hex;
  const toHash = `0x${versionHashOf(to)}` as Hex;
  if (fromHash.toLowerCase() !== book.judgement.toLowerCase()) return { ok: false, why: `it replaces version ${fromHash}, but the book's seat holds ${book.judgement}` };
  if (toHash.toLowerCase() === book.judgement.toLowerCase()) return { ok: false, why: 'that version is already in the seat' };
  return { ok: true, kind: 'handover', params: handoverParams(toHash), version: toHash, args: { next: toHash } };
}

// ---------- the account ----------

export interface AccountView {
  status: string; // PENDING, COMPLETED, CANCELLED, FAILED ...
  releaseTime: bigint;
  requester: Address;
  target: Address;
  executionSelector: Hex;
  executionParams: Hex;
  decided?: { tx: Hex; block: number; at: string }; // the transaction that completed, cancelled or failed it
}

const TERMINAL = ['CANCELLED', 'COMPLETED', 'FAILED'];

/** One request on the account, read with the owner as reader, and the transaction that decided it. */
export async function accountView(publicClient: PublicClient, chain: Chain, account: Address, reader: Address, txId: bigint, fromBlock: bigint): Promise<AccountView> {
  const guard = new GuardController(publicClient, undefined, account, chain, reader);
  const record = await guard.getTransaction(txId, reader);
  const status = TX_STATUS_NAMES[Number(record.status)] ?? String(record.status);
  const view: AccountView = {
    status,
    releaseTime: record.releaseTime,
    requester: record.params.requester,
    target: record.params.target,
    executionSelector: record.params.executionSelector,
    executionParams: record.params.executionParams,
  };
  if (TERMINAL.includes(status)) {
    const decided = await decidingTx(publicClient, account, txId, fromBlock, TX_STATUS_NAMES.indexOf(status as (typeof TX_STATUS_NAMES)[number]));
    if (decided) view.decided = decided;
  }
  return view;
}

/** The account's TransactionEvent for this request with this status, searched from `fromBlock` on in windows. */
async function decidingTx(publicClient: PublicClient, account: Address, txId: bigint, fromBlock: bigint, status: number): Promise<AccountView['decided']> {
  const head = await publicClient.getBlockNumber();
  let window = 100_000n;
  for (let from = fromBlock; from <= head; ) {
    const to = from + window - 1n < head ? from + window - 1n : head;
    let logs;
    try {
      logs = await publicClient.getContractEvents({ address: account, abi: ENGINE_BLOX_EVENTS_ABI, eventName: 'TransactionEvent', args: { txId }, fromBlock: from, toBlock: to });
    } catch (err) {
      // An endpoint that caps the range of a log query: ask for less.
      if (window > 2_000n) {
        window /= 4n;
        continue;
      }
      throw err;
    }
    const hit = logs.find((log) => Number(log.args.status) === status);
    if (hit && hit.transactionHash && hit.blockNumber !== null) {
      const block = await publicClient.getBlock({ blockNumber: hit.blockNumber });
      return { tx: hit.transactionHash, block: Number(hit.blockNumber), at: new Date(Number(block.timestamp) * 1000).toISOString() };
    }
    from = to + 1n;
  }
  return undefined;
}

/** True when the request on the account is the very call the relay opened. */
function isOurs(view: AccountView, ctx: Ctx, bookAddress: Address, carried: CarriedRequest): string | null {
  if (view.requester.toLowerCase() !== ctx.record.agent.toLowerCase()) return `it was requested by ${view.requester}, not the agent's wallet`;
  if (view.target.toLowerCase() !== bookAddress.toLowerCase()) return `it calls ${view.target}, not the leash book`;
  if (view.executionSelector.toLowerCase() !== SELECTORS[carried.kind].toLowerCase()) return `it calls ${view.executionSelector}, not ${carried.kind}`;
  if (view.executionParams.toLowerCase() !== carried.params.toLowerCase()) return 'its arguments differ from the ones the relay sent';
  return null;
}

// ---------- the two passes ----------

export interface PassOptions {
  record: RelayRecord;
  save: () => void;
  say?: (line: string) => void;
}

const stepNameOf = (proposalId: string): string => `relay-${proposalId}`;

/**
 * Requests, Hedera to the account. Opens on the account each waiting request of the agent's that the book can
 * hold, at most one raise and one handover on hold at a time, and records both sides. Holds the agent's key on
 * the account; signs nothing on Hedera.
 */
export async function requestsPass(ctx: Ctx, log: GovernanceSource, opts: PassOptions): Promise<CarriedRequest[]> {
  const { record } = opts;
  const say = opts.say ?? ctx.say;
  const roles = rolesOf(record);
  governanceTopicOf(record, log);
  const state = await governance(log, roles, record.hedera.challengePeriodMs);
  const bookAddress = ctx.record.book;
  if (!bookAddress || !ctx.record.account) throw new Error('the context has no governed account and leash book');
  const book = await readBook(ctx.publicClient, bookAddress);
  const run = relayCtx(ctx, record, opts.save);
  const opened: CarriedRequest[] = [];

  if (state.leash && !sameLeash(state.leash.leash, book)) {
    say('note: the leash in force on the topic and the leash in the book differ (see the state command); requests are judged against the book');
  }

  // A request carried earlier whose step finished but whose entry was not completed: complete it from the step.
  for (const c of record.carried) {
    const done = record.steps[c.step];
    if (!c.account && done?.txId) c.account = { txId: done.txId, tx: done.tx, block: done.block, at: done.at, url: txLink(record, done.tx) };
  }

  // One raise and one handover on hold at a time: two raises approved one after the other would leave the
  // book holding the second while the topic, where the first lapses the second, holds the first.
  const onHold = new Set<string>();
  for (const c of record.carried) {
    if (!c.account || c.decision) continue;
    const view = await accountView(ctx.publicClient, ctx.chain, ctx.record.account, ctx.record.owner, BigInt(c.account.txId), BigInt(c.account.block));
    if (view.status === 'PENDING') onHold.add(c.kind);
  }

  for (const p of state.proposals) {
    const id = p.proposal.id;
    const carried = record.carried.find((c) => c.proposalId === id);
    if (carried) continue;
    if (p.proposal.kind === 'market-answer') continue;
    if (p.payer !== roles.agent) continue;
    if (p.state !== 'waiting') {
      say(`skip ${id}: it is ${p.state}${p.how ? ` (${p.how})` : ''} on the topic`);
      continue;
    }
    const mapping = p.proposal.kind === 'leash' ? mapLeashRequest(p.proposal, state.leash?.leash ?? null, book) : mapHeirRequest(p.proposal, book);
    if (!mapping.ok) {
      say(`skip ${id}: ${mapping.why}`);
      continue;
    }
    if (onHold.has(mapping.kind)) {
      say(`skip ${id} for now: a ${mapping.kind} the relay carried is still on hold on the account`);
      continue;
    }
    const entry: CarriedRequest = {
      proposalId: id,
      kind: mapping.kind,
      digest: p.digest,
      hedera: { sequenceNumber: p.ref.sequenceNumber, consensusAt: p.ref.consensusAt, url: p.ref.url },
      step: stepNameOf(id),
      params: mapping.params,
      args: mapping.args,
    };
    const note =
      mapping.kind === 'raise'
        ? `The agent's leash request ${id} (topic message #${p.ref.sequenceNumber}), carried by the relay: a raise of ${mapping.raises!.join(', ')}. On hold for the owner.`
        : `The agent's heir request ${id} (topic message #${p.ref.sequenceNumber}), carried by the relay: version ${mapping.version}. On hold for the owner.`;
    const done = await request(run, entry.step, mapping.kind, mapping.params, note);
    if (!done.txId) throw new Error(`the account gave request ${id} no number (${done.tx})`);
    entry.account = { txId: done.txId, tx: done.tx, block: done.block, at: done.at, url: txLink(record, done.tx) };
    // Recorded after the call: a run that stops in between finds the call under `steps` (or its hash under
    // `sent`), and `step` neither sends it twice nor forgets it.
    record.carried.push(entry);
    opts.save();
    onHold.add(mapping.kind);
    opened.push(entry);
    say(`carried ${id} (topic message #${p.ref.sequenceNumber}, ${p.ref.url}) as request ${done.txId} on the account: ${entry.account.url}`);
  }
  return opened;
}

/** True when the leash in force on the topic says what the book holds (on the fields the book holds). */
export function sameLeash(leash: Leash, book: BookState): boolean {
  const mapped = mapLeashRequest(
    { id: 'compare', kind: 'leash', at: new Date(0).toISOString(), challengeEndsAt: new Date(0).toISOString(), promise: 'compare', body: { kind: 'leash', leash, why: 'compare' } },
    leash,
    book,
  );
  return !mapped.ok && mapped.why === 'it asks for exactly the leash the book holds';
}

/**
 * Decisions, the account back to Hedera. For each carried request whose fate on the account is settled, the
 * owner publishes what the topic's rules offer: a bypass for an approval, a challenge for a cancel or a call the
 * book refused. Holds the owner's key on Hedera; signs nothing on the account.
 */
export async function decisionsPass(ctx: Ctx, log: GovernanceSource, owner: Publisher, opts: PassOptions): Promise<{ proposalId: string; ref: LogRef; type: 'bypass' | 'challenge' }[]> {
  const { record } = opts;
  const say = opts.say ?? ctx.say;
  const roles = rolesOf(record);
  governanceTopicOf(record, log);
  if (owner.accountId !== roles.owner) throw new Error(`the Hedera key pays as ${owner.accountId}, but the owner is ${roles.owner}`);
  const accountAddress = ctx.record.account;
  const bookAddress = ctx.record.book;
  if (!accountAddress || !bookAddress) throw new Error('the context has no governed account and leash book');
  const published: { proposalId: string; ref: LogRef; type: 'bypass' | 'challenge' }[] = [];
  let state = await governance(log, roles, record.hedera.challengePeriodMs);

  for (const c of record.carried) {
    if (!c.account || c.published) continue;
    const view = await accountView(ctx.publicClient, ctx.chain, accountAddress, ctx.record.owner, BigInt(c.account.txId), BigInt(c.account.block));
    const wrong = isOurs(view, ctx, bookAddress, c);
    if (wrong) throw new Error(`request ${c.account.txId} on the account is not the one carried for ${c.proposalId}: ${wrong}`);
    const p = state.proposals.find((s) => s.proposal.id === c.proposalId);
    if (!p || p.digest !== c.digest) throw new Error(`the topic does not hold request ${c.proposalId} as it was carried`);

    if (view.status === 'PENDING') {
      const release = new Date(Number(view.releaseTime) * 1000).toISOString();
      say(`${c.proposalId}: on hold on the account (request ${c.account.txId}; its hold ends ${release}, and until then the owner may cancel it or sign an early approval); ${p.state} on the topic${p.state === 'waiting' ? ` until ${p.challengeEndsAt}` : ''}. Nothing published.`);
      continue;
    }
    if (!TERMINAL.includes(view.status)) {
      say(`${c.proposalId}: the account reports ${view.status}; nothing published`);
      continue;
    }
    if (!view.decided) throw new Error(`request ${c.account.txId} is ${view.status} on the account, but its transaction was not found in the account's events`);
    const status = view.status as 'COMPLETED' | 'CANCELLED' | 'FAILED';
    c.decision = { status, tx: view.decided.tx, at: view.decided.at, url: txLink(record, view.decided.tx) };
    opts.save();
    const open = p.state === 'waiting' || p.state === 'challenged';

    if (status === 'COMPLETED') {
      if (p.bypass) {
        c.published = { type: 'bypass', sequenceNumber: p.bypass.ref.sequenceNumber, consensusAt: p.bypass.ref.consensusAt, url: p.bypass.ref.url };
      } else if (open) {
        const note = `Approved on the governed account ${accountAddress} on Arbitrum Sepolia (request ${c.account.txId}): ${c.decision.url}`;
        const ref = await publishBypass(owner, roles, c.proposalId, note);
        c.published = { type: 'bypass', sequenceNumber: ref.sequenceNumber, consensusAt: ref.consensusAt, url: ref.url };
        published.push({ proposalId: c.proposalId, ref, type: 'bypass' });
        say(`${c.proposalId}: approved on the account (${c.decision.url}); bypass published by ${owner.accountId}: message #${ref.sequenceNumber} ${ref.url}`);
      } else if (p.state === 'in-force') {
        c.published = { type: 'none', why: `already in force on the topic (${p.how ?? 'in force'}) when the approval was read` };
        say(`${c.proposalId}: approved on the account; already in force on the topic (${p.how}). Nothing published.`);
      } else {
        // The account ran the raise and the topic will never put it in force: the book holds more than the topic.
        c.published = { type: 'none', why: `the topic rejected it (${p.how ?? ''}: ${p.why ?? ''}) while the account approved it` };
        say(`${c.proposalId}: MISMATCH: approved on the account, but ${p.state} on the topic (${p.how}: ${p.why}). The book now holds a leash the topic does not; the agent's wallet can cut the book back at once.`);
      }
    } else {
      const what = status === 'CANCELLED' ? 'cancelled' : 'approved, but the leash book refused the call, so nothing changed';
      const reason = `On the governed account ${accountAddress} on Arbitrum Sepolia, request ${c.account.txId} was ${what}: ${c.decision.url}`;
      const already = p.challenges.find((ch) => ch.payer === roles.owner && ch.reason.includes(view.decided!.tx));
      if (already) {
        c.published = { type: 'challenge', sequenceNumber: already.ref.sequenceNumber, consensusAt: already.ref.consensusAt, url: already.ref.url };
      } else if (open) {
        const evidence = record.arbitrum?.local ? [] : [{ what: `the ${status === 'CANCELLED' ? 'cancel' : 'failed call'} on the governed account`, url: c.decision.url, at: c.decision.at }];
        const ref = await publishChallenge(owner, roles, c.proposalId, reason, evidence);
        c.published = { type: 'challenge', sequenceNumber: ref.sequenceNumber, consensusAt: ref.consensusAt, url: ref.url };
        published.push({ proposalId: c.proposalId, ref, type: 'challenge' });
        say(`${c.proposalId}: ${what} on the account (${c.decision.url}); challenge published by ${owner.accountId}: message #${ref.sequenceNumber} ${ref.url}`);
      } else if (p.state === 'in-force') {
        c.published = { type: 'none', why: `in force on the topic (${p.how ?? ''}) although the account ${status === 'CANCELLED' ? 'cancelled' : 'did not run'} it` };
        say(`${c.proposalId}: MISMATCH: ${what} on the account, but in force on the topic (${p.how}). The owner's way back on the topic is a cut: a leash message no longer than the book's.`);
      } else {
        c.published = { type: 'none', why: `already ${p.state} on the topic (${p.how ?? ''})` };
        say(`${c.proposalId}: ${what} on the account; already ${p.state} on the topic. Nothing published.`);
      }
    }
    opts.save();
    if (published.length > 0) state = await governance(log, roles, record.hedera.challengePeriodMs);
  }
  return published;
}

// ---------- the state ----------

function leashWords(l: { total: number; a: number; b: number; c: number; moving: number; floor: number; stop: number | null }): string {
  return `total $${l.total}, grade A/B/C $${l.a}/$${l.b}/$${l.c}, moving $${l.moving}, floor ${l.floor}, loss stop ${l.stop === null ? 'off' : `${l.stop}%`}`;
}

/** Both sides, line by line: the leash on the topic, the leash in the book, and each carried request. */
export async function stateLines(publicClient: PublicClient, chain: Chain, run: Pick<RunRecord, 'account' | 'book' | 'owner'>, log: GovernanceSource, record: RelayRecord): Promise<string[]> {
  const lines: string[] = [];
  const roles = rolesOf(record);
  const state: GovernanceState = await governance(log, roles, record.hedera.challengePeriodMs);
  lines.push(`Hedera testnet, governance topic ${log.topics.approvals} (challenge period read as ${record.hedera.challengePeriodMs / 86_400_000} days), as of ${state.asOf}`);
  const h = state.leash;
  lines.push(
    h
      ? `  leash in force: version ${h.leash.version} (${h.via}${h.proposalId ? ` ${h.proposalId}` : ''}, since ${h.since}): ${leashWords({ total: h.leash.maxTotalUsd, a: h.leash.maxUsdByGrade.A, b: h.leash.maxUsdByGrade.B, c: h.leash.maxUsdByGrade.C, moving: h.leash.maxMovingUsd, floor: h.leash.securityFloor, stop: h.leash.lossStopPct })}, ${h.leash.allowedVenues.length} venues`
      : '  leash in force: none (the owner has not signed one)',
  );
  if (!run.book || !run.account) throw new Error('no governed account and leash book in the record');
  const book = await readBook(publicClient, run.book);
  const b = book.leash;
  lines.push(`Arbitrum Sepolia, leash book ${run.book} on account ${run.account}`);
  lines.push(
    `  leash in the book: version ${book.version} (since ${new Date(Number(book.since) * 1000).toISOString()}): ${leashWords({ total: usd(b.maxTotalCents), a: usd(b.maxGradeACents), b: usd(b.maxGradeBCents), c: usd(b.maxGradeCCents), moving: usd(b.maxMovingCents), floor: b.securityFloor, stop: b.lossStopBps === 0 ? null : b.lossStopBps / 100 })}, venues ${b.venuesHash.slice(0, 10)}…`,
  );
  lines.push(`  judgement in the seat: ${book.judgement}`);
  lines.push(`Both sides agree on the leash: ${h ? (sameLeash(h.leash, book) ? 'yes' : 'NO') : 'no leash on the topic yet'}`);

  lines.push(record.carried.length === 0 ? 'Carried requests: none' : 'Carried requests:');
  const sameAccount = record.arbitrum?.account.toLowerCase() === run.account.toLowerCase();
  for (const c of record.carried) {
    const p = state.proposals.find((s) => s.proposal.id === c.proposalId);
    const topicSide = p ? `${p.state}${p.how ? ` (${p.how})` : ''}${p.state === 'waiting' ? `, unchallenged until ${p.challengeEndsAt}` : ''}` : 'not readable';
    let accountSide = 'not opened';
    if (c.account && sameAccount) {
      const view = await accountView(publicClient, chain, run.account, run.owner, BigInt(c.account.txId), BigInt(c.account.block));
      accountSide = `request ${c.account.txId} ${view.status}${view.status === 'PENDING' ? `, the hold ends ${new Date(Number(view.releaseTime) * 1000).toISOString()}` : ''}`;
    } else if (c.account) {
      accountSide = `request ${c.account.txId} on another account (${record.arbitrum?.account}); recorded ${c.decision?.status ?? 'PENDING'}`;
    }
    lines.push(`  ${c.proposalId} (${c.kind}): topic ${topicSide} | account ${accountSide}`);
    lines.push(`    topic message #${c.hedera.sequenceNumber} ${c.hedera.url}`);
    if (c.account) lines.push(`    request: ${c.account.url}`);
    if (c.decision) lines.push(`    ${c.decision.status.toLowerCase()}: ${c.decision.url}`);
    if (c.published && c.published.type !== 'none') lines.push(`    ${c.published.type} on the topic: message #${c.published.sequenceNumber} ${c.published.url}`);
    else if (c.published) lines.push(`    nothing published: ${c.published.why}`);
  }
  const others = state.proposals.filter((p) => !record.carried.some((c) => c.proposalId === p.proposal.id));
  for (const p of others) lines.push(`  not carried: ${p.proposal.id} (${p.proposal.kind}): ${p.state}${p.how ? ` (${p.how})` : ''}`);
  return lines;
}

