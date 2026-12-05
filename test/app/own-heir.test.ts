// The agent drafts its own heir: at the hourly pass, after a day, from enough scored calls of the live
// version; at once on the owner's public order; never twice on the same record; never in a dry run.
import { DEFAULT_GRANT } from '../../src/brain/lookups.js';
import { describe, expect, it } from 'vitest';
import { Agent } from '../../src/app/agent.js';
import { bigJson } from '../../src/app/local.js';
import { readGovernance } from '../../src/log/standing.js';
import { type ClaudeAnswer, type ClaudeAsk, ClaudeError } from '../../src/heir/claude.js';
import { BrainStore } from '../../src/heir/store.js';
import { directionLine } from '../../src/heir/writer.js';
import type { Book } from '../../src/score/book.js';
import type { Call, LogMessage, Lookup } from '../../src/types.js';
import { ENTER, type Harness, makeHarness } from './harness.js';

const HOUR = 3_600_000;

/** The writer's model, as the CLI answers: a changed set of thresholds and a reason. */
function writer(h: () => Harness, opts: { fail?: boolean; looked?: Lookup[]; lookupCallDropped?: Lookup[]; tools?: unknown } = {}) {
  const asked: ClaudeAsk[] = [];
  const ask = async (a: ClaudeAsk): Promise<ClaudeAnswer> => {
    asked.push(a);
    if (opts.fail) throw new Error('the claude tool gave no answer within 300000 ms');
    // The call with lookups came back, was paid for, and failed the fence: its lookups and its cost are on the error.
    if (a.lookups && opts.lookupCallDropped) throw new ClaudeError('lookups', 'the call with lookups cannot be used: the model called: Bash', opts.lookupCallDropped, { costUsd: 0.25, durationMs: 9000, models: ['claude-opus-5-5', 'claude-haiku-5-5'] });
    const live = new BrainStore(h().parts.brainsDir).active();
    return {
      output: {
        promptTemplate: live.promptTemplate,
        thresholds: { ...live.thresholds, unsureBand: live.thresholds.unsureBand + 1 },
        why: 'Exits on quiet signals cost fees; a wider unsure band asks a market before leaving.',
        ...(opts.tools !== undefined ? { tools: opts.tools } : {}),
      },
      models: [live.model],
      durationMs: 42_000,
      costUsd: 0.37,
      ...(a.lookups && opts.looked ? { lookups: opts.looked } : {}),
    };
  };
  return { asked, ask };
}

/**
 * Puts calls of the live version on the log as the agent's own, with the books the agent keeps at each, at
 * the time of the round just run (the price series has a point there). STAY calls hold 100 WHBAR; a LEAVE
 * sold them for USDC. Prices in the harness do not move, so every STAY scores right and every LEAVE is a
 * false alarm, an hour on.
 */
async function seedCalls(h: Harness, at: string, words: Call['word'][]): Promise<number[]> {
  const live = new BrainStore(h.parts.brainsDir).active();
  const held: Book = { placements: [{ kind: 'holding', venueId: h.venueId, holdings: [{ token: h.whbar, amount: 10_000_000_000n }] }], idle: [] };
  const sold: Book = { placements: [], idle: [{ token: h.usdc, amount: 4_900_000n }] };
  const seqs: number[] = [];
  const have = (await h.calls()).reduce((max, c) => Math.max(max, c.seq), 0);
  for (const [i, word] of words.entries()) {
    const seq = have + i + 1;
    const call: Call = {
      seq,
      at,
      venueId: h.venueId,
      word,
      reason: `${word}, for the record`,
      kind: 'security',
      evidence: [],
      decidedBy: { by: 'model', ...live.config },
      policyHash: 'sha256:policy',
      leashVersion: 1,
    };
    await h.log.publish({ v: 1, type: 'call', call });
    const state = h.agent.state;
    state.heirBooks = [
      ...(state.heirBooks ?? []),
      word === 'STAY'
        ? { seq, at, venueId: h.venueId, kind: 'stay', before: bigJson(held), costUsd: 0.1 }
        : { seq, at, venueId: h.venueId, kind: 'exit', before: bigJson(held), after: bigJson(sold), costUsd: 0.05 },
    ];
    seqs.push(seq);
  }
  h.agent.save();
  return seqs;
}

async function drafts(h: Harness): Promise<Extract<LogMessage, { type: 'heir-candidate' }>[]> {
  return (await h.log.read('calls')).flatMap((e) => (e.msg.type === 'heir-candidate' ? [e.msg] : []));
}

/** One round, then the clock to just past the next hourly pass. */
async function hourOn(h: Harness): Promise<string[]> {
  const r = await h.round();
  h.advance(HOUR);
  return r.notes;
}

describe('the agent drafts its own heir', () => {
  it('waits a day and for six scored calls, then drafts once, keeps it, says so, books its cost and starts its trial', async () => {
    let h!: Harness;
    const looked: Lookup[] = [{ tool: 'search', target: 'usdc depeg march 2023', at: '2026-12-04T10:00:00.000Z', outcome: 'ok' }];
    const w = writer(() => h, { looked });
    h = makeHarness({ features: ['heir'], heirAsk: w.ask });
    await h.signLeash();
    const first = await h.round(); // the first hourly pass: the agent begins keeping drafts now
    await seedCalls(h, first.at, ['STAY', 'STAY', 'STAY', 'STAY', 'LEAVE']);
    h.advance(HOUR);
    for (let i = 0; i < 23; i++) await hourOn(h); // a day of hourly passes: five scored, and not a day yet
    expect(w.asked).toHaveLength(0);
    const late = await h.round(); // a day on, but only five calls are scored
    expect(w.asked).toHaveLength(0);

    await seedCalls(h, late.at, ['STAY']);
    h.advance(HOUR);
    const notes = await hourOn(h); // the sixth is scored: the draft is due
    expect(w.asked).toHaveLength(1);
    // The writer may look things up, read-only; what it looked up is announced with the draft.
    // The grant is read from the leash; this leash carries no list, so it is the fixed set.
    expect(w.asked[0]!.lookups).toEqual(DEFAULT_GRANT);
    expect(w.asked[0]!.prompt).toContain('You have two tools and no others: web fetch and web search.');
    expect(w.asked[0]!.prompt).toContain('6 calls');
    expect(w.asked[0]!.prompt).toContain('1 false alarms');

    const [draft] = await drafts(h);
    const store = new BrainStore(h.parts.brainsDir);
    const kept = store.list().find((hash) => hash !== store.activeHash())!;
    expect(draft).toMatchObject({
      parent: store.active().config,
      hash: kept,
      parentHash: store.activeHash(),
      changed: ['thresholds'],
      record: { scored: 6, misses: 0, falseAlarms: 1, leftOut: 0 },
      lookups: looked,
    });
    expect(notes.some((n) => n.includes('heir: the writer looked up: search "usdc depeg march 2023"'))).toBe(true);
    expect(store.get(kept).meta).toMatchObject({ parent: store.activeHash(), writtenBy: 'the agent' });
    expect(draft!.version).toEqual(store.get(kept).config);
    // Its cost is in the books as an estimate on the owner's plan.
    const lines = h.parts.books!.all();
    expect(lines.some((l) => l.side === 'disclosed' && l.usd === 0.37 && /heir's writer/.test(l.note ?? ''))).toBe(true);
    // The existing step picks the draft up at the same pass.
    expect(notes.some((n) => n.includes(`ghost run`) && n.includes(kept.slice(0, 12)))).toBe(true);
    expect(h.agent.heir.phase).toBe('ghost');
  });

  it('a call with lookups that was dropped: its cost is booked beside the draft\'s, and its lookups are announced with the draft as dropped', async () => {
    let h!: Harness;
    const looked: Lookup[] = [{ tool: 'fetch', target: 'https://hashscan.io/mainnet/token/0.0.456858', at: '2026-12-04T10:00:00.000Z', outcome: 'ok' }];
    const w = writer(() => h, { lookupCallDropped: looked });
    h = makeHarness({ features: ['heir'], heirAsk: w.ask });
    await h.signLeash();
    const first = await h.round();
    await seedCalls(h, first.at, ['STAY', 'STAY', 'STAY', 'STAY', 'STAY', 'LEAVE']);
    h.advance(HOUR);
    let notes: string[] = [];
    for (let i = 0; i < 25 && w.asked.length === 0; i++) notes = await hourOn(h);
    expect(w.asked.map((x) => Boolean(x.lookups))).toEqual([true, false]);

    // Two calls were made and both are in the books: the dropped one on its own line.
    const lines = h.parts.books!.all().filter((l) => /heir's writer/.test(l.note ?? ''));
    expect(lines.map((l) => l.usd).sort()).toEqual([0.25, 0.37]);
    expect(lines.find((l) => l.usd === 0.25)!.note).toContain('a call with lookups that was dropped');
    expect(lines.find((l) => l.usd === 0.25)!.side).toBe('disclosed');

    const [draft] = await drafts(h);
    expect(draft!.lookups).toBeUndefined();
    expect(draft!.lookupsDropped).toEqual(looked);
    expect(notes.some((n) => n.includes('heir: the writer looked up, in the call that was dropped: fetch https://hashscan.io/mainnet/token/0.0.456858'))).toBe(true);
  });

  it('does not ask again after a failed draft, not across a restart, and not after a day on the same record', async () => {
    let h!: Harness;
    const w = writer(() => h, { fail: true });
    h = makeHarness({ features: ['heir'], heirAsk: w.ask });
    await h.signLeash();
    const first = await h.round();
    await seedCalls(h, first.at, ['STAY', 'STAY', 'STAY', 'STAY', 'STAY', 'LEAVE']);
    h.advance(HOUR);
    for (let i = 0; i < 24; i++) await hourOn(h);
    // One attempt is two calls: the one with lookups failed, so the writer was asked once more without them.
    expect(w.asked.map((x) => Boolean(x.lookups))).toEqual([true, false]);
    expect(h.lines.some((l) => l.includes('no draft this time'))).toBe(true);
    expect(await drafts(h)).toEqual([]);

    h.restart();
    for (let i = 0; i < 26; i++) await hourOn(h); // another day: the record has not changed
    expect(w.asked).toHaveLength(2);

    // One more scored call makes it a new record, and a day has passed, but six newer calls are needed.
    const r = await h.round();
    await seedCalls(h, r.at, ['STAY']);
    h.advance(HOUR);
    await hourOn(h);
    await hourOn(h);
    expect(w.asked).toHaveLength(2);
    // Six scored calls newer than the last attempt's record: it is asked again.
    const r2 = await h.round();
    await seedCalls(h, r2.at, ['STAY', 'STAY', 'STAY', 'STAY', 'STAY']);
    h.advance(HOUR);
    await hourOn(h);
    await hourOn(h);
    expect(w.asked).toHaveLength(4);
  });

  it('drafts nothing under an exit-only leash, and refuses an order there with the reason, once', async () => {
    let h!: Harness;
    const w = writer(() => h);
    h = makeHarness({ features: ['heir'], heirAsk: w.ask });
    await h.signLeash({ exitOnly: true });
    const first = await h.round();
    await seedCalls(h, first.at, ['STAY', 'STAY', 'STAY', 'STAY', 'STAY', 'LEAVE']);
    h.advance(HOUR);
    for (let i = 0; i < 25; i++) await hourOn(h); // a day on, six scored calls, one false alarm
    expect(w.asked).toHaveLength(0);
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note: 'draft one now', at: h.now().toISOString() });
    h.advance(1000);
    const notes = await hourOn(h);
    expect(notes.find((n) => n.includes('order to draft'))).toMatch(/refused: the leash is exit-only/);
    const from = h.lines.length;
    for (let i = 0; i < 2; i++) await hourOn(h);
    expect(h.lines.slice(from).filter((l) => l.includes('order to draft'))).toEqual([]);
    expect(w.asked).toHaveLength(0);
  });

  it("drafts at once on the owner's order, applies each order once, and keeps that across a restart", async () => {
    let h!: Harness;
    const w = writer(() => h);
    h = makeHarness({ features: ['heir'], heirAsk: w.ask });
    await h.signLeash();
    const first = await h.round();
    await seedCalls(h, first.at, ['LEAVE']); // one scored call, far below the count
    h.advance(HOUR);
    await hourOn(h);
    expect(w.asked).toHaveLength(0);

    const order = await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note: 'draft one now', at: h.now().toISOString() });
    h.advance(1000);
    await hourOn(h);
    expect(w.asked).toHaveLength(1);
    expect((await drafts(h))[0]).toMatchObject({ order: order.sequenceNumber, record: { scored: 1, falseAlarms: 1 } });

    // Applied once: a restart and more passes do not apply it again, nor do they draft by themselves. The
    // order is marked applied on disk, so it does not even wait for the trial now under way.
    h.restart();
    expect(h.agent.state.ownDrafts?.ordersThrough).toBe(order.sequenceNumber);
    const from = h.lines.length;
    for (let i = 0; i < 3; i++) await hourOn(h);
    expect(w.asked).toHaveLength(1);
    expect(h.lines.slice(from).filter((l) => l.includes('order to draft'))).toEqual([]);
  });

  it("gives the order's note to the writer as the owner's direction, and says in the draft's meta and message what it answers", async () => {
    let h!: Harness;
    const w = writer(() => h);
    h = makeHarness({ features: ['heir'], heirAsk: w.ask });
    await h.signLeash();
    const first = await h.round();
    await seedCalls(h, first.at, ['LEAVE']);
    h.advance(HOUR);
    await hourOn(h);

    const note = 'Weigh liquidity leaving a pool before price.';
    const order = await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note, at: h.now().toISOString() });
    h.advance(1000);
    const notes = await hourOn(h);
    expect(w.asked).toHaveLength(1);
    expect(w.asked[0]!.prompt).toContain(`<owner-direction>\n${note}\n</owner-direction>`);
    expect(w.asked[0]!.prompt).toContain(`from public log message #${order.sequenceNumber}:`);
    expect(w.asked[0]!.system).toContain('<owner-direction>');
    expect(notes.some((n) => n.includes(`message #${order.sequenceNumber}; its note goes to the writer as the owner's direction`))).toBe(true);

    const answers = `Drafted on the owner's order, message #${order.sequenceNumber}, with the owner's direction: "${note}".`;
    const [draft] = await drafts(h);
    expect(draft!.order).toBe(order.sequenceNumber);
    expect(draft!.why).toBe(`${answers} Exits on quiet signals cost fees; a wider unsure band asks a market before leaving.`);
    const store = new BrainStore(h.parts.brainsDir);
    expect(store.get(draft!.hash).meta.note).toBe(draft!.why);
    // The direction changes nothing about how the draft takes over: it is on trial, not live.
    expect(store.activeHash()).toBe(draft!.parentHash);
    expect(h.agent.heir.phase).toBe('ghost');
  });

  it('uses the latest of several pending orders, says how many were folded, and passes no direction for a blank note', async () => {
    let h!: Harness;
    const w = writer(() => h);
    h = makeHarness({ features: ['heir'], heirAsk: w.ask });
    await h.signLeash();
    const first = await h.round();
    await seedCalls(h, first.at, ['LEAVE']);
    h.advance(HOUR);
    await hourOn(h);

    for (const note of ['first thought: widen the band', 'second thought: narrow it']) {
      await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note, at: h.now().toISOString() });
      h.advance(1000);
    }
    const last = await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note: 'Wait longer before going back in.', at: h.now().toISOString() });
    h.advance(1000);
    await hourOn(h);
    expect(w.asked).toHaveLength(1);
    expect(w.asked[0]!.prompt).toContain('<owner-direction>\nWait longer before going back in.\n</owner-direction>');
    expect(w.asked[0]!.prompt).not.toContain('thought');
    const [draft] = await drafts(h);
    expect(draft!.order).toBe(last.sequenceNumber);
    expect(draft!.why).toContain(`message #${last.sequenceNumber} (the latest of 3 pending orders; the 2 earlier folded into it, their notes not used)`);
    expect(h.agent.state.ownDrafts?.ordersThrough).toBe(last.sequenceNumber);
    for (let i = 0; i < 2; i++) await hourOn(h);
    expect(w.asked).toHaveLength(1); // the folded orders are spent with it
  });

  it('drafts on an order with a blank note as it did before there were directions', async () => {
    let h!: Harness;
    const w = writer(() => h);
    h = makeHarness({ features: ['heir'], heirAsk: w.ask });
    await h.signLeash();
    const first = await h.round();
    await seedCalls(h, first.at, ['LEAVE']);
    h.advance(HOUR);
    await hourOn(h);
    const order = await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note: ' ', at: h.now().toISOString() });
    h.advance(1000);
    const notes = await hourOn(h);
    expect(w.asked).toHaveLength(1);
    expect(w.asked[0]!.prompt).not.toContain('owner-direction');
    expect(w.asked[0]!.system).not.toContain('owner-direction');
    expect(notes.some((n) => n.includes('its note is blank, so no direction'))).toBe(true);
    const [draft] = await drafts(h);
    expect(draft).toMatchObject({ order: order.sequenceNumber, why: 'Exits on quiet signals cost fees; a wider unsure band asks a market before leaving.' });
    expect(new BrainStore(h.parts.brainsDir).get(draft!.hash).meta.note).toBe(draft!.why);
  });

  it("tries the owner's direction when every scored call was right, and asks no model for a blank order there", async () => {
    let h!: Harness;
    const w = writer(() => h);
    h = makeHarness({ features: ['heir'], heirAsk: w.ask });
    await h.signLeash();
    const first = await h.round();
    await seedCalls(h, first.at, ['STAY', 'STAY']); // prices do not move: both score right
    h.advance(HOUR);
    await hourOn(h);

    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note: ' ', at: h.now().toISOString() });
    h.advance(1000);
    await hourOn(h);
    expect(w.asked).toHaveLength(0); // a blank order on a clean record: as before, nothing to learn from
    expect(await drafts(h)).toHaveLength(0);

    const note = 'Wait longer before going back in.';
    const order = await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note, at: h.now().toISOString() });
    h.advance(1000);
    await hourOn(h);
    expect(w.asked).toHaveLength(1);
    expect(w.asked[0]!.prompt).toContain(`<owner-direction>\n${note}\n</owner-direction>`);
    expect(w.asked[0]!.prompt).toContain('0 misses, 0 false alarms.');
    const [draft] = await drafts(h);
    expect(draft!.order).toBe(order.sequenceNumber);
    expect(draft!.why.startsWith(directionLine({ order: order.sequenceNumber, note }))).toBe(true);
    // Still only on trial.
    expect(new BrainStore(h.parts.brainsDir).activeHash()).toBe(draft!.parentHash);
  });

  it('says in the refusal that the direction was not tried and is not kept, and quotes it', async () => {
    let h!: Harness;
    const w = writer(() => h);
    h = makeHarness({ features: ['heir'], heirAsk: w.ask });
    await h.signLeash({ exitOnly: true });
    const first = await h.round();
    await seedCalls(h, first.at, ['LEAVE']);
    h.advance(HOUR);
    await hourOn(h);
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note: 'an earlier thought', at: h.now().toISOString() });
    h.advance(1000);
    const order = await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note: 'Weigh liquidity\nbefore price.', at: h.now().toISOString() });
    h.advance(1000);
    const notes = await hourOn(h);
    expect(notes.find((n) => n.includes('order to draft'))).toContain(
      `(message #${order.sequenceNumber}, the latest of 2 pending) is refused: the leash is exit-only. ` +
        'Its direction was not tried and is not kept for later; send the order again to have it tried: "Weigh liquidity before price."',
    );
    expect(w.asked).toHaveLength(0);
    // A blank order has no direction to lose, and its refusal says nothing of one.
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note: ' ', at: h.now().toISOString() });
    h.advance(1000);
    const blank = (await hourOn(h)).find((n) => n.includes('order to draft'));
    expect(blank).toMatch(/is refused: the leash is exit-only\.$/);
  });

  it("cuts a long public message after the direction line, and never through an emoji", async () => {
    let h!: Harness;
    const note = 'Weigh liquidity leaving a pool before price.';
    const asked: ClaudeAsk[] = [];
    let front = '';
    h = makeHarness({
      features: ['heir'],
      heirAsk: async (a: ClaudeAsk): Promise<ClaudeAnswer> => {
        asked.push(a);
        const live = new BrainStore(h.parts.brainsDir).active();
        return {
          output: {
            promptTemplate: live.promptTemplate,
            thresholds: { ...live.thresholds, unsureBand: live.thresholds.unsureBand + 1 },
            // The emoji sits across character 1497 of direction line plus reason.
            why: 'w'.repeat(1496 - front.length) + '😀' + 'x'.repeat(200),
          },
          models: [live.model],
          durationMs: 1,
          costUsd: 0,
        };
      },
    });
    await h.signLeash();
    const first = await h.round();
    await seedCalls(h, first.at, ['LEAVE']);
    h.advance(HOUR);
    await hourOn(h);
    const ownerSeq = (await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note, at: h.now().toISOString() })).sequenceNumber;
    front = `${directionLine({ order: ownerSeq, note })} `;
    h.advance(1000);
    await hourOn(h);
    expect(asked).toHaveLength(1);
    const [draft] = await drafts(h);
    expect(draft!.why).toBe(`${front}${'w'.repeat(1496 - front.length)}...`);
    expect(draft!.why.length).toBeLessThanOrEqual(1500);
  });

  it('the writer gets the tools the leash lists for it, and a draft that asks for a tool is announced with it; what is no tool is left out with a note', async () => {
    let h!: Harness;
    const w = writer(() => h, { tools: { review: ['fetch:api.coingecko.com', 'bash'], writer: ['fetch:hashscan.io'] } });
    h = makeHarness({ features: ['heir'], heirAsk: w.ask });
    // This leash gives the writer one host and no web search, and the deep review the fixed hosts.
    await h.signLeash({ tools: { review: ['fetch:hashscan.io', 'search'], writer: ['fetch:hashscan.io', 'shell'] } });
    const first = await h.round();
    await seedCalls(h, first.at, ['LEAVE']);
    h.advance(HOUR);
    await hourOn(h);
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note: 'draft one now', at: h.now().toISOString() });
    h.advance(1000);
    const notes = await hourOn(h);
    expect(w.asked).toHaveLength(1);
    expect(w.asked[0]!.lookups).toEqual({ hosts: ['hashscan.io'], search: false });
    expect(w.asked[0]!.prompt).toContain('You have one tool and no other: web fetch.');
    expect(w.asked[0]!.prompt).toContain("The owner's leash gives now: fetch:hashscan.io, search for the deep review; fetch:hashscan.io, shell for the heir's writer.");
    expect(notes.some((n) => n.includes('a tool on the leash is refused and gives the writer nothing: "shell" is not a tool that can be granted'))).toBe(true);
    expect(notes.some((n) => n.includes('the draft asked for something that is no tool, and it is left out: "bash"'))).toBe(true);
    expect(notes.some((n) => n.includes('the draft asks for fetch:api.coingecko.com for the deep review, which the leash does not give'))).toBe(true);
    // The writer's host is on the leash already: only the deep review's is beyond it.
    expect((await drafts(h))[0]!.toolsTried).toEqual({ review: ['fetch:api.coingecko.com'], writer: [] });
  });

  it('a leash that lists no tool for the writer: it is asked without tools, whatever the setting says', async () => {
    let h!: Harness;
    const w = writer(() => h);
    h = makeHarness({ features: ['heir'], heirAsk: w.ask });
    await h.signLeash({ tools: { review: ['search'], writer: [] } });
    const first = await h.round();
    await seedCalls(h, first.at, ['LEAVE']);
    h.advance(HOUR);
    await hourOn(h);
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note: 'draft one now', at: h.now().toISOString() });
    h.advance(1000);
    await hourOn(h);
    expect(w.asked.map((a) => a.lookups ?? false)).toEqual([false]);
    expect((await drafts(h))[0]!.toolsTried).toBeUndefined();
  });

  it('refuses an order when none of the live version’s calls is scored, says why, and does not apply it later', async () => {
    let h!: Harness;
    const w = writer(() => h);
    h = makeHarness({ features: ['heir'], heirAsk: w.ask });
    await h.signLeash();
    await h.round(); // the first hourly pass
    h.advance(50 * 60_000);
    const later = await h.round(); // not an hourly pass
    await seedCalls(h, later.at, ['LEAVE']); // said now: its hour has not passed at the next pass
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note: 'draft one now', at: h.now().toISOString() });
    h.advance(10 * 60_000);
    const notes = await hourOn(h);
    expect(w.asked).toHaveLength(0);
    expect(notes.find((n) => n.includes("order to draft"))).toMatch(/refused: none of the live version's calls is scored yet \(1 waiting/);
    for (let i = 0; i < 2; i++) await hourOn(h); // the call is scored now; the refused order stays spent
    expect(w.asked).toHaveLength(0);
  });

  it('drafts nothing in a dry run, an order on the log notwithstanding', async () => {
    let h!: Harness;
    const w = writer(() => h);
    h = makeHarness({ features: ['heir'], heirAsk: w.ask });
    await h.signLeash();
    const first = await h.round();
    await seedCalls(h, first.at, ['STAY', 'STAY', 'STAY', 'STAY', 'STAY', 'LEAVE']);
    h.advance(HOUR);
    await hourOn(h); // the calls are scored now
    expect(w.asked).toHaveLength(0);
    await h.ownerLog.publish({ v: 1, type: 'approval', what: 'draft-heir', note: 'draft one now', at: h.now().toISOString() });
    h.advance(1000);
    // A dry run on the same disk and log, given the live agent's memory: a draft would be due on both counts.
    const dry = new Agent({ ...h.parts, dryRun: true });
    dry.state = structuredClone(h.agent.state);
    await dry.round();
    const gov = await readGovernance(h.parts.log!, h.parts.roles!, h.parts.challengePeriodMs);
    expect(gov.ownerNotes.some((n) => n.what === 'draft-heir')).toBe(true);
    await dry.heir.draftNext({ at: h.now().toISOString(), gov, adapters: [], states: [], refs: [] } as never);
    expect(w.asked).toHaveLength(0);
    expect(await drafts(h)).toEqual([]);
    // The same moment, run for real, drafts.
    await h.round();
    expect(w.asked).toHaveLength(1);
  });
});

describe('the books the record is scored from', () => {
  it("keeps the book at the model's STAY on placed money and at its exit, and none in a round that keeps none", async () => {
    const h = makeHarness({ usdc: 40_000_000n, features: ['heir'] });
    await h.signLeash();
    h.drill('B');
    h.model(ENTER);
    await h.round();
    expect(h.position().open).toBe(true);
    expect(h.agent.state.heirBooks ?? []).toEqual([]); // an entry keeps none

    h.advance(HOUR);
    h.drill('B');
    h.model({ reason: 'Nothing unusual is on record.' });
    await h.round();
    const stay = (await h.calls()).at(-1)!;
    expect(stay.word).toBe('STAY');
    expect(h.agent.state.heirBooks).toMatchObject([{ seq: stay.seq, kind: 'stay', venueId: h.venueId }]);

    h.advance(HOUR);
    h.drill('B', [{ summary: 'the pool was drained' }]);
    h.model({ word: 'LEAVE', reason: 'A record shows the pool being drained.' });
    await h.round();
    const leave = (await h.calls()).find((c) => c.word === 'LEAVE')!;
    expect(h.position().open).toBe(false);
    expect(h.agent.state.heirBooks?.at(-1)).toMatchObject({ seq: leave.seq, kind: 'exit', venueId: h.venueId });
    expect(h.agent.state.heirBooks?.at(-1)?.after).toBeDefined();
  });
});
