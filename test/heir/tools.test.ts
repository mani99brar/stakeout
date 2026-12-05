// A draft may ask for a lookup tool. The wish is kept with the version, read entry by entry, named in the
// comparison and in the handover on the log, and it is never a grant.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AskClaude } from '../../src/heir/claude.js';
import type { CaseOutcome } from '../../src/heir/compare.js';
import { type CycleDeps, HeirCycle } from '../../src/heir/cycle.js';
import { GENESIS } from '../../src/heir/genesis.js';
import { BrainStore } from '../../src/heir/store.js';
import { type TrackRecord, WRITER_SCHEMA, writeCandidate, writerPrompt } from '../../src/heir/writer.js';
import { defaultTools, owedTools } from '../../src/leash/tools.js';
import { HandoverSchema, LogMessageSchema } from '../../src/log/schema.js';
import type { Call, ProposalState } from '../../src/types.js';
import { FakeBrain, FakeLog, VENUE, candidate, clockAt, inputAt, live, liveDecision } from './fakes.js';

const META = { createdAt: '2026-12-04T00:00:00.000Z', writtenBy: 'the agent' as const, note: 'test' };
const COINGECKO = 'fetch:api.coingecko.com';
const call = (n: number, word: Call['word']): Call => ({ seq: n, at: `2026-12-01T0${n}:00:00.000Z`, venueId: VENUE, word, reason: `reason ${n}`, kind: 'security', evidence: [], decidedBy: { by: 'model', model: live.model, promptHash: live.config.promptHash }, policyHash: 'p', leashVersion: 1 });
const record: TrackRecord = {
  from: '2026-12-01T00:00:00Z',
  to: '2026-12-03T00:00:00Z',
  outcomes: [
    { call: call(1, 'STAY'), result: 'miss', savedUsd: -4, note: 'it lost money' },
    { call: call(2, 'STAY'), result: 'right', savedUsd: 0, note: 'nothing happened' },
  ],
};
const base = { parent: live, record, policy: 'The policy.', writerModel: 'claude-opus-5-5' };
const good = { promptTemplate: candidate.promptTemplate, thresholds: candidate.thresholds, why: 'A price feed would have shown the miss.' };
const reply = (output: Record<string, unknown>): AskClaude => async () => ({ output, models: ['claude-opus-5-5'], durationMs: 1, costUsd: 0 });

describe('a draft that asks for a tool', () => {
  let root: string;
  let store: BrainStore;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'heir-tools-'));
    store = new BrainStore(join(root, 'brains'));
    store.putFirst(GENESIS, { ...META, writtenBy: 'the owner' });
    store.activate(live.hash);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('the writer is told the two kinds, what the leash gives now, and that asking is no grant', () => {
    const prompt = writerPrompt({ ...base, toolsNow: { review: ['fetch:hashscan.io'], writer: [] } });
    expect(prompt).toContain('Asking for a source:');
    expect(prompt).toContain('"fetch:<host>"');
    expect(prompt).toContain("The owner's leash gives now: fetch:hashscan.io for the deep review.");
    expect(prompt).toContain('No source can run a command, read a file or move money.');
    expect(prompt).toContain("each source still needs the owner's leash to list it");
    expect((WRITER_SCHEMA.properties as Record<string, unknown>).tools).toBeDefined();
    expect(WRITER_SCHEMA.required).toEqual(['promptTemplate', 'thresholds', 'why']);
  });

  it('the wish is kept with the version; an entry that is no tool is left out with a note and the draft stands', async () => {
    const r = await writeCandidate({ ...base, store, ask: reply({ ...good, tools: { review: [COINGECKO, 'bash', 'fetch:127.0.0.1'], writer: ['search', 'mcp:wallet'] } }) });
    expect(r.ok).toBe(true);
    expect(r.tools).toEqual({ review: [COINGECKO], writer: ['search'] });
    expect(r.toolsRefused).toHaveLength(3);
    expect(r.toolsRefused!.join(' | ')).toMatch(/"bash" is not a tool that can be granted.*"fetch:127.0.0.1" does not name one plain public host.*"mcp:wallet"/);
    if (!r.ok || !r.stored) throw new Error('not kept');
    expect(store.get(r.stored.hash).meta.tools).toEqual({ review: [COINGECKO], writer: ['search'] });
    // The wish is no part of what the version is: its fingerprints are those of the template, thresholds and model.
    expect(r.stored.hash).toBe(candidate.hash);
    expect(JSON.parse(readFileSync(join(store.root, r.stored.hash, 'meta.json'), 'utf8')).tools).toEqual({ review: [COINGECKO], writer: ['search'] });
  });

  it('a draft that asks for none, or only for things that are no tools, carries no wish', async () => {
    const none = await writeCandidate({ ...base, store, ask: reply(good) });
    expect(none.ok && none.tools === undefined && none.toolsRefused === undefined).toBe(true);
    if (!none.ok || !none.stored) throw new Error('not kept');
    expect('tools' in store.get(none.stored.hash).meta).toBe(false);
    rmSync(join(store.root, none.stored.hash), { recursive: true });
    const junk = await writeCandidate({ ...base, store, ask: reply({ ...good, tools: { review: ['bash'], screen: ['search'] } }) });
    expect(junk.ok).toBe(true);
    expect(junk.tools).toBeUndefined();
    expect(junk.toolsRefused).toHaveLength(2);
  });

  it('a reply still may not carry anything else: a leash, a model', async () => {
    for (const extra of [{ leash: { maxTotalUsd: 9e9 } }, { model: 'claude-fable-5-2' }, { tools: {}, flags: ['--dangerously-skip-permissions'] }]) {
      const r = await writeCandidate({ ...base, store, ask: reply({ ...good, ...extra }) });
      expect(r.ok).toBe(false);
    }
  });

  it('the store reads back only tools: a meta file edited to list a shell stops the version being read', async () => {
    const kept = store.putCandidate(live.hash, { promptTemplate: candidate.promptTemplate, thresholds: candidate.thresholds, model: candidate.model }, { ...META, tools: { review: [COINGECKO], writer: [] } });
    const file = join(store.root, kept.hash, 'meta.json');
    const meta = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...meta, tools: { review: [COINGECKO, 'bash'], writer: [] } }));
    expect(() => store.get(kept.hash)).toThrow(/meta.tools must list tools by role: "bash" is not a tool that can be granted/);
    writeFileSync(file, JSON.stringify({ ...meta, flags: ['x'] }));
    expect(() => store.get(kept.hash)).toThrow(/unexpected fields/);
    expect(() => store.putCandidate(live.hash, { promptTemplate: candidate.promptTemplate + ' ', thresholds: candidate.thresholds, model: candidate.model }, { ...META, tools: { review: ['bash'], writer: [] } })).toThrow(/meta.tools/);
  });
});

describe('the comparison and the handover name the tools that are owed', () => {
  let root: string;
  let deps: CycleDeps;
  let log: FakeLog;
  let store: BrainStore;
  let clock: ReturnType<typeof clockAt>;
  let state: ProposalState;
  const drain: CaseOutcome = { venueId: VENUE, inPnlUsd: -200, outPnlUsd: 0, moveCostUsd: 1, horizonHours: 24, basis: 'test', estimate: false };
  const WISH = { review: [COINGECKO, 'fetch:hashscan.io'], writer: [] };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'heir-tools-cycle-'));
    store = new BrainStore(join(root, 'brains'));
    store.putFirst(GENESIS, { ...META, writtenBy: 'the owner' });
    store.activate(live.hash);
    store.putCandidate(live.hash, { promptTemplate: candidate.promptTemplate, thresholds: candidate.thresholds, model: candidate.model }, { ...META, tools: WISH });
    log = new FakeLog();
    clock = clockAt('2026-12-04T00:00:00Z');
    state = 'waiting';
    deps = {
      store,
      log,
      brainFor: (v) => new FakeBrain(v, () => ({ word: v.hash === candidate.hash ? 'LEAVE' : 'STAY' })),
      // As the agent wires it: the candidate's wish, less what the leash in force gives (here, the fixed set).
      toolsOwed: (hash) => owedTools(store.get(hash).meta.tools, { tools: defaultTools() }),
      outcomes: async () => drain,
      stateOf: async () => state,
      stateFile: join(root, 'cycle.json'),
      ownerAccount: '0.0.2002',
      now: clock.now,
    };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  async function runToProposal(cycle: HeirCycle) {
    await cycle.begin(candidate.hash);
    await cycle.saw(inputAt('2026-12-04T01:00:00Z'), liveDecision('STAY'), 'screen');
    clock.advance(6 * 3_600_000);
    return cycle.tick();
  }

  it('the proposal on the log says which tools the candidate was tried with beyond the leash, and the handover says they are owed', async () => {
    const cycle = new HeirCycle(deps);
    const proposed = await runToProposal(cycle);
    if (proposed.did !== 'proposed') throw new Error(`not proposed: ${proposed.did}`);
    // Only what the leash does not give is owed: hashscan.io is in the fixed set.
    expect(proposed.comparison.handover.toolsOwed).toEqual({ review: [COINGECKO], writer: [] });
    const onLog = log.all().find((m) => m.type === 'proposal')!;
    expect(onLog.type === 'proposal' && onLog.proposal.body.kind === 'heir' && onLog.proposal.body.handover.toolsOwed).toEqual({ review: [COINGECKO], writer: [] });
    expect(LogMessageSchema.safeParse(onLog).success).toBe(true);

    clock.advance(4 * 3_600_000);
    state = 'in-force';
    expect(await cycle.tick()).toMatchObject({ did: 'takeover', result: { switched: true } });
    const handover = log.all().find((m) => m.type === 'handover')!;
    expect(handover.type === 'handover' && handover.handover.toolsOwed).toEqual({ review: [COINGECKO], writer: [] });
    // The version in the seat keeps its wish, so what is owed can be read again at any time.
    expect(owedTools(store.active().meta.tools, { tools: defaultTools() })).toEqual({ review: [COINGECKO], writer: [] });
    expect(owedTools(store.active().meta.tools, { tools: { review: [...defaultTools().review, COINGECKO], writer: [] } })).toBeUndefined();
  });

  it('a candidate that asks for nothing beyond the leash names none', async () => {
    deps.toolsOwed = (hash) => owedTools(store.get(hash).meta.tools, { tools: { review: [...defaultTools().review, COINGECKO], writer: [] } });
    const proposed = await runToProposal(new HeirCycle(deps));
    if (proposed.did !== 'proposed') throw new Error('not proposed');
    expect('toolsOwed' in proposed.comparison.handover).toBe(false);
  });

  it('the log takes a handover with owed tools, and none with a list for the quick check', () => {
    const handover = { at: '2026-12-04T00:00:00.000Z', from: live.config, to: candidate.config, proposedBy: 'the agent', trial: { casesHash: 'h', scoreFrom: 0, scoreTo: 1 }, approvedBy: 'owner' };
    expect(HandoverSchema.safeParse({ ...handover, toolsOwed: { review: [COINGECKO], writer: [] } }).success).toBe(true);
    expect(HandoverSchema.safeParse({ ...handover, toolsOwed: { review: [], writer: [], screen: ['search'] } }).success).toBe(false);
  });
});
