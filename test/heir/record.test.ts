// The live version's record: which calls count, when each is scored, and which way the dollars point.
import { describe, expect, it } from 'vitest';
import { buildTrackRecord, type KeptBook } from '../../src/heir/record.js';
import { writerPrompt } from '../../src/heir/writer.js';
import { live as PARENT } from './fakes.js';
import type { Book } from '../../src/score/book.js';
import type { BrainConfig, Call, PublishedCall } from '../../src/types.js';
import { HOLD, USDC, WHBAR, point, tokens } from '../score/fixtures.js';

const LIVE: BrainConfig = { model: 'claude-opus-5-5', promptHash: 'a'.repeat(64), thresholdsHash: 'b'.repeat(64) };
const CANDIDATE: BrainConfig = { ...LIVE, thresholdsHash: 'c'.repeat(64) };
const T = '2026-12-04T10:00:00.000Z';
const at = (minutes: number): string => new Date(Date.parse(T) + minutes * 60_000).toISOString();

// 10,000 WHBAR held, worth $470 at $0.047.
const held: Book = { placements: [{ kind: 'holding', venueId: HOLD, holdings: [{ token: WHBAR, amount: 1_000_000_000_000n }] }], idle: [] };
// The same, sold for 469 USDC by an exit.
const sold: Book = { placements: [], idle: [{ token: USDC, amount: 469_000_000n }] };

let seq = 0;
function call(word: Call['word'], over: Partial<Call> = {}, by: BrainConfig | 'rule' = LIVE): PublishedCall {
  const n = over.seq ?? ++seq;
  return {
    call: {
      seq: n,
      at: T,
      venueId: HOLD,
      word,
      reason: `${word} for a test.`,
      kind: 'security',
      evidence: [],
      decidedBy: by === 'rule' ? { by: 'rule', rule: 'range' } : { by: 'model', ...by },
      policyHash: 'sha256:policy',
      leashVersion: 1,
      ...over,
    },
    ref: { topicId: '0.0.9001', sequenceNumber: n, consensusAt: T, url: `https://hashscan.io/testnet/topic/0.0.9001/message/${n}` },
  };
}
const stayBook = (s: number, costUsd = 0.5): KeptBook => ({ seq: s, at: T, venueId: HOLD, kind: 'stay', before: held, costUsd });
const exitBook = (s: number): KeptBook => ({ seq: s, at: T, venueId: HOLD, kind: 'exit', before: held, after: sold, costUsd: 0.02 });
const priceAt = (minutes: number, hbar: number) => ({ ...point(at(minutes), hbar), priceUsd: { ...point(at(minutes), hbar).priceUsd, [WHBAR]: hbar } });
const falling = [priceAt(0, 0.047), priceAt(30, 0.044), priceAt(60, 0.04)];
const rising = [priceAt(0, 0.047), priceAt(30, 0.05), priceAt(60, 0.06)];

function built(calls: PublishedCall[], books: KeptBook[], series = falling, now = at(65)) {
  return buildTrackRecord({ live: LIVE, calls, books, series, tokens, dollarToken: USDC, now });
}

describe('the record of the live version', () => {
  it('scores an exit against the same book left alone: positive when it saved money, a false alarm when it cost', () => {
    const leave = call('LEAVE');
    const down = built([leave], [exitBook(leave.call.seq)], falling);
    // Left alone: 10,000 * 0.04 = $400. As moved: $469. Fee $0.02. Saved 68.98.
    expect(down.record.outcomes).toHaveLength(1);
    expect(down.record.outcomes[0]!.result).toBe('right');
    expect(down.record.outcomes[0]!.savedUsd).toBeCloseTo(68.98, 6);
    const up = built([leave], [exitBook(leave.call.seq)], rising);
    // Left alone: $600. Saved 469 - 0.02 - 600 = -131.02: it cost money.
    expect(up.record.outcomes[0]!.result).toBe('false-alarm');
    expect(up.record.outcomes[0]!.savedUsd).toBeCloseTo(-131.02, 6);
  });

  it('scores a STAY against the exit it did not make: a miss, with a negative figure, when leaving would have paid', () => {
    const stay = call('STAY');
    const down = built([stay], [stayBook(stay.call.seq)], falling);
    // Staying: $400. Leaving: sold for $470, less about $0.50 to leave. Leaving would have saved 69.50.
    expect(down.record.outcomes[0]!.result).toBe('miss');
    expect(down.record.outcomes[0]!.savedUsd).toBeCloseTo(-69.5, 6);
    const up = built([stay], [stayBook(stay.call.seq)], rising);
    expect(up.record.outcomes[0]!.result).toBe('right');
    expect(up.record.outcomes[0]!.savedUsd).toBeCloseTo(130.5, 6);
    // A flat hour: leaving would only have cost its fee, so staying was right.
    const flat = built([stay], [stayBook(stay.call.seq)], [priceAt(0, 0.047), priceAt(60, 0.047)]);
    expect(flat.record.outcomes[0]!.result).toBe('right');
    expect(flat.record.outcomes[0]!.savedUsd).toBeCloseTo(0.5, 6);
  });

  it("keeps a plain rule's call, a ghost's call and an earlier version's call out of the record entirely", () => {
    const rule = call('LEAVE', {}, 'rule');
    const ghost = call('LEAVE', {}, CANDIDATE); // a candidate's answer, as its stamp names it
    const older = call('STAY', {}, { ...LIVE, promptHash: 'd'.repeat(64) });
    const noThresholds = call('STAY');
    noThresholds.call.decidedBy = { by: 'model', model: LIVE.model, promptHash: LIVE.promptHash };
    const own = call('LEAVE');
    const r = built([rule, ghost, older, noThresholds, own], [rule, ghost, older, noThresholds, own].map((c) => exitBook(c.call.seq)));
    expect(r.record.outcomes.map((o) => o.call.seq)).toEqual([own.call.seq]);
    expect(r.leftOut).toEqual([]);
    expect(r.pending).toEqual([]);
  });

  it("counts a quick check's call on a screen model as the live version's", () => {
    const quick = call('LEAVE', {}, { ...LIVE, model: 'claude-haiku-5-5' });
    expect(built([quick], [exitBook(quick.call.seq)]).record.outcomes).toHaveLength(1);
  });

  it('does not score a call before its time, and scores it once the time has passed', () => {
    const stay = call('STAY');
    const early = built([stay], [stayBook(stay.call.seq)], falling.slice(0, 2), at(59));
    expect(early.record.outcomes).toEqual([]);
    expect(early.pending).toEqual([stay.call.seq]);
    expect(early.leftOut).toEqual([]);
    // The hour has passed and the round's own price point is in: it is scored.
    expect(built([stay], [stayBook(stay.call.seq)], falling, at(60)).record.outcomes).toHaveLength(1);
    // The hour has passed but the round's point is not in yet: still waiting, not left out.
    expect(built([stay], [stayBook(stay.call.seq)], falling.slice(0, 2), at(61)).pending).toEqual([stay.call.seq]);
  });

  it('leaves out, and counts, every call the record cannot say anything about', () => {
    const drill = call('LEAVE', { drill: true });
    const enter = call('RE-ENTER');
    const leaveNothing = call('LEAVE');
    const stayEmpty = call('STAY');
    const gap = call('STAY', { at: at(-180) });
    const twice = call('PARTIAL', { fractionBps: 5000 });
    const books: KeptBook[] = [
      exitBook(drill.call.seq),
      { ...stayBook(stayEmpty.call.seq), before: { placements: [], idle: [] } },
      { ...stayBook(gap.call.seq), at: at(-180) },
      exitBook(twice.call.seq),
      exitBook(twice.call.seq),
    ];
    const r = built([drill, enter, leaveNothing, stayEmpty, gap, twice], books);
    expect(r.record.outcomes).toEqual([]);
    expect(r.leftOut.map((l) => l.seq)).toEqual([drill, enter, leaveNothing, stayEmpty, gap, twice].map((c) => c.call.seq));
    expect(r.leftOut.map((l) => l.why).join('\n')).toMatch(/drill[\s\S]*entry[\s\S]*no exit[\s\S]*nothing was placed[\s\S]*no point at the call[\s\S]*several exits/);
  });

  it('scores a drill round\'s call on a test network, marked as a drill with its references in what the writer reads', () => {
    const drill = call('LEAVE', { drill: true, evidence: [{ what: 'a labelled drill finding', url: 'https://hashscan.io/testnet/topic/0.0.9001/message/1' }] });
    const r = buildTrackRecord({ live: LIVE, calls: [drill], books: [exitBook(drill.call.seq)], series: falling, tokens, dollarToken: USDC, now: at(65), scoreDrills: true });
    expect(r.record.outcomes.map((o) => o.call.seq)).toEqual([drill.call.seq]);
    expect(r.record.from).toBe(T);
    const line = writerPrompt({ parent: PARENT, record: r.record, policy: 'policy' }).split('\n').find((l) => l.includes('"drill":true'))!;
    expect(line).toContain(drill.ref.url);
    expect(line).toContain('https://hashscan.io/testnet/topic/0.0.9001/message/1');
  });

  it('takes a book only for the call it was kept at: the same number at another time is another call', () => {
    const stay = call('STAY');
    const r = built([stay], [{ ...stayBook(stay.call.seq), at: at(-30) }]);
    expect(r.record.outcomes).toEqual([]);
    expect(r.leftOut[0]?.why).toMatch(/no book was kept/);
  });

  it('leaves out a call whose scoring time falls in a gap of the price record', () => {
    const stay = call('STAY');
    const r = built([stay], [stayBook(stay.call.seq)], [priceAt(0, 0.047), priceAt(200, 0.04)], at(201));
    expect(r.leftOut).toEqual([{ seq: stay.call.seq, why: 'the price record has a gap at its scoring time' }]);
  });

  it('gives the same fingerprint for the same scored calls, and another once one more is scored', () => {
    const a = call('STAY');
    const b = call('LEAVE');
    const one = built([a, b], [stayBook(a.call.seq)]);
    expect(built([a, b], [stayBook(a.call.seq)]).fingerprint).toBe(one.fingerprint);
    expect(built([a, b], [stayBook(a.call.seq), exitBook(b.call.seq)]).fingerprint).not.toBe(one.fingerprint);
  });
});
