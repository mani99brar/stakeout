import { describe, expect, it } from 'vitest';
import { checkAnswer, linksInText } from '../../src/brain/validate.js';
import { AT, leash, POOL, position, profile, STABLE } from '../leash/fixtures.js';
import { answer, decisionInput, lastCall, LINK_FREEZE, LINK_NOTICE, LINK_PROFILE, signal } from './fixtures.js';

const input = decisionInput();
const why = (raw: unknown, i = input): string => {
  const c = checkAnswer(raw, i);
  return c.ok ? 'accepted' : c.why;
};

describe('an answer that passes', () => {
  it('is accepted with its word, venue, kind and reason', () => {
    const c = checkAnswer(answer(), input);
    expect(c).toMatchObject({ ok: true, venueId: POOL, word: 'STAY', kind: 'security', needsDeepReview: false, unsure: null });
  });

  it('gets its evidence from the input, not from the model: the link is looked up and the record attached', () => {
    const c = checkAnswer(answer({ evidence: [LINK_FREEZE, LINK_PROFILE, LINK_FREEZE] }), input);
    expect(c.ok && c.evidence).toEqual([
      { what: 'Freeze transaction', url: LINK_FREEZE, at: AT },
      { what: 'Token page', url: LINK_PROFILE },
    ]);
  });

  it('may be for a venue the agent holds that the leash no longer lists', () => {
    const held = decisionInput({ leash: leash({ allowedVenues: [STABLE] }) });
    expect(checkAnswer(answer({ word: 'LEAVE' }), held)).toMatchObject({ ok: true, venueId: POOL, word: 'LEAVE' });
  });

  it('keeps the share for PARTIAL and drops it for any other word', () => {
    expect(checkAnswer(answer({ word: 'PARTIAL', fractionBps: 2500 }), input)).toMatchObject({ ok: true, fractionBps: 2500 });
    const c = checkAnswer(answer({ word: 'LEAVE', fractionBps: 2500 }), input);
    expect(c.ok && 'fractionBps' in c).toBe(false);
  });

  it('may LEAVE without a link: leaving is never held back for want of a citation', () => {
    expect(checkAnswer(answer({ word: 'LEAVE', evidence: [] }), input).ok).toBe(true);
  });

  it('may go back in when the leash, the profile and a public record about that venue all allow it', () => {
    const reenter = answer({ word: 'RE-ENTER', venueId: STABLE, evidence: [LINK_NOTICE] });
    // The notice is on the venue's own last call...
    expect(checkAnswer(reenter, decisionInput({ lastCalls: [lastCall({ venueId: STABLE })] }))).toMatchObject({ ok: true, word: 'RE-ENTER' });
    // ...or on a signal about the whole network.
    const networkWide = signal({ id: 'status:1', venueId: undefined, evidence: [{ what: 'Status page', url: LINK_NOTICE }] });
    expect(checkAnswer(reenter, decisionInput({ signals: [networkWide], lastCalls: [] }))).toMatchObject({ ok: true, word: 'RE-ENTER' });
  });
});

describe('an answer is rejected when', () => {
  it('it is not an object', () => {
    for (const raw of [null, undefined, 'STAY', 42, [answer()]]) expect(why(raw)).toMatch(/not an object/);
  });

  it('the word is not one of the four', () => {
    for (const word of ['HOLD', 'stay', 'LEAVE ', '', null, 3]) expect(why(answer({ word }))).toMatch(/not one of the four/);
  });

  it('the venue is neither allowed by the leash nor held', () => {
    expect(why(answer({ venueId: 'hedera:somewhere-else' }))).toMatch(/neither allowed by the leash nor held/);
    expect(why(answer({ venueId: 0 }))).toMatch(/neither allowed/);
    // A closed position does not make a venue held.
    const closed = decisionInput({ leash: leash({ allowedVenues: [STABLE] }), positions: [position(POOL, 0)] });
    expect(why(answer(), closed)).toMatch(/neither allowed/);
  });

  it('an evidence link does not appear in the input', () => {
    expect(why(answer({ evidence: ['https://evil.example/proof'] }))).toMatch(/does not appear in the input/);
    expect(why(answer({ evidence: [LINK_FREEZE, LINK_FREEZE + '?x=1'] }))).toMatch(/does not appear in the input/);
    expect(why(answer({ evidence: [LINK_FREEZE.toUpperCase()] }))).toMatch(/does not appear in the input/);
  });

  it('the evidence is not a short list of links', () => {
    expect(why(answer({ evidence: LINK_FREEZE }))).toMatch(/not a short list/);
    expect(why(answer({ evidence: [{ url: LINK_FREEZE }] }))).toMatch(/not a link/);
    expect(why(answer({ evidence: Array(13).fill(LINK_FREEZE) }))).toMatch(/not a short list/);
  });

  it('its reason brings in a link of its own', () => {
    expect(why(answer({ reason: 'See https://evil.example/claim for proof.' }))).toMatch(/contains a link/);
    expect(why(answer({ reason: 'Details at www.evil.example.' }))).toMatch(/contains a link/);
    expect(why(answer({ reason: 'Details at evil.example/claim now.' }))).toMatch(/contains a link/);
  });

  it('its question or settling record brings in a link of its own', () => {
    const unsure = { question: 'Will it be frozen?', settlesBy: 'The token page', chancePct: 20 };
    expect(why(answer({ unsure: { ...unsure, question: 'Is http://evil.example right?' } }))).toMatch(/contains a link/);
    expect(why(answer({ unsure: { ...unsure, settlesBy: 'https://evil.example/oracle' } }))).toMatch(/contains a link/);
  });

  it('the kind is not security, price or allocation', () => {
    expect(why(answer({ kind: 'owner' }))).toMatch(/kind/);
    expect(why(answer({ kind: 'vibes' }))).toMatch(/kind/);
  });

  it('the reason is missing or too long', () => {
    expect(why(answer({ reason: '   ' }))).toMatch(/reason/);
    expect(why(answer({ reason: 'x'.repeat(601) }))).toMatch(/reason/);
    expect(why(answer({ reason: null }))).toMatch(/reason/);
  });

  it('PARTIAL comes without a share between 1 and 9999 basis points', () => {
    for (const fractionBps of [null, 0, 10_000, -5, 12.5, '5000']) expect(why(answer({ word: 'PARTIAL', fractionBps }))).toMatch(/basis points/);
  });

  it('the unsure block is malformed', () => {
    expect(why(answer({ unsure: 'maybe' }))).toMatch(/malformed/);
    expect(why(answer({ unsure: { question: '', settlesBy: 'x', chancePct: 20 } }))).toMatch(/question/);
    expect(why(answer({ unsure: { question: 'Q?', settlesBy: '', chancePct: 20 } }))).toMatch(/settling record/);
    for (const chancePct of [0, 100, -1, Number.NaN, '20', null]) {
      expect(why(answer({ unsure: { question: 'Q?', settlesBy: 'x', chancePct } }))).toMatch(/chance/);
    }
  });

  it('it is unsure and wants to go back in', () => {
    const unsure = { question: 'Is it fixed?', settlesBy: 'The token page', chancePct: 20 };
    expect(why(answer({ word: 'RE-ENTER', venueId: STABLE, evidence: [LINK_NOTICE], unsure }))).toMatch(/cannot be unsure/);
  });

  it('RE-ENTER comes while the leash is exit-only', () => {
    const i = decisionInput({ leash: leash({ exitOnly: true }) });
    expect(why(answer({ word: 'RE-ENTER', venueId: STABLE, evidence: [LINK_NOTICE] }), i)).toMatch(/exit-only/);
  });

  it('RE-ENTER names a held venue the leash does not allow', () => {
    const i = decisionInput({ leash: leash({ allowedVenues: [STABLE] }) });
    expect(why(answer({ word: 'RE-ENTER', evidence: [LINK_NOTICE] }), i)).toMatch(/does not allow/);
  });

  it('RE-ENTER names a venue with no profile, graded D or under the security floor', () => {
    const reenter = answer({ word: 'RE-ENTER', venueId: STABLE, evidence: [LINK_NOTICE] });
    expect(why(reenter, decisionInput({ profiles: [] }))).toMatch(/no risk profile/);
    expect(why(reenter, decisionInput({ profiles: [profile(STABLE, 'D', 'steady')] }))).toMatch(/security floor/);
    expect(why(reenter, decisionInput({ profiles: [profile(STABLE, 'A', 'steady', { security: 59 })] }))).toMatch(/security floor/);
  });

  it('RE-ENTER cites no public record', () => {
    expect(why(answer({ word: 'RE-ENTER', venueId: STABLE, evidence: [] }))).toMatch(/without a public record/);
  });

  it('RE-ENTER cites only records about some other venue', () => {
    // In the plain input the notice sits on a call about POOL and the freeze on a signal about POOL.
    expect(why(answer({ word: 'RE-ENTER', venueId: STABLE, evidence: [LINK_NOTICE, LINK_FREEZE] }))).toMatch(/about that venue/);
  });

  it('RE-ENTER names a venue on another network than the leash', () => {
    const i = decisionInput({ profiles: [profile(STABLE, 'A', 'steady', { network: 'mainnet' })], lastCalls: [lastCall({ venueId: STABLE })] });
    expect(why(answer({ word: 'RE-ENTER', venueId: STABLE, evidence: [LINK_NOTICE] }), i)).toMatch(/another network/);
  });

  it('needsDeepReview is not true or false: a request for a closer look is never lost to a wrong type', () => {
    expect(why(answer({ needsDeepReview: 'true' }))).toMatch(/needsDeepReview/);
    expect(why(answer({ needsDeepReview: undefined }))).toMatch(/needsDeepReview/);
    expect(why(answer({ needsDeepReview: 1 }))).toMatch(/needsDeepReview/);
  });

  it('its reason points at a web address without a scheme', () => {
    expect(why(answer({ reason: 'See the [record](//notice.example) for proof.' }))).toMatch(/link that does not appear/);
    expect(why(answer({ reason: 'Proof is at //notice.example/incident/7.' }))).toMatch(/link that does not appear/);
  });
});

describe('being unsure', () => {
  const unsure = { question: 'Will the freeze key be used on the pool?', settlesBy: 'The token page on HashScan', chancePct: 15 };

  it('is carried with STAY or PARTIAL, with the chance as a number between 0 and 1', () => {
    expect(checkAnswer(answer({ unsure }), input)).toMatchObject({ ok: true, unsure: { question: unsure.question, settlesBy: unsure.settlesBy, chance: 0.15 } });
    expect(checkAnswer(answer({ word: 'PARTIAL', fractionBps: 3000, unsure }), input)).toMatchObject({ ok: true, unsure: { chance: 0.15 } });
  });

  it('is dropped with LEAVE: nothing is more cautious, so there is nothing to ask', () => {
    expect(checkAnswer(answer({ word: 'LEAVE', unsure }), input)).toMatchObject({ ok: true, word: 'LEAVE', unsure: null });
  });
});

describe('finding links in text', () => {
  it('finds addresses with a scheme, with www, and domains followed by a path', () => {
    expect(linksInText('a https://x.example/a?b=1, b www.y.example. c z.example/path!')).toEqual(['https://x.example/a?b=1', 'www.y.example', 'z.example/path']);
  });
  it('finds an address written with two slashes and no scheme', () => {
    expect(linksInText('see [the record](//notice.example) and //status.example.org/a/b.')).toEqual(['//notice.example', '//status.example.org/a/b']);
    expect(linksInText('USDC // HBAR, and/or, 1//2, a//b')).toEqual([]);
  });

  it('does not take numbers, ids and plain sentences for links', () => {
    expect(linksInText('Token 0.0.5449 fell 2.5% to $0.15/unit; fee 0.3%. e.g. nothing and/or more.')).toEqual([]);
  });
});
