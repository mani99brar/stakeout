// Tools through the leash, in the running agent: a candidate's own tool is used in its ghost run and nowhere
// else, the draft's announcement names it, and after a takeover it is owed, asked for with the next tier as
// far as the ladder allows, and never used by the live version before a leash in force lists it.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LOOKUP_HOSTS } from '../../src/brain/lookups.js';
import { BrainStore } from '../../src/heir/store.js';
import type { LogMessage } from '../../src/types.js';
import { ENTER, MODEL, makeHarness, type Harness } from './harness.js';

const HOUR = 3_600_000;
const FIXED = [...LOOKUP_HOSTS.map((h) => `fetch:${h}`), 'search'];
const COINGECKO = 'fetch:api.coingecko.com';
const LLAMA = 'fetch:api.llama.fi';

/**
 * Lets a start with lookup flags come back clean: the harness runs on its own clock, and its stream names no
 * author for a turn, as the real CLI does. Nothing is looked up.
 */
function cleanLookupRuns(h: Harness): void {
  const inner = h.parts.brain.runner!;
  h.parts.brain = {
    ...h.parts.brain,
    now: h.parts.now,
    runner: async (req) => {
      const run = await inner(req);
      if (req.args[req.args.indexOf('--tools') + 1] === '') return run;
      const lines = run.stdout.trim().split('\n').map((l) => {
        const ev = JSON.parse(l) as { type: string; message?: { model?: string } };
        if (ev.type === 'assistant' && ev.message) ev.message.model = MODEL;
        return JSON.stringify(ev);
      });
      return { ...run, stdout: lines.join('\n') + '\n' };
    },
  };
}
/** Every start of the model's CLI so far: its tools and the hosts it may fetch. */
const starts = (h: Harness): { tools: string; allowed: string; all: string }[] =>
  h.asked.map((a) => {
    const args = (JSON.parse(a) as { args: string[] }).args;
    return { tools: args[args.indexOf('--tools') + 1]!, allowed: args.includes('--allowedTools') ? args[args.indexOf('--allowedTools') + 1]! : '', all: args.join(' ') };
  });

describe('a candidate\'s own tool', () => {
  it('is named when the draft is announced, used by its ghost run, and never by the live version', async () => {
    const h = makeHarness({ usdc: 40_000_000n, features: ['heir'], tune: { ghostSettleMs: 0 } });
    cleanLookupRuns(h);
    const store = new BrainStore(h.parts.brainsDir);
    const live = store.active();
    const candidate = store.putCandidate(
      live.hash,
      { model: live.model, promptTemplate: live.promptTemplate, thresholds: { ...live.thresholds, unsureBand: live.thresholds.unsureBand + 1 } },
      { createdAt: h.now().toISOString(), writtenBy: 'the agent', note: 'A price feed, for a test.', tools: { review: [COINGECKO, 'search'], writer: [LLAMA] } },
    );
    // The draft is kept and not yet public, as the writer leaves it.
    h.agent.state.ownDrafts = { since: h.now().toISOString(), unannounced: { hash: candidate.hash, why: 'A price feed would have shown the miss.', record: { from: h.now().toISOString(), to: h.now().toISOString(), scored: 6, misses: 1, falseAlarms: 0, leftOut: 0 } } };
    h.agent.save();
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    const first = await h.round();

    // The announcement names the very list the ghost brain is built from: the deep review's entries of the wish,
    // web search included though the leash gives it now. The writer's host is tried by no ghost call: not named.
    const announced = (await h.messages()).find((m): m is Extract<LogMessage, { type: 'heir-candidate' }> => m.type === 'heir-candidate')!;
    expect(announced.hash).toBe(candidate.hash);
    expect(announced.toolsTried).toEqual({ review: [COINGECKO, 'search'], writer: [] });
    expect(announced.toolsTried!.review).toEqual(h.agent.heir.trialBrain(store, candidate).trialTools);
    expect(first.notes.some((n) => n.includes('ghost run') && n.includes(candidate.hash.slice(0, 12)))).toBe(true);
    const before = h.asked.length;
    const receiptsBefore = (await h.messages()).filter((m) => m.type === 'receipt').length;

    // An hour on: the live quick check asks for the deep review, and the candidate is shown the same records.
    h.advance(HOUR);
    h.drill('B');
    h.checks({ venues: [{ word: 'STAY', reason: 'Something needs a closer look.' }], needsDeepReview: true }, { reason: 'Nothing unusual (live).' }, { reason: 'Nothing unusual (candidate).' });
    await h.round();
    const round = starts(h).slice(before);
    const reviews = round.filter((s) => s.tools !== '');
    expect(round.map((s) => s.tools)).toEqual(['', 'WebFetch,WebSearch', 'WebFetch,WebSearch']);
    // The live deep review: the leash's hosts, and not the candidate's.
    expect(reviews[0]!.allowed).toContain('WebFetch(domain:hashscan.io)');
    expect(reviews[0]!.all).not.toContain('coingecko');
    // The candidate's, in its ghost run: the leash's hosts and its own for the deep review. The writer's is no part of it.
    expect(reviews[1]!.allowed).toContain('WebFetch(domain:hashscan.io)');
    expect(reviews[1]!.allowed).toContain('WebFetch(domain:api.coingecko.com)');
    expect(reviews[1]!.all).not.toContain('llama');
    // The ghost's answer moved nothing and is no call of the agent.
    const msgs = await h.messages();
    expect(msgs.filter((m) => m.type === 'ghost-call')).toHaveLength(1);
    expect(msgs.filter((m) => m.type === 'call' && m.call.reason.includes('candidate'))).toEqual([]);
    expect(msgs.filter((m) => m.type === 'receipt')).toHaveLength(receiptsBefore); // nothing moved in this round

    // The run ends on the owner's bypass; the comparison says which tools the candidate was tried with.
    const runId = /ghost run (\S+) started/.exec(first.notes.find((n) => n.includes('ghost run'))!)![1]!;
    await h.ownerLog.publish({ v: 1, type: 'bypass', target: 'ghost-run', proposalId: runId, note: 'end the run', at: h.now().toISOString() });
    h.advance(60_000);
    const third = await h.round();
    // The note keeps tried and asked apart: the writer's host was asked for and never tried.
    expect(third.notes.join('\n')).toContain("heir: the candidate was tried with fetch:api.coingecko.com for the deep review and asks for fetch:api.llama.fi for the heir's writer (asked for only: no ghost call used it). The leash does not give that; the comparison says so");
    // No start of the live version, before or after, ever had the candidate's hosts.
    expect(starts(h).filter((s) => s.all.includes('coingecko'))).toHaveLength(1);
    expect(new BrainStore(h.parts.brainsDir).activeHash()).toBe(live.hash);
  });
});

describe('what the announcement names as tried', () => {
  /** Keeps a draft of the live version with this wish, unannounced, signs the leash and runs one round. */
  async function announcedWith(tools: { review: string[]; writer: string[] }, leashTools?: { review: string[]; writer: string[] }) {
    const h = makeHarness({ usdc: 40_000_000n, features: ['heir'], tune: { ghostSettleMs: 0 } });
    cleanLookupRuns(h);
    const store = new BrainStore(h.parts.brainsDir);
    const live = store.active();
    const candidate = store.putCandidate(
      live.hash,
      { model: live.model, promptTemplate: live.promptTemplate, thresholds: { ...live.thresholds, unsureBand: live.thresholds.unsureBand + 1 } },
      { createdAt: h.now().toISOString(), writtenBy: 'the agent', note: 'for a test', tools },
    );
    h.agent.state.ownDrafts = { since: h.now().toISOString(), unannounced: { hash: candidate.hash, why: 'for a test', record: { from: h.now().toISOString(), to: h.now().toISOString(), scored: 6, misses: 1, falseAlarms: 0, leftOut: 0 } } };
    h.agent.save();
    await h.signLeash(leashTools ? { tools: leashTools } : {});
    h.drill('B');
    h.model(ENTER);
    await h.round();
    const announced = (await h.messages()).find((m): m is Extract<LogMessage, { type: 'heir-candidate' }> => m.type === 'heir-candidate')!;
    return { h, store, candidate, announced };
  }

  it('a draft that asks only for a writer tool is not said to be tried with it: no ghost call could use it', async () => {
    const { h, store, candidate, announced } = await announcedWith({ review: [], writer: [LLAMA] });
    expect(announced.hash).toBe(candidate.hash);
    expect('toolsTried' in announced).toBe(false);
    expect(h.agent.heir.trialBrain(store, candidate).trialTools).toEqual([]);
  });

  it('a tool the leash gives at the announcement is still named, so a cut during the ghost run leaves nothing used and unnamed', async () => {
    const { h, store, candidate, announced } = await announcedWith({ review: ['search'], writer: [] });
    expect(announced.toolsTried).toEqual({ review: ['search'], writer: [] });
    // The owner cuts web search while the ghost run is on. The candidate's deep review keeps it, for its ghost
    // run only: that is the tool the announcement named.
    await h.ownerLog.publish({ v: 1, type: 'leash', leash: { ...h.leash, version: 2, tools: { review: ['fetch:hashscan.io'], writer: [] } } });
    const before = h.asked.length;
    h.advance(HOUR);
    h.drill('B');
    h.checks({ venues: [{ word: 'STAY', reason: 'Something needs a closer look.' }], needsDeepReview: true }, { reason: 'Nothing unusual (live).' }, { reason: 'Nothing unusual (candidate).' });
    await h.round();
    const reviews = starts(h).slice(before).filter((s) => s.tools !== '');
    expect(reviews.map((s) => s.tools)).toEqual(['WebFetch', 'WebFetch,WebSearch']); // live: the cut leash; candidate: its named wish on top
    expect(h.agent.heir.trialBrain(store, candidate).trialTools).toEqual(announced.toolsTried!.review);
  });
});

describe('after a takeover the tool is owed, not used', () => {
  // On this ladder tier 1 is $20 in all and tier 2 is $40. The agent holds $15 and its leash is tier 1.
  const tiers = { scale: 0.04, windowHours: 6 };
  const leash = { maxTotalUsd: 20, maxUsdByGrade: { A: 20, B: 20, C: 10, D: 0 }, maxMovingUsd: 20 };
  const requests = async (h: Harness) => (await h.messages()).flatMap((m) => (m.type === 'proposal' && m.proposal.kind === 'leash' ? [m.proposal] : []));
  async function hourOn(h: Harness) {
    h.advance(HOUR - 60_000);
    h.drill('B');
    h.model({});
    return h.round();
  }
  /** The version in the seat, as one that took over with a wish for tools: the wish is kept with it. */
  function seatAsksFor(h: Harness, tools: { review: string[]; writer: string[] }): void {
    const store = new BrainStore(h.parts.brainsDir);
    const file = join(store.root, store.activeHash()!, 'meta.json');
    writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as object), tools }));
  }

  it('it is asked for with the next tier and on the same record, as far as that tier may carry it; the live review never has it before', async () => {
    const h = makeHarness({ usdc: 15_000_000n, features: ['leash-requests', 'heir'], leash, tiers });
    cleanLookupRuns(h);
    seatAsksFor(h, { review: [COINGECKO], writer: [LLAMA] });
    expect(h.agent.heir.toolsOwed({ leash: h.leash })).toEqual({ review: [COINGECKO], writer: [LLAMA] });
    // Inside a trial too (a ghost run's replays), the version in the seat answers without its own tools; a
    // candidate written from it has the deep review's of its wish.
    const store = new BrainStore(h.parts.brainsDir);
    const seat = store.active();
    expect(h.agent.heir.trialBrain(store, seat).trialTools).toEqual([]);
    const child = store.putCandidate(
      seat.hash,
      { model: seat.model, promptTemplate: seat.promptTemplate, thresholds: { ...seat.thresholds, unsureBand: seat.thresholds.unsureBand + 1 } },
      { createdAt: h.now().toISOString(), writtenBy: 'the agent', note: 'for a test', tools: { review: [COINGECKO], writer: [LLAMA] } },
    );
    expect(h.agent.heir.trialBrain(store, child).trialTools).toEqual([COINGECKO]);
    h.agent.state.heirTried.push(child.hash); // not tried in this test
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);
    // The deep review of that entry ran under the leash's tools alone.
    expect(starts(h).some((s) => s.tools === 'WebFetch,WebSearch')).toBe(true);

    // Hours with no earnings: the record has not earned the tier, so nothing is asked, a tool included.
    let report = await hourOn(h);
    for (let i = 0; i < 5; i += 1) report = await hourOn(h);
    expect(await requests(h)).toEqual([]);
    expect(report.notes.join('\n')).toMatch(/no request for tier 2 this hour/);

    for (const p of h.world.positionsOf(h.account.evm)) p.owed[0] += 3_000_000n;
    await hourOn(h); // collects the fees
    report = await hourOn(h);
    const made = await requests(h);
    expect(made).toHaveLength(1);
    const body = made[0]!.body;
    if (body.kind !== 'leash') throw new Error('not a leash request');
    // Tier 2 may ask for a host for the writer. The deep review's waits for tier 3, and the note says so.
    expect(body.leash.maxTotalUsd).toBe(40);
    expect(body.leash.tools).toEqual({ review: FIXED, writer: [...FIXED, LLAMA] });
    expect(body.why).toContain("Also asks for fetch:api.llama.fi for the heir's writer");
    expect(made[0]!.promise).toMatch(/no-loss-stop/);
    expect(Date.parse(made[0]!.challengeEndsAt) - Date.parse(made[0]!.at)).toBe(4 * HOUR);
    expect(report.notes.join('\n')).toMatch(/the tool fetch:api\.coingecko\.com for the deep review is owed and not asked for yet: a request for tier 3 is the first that may carry it/);
    expect(report.notes.join('\n')).toMatch(/asked for tier 2 and for fetch:api\.llama\.fi for the heir's writer/);
    expect(report.leash?.version).toBe(1); // asking changes nothing by itself

    // Owed is not granted: no start of the model, in any round, had either host.
    for (const s of starts(h)) expect(s.all).not.toMatch(/coingecko|llama/);

    // The owner ends the wait: the writer's host is on the leash in force and no longer owed. The review's still is.
    await h.ownerLog.publish({ v: 1, type: 'bypass', target: 'challenge-period', proposalId: made[0]!.id, note: 'agreed', at: h.now().toISOString() });
    report = await hourOn(h);
    expect(report.leash).toMatchObject({ version: 2, via: 'proposal' });
    expect(h.agent.heir.toolsOwed({ leash: body.leash })).toEqual({ review: [COINGECKO], writer: [] });
    // And only now may the writer be handed it; the deep review's grant is unchanged.
    for (const s of starts(h)) expect(s.all).not.toMatch(/coingecko/);
  });

  it('the round of the takeover says on its notes that the grant is owed, and which tool was tried and which only asked for', async () => {
    const h = makeHarness({ usdc: 15_000_000n, features: ['heir'], leash, tiers });
    cleanLookupRuns(h);
    await h.signLeash();
    // The cycle reports a takeover this round: the store's seat now holds a version with a wish for tools.
    seatAsksFor(h, { review: [COINGECKO], writer: [LLAMA] });
    const cycle = { where: 'proposed', droppedOnStart: undefined, tick: async () => ({ phase: 'idle', did: 'takeover', result: { switched: true } }) };
    (h.agent.heir as unknown as { cycle: unknown }).cycle = cycle;
    h.drill('B');
    h.model({});
    const report = await h.round();
    expect(report.notes.join('\n')).toContain(
      "heir: the version now in the seat was tried with fetch:api.coingecko.com for the deep review and asks for fetch:api.llama.fi for the heir's writer (asked for only: no ghost call used it). The leash does not give that: the grant is owed (the handover on the log says so), it is asked for with the next tier, and it is not used before a leash in force lists it",
    );
    // Owed is not used: no start of the model in that round had either host.
    for (const s of starts(h)) expect(s.all).not.toMatch(/coingecko|llama/);

    // A seat that asks for nothing beyond the leash: a takeover says nothing about a grant.
    const plain = makeHarness({ usdc: 15_000_000n, features: ['heir'], leash, tiers });
    await plain.signLeash();
    (plain.agent.heir as unknown as { cycle: unknown }).cycle = cycle;
    plain.drill('B');
    plain.model({});
    expect((await plain.round()).notes.join('\n')).not.toContain('the grant is owed');
  });

  it('a list that is full: the tool that fits is asked for with the tier, the other is named and waits, and the caps are still asked for', async () => {
    // The writer's list holds 39 of the 40 entries a role may have. The seat asks for two more.
    const full = [...FIXED, ...Array.from({ length: 33 }, (_, i) => `fetch:h${i}.example.org`)];
    const h = makeHarness({ usdc: 15_000_000n, features: ['leash-requests', 'heir'], leash: { ...leash, tools: { review: FIXED, writer: full } }, tiers });
    cleanLookupRuns(h);
    seatAsksFor(h, { review: [], writer: [LLAMA, COINGECKO] });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    for (let i = 0; i < 6; i += 1) await hourOn(h);
    for (const p of h.world.positionsOf(h.account.evm)) p.owed[0] += 3_000_000n;
    await hourOn(h);
    const report = await hourOn(h);
    const made = await requests(h);
    expect(made).toHaveLength(1);
    const body = made[0]!.body;
    if (body.kind !== 'leash') throw new Error('not a leash request');
    expect(body.leash.maxTotalUsd).toBe(40);
    expect(body.leash.tools).toEqual({ review: FIXED, writer: [...full, LLAMA] });
    expect(report.notes.join('\n')).toContain("the tool fetch:api.coingecko.com for the heir's writer is owed and not asked for: the leash's list for the heir's writer is full");
    expect(report.notes.join('\n')).not.toContain('no leash request was made');
  });

  it('a version that asks for nothing adds nothing to the request', async () => {
    const h = makeHarness({ usdc: 15_000_000n, features: ['leash-requests', 'heir'], leash, tiers });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    for (let i = 0; i < 6; i += 1) await hourOn(h);
    for (const p of h.world.positionsOf(h.account.evm)) p.owed[0] += 3_000_000n;
    await hourOn(h);
    await hourOn(h);
    const made = await requests(h);
    expect(made).toHaveLength(1);
    expect(made[0]!.body.kind === 'leash' && 'tools' in made[0]!.body.leash).toBe(false);
    expect(made[0]!.body.kind === 'leash' && made[0]!.body.why).not.toContain('Also asks for');
  });
});
