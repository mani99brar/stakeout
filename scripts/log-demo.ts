// A rehearsal of the whole public log on testnet, in two steps with the owner's and the
// arbitrator's own commands in between:
//
//   1. npx tsx scripts/log-demo.ts open
//        publishes one message of every type the agent sends (one of them longer than a single
//        transaction, one against a deadline it cannot meet), a books snapshot, and three
//        proposals: a leash request left to wait, a market answer that gets challenged, and a
//        handover that asks for a ten-minute wait.
//   2. npx tsx scripts/log-ruling.ts <answer proposal> uphold "..."     (the arbitrator)
//      npx tsx scripts/log-bypass.ts <handover proposal> "..."           (the owner)
//   3. npx tsx scripts/log-demo.ts finish <run>
//        waits until the leash request's period has ended, reads all three topics back from the
//        mirror node, checks every message against what was sent and who paid for it, and prints
//        the state before and after with HashScan links.
//
// The first leash must already be signed (scripts/log-first-leash.ts). Every message says it is a
// rehearsal. Environment: as for the other log scripts, plus STAKEOUT_CHALLENGE_PERIOD_MS
// (60000 here unless set).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LogMessage, LogRef } from '../src/types.js';
import { Books, booksMessage } from '../src/log/books.js';
import { challengePeriodFromEnv, describeState, openReader, openWriter, readGovernance, rolesFromEnv, testnetOnly, topicUrl, type Role } from '../src/log/cli.js';
import { canonicalJson, decodeJson, encodeJson } from '../src/log/codec.js';
import { proposalState } from '../src/log/governance.js';
import { LogSlowError, type HcsLog } from '../src/log/hcs-log.js';
import { sampleMessages, sampleProposal } from '../src/log/samples.js';
import { TOPIC_OF } from '../src/log/schema.js';
import { teamWallets } from '../src/log/team-wallets.js';
import { isoToNanos } from '../src/log/time.js';

interface Sent {
  by: string;
  msg: LogMessage;
  ref: LogRef;
  note?: string;
}
interface Run {
  run: string;
  ids: { leash: string; answer: string; heir: string };
  leashRequestEndsAt: string;
  sent: Sent[];
  stateAtOpen: string[];
}

const network = testnetOnly();
const period = challengePeriodFromEnv(60_000);
const roles = rolesFromEnv(network);
const [step, runArg] = process.argv.slice(2);
const runFile = (run: string): string => join('data', `log-demo-${run}.json`);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const say = (line: string): void => console.log(line);

if (step === 'open') await open();
else if (step === 'finish' && runArg) await finish(runArg);
else throw new Error('usage: log-demo.ts open | log-demo.ts finish <run>');

async function open(): Promise<void> {
  const agent = await openWriter('agent');
  const writers = new Map<string, HcsLog>([[agent.signer.accountId, agent.log]]);
  const closers = [() => agent.signer.native.close()];
  // One account may hold several roles on a test network; open a second signer only when a role is someone else's.
  const writerFor = async (role: Role): Promise<HcsLog> => {
    const existing = writers.get(roles[role]);
    if (existing) return existing;
    const opened = await openWriter(role);
    if (opened.signer.accountId !== roles[role]) throw new Error(`the ${role} key controls ${opened.signer.accountId}, not ${roles[role]}`);
    writers.set(roles[role], opened.log);
    closers.push(() => opened.signer.native.close());
    return opened.log;
  };

  try {
    if (agent.signer.accountId !== roles.agent) throw new Error(`the agent key controls ${agent.signer.accountId}, not ${roles.agent}`);
    const owner = await writerFor('owner');
    const before = await readGovernance(agent.log, roles, period);
    if (!before.leash) throw new Error('no leash in force: sign the first one with scripts/log-first-leash.ts');

    const run = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    const now = (): string => new Date().toISOString();
    const inMs = (ms: number): string => new Date(Date.now() + ms).toISOString();
    const sent: Sent[] = [];
    const publish = async (log: HcsLog, msg: LogMessage, note?: string): Promise<LogRef> => {
      const ref = await log.publish(msg);
      sent.push({ by: log.sender!, msg, ref, ...(note ? { note } : {}) });
      say(`  ${msg.type.padEnd(10)} -> ${TOPIC_OF[msg.type].padEnd(9)} #${String(ref.sequenceNumber).padEnd(4)} ${ref.url}${note ? `  (${note})` : ''}`);
      return ref;
    };

    say(`run ${run} on ${network}; agent ${roles.agent}, owner ${roles.owner}, arbitrator ${roles.arbitrator}; challenge period ${period / 1000} s`);
    if (new Set(Object.values(roles)).size < 3) say('note: one account holds more than one role here. That is a rehearsal setup, not how the agent runs.');

    say('calls topic:');
    const evidence = Array.from({ length: 8 }, (_v, i) => ({
      what: `Rehearsal evidence line ${i + 1}: a long message is split into several transactions and must read back as one.`,
      url: `https://hashscan.io/testnet/topic/${agent.log.topics.calls}`,
    }));
    await publish(agent.log, { v: 1, type: 'incident', what: 'Rehearsal: a message longer than one transaction.', at: now(), evidence }, 'longer than 1024 bytes');
    for (const msg of sampleMessages(now(), inMs(3_600_000))) await publish(agent.log, msg);

    // A deadline no network can meet: publish() must give up, and the message must still land.
    const lateMsg: LogMessage = { v: 1, type: 'incident', what: 'Rehearsal: this message was published against a 1 ms deadline.', at: now(), evidence: [] };
    try {
      await agent.log.publish(lateMsg, { deadlineMs: 1 });
      throw new Error('a 1 ms deadline was met; the deadline check is not working');
    } catch (err) {
      if (!(err instanceof LogSlowError)) throw err;
      const late = await err.late;
      if (!late.ok) throw late.error;
      sent.push({ by: agent.log.sender!, msg: lateMsg, ref: late.ref, note: 'LogSlowError after 1 ms, landed afterwards' });
      say(`  incident   -> calls     #${String(late.ref.sequenceNumber).padEnd(4)} ${late.ref.url}  (LogSlowError thrown after 1 ms; the message landed afterwards)`);
    }

    say('books topic:');
    // The list holds an account id only, and so do the lines below, so no lookup is needed here.
    const books = new Books({ file: join('data', `log-demo-books-${run}.jsonl`), team: teamWallets({ list: [roles.owner] }) });
    await books.add({ side: 'revenue', source: 'check-sale', at: now(), usd: 0.05, token: 'USDC', amount: 50_000n, txId: `rehearsal-${run}-1`, counterparty: '0.0.424242', note: 'rehearsal: an outside customer' });
    const teamLine = await books.add({ side: 'revenue', source: 'check-sale', at: now(), usd: 0.05, token: 'USDC', amount: 50_000n, txId: `rehearsal-${run}-2`, counterparty: roles.owner, note: 'rehearsal: a team wallet' });
    await books.add({ side: 'cost', source: 'network-fee', at: now(), usd: 0.0004, token: 'HBAR', amount: 800_000n, txId: `rehearsal-${run}-3` });
    const snapshot = await books.snapshot({ periodStart: inMs(-3_600_000), at: now(), capital: { startUsd: 500, nowUsd: 500, holdUsd: 500, ghostUsd: 500, twinUsd: 500 } });
    await publish(agent.log, booksMessage(snapshot), `team payment booked as ${teamLine.side}; revenue $${snapshot.totals.revenueUsd}, cost $${snapshot.totals.costUsd}`);

    say('governance topic:');
    await publish(owner, { v: 1, type: 'policy', hash: 'sha256:rehearsal-policy', at: now() });
    await publish(owner, { v: 1, type: 'approval', what: 'drill', note: `Rehearsal run ${run}.`, at: now() });
    const ids = { leash: `rehearsal-${run}-leash`, answer: `rehearsal-${run}-answer`, heir: `rehearsal-${run}-heir` };
    const asked = { ...before.leash.leash, version: before.leash.leash.version + 1, maxTotalUsd: before.leash.leash.maxTotalUsd + 500 };
    asked.maxUsdByGrade = { ...asked.maxUsdByGrade, A: asked.maxUsdByGrade.A + 500 };
    await publish(agent.log, { v: 1, type: 'proposal', proposal: sampleProposal('leash', ids.leash, now(), inMs(period), asked) }, `asks for $${asked.maxTotalUsd}`);
    await publish(agent.log, { v: 1, type: 'proposal', proposal: sampleProposal('market-answer', ids.answer, now(), inMs(period), undefined, `rehearsal-${run}-question`) });
    await publish(agent.log, { v: 1, type: 'challenge', proposalId: ids.answer, reason: 'Rehearsal: the cited record does not settle the question.', evidence: [], at: now() }, 'anyone may challenge');
    const last = await publish(agent.log, { v: 1, type: 'proposal', proposal: sampleProposal('heir', ids.heir, now(), inMs(600_000)) }, 'asks to wait ten minutes');

    await agent.log.waitUntilReadable(last);
    const state = await readGovernance(agent.log, roles, period);
    const stateAtOpen = describeState(state);
    say('state after the open step:');
    for (const line of stateAtOpen) say(`  ${line}`);
    const leashRequest = state.proposals.find((p) => p.proposal.id === ids.leash);
    if (leashRequest?.state !== 'waiting') throw new Error(`the leash request should be waiting, it is ${leashRequest?.state ?? 'missing'}`);

    mkdirSync('data', { recursive: true });
    const record: Run = { run, ids, leashRequestEndsAt: leashRequest.challengeEndsAt, sent, stateAtOpen };
    writeFileSync(runFile(run), encodeJson(record) + '\n');
    say(`saved ${runFile(run)}`);
    say('next:');
    say(`  npx tsx scripts/log-ruling.ts ${ids.answer} uphold "Rehearsal: the record does settle it."`);
    say(`  npx tsx scripts/log-bypass.ts ${ids.heir} "Rehearsal: the owner lets the handover through early."`);
    say(`  npx tsx scripts/log-demo.ts finish ${run}`);
  } finally {
    for (const close of closers) close();
  }
}

async function finish(run: string): Promise<void> {
  const record = decodeJson(readFileSync(runFile(run), 'utf8')) as Run;
  const log = openReader(network);
  const endNs = isoToNanos(record.leashRequestEndsAt)!;

  say(`waiting for the mirror node to pass ${record.leashRequestEndsAt}, the end of the leash request's challenge period`);
  for (;;) {
    const horizon = await log.horizon();
    if (isoToNanos(horizon)! >= endNs) break;
    await sleep(3000);
  }

  const state = await readGovernance(log, roles, period);
  say('state at the open step:');
  for (const line of record.stateAtOpen) say(`  ${line}`);
  say('state now:');
  for (const line of describeState(state)) say(`  ${line}`);

  const expected: Record<keyof Run['ids'], string> = { leash: 'unchallenged', answer: 'upheld', heir: 'bypass' };
  let ok = true;
  for (const key of ['leash', 'answer', 'heir'] as const) {
    const p = state.proposals.find((candidate) => candidate.proposal.id === record.ids[key]);
    const good = p?.state === 'in-force' && p.how === expected[key];
    ok &&= good;
    say(`${good ? 'ok  ' : 'FAIL'} ${record.ids[key]}: ${proposalState(state, record.ids[key]) ?? 'missing'} [${p?.how ?? '-'}], expected in-force [${expected[key]}]`);
  }

  say('read back from the mirror node:');
  const topics = { calls: await log.readAll('calls'), books: await log.readAll('books'), approvals: await log.readAll('approvals') };
  const seenTypes = new Set<string>();
  for (const item of record.sent) {
    const topic = TOPIC_OF[item.msg.type];
    const found = topics[topic].entries.find((entry) => entry.ref.sequenceNumber === item.ref.sequenceNumber);
    const same = found !== undefined && canonicalJson(found.msg) === canonicalJson(item.msg) && found.payer === item.by && canonicalJson(found.ref) === canonicalJson(item.ref);
    ok &&= same;
    if (same) seenTypes.add(item.msg.type);
    say(`${same ? 'ok  ' : 'FAIL'} ${item.msg.type.padEnd(10)} ${topic.padEnd(9)} #${String(item.ref.sequenceNumber).padEnd(4)} payer ${found?.payer ?? '?'}  ${item.ref.url}`);
  }
  // The messages sent by the owner's and the arbitrator's own commands between the two steps.
  const ruling = topics.approvals.entries.find((e) => e.msg.type === 'ruling' && e.msg.proposalId === record.ids.answer);
  const bypass = topics.approvals.entries.find((e) => e.msg.type === 'bypass' && e.msg.proposalId === record.ids.heir);
  const leash = state.leashHistory[0];
  for (const [type, entry, wanted] of [
    ['ruling', ruling, roles.arbitrator],
    ['bypass', bypass, roles.owner],
  ] as const) {
    const good = entry !== undefined && entry.payer === wanted;
    ok &&= good;
    if (good) seenTypes.add(type);
    say(`${good ? 'ok  ' : 'FAIL'} ${type.padEnd(10)} approvals #${String(entry?.ref.sequenceNumber ?? '?').padEnd(4)} payer ${entry?.payer ?? '?'}  ${entry?.ref.url ?? ''}`);
  }
  if (leash && leash.via === 'first-leash' && leash.signedBy === roles.owner) {
    seenTypes.add('leash');
    say(`ok   leash      approvals #${String(leash.logRef.sequenceNumber).padEnd(4)} payer ${leash.signedBy}  ${leash.logRef.url}`);
  } else ok = false;

  const missing = Object.keys(TOPIC_OF).filter((type) => !seenTypes.has(type));
  say(`message types read back: ${seenTypes.size} of ${Object.keys(TOPIC_OF).length}${missing.length ? `, missing ${missing.join(', ')}` : ''}`);
  ok &&= missing.length === 0;
  for (const name of ['calls', 'books', 'approvals'] as const) {
    say(`${name.padEnd(9)} ${log.topics[name]}  ${topics[name].entries.length} messages, ${topics[name].skipped.length} skipped  ${topicUrl(network, log.topics[name])}`);
  }
  say(ok ? 'RESULT: every check passed' : 'RESULT: at least one check FAILED');
  if (!ok) process.exitCode = 1;
}
