// The running agent.
//
//   npx tsx src/run.ts --dry-run             reads the network, runs one round, prints what the agent
//                                            would say and do. Loads no key and sends nothing.
//   npx tsx src/run.ts --dry-run --leash f   the same, trying the leash in file f instead of the one in force
//   npx tsx src/run.ts --once                one real round, then stop
//   npx tsx src/run.ts                       round after round, until SIGTERM
//
// The network is testnet unless STAKEOUT_NETWORK=mainnet. Signing on mainnet also needs
// STAKEOUT_CONFIRM_MAINNET=yes; a dry run needs neither a key nor that word.
// See docs/runbook.md for every setting and for the steps to go live.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Agent, describe, type RoundReport } from './app/agent.js';
import { LiveProfiles, buildShop, serveShop } from './app/shop.js';
import { wire } from './app/wire.js';

const args = process.argv.slice(2);
const flag = (name: string): boolean => args.includes(name);
const valueOf = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const known = new Set(['--dry-run', '--leash', '--once', '--no-model']);
for (const [i, a] of args.entries()) {
  if (a.startsWith('--') && !known.has(a)) throw new Error(`unknown option ${a}; see the top of src/run.ts`);
  if (!a.startsWith('--') && args[i - 1] !== '--leash') throw new Error(`unexpected argument ${a}`);
}

const dryRun = flag('--dry-run');
const once = flag('--once') || dryRun;
const say = (line: string): void => console.log(`${new Date().toISOString()} ${line}`);

const leashFile = valueOf('--leash');
const wired = await wire({
  dryRun,
  confirmMainnet: process.env.STAKEOUT_CONFIRM_MAINNET === 'yes',
  ...(leashFile ? { leashFile } : {}),
  say,
});
const { parts } = wired;
if (flag('--no-model')) {
  // For a dry run on a machine with no model login: the round then runs on the plain rules alone.
  parts.brain = {
    ...parts.brain,
    runner: async () => ({ stdout: '', stderr: 'the model was switched off for this run', exitCode: 1, timedOut: false }),
  };
}
const agent = new Agent(parts);

say(
  `stakeout on ${parts.network}${dryRun ? ' (DRY RUN: no key loaded, nothing is sent)' : ''} | agent ${parts.agentAccount ?? 'no account'} | ` +
    `parts on: ${[...parts.features].join(', ') || 'none'} | topics ${parts.log ? Object.values(parts.log.topics).join(' ') : 'none'}`,
);

// The shop, in this same process, when it is switched on.
const live = new LiveProfiles();
let shop: Awaited<ReturnType<typeof serveShop>> | null = null;
if (!dryRun && parts.features.has('shop') && wired.team) {
  try {
    const built = await buildShop({ agent, team: wired.team, live });
    const port = Number(process.env.STAKEOUT_SHOP_PORT ?? 4410);
    const host = process.env.STAKEOUT_SHOP_HOST ?? '127.0.0.1';
    shop = await serveShop(built, port, host);
    say(`shop on http://${host}:${port}, paid to ${parts.agentAccount}`);
  } catch (err) {
    say(`the shop did not start (${err instanceof Error ? err.message : String(err)}); the agent runs without it`);
  }
}

const heartbeatFile = join(parts.dataDir, `heartbeat.${parts.network}.json`);
function heartbeat(report: RoundReport | null, error?: string): void {
  if (dryRun) return;
  mkdirSync(parts.dataDir, { recursive: true });
  const body = {
    at: new Date().toISOString(),
    pid: process.pid,
    network: parts.network,
    agent: parts.agentAccount,
    round: report
      ? { at: report.at, leash: report.leash, said: report.said.length, moved: report.moved.length, modelCalls: report.modelCalls, drill: report.drill }
      : null,
    ...(error ? { error } : {}),
  };
  const draft = `${heartbeatFile}.tmp`;
  writeFileSync(draft, JSON.stringify(body, null, 2) + '\n');
  renameSync(draft, heartbeatFile);
}

function print(report: RoundReport): void {
  const line = (text = ''): void => console.log(text);
  line();
  line(`ROUND at ${report.at}${report.drill ? '  [DRILL]' : ''}`);
  line(report.leash ? `leash: version ${report.leash.version}${report.leash.exitOnly ? ', EXIT-ONLY' : ''} (${report.leash.via})` : 'leash: none in force');
  line(`capital the agent may place: $${report.capitalUsd.toFixed(2)}`);
  line();
  line('GRADES');
  for (const p of report.profiles) {
    const weighted = (p as { weighted?: number }).weighted;
    line(
      `  ${p.grade}  ${p.venue.name}  (${p.venue.contract})${weighted === undefined ? '' : `  weighted ${weighted}`}  ` +
        `security ${p.scores.security} price ${p.scores.price} profit ${p.scores.profit} sentiment ${p.scores.sentiment}`,
    );
    line(`     ${p.summary}`);
  }
  if (report.allocation) {
    line();
    line('WHERE THE MONEY WOULD GO (the allocator, inside the leash)');
    for (const t of report.allocation.targets) {
      const check = report.entryChecks.find((c) => c.venueId === t.venueId);
      line(`  ${t.venueId}: grade ${t.grade ?? '-'}, holds $${t.currentUsd.toFixed(2)}, target $${t.targetUsd.toFixed(2)} (${t.why})`);
      if (check) line(`     leash check on an entry: ${check.ok ? 'passes' : `refused: ${check.why}`}`);
    }
    line(`  waits as USDC in the agent's own account: $${report.allocation.cashUsd.toFixed(2)}`);
  }
  line();
  line(`SIGNALS: ${report.signals.length === 0 ? 'none new' : ''}`);
  for (const sig of report.signals) line(`  [${sig.severity}] ${sig.watcher}: ${sig.summary}`);
  line();
  line(dryRun ? 'WHAT THE AGENT WOULD SAY' : 'WHAT THE AGENT SAID');
  if (report.said.length === 0) line('  nothing');
  for (const msg of report.said) line(`  ${describe(msg)}`);
  line();
  line(dryRun ? 'WHAT THE AGENT WOULD DO' : 'WHAT THE AGENT DID');
  if (report.wouldDo.length === 0 && report.moved.length === 0) line('  nothing moves');
  for (const w of report.wouldDo) {
    if (w.actions.length === 0) line(`  under call #${w.call.seq} (${w.call.word}): no transaction`);
    for (const a of w.actions) {
      const amounts = 'give' in a ? (Array.isArray(a.give) ? a.give : [a.give]).map((g) => `${g.amount} of ${g.token}`).join(' + ') : '';
      const share = a.kind === 'exit' ? `, ${a.fractionBps} bps` : '';
      line(`  under call #${w.call.seq} (${w.call.word}): ${a.kind} in ${a.venueId}${amounts ? `, giving ${amounts}` : ''}${share}`);
    }
  }
  for (const r of report.moved) line(`  ${r.action} in ${r.venueId} under call #${r.callSeq}: ${r.url}`);
  line();
  line(`model calls this round: ${report.modelCalls}`);
  if (report.notes.length > 0) {
    line('NOTES');
    for (const n of report.notes) line(`  ${n}`);
  }
}

// One process per key: a second agent signing with the same account stops here, before its first round.
agent.lock();
process.on('exit', () => agent.unlock());

let stopping = false;
let wake: (() => void) | null = null;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    say(`${signal}: finishing the transaction in flight, sending nothing new`);
    void agent.stop();
    wake?.();
  });
}

const roundMs = Number(process.env.STAKEOUT_ROUND_MS ?? 300_000);
if (!Number.isFinite(roundMs) || roundMs < 1000) throw new Error('STAKEOUT_ROUND_MS must be at least 1000');

let failed = false;
try {
  while (!stopping) {
    failed = false;
    try {
      const report = await agent.round();
      live.update(report.profiles, agent.lastStates, agent.lastFloor, agent.forShop());
      heartbeat(report);
      if (once) print(report);
    } catch (err) {
      // One failed round is not the end: nothing was said, so nothing moved. The next round reads everything again.
      const why = err instanceof Error ? (err.stack ?? err.message) : String(err);
      say(`the round failed: ${why}`);
      heartbeat(null, err instanceof Error ? err.message : String(err));
      failed = true;
    }
    // A stop that arrived during the round ends the loop here, without the wait between rounds.
    if (once || stopping) break;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, roundMs);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }
} finally {
  await agent.stop();
  if (shop) await shop.stop();
  wired.close();
}
process.exit(failed ? 1 : 0);
