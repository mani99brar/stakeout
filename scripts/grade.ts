// Prints risk profiles with links to the public records behind them. Read-only: it loads no
// key and sends no transaction.
//
//   STAKEOUT_NETWORK=mainnet npx tsx scripts/grade.ts hedera:saucerswap-v2:0.0.3964804
//   STAKEOUT_NETWORK=mainnet npx tsx scripts/grade.ts 0.0.731861          (a bare pool or token id)
//   STAKEOUT_NETWORK=mainnet npx tsx scripts/grade.ts --top 5             (the 5 largest V2 pools)
//   npx tsx scripts/grade.ts --external aave-v3                           (a protocol on another chain)
//   add --json for machine-readable output, --list to print the venue ids found
//   add --signals 15 to also run the watchers over the last 15 minutes for the venues named,
//   or --signals-from <ISO time> --signals-to <ISO time> to replay a past window
//
// Each venue is printed with two letters: the grade to act on, which has memory and moves only
// after a score has cleared a line by a margin, and the grade this one read gives. The memory is
// a small file, <data folder>/grades/steady-<network>.json; --no-memory neither reads nor writes
// it. The data folder is STAKEOUT_DATA_DIR (default: data). --cache <folder> reads through
// another HTTP cache, for example an empty one to compare a cold run with a warm one.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { netFromEnv } from '../src/config.js';
import { discoverVenues, findVenue } from '../src/watch/discover.js';
import { profileExternal } from '../src/profile/external.js';
import { collectFacts, talkTargetFor, watchTargetFor } from '../src/profile/collect.js';
import { makeReaders } from '../src/profile/profile.js';
import { scoreVenue } from '../src/profile/score.js';
import { forMoney, steadyGrade, steadyLines, type SteadyGrade } from '../src/profile/steady.js';
import { DEFAULT_THRESHOLDS } from '../src/profile/thresholds.js';
import { allWatchers, runWatchers } from '../src/watch/index.js';
import { DefiLlamaHacks } from '../src/watch/sources/defillama.js';
import type { GradedProfile } from '../src/profile/score.js';
import type { RiskProfile, VenueRef } from '../src/types.js';

const args = process.argv.slice(2);
const flag = (name: string): boolean => args.includes(name);
const valueOf = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const asJson = flag('--json');
const network = netFromEnv();
const dataDir = process.env.STAKEOUT_DATA_DIR ?? 'data';
const readers = makeReaders(network, { cacheDir: valueOf('--cache') ?? join(dataDir, 'cache', 'http') });

// The memory of the grades to act on: one state per venue, plain JSON.
const useMemory = !flag('--no-memory');
const memoryFile = join(dataDir, 'grades', `steady-${network}.json`);
function loadMemory(): Record<string, SteadyGrade> {
  if (!useMemory) return {};
  try {
    const parsed = JSON.parse(readFileSync(memoryFile, 'utf8')) as Record<string, SteadyGrade>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {}; // no file yet, or an unreadable one: every venue starts from its first read
  }
}
function saveMemory(memory: Record<string, SteadyGrade>): void {
  if (!useMemory) return;
  mkdirSync(join(dataDir, 'grades'), { recursive: true });
  writeFileSync(`${memoryFile}.tmp`, JSON.stringify(memory, null, 2));
  renameSync(`${memoryFile}.tmp`, memoryFile);
}
const memory = loadMemory();

const jsonSafe = (_k: string, v: unknown): unknown => (typeof v === 'bigint' ? v.toString() : v);

function print(p: RiskProfile | GradedProfile): void {
  if (asJson) {
    console.log(JSON.stringify(p, jsonSafe, 2));
    return;
  }
  const steady = 'steady' in p ? (p as { steady: SteadyGrade }).steady : undefined;
  const s = steady ? steady.raw.scores : p.scores;
  console.log(`\n${'='.repeat(100)}`);
  console.log(`${p.grade}  ${p.venue.name}`);
  console.log(`   ${p.venue.id}  (${p.venue.chain} ${p.venue.network}, read at ${p.at})`);
  if (steady) {
    const lines = steadyLines(steady.grade, DEFAULT_THRESHOLDS);
    const room = [lines.upAt !== undefined ? `moves up at ${lines.upAt}` : '', lines.downBelow !== undefined ? `down under ${lines.downBelow}` : ''].filter(Boolean).join(', ');
    console.log(`   grade to act on: ${steady.grade} since ${steady.since} (${room})`);
    console.log(`   ${steady.why}`);
    const doubt = [steady.held?.length ? `held: ${steady.held.join(', ')}` : '', steady.guessed?.length ? `guessed: ${steady.guessed.join(', ')}` : ''].filter(Boolean).join('; ');
    console.log(`   score money follows: ${steady.weighted}${doubt ? ` (${doubt})` : ''}`);
    console.log(`   this read alone: ${steady.raw.grade} at ${steady.raw.weighted}${steady.raw.current ? '' : ' (not current)'}${steady.unsure ? ' | unsure: a new finding waits to be judged' : ''}`);
  }
  const weighted = 'weighted' in p ? `weighted ${p.weighted} | ` : '';
  console.log(`   ${weighted}security ${s.security} | price ${s.price} | profit ${s.profit} | sentiment ${s.sentiment}`);
  console.log(`   ${p.summary}`);
  console.log(`   ${p.stakeNote}`);
  if ('estimates' in p && Object.keys(p.estimates).length) console.log(`   estimates: ${JSON.stringify(p.estimates)}`);
  if ('notCurrent' in p && p.notCurrent?.length) console.log(`   could not be read: ${p.notCurrent.join('; ')}`);
  if ('held' in p && p.held?.length) console.log(`   held from an earlier read: ${p.held.map((h) => `${h.what}, ${h.why}`).join('; ')}`);
  if ('needsJudging' in p && p.needsJudging?.length) console.log(`   waiting to be judged: ${p.needsJudging.map((j) => j.what).join(' ')}`);
  for (const f of p.factors) {
    console.log(`\n   [${f.concern}] ${f.key}: ${f.finding}`);
    for (const e of f.evidence) console.log(`       - ${e.what}${e.at ? ` (${e.at.slice(0, 10)})` : ''}: ${e.url}`);
  }
}

const external = valueOf('--external');
if (external) {
  print(await profileExternal(external, readers.llama));
} else {
  const found = await discoverVenues(readers.saucer);
  if (flag('--list')) {
    for (const p of found.pools) console.log(`${p.venue.id}\t${p.venue.name}\t~$${Math.round(p.roughTvlUsd).toLocaleString('en-US')}`);
    for (const t of found.tokens) console.log(`${t.venue.id}\t${t.venue.name}`);
  } else {
    const top = valueOf('--top');
    const takesValue = new Set(['--top', '--external', '--signals', '--signals-from', '--signals-to', '--cache']);
    const wanted = args.filter((a, i) => !a.startsWith('--') && !takesValue.has(args[i - 1] ?? ''));
    let venues: VenueRef[];
    if (top !== undefined) {
      const n = Number(top);
      if (!Number.isInteger(n) || n < 1 || n > 20) throw new Error('--top takes a whole number from 1 to 20');
      venues = found.pools.slice(0, n).map((p) => p.venue);
    } else if (wanted.length) {
      venues = wanted.map((w) => {
        const v = findVenue(found, w);
        if (!v) throw new Error(`no SaucerSwap V2 pool or pool token found for "${w}" on ${network}; run with --list to see the ids`);
        return v;
      });
    } else {
      throw new Error('usage: grade.ts [venue id | 0.0.N ...] | --top N | --external <defillama slug> | --list   [--json]');
    }
    if (!asJson) console.log(`Reading ${network} (read-only). ${found.pools.length} V2 pools and ${found.tokens.length} pool tokens listed.`);
    const facts = [];
    for (const v of venues) {
      try {
        const f = await collectFacts(v, readers);
        facts.push(f);
        const graded = scoreVenue(f, DEFAULT_THRESHOLDS);
        const steady = steadyGrade(memory[v.id], graded, DEFAULT_THRESHOLDS);
        memory[v.id] = steady;
        print(forMoney(graded, steady));
      } catch (err) {
        // One venue that cannot be read must not hide the others.
        process.exitCode = 1;
        console.error(`\ncould not profile ${v.id} (${v.name}): ${(err as Error).message}`);
      }
    }
    saveMemory(memory);
    const minutes = valueOf('--signals');
    const from = valueOf('--signals-from');
    if (minutes !== undefined || from !== undefined) {
      const until = valueOf('--signals-to') ?? new Date().toISOString();
      const since = from ?? new Date(Date.parse(until) - Number(minutes) * 60_000).toISOString();
      if (!Number.isFinite(Date.parse(since)) || !Number.isFinite(Date.parse(until)) || Date.parse(since) >= Date.parse(until)) throw new Error('the signal window needs a start before its end');
      const watchers = allWatchers({
        http: readers.mirror.http,
        network,
        targets: facts.map(watchTargetFor),
        sources: [new DefiLlamaHacks(readers.llama), ...readers.feeds],
        talk: facts.map(talkTargetFor),
      });
      const run = await runWatchers(watchers, { since, until });
      if (asJson) console.log(JSON.stringify(run, jsonSafe, 2));
      else {
        console.log(`\n${'='.repeat(100)}\nSignals from ${since} to ${until} (${watchers.map((x) => x.name).join(', ')}): ${run.signals.length}`);
        for (const sig of run.signals) {
          console.log(`\n   [${sig.severity}] ${sig.at} ${sig.watcher}${sig.venueId ? ` ${sig.venueId}` : ''}\n       ${sig.summary}\n       id ${sig.id}`);
          for (const e of sig.evidence) console.log(`       - ${e.what}: ${e.url}`);
        }
        for (const x of run.failed) console.log(`\n   [could not read] ${x.watcher}: ${x.error}`);
      }
    }
  }
}
if (!asJson) {
  const sent = [...readers.mirror.http.sent.entries()].map(([h, n]) => `${h} ${n}`).join(', ');
  console.error(`\nrequests sent this run: ${sent || 'none (all from cache)'}`);
}
