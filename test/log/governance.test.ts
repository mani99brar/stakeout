import { describe, expect, it } from 'vitest';
import type { Leash } from '../../src/types.js';
import { leashAt, longerOn, proposalState, reduceGovernance, type GovernanceConfig, type GovernanceEntry } from '../../src/log/governance.js';
import {
  AGENT,
  ARBITRATOR,
  FakeTopic,
  HOUR,
  MINUTE,
  OWNER,
  STRANGER,
  T0,
  TOPIC,
  answerProposal,
  config,
  heirProposal,
  iso,
  leash,
  leashProposal,
} from './helpers.js';

const bigger = (overrides: Partial<Leash> = {}): Leash =>
  leash({ version: 2, maxTotalUsd: 2000, maxUsdByGrade: { A: 2000, B: 800, C: 200, D: 0 }, ...overrides });

/** A topic that already has the owner's first leash at T0. */
function started(): FakeTopic {
  const topic = new FakeTopic();
  topic.leash(OWNER, leash(), T0);
  return topic;
}

describe('longerOn: which way each limit points', () => {
  const base = leash();
  it('treats an identical leash as not longer', () => {
    expect(longerOn(leash(), base)).toEqual([]);
  });
  it.each<[string, Partial<Leash>, string]>([
    ['a new venue', { allowedVenues: [...base.allowedVenues, 'hedera:new'] }, 'allowedVenues'],
    ['a higher total', { maxTotalUsd: 501 }, 'maxTotalUsd'],
    ['a higher cap for one grade', { maxUsdByGrade: { A: 500, B: 301, C: 100, D: 0 } }, 'maxUsdByGrade.B'],
    ['more money in moving placements', { maxMovingUsd: 301 }, 'maxMovingUsd'],
    ['a lower security floor', { securityFloor: 59 }, 'securityFloor'],
    ['a data budget', { dataBudgetUsdPerDay: 1 }, 'dataBudgetUsdPerDay'],
    ['a new paid source', { paidSources: ['x'] }, 'paidSources'],
    ['a looser loss stop', { lossStopPct: 7 }, 'lossStopPct'],
    ['the loss stop switched off', { lossStopPct: null }, 'lossStopPct'],
  ])('sees %s as longer', (_name, change, field) => {
    expect(longerOn(leash(change), base)).toEqual([field]);
  });
  it.each<[string, Partial<Leash>]>([
    ['fewer venues', { allowedVenues: [base.allowedVenues[0]!] }],
    ['a lower total', { maxTotalUsd: 100 }],
    ['a higher security floor', { securityFloor: 80 }],
    ['a tighter loss stop', { lossStopPct: 3 }],
    ['exit-only switched on', { exitOnly: true }],
  ])('sees %s as a cut', (_name, change) => {
    expect(longerOn(leash(change), base)).toEqual([]);
  });
  it('sees leaving exit-only as longer', () => {
    expect(longerOn(leash(), leash({ exitOnly: true }))).toEqual(['exitOnly']);
  });
  it('sees a loss stop switched back on as a cut', () => {
    expect(longerOn(leash({ lossStopPct: 50 }), leash({ lossStopPct: null }))).toEqual([]);
  });
});

describe('the first leash', () => {
  it('is the owner’s leash message', () => {
    const topic = new FakeTopic();
    const ref = topic.leash(OWNER, leash(), T0);
    const state = reduceGovernance(topic.entries, config(T0 + MINUTE));
    expect(state.leash?.leash).toEqual(leash());
    expect(state.leash?.signedBy).toBe(OWNER);
    expect(state.leash?.via).toBe('first-leash');
    expect(state.leash?.logRef).toEqual(ref);
    expect(state.leash?.since).toBe(iso(T0));
  });

  it('is nothing before the owner signs', () => {
    expect(reduceGovernance([], config(T0)).leash).toBeNull();
  });

  it.each([
    ['the agent', AGENT],
    ['the arbitrator', ARBITRATOR],
    ['a stranger', STRANGER],
  ])('cannot come from %s', (_who, payer) => {
    const topic = new FakeTopic();
    topic.leash(payer, leash({ maxTotalUsd: 1_000_000 }), T0);
    const state = reduceGovernance(topic.entries, config(T0 + MINUTE));
    expect(state.leash).toBeNull();
    expect(state.ignored[0]?.why).toMatch(/first leash must come from the owner/);
  });

  it('skips a stranger’s early leash and still takes the owner’s', () => {
    const topic = new FakeTopic();
    topic.leash(STRANGER, leash({ maxTotalUsd: 9_999_999 }), T0);
    topic.leash(OWNER, leash(), T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.leash?.leash.maxTotalUsd).toBe(500);
  });

  it('ignores a leash written for the other network', () => {
    const topic = new FakeTopic();
    topic.leash(OWNER, leash({ network: 'mainnet' }), T0);
    const state = reduceGovernance(topic.entries, config(T0 + MINUTE));
    expect(state.leash).toBeNull();
    expect(state.ignored[0]?.why).toMatch(/mainnet/);
  });

  it('ignores a leash that lets grade D hold money', () => {
    const topic = new FakeTopic();
    topic.leash(OWNER, leash({ maxUsdByGrade: { A: 500, B: 300, C: 100, D: 1 } }), T0);
    const state = reduceGovernance(topic.entries, config(T0 + MINUTE));
    expect(state.leash).toBeNull();
    expect(state.ignored[0]?.why).toMatch(/malformed/);
  });

  it('is not yet in force at a time before it was sent', () => {
    const topic = started();
    expect(reduceGovernance(topic.entries, config(T0 - 1)).leash).toBeNull();
  });
});

describe('cuts', () => {
  it.each([
    ['the agent', AGENT],
    ['the owner', OWNER],
  ])('from %s are in force at once', (_who, payer) => {
    const topic = started();
    topic.leash(payer, leash({ version: 2, maxTotalUsd: 200 }), T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + MINUTE));
    expect(state.leash?.leash.maxTotalUsd).toBe(200);
    expect(state.leash?.via).toBe('cut');
    expect(state.leash?.signedBy).toBe(payer);
  });

  it.each([
    ['the arbitrator', ARBITRATOR],
    ['a stranger', STRANGER],
  ])('from %s are ignored', (_who, payer) => {
    const topic = started();
    topic.leash(payer, leash({ version: 2, maxTotalUsd: 0, exitOnly: true }), T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.leash?.leash).toEqual(leash());
    expect(state.ignored[0]?.why).toMatch(/only the owner or the agent/);
  });

  it('a longer leash posted directly by the agent is ignored', () => {
    const topic = started();
    topic.leash(AGENT, bigger(), T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(state.leash?.leash).toEqual(leash());
    expect(state.ignored[0]?.why).toMatch(/longer than the leash in force on maxTotalUsd/);
  });

  it('a leash that tightens one limit and loosens another is not a cut', () => {
    const topic = started();
    topic.leash(AGENT, leash({ version: 2, maxTotalUsd: 100, securityFloor: 10 }), T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.leash?.leash).toEqual(leash());
    expect(state.ignored[0]?.why).toMatch(/securityFloor/);
  });

  it('a longer leash posted directly by the owner is ignored', () => {
    const topic = started();
    topic.leash(OWNER, bigger(), T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.leash?.leash).toEqual(leash());
  });

  it('no setting lets the owner’s leash message raise a limit or end exit-only', () => {
    const topic = started();
    topic.leash(OWNER, bigger(), T0 + MINUTE);
    topic.approval(OWNER, 'exit-only', T0 + 2 * MINUTE);
    topic.leash(OWNER, leash({ version: 3 }), T0 + 3 * MINUTE); // the same limits with exit-only off
    const settings = { ownerMayLengthenDirectly: true } as unknown as Partial<GovernanceConfig>;
    const state = reduceGovernance(topic.entries, config(T0 + HOUR, settings));
    expect(state.leash?.leash.maxTotalUsd).toBe(500);
    expect(state.leash?.leash.exitOnly).toBe(true);
    expect(state.ignored).toHaveLength(2);
  });

  it("the owner's order to draft an heir is recorded and changes no leash, an exit-only one included", () => {
    const topic = started();
    topic.approval(OWNER, 'exit-only', T0 + MINUTE);
    const order = topic.approval(OWNER, 'draft-heir', T0 + 2 * MINUTE);
    topic.approval(STRANGER, 'draft-heir', T0 + 3 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.leash?.leash.exitOnly).toBe(true);
    expect(state.leash?.via).toBe('exit-only');
    expect(state.ownerNotes.filter((n) => n.what === 'draft-heir').map((n) => n.ref)).toEqual([order]);
    expect(state.ignored.map((i) => i.why)).toEqual(['only the owner sends orders']);
  });

  it('a leash that sets exit-only and raises a limit only flips the switch', () => {
    const topic = started();
    topic.leash(AGENT, leash({ version: 2, exitOnly: true, maxTotalUsd: 1_000_000 }), T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.leash?.leash).toEqual(leash({ version: 2, exitOnly: true }));
    expect(state.leash?.via).toBe('exit-only');
    expect(state.leash?.note).toMatch(/maxTotalUsd/);
  });

  it('the raised limits of that message stay out after the owner re-arms', () => {
    const topic = started();
    topic.leash(AGENT, leash({ version: 2, exitOnly: true, maxTotalUsd: 1_000_000 }), T0 + MINUTE);
    topic.approval(OWNER, 're-arm', T0 + 2 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.leash?.leash).toEqual(leash({ version: 3 }));
    expect(state.leash?.via).toBe('re-arm');
  });

  it('the agent cannot leave exit-only by posting a leash', () => {
    const topic = started();
    topic.leash(AGENT, leash({ version: 2, exitOnly: true }), T0 + MINUTE);
    topic.leash(AGENT, leash({ version: 3, exitOnly: false }), T0 + 2 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.leash?.leash.exitOnly).toBe(true);
    expect(state.ignored[0]?.why).toMatch(/exitOnly/);
  });

  it('a cut is never refused for its version number; the version still goes up', () => {
    const topic = started();
    topic.leash(AGENT, leash({ version: 1, maxTotalUsd: 100 }), T0 + MINUTE); // forgot to raise the version
    topic.leash(AGENT, leash({ version: 9, maxTotalUsd: 50 }), T0 + 2 * MINUTE); // skipped ahead
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.leashHistory.map((l) => [l.leash.version, l.leash.maxTotalUsd])).toEqual([
      [1, 500],
      [2, 100],
      [9, 50],
    ]);
  });

  it('a second cut is compared with the cut leash, not the first one', () => {
    const topic = started();
    topic.leash(AGENT, leash({ version: 2, maxTotalUsd: 100 }), T0 + MINUTE);
    topic.leash(AGENT, leash({ version: 3, maxTotalUsd: 400 }), T0 + 2 * MINUTE); // below the first leash, above the cut
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.leash?.leash.maxTotalUsd).toBe(100);
  });
});

describe('a proposal that nobody challenges', () => {
  it('waits, then comes into force when its period ends', () => {
    const topic = started();
    const ref = topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    const end = T0 + MINUTE + 4 * HOUR;

    const before = reduceGovernance(topic.entries, config(end - 1));
    expect(proposalState(before, 'p1')).toBe('waiting');
    expect(before.leash?.leash.maxTotalUsd).toBe(500);
    expect(before.nextChangeAt).toBe(iso(end));

    const after = reduceGovernance(topic.entries, config(end));
    expect(proposalState(after, 'p1')).toBe('in-force');
    expect(after.proposals[0]?.how).toBe('unchallenged');
    expect(after.leash?.leash).toEqual(bigger());
    expect(after.leash?.via).toBe('proposal');
    expect(after.leash?.since).toBe(iso(end));
    expect(after.leash?.logRef).toEqual(ref);
    expect(after.nextChangeAt).toBeNull();
  });

  it('honours a shorter period only when the config sets one', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE, MINUTE), T0 + MINUTE);
    const fourHours = reduceGovernance(topic.entries, config(T0 + 3 * MINUTE));
    expect(proposalState(fourHours, 'p1')).toBe('waiting');
    const sixtySeconds = reduceGovernance(topic.entries, config(T0 + 3 * MINUTE, { challengePeriodMs: MINUTE }));
    expect(proposalState(sixtySeconds, 'p1')).toBe('in-force');
  });

  it('cannot shorten its own wait by stating an end in the past', () => {
    const topic = started();
    const p = leashProposal('p1', bigger(), T0 + MINUTE);
    p.at = iso(T0 - 100 * HOUR);
    p.challengeEndsAt = iso(T0 - 96 * HOUR);
    topic.proposal(AGENT, p, T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + MINUTE + 4 * HOUR - 1));
    expect(proposalState(state, 'p1')).toBe('waiting');
    expect(state.proposals[0]?.challengeEndsAt).toBe(iso(T0 + MINUTE + 4 * HOUR));
    expect(state.leash?.leash.maxTotalUsd).toBe(500);
  });

  it('counts the wait from the consensus time, not from the time written in the message', () => {
    const topic = started();
    // Written as if posted an hour ago; the network recorded it now.
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 - HOUR), T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 3 * HOUR + 30 * MINUTE));
    expect(proposalState(state, 'p1')).toBe('waiting');
  });

  it('may ask for a longer wait than the minimum', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE, 10 * HOUR), T0 + MINUTE);
    expect(proposalState(reduceGovernance(topic.entries, config(T0 + 5 * HOUR)), 'p1')).toBe('waiting');
    expect(proposalState(reduceGovernance(topic.entries, config(T0 + 11 * HOUR)), 'p1')).toBe('in-force');
  });

  it.each([
    ['the owner', OWNER],
    ['the arbitrator', ARBITRATOR],
    ['a stranger', STRANGER],
  ])('does not count when %s posts it', (_who, payer) => {
    const topic = started();
    topic.proposal(payer, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(state.proposals).toEqual([]);
    expect(state.leash?.leash).toEqual(leash());
    expect(state.ignored[0]?.why).toMatch(/only the agent may propose/);
  });

  it('is refused when its leash does not carry the next version', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger({ version: 7 }), T0 + MINUTE), T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('rejected');
    expect(state.proposals[0]?.how).toBe('refused');
    expect(state.leash?.leash).toEqual(leash());
  });

  it('is refused when no leash is in force yet, and does not revive after the first leash', () => {
    const topic = new FakeTopic();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0), T0);
    topic.leash(OWNER, leash(), T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('rejected');
    expect(state.leash?.leash).toEqual(leash());
  });

  it('is refused when its leash is for the other network', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger({ network: 'mainnet' }), T0 + MINUTE), T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('rejected');
  });

  it('keeps exit-only on when it comes into force during exit-only', () => {
    const topic = started();
    topic.approval(OWNER, 'exit-only', T0 + MINUTE); // version 2
    topic.proposal(AGENT, leashProposal('p1', bigger({ version: 3 }), T0 + 2 * MINUTE), T0 + 2 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('in-force');
    expect(state.leash?.leash.maxTotalUsd).toBe(2000);
    expect(state.leash?.leash.exitOnly).toBe(true);
    expect(state.leash?.note).toMatch(/exit-only stays on/);
  });
});

describe('challenges', () => {
  it('from anyone, inside the period, stop the proposal until the arbitrator rules', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.challenge(STRANGER, 'p1', T0 + HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 1000 * HOUR));
    expect(proposalState(state, 'p1')).toBe('challenged');
    expect(state.proposals[0]?.challenges[0]?.payer).toBe(STRANGER);
    expect(state.leash?.leash).toEqual(leash());
    expect(state.nextChangeAt).toBeNull();
  });

  it('count one nanosecond before the period ends', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.challenge(STRANGER, 'p1', T0 + MINUTE + 4 * HOUR - 1, 999_999);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('challenged');
  });

  it('do not count at the very moment the period ends', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.challenge(STRANGER, 'p1', T0 + MINUTE + 4 * HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('in-force');
    expect(state.ignored[0]?.why).toMatch(/too late/);
  });

  it('do not count after the period', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.challenge(STRANGER, 'p1', T0 + 5 * HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('in-force');
    expect(state.leash?.leash).toEqual(bigger());
  });

  it('cannot be lodged ahead of a proposal that does not exist yet', () => {
    const topic = started();
    topic.challenge(STRANGER, 'p1', T0 + MINUTE);
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + 2 * MINUTE), T0 + 2 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('in-force');
    expect(state.ignored[0]?.why).toMatch(/no proposal p1/);
  });

  it('a time written inside a challenge does not move it into the period', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.post(
      STRANGER,
      { v: 1, type: 'challenge', proposalId: 'p1', reason: 'late, but dated early', evidence: [], at: iso(T0 + 2 * MINUTE) },
      T0 + 9 * HOUR,
    );
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('in-force');
  });

  it('are all recorded when several arrive', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.challenge(STRANGER, 'p1', T0 + HOUR);
    topic.challenge(OWNER, 'p1', T0 + 2 * HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 3 * HOUR));
    expect(state.proposals[0]?.challenges.map((c) => c.payer)).toEqual([STRANGER, OWNER]);
  });

  it('after the period add nothing to a dispute that was opened in time', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.challenge(STRANGER, 'p1', T0 + HOUR);
    topic.challenge(OWNER, 'p1', T0 + MINUTE + 4 * HOUR); // the very moment the period ends
    topic.challenge(OWNER, 'p1', T0 + 9 * HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 10 * HOUR));
    expect(proposalState(state, 'p1')).toBe('challenged');
    expect(state.proposals[0]?.challenges.map((c) => c.payer)).toEqual([STRANGER]);
    expect(state.ignored.map((i) => i.why)).toEqual([expect.stringMatching(/too late/), expect.stringMatching(/too late/)]);
  });
});

describe('rulings', () => {
  function challenged(): FakeTopic {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.challenge(STRANGER, 'p1', T0 + HOUR);
    return topic;
  }

  it('from the arbitrator, upholding, bring the proposal into force at the ruling', () => {
    const topic = challenged();
    topic.ruling(ARBITRATOR, 'p1', true, T0 + 30 * HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 31 * HOUR));
    expect(proposalState(state, 'p1')).toBe('in-force');
    expect(state.proposals[0]?.how).toBe('upheld');
    expect(state.leash?.leash).toEqual(bigger());
    expect(state.leash?.since).toBe(iso(T0 + 30 * HOUR));
  });

  it('from the arbitrator, against, reject it', () => {
    const topic = challenged();
    topic.ruling(ARBITRATOR, 'p1', false, T0 + 30 * HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 31 * HOUR));
    expect(proposalState(state, 'p1')).toBe('rejected');
    expect(state.proposals[0]?.how).toBe('ruled-against');
    expect(state.leash?.leash).toEqual(leash());
  });

  it.each([
    ['the agent', AGENT],
    ['the owner', OWNER],
    ['a stranger', STRANGER],
  ])('from %s do not count', (_who, payer) => {
    const topic = challenged();
    topic.ruling(payer, 'p1', true, T0 + 2 * HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('challenged');
    expect(state.leash?.leash).toEqual(leash());
    expect(state.ignored[0]?.why).toMatch(/only the arbitrator rules/);
  });

  it('are final: a second ruling cannot flip the first', () => {
    const topic = challenged();
    topic.ruling(ARBITRATOR, 'p1', false, T0 + 2 * HOUR);
    topic.ruling(ARBITRATOR, 'p1', true, T0 + 3 * HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('rejected');
    expect(state.leash?.leash).toEqual(leash());
  });

  it('sent before any challenge do nothing, now or later', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.ruling(ARBITRATOR, 'p1', true, T0 + 2 * MINUTE); // an early "upheld" must not skip the wait
    const waiting = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(proposalState(waiting, 'p1')).toBe('waiting');
    topic.challenge(STRANGER, 'p1', T0 + 2 * HOUR);
    const later = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(later, 'p1')).toBe('challenged');
  });

  it('for an unknown proposal are ignored', () => {
    const topic = started();
    topic.ruling(ARBITRATOR, 'ghost', true, T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.ignored[0]?.why).toMatch(/no proposal ghost/);
  });
});

describe('the owner’s bypass', () => {
  it('ends a waiting period early and is recorded with the proposal', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    const ref = topic.bypass(OWNER, 'p1', T0 + 2 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 3 * MINUTE));
    expect(proposalState(state, 'p1')).toBe('in-force');
    expect(state.proposals[0]?.how).toBe('bypass');
    expect(state.proposals[0]?.bypass?.ref).toEqual(ref);
    expect(state.leash?.leash).toEqual(bigger());
  });

  it.each([
    ['the agent', AGENT],
    ['the arbitrator', ARBITRATOR],
    ['a stranger', STRANGER],
  ])('does not count from %s', (_who, payer) => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.bypass(payer, 'p1', T0 + 2 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(proposalState(state, 'p1')).toBe('waiting');
    expect(state.ignored[0]?.why).toMatch(/only the owner may bypass/);
  });

  it('sent before the proposal exists does not apply to it later', () => {
    const topic = started();
    topic.bypass(OWNER, 'p1', T0 + MINUTE);
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + 2 * MINUTE), T0 + 2 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(proposalState(state, 'p1')).toBe('waiting');
  });

  it('also lets a challenged proposal through, and a later ruling cannot undo it', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.challenge(STRANGER, 'p1', T0 + 2 * MINUTE);
    topic.bypass(OWNER, 'p1', T0 + 3 * MINUTE);
    topic.ruling(ARBITRATOR, 'p1', false, T0 + 4 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('in-force');
    expect(state.proposals[0]?.how).toBe('bypass');
    expect(state.proposals[0]?.challenges).toHaveLength(1); // the challenge stays on the record
    expect(state.leash?.leash).toEqual(bigger());
    expect(state.ignored[0]?.why).toMatch(/not challenged/);
  });

  it('on a challenged proposal still counts only from the owner', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.challenge(STRANGER, 'p1', T0 + 2 * MINUTE);
    topic.bypass(AGENT, 'p1', T0 + 3 * MINUTE);
    topic.bypass(ARBITRATOR, 'p1', T0 + 4 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('challenged');
    expect(state.leash?.leash).toEqual(leash());
  });

  it('cannot revive a rejected proposal', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.challenge(STRANGER, 'p1', T0 + 2 * MINUTE);
    topic.ruling(ARBITRATOR, 'p1', false, T0 + 3 * MINUTE);
    topic.bypass(OWNER, 'p1', T0 + 4 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('rejected');
    expect(state.leash?.leash).toEqual(leash());
  });

  it('aimed at a ghost run is recorded and puts nothing in force', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.bypass(OWNER, 'p1', T0 + 2 * MINUTE, 'ghost-run');
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(proposalState(state, 'p1')).toBe('waiting');
    expect(state.ghostRunBypasses).toHaveLength(1);
  });
});

describe('order tricks', () => {
  it('a request posted before a cut lapses and cannot undo the cut later', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.leash(OWNER, leash({ version: 2, maxTotalUsd: 100 }), T0 + HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('rejected');
    expect(state.proposals[0]?.how).toBe('lapsed');
    expect(state.leash?.leash.maxTotalUsd).toBe(100);
  });

  it('a request that guesses a future version still lapses when the leash is cut', () => {
    const topic = started();
    // Version 3 would be "current + 1" after one cut. It is refused on arrival, so the cut stands.
    topic.proposal(AGENT, leashProposal('p1', bigger({ version: 3 }), T0 + MINUTE), T0 + MINUTE);
    topic.leash(OWNER, leash({ version: 2, maxTotalUsd: 100 }), T0 + HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('rejected');
    expect(state.leash?.leash.maxTotalUsd).toBe(100);
  });

  it('a request posted before exit-only cannot end exit-only', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.approval(OWNER, 'exit-only', T0 + HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('rejected');
    expect(state.leash?.leash).toEqual(leash({ version: 2, exitOnly: true }));
  });

  it('a lapsed request stays dead when the arbitrator later upholds it', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.challenge(STRANGER, 'p1', T0 + 2 * MINUTE);
    topic.leash(AGENT, leash({ version: 2, maxTotalUsd: 50 }), T0 + 3 * MINUTE);
    topic.ruling(ARBITRATOR, 'p1', true, T0 + 4 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('rejected');
    expect(state.leash?.leash.maxTotalUsd).toBe(50);
  });

  it('of two requests waiting at once, the first in force makes the other lapse', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.proposal(AGENT, leashProposal('p2', bigger({ maxTotalUsd: 9000 }), T0 + 2 * MINUTE), T0 + 2 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'p1')).toBe('in-force');
    expect(proposalState(state, 'p2')).toBe('rejected');
    expect(state.leash?.leash.maxTotalUsd).toBe(2000);
  });

  it('a proposal id cannot be reused to swap the contents after the period', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.proposal(AGENT, leashProposal('p1', bigger({ maxTotalUsd: 1_000_000 }), T0 + MINUTE), T0 + 3 * HOUR + 59 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(state.proposals).toHaveLength(1);
    expect(state.leash?.leash.maxTotalUsd).toBe(2000);
    expect(state.ignored[0]?.why).toMatch(/already used/);
  });

  it('a cut posted after a request came into force is compared with the new leash', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    const end = T0 + MINUTE + 4 * HOUR;
    topic.leash(AGENT, bigger({ version: 3, maxTotalUsd: 800 }), end + 1); // above 500, below 2000: a cut now
    const state = reduceGovernance(topic.entries, config(end + MINUTE));
    expect(state.leash?.leash.maxTotalUsd).toBe(800);
    expect(state.leash?.via).toBe('cut');
  });

  it('the same leash posted one moment before the request matures is still "longer" and is ignored', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    const end = T0 + MINUTE + 4 * HOUR;
    topic.leash(AGENT, bigger({ version: 3, maxTotalUsd: 800 }), end - 1);
    const state = reduceGovernance(topic.entries, config(end - 1));
    expect(state.leash?.leash.maxTotalUsd).toBe(500);
  });

  it('gives the same answer whatever order the entries are handed over in', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    topic.challenge(STRANGER, 'p1', T0 + HOUR);
    topic.ruling(ARBITRATOR, 'p1', true, T0 + 2 * HOUR);
    topic.leash(AGENT, bigger({ version: 3, maxTotalUsd: 700 }), T0 + 3 * HOUR);
    const straight = reduceGovernance(topic.entries, config(T0 + 10 * HOUR));
    const reversed = reduceGovernance([...topic.entries].reverse(), config(T0 + 10 * HOUR));
    expect(reversed).toEqual(straight);
    expect(straight.leash?.leash.maxTotalUsd).toBe(700);
  });

  it('counts a repeated sequence number once, keeping the first copy', () => {
    const topic = started();
    const forged: GovernanceEntry = { ...topic.entries[0]!, msg: { v: 1, type: 'leash', leash: leash({ maxTotalUsd: 99_999 }) } };
    const state = reduceGovernance([...topic.entries, forged], config(T0 + HOUR));
    expect(state.leash?.leash.maxTotalUsd).toBe(500);
  });

  it('leaves out entries from another topic when told which topic to read', () => {
    const topic = new FakeTopic();
    topic.leash(OWNER, leash(), T0);
    const elsewhere: GovernanceEntry = {
      msg: { v: 1, type: 'leash', leash: leash({ version: 2, maxTotalUsd: 1 }) },
      payer: OWNER,
      ref: { topicId: '0.0.999', sequenceNumber: 2, consensusAt: iso(T0 + MINUTE), url: '' },
    };
    const state = reduceGovernance([...topic.entries, elsewhere], config(T0 + HOUR, { topicId: TOPIC }));
    expect(state.leash?.leash.maxTotalUsd).toBe(500);
  });

  it('skips entries whose reference is broken instead of failing', () => {
    const topic = started();
    const broken = [
      { msg: { v: 1, type: 'leash', leash: leash({ version: 2, maxTotalUsd: 1 }) }, payer: OWNER, ref: { topicId: TOPIC, sequenceNumber: 0, consensusAt: iso(T0), url: '' } },
      { msg: { v: 1, type: 'leash', leash: leash({ version: 2, maxTotalUsd: 1 }) }, payer: OWNER, ref: { topicId: TOPIC, sequenceNumber: 7, consensusAt: 'yesterday', url: '' } },
      { msg: null, payer: OWNER, ref: null },
    ] as unknown as GovernanceEntry[];
    const state = reduceGovernance([...topic.entries, ...broken], config(T0 + HOUR));
    expect(state.leash?.leash.maxTotalUsd).toBe(500);
  });
});

describe('forged and malformed messages', () => {
  it('a name written inside a message does not make it the owner’s', () => {
    const topic = new FakeTopic();
    topic.post(STRANGER, { v: 1, type: 'leash', leash: leash(), signedBy: OWNER, payer: OWNER }, T0);
    topic.post(STRANGER, { v: 1, type: 'leash', leash: { ...leash(), signedBy: OWNER } }, T0 + 1);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.leash).toBeNull();
    expect(state.ignored).toHaveLength(2);
  });

  it.each<[string, unknown]>([
    ['nothing', null],
    ['a string', 'leash'],
    ['a number', 42],
    ['an array', [{ v: 1, type: 'leash', leash: leash() }]],
    ['an empty object', {}],
    ['a wrong version tag', { v: 2, type: 'leash', leash: leash() }],
    ['an unknown type', { v: 1, type: 'coup', leash: leash() }],
    ['a leash with a missing limit', { v: 1, type: 'leash', leash: { ...leash(), maxTotalUsd: undefined } }],
    ['a negative limit', { v: 1, type: 'leash', leash: leash({ maxTotalUsd: -1 }) }],
    ['an infinite limit', { v: 1, type: 'leash', leash: leash({ maxTotalUsd: Infinity }) }],
    ['a limit that is not a number', { v: 1, type: 'leash', leash: { ...leash(), maxTotalUsd: '500' } }],
    ['a NaN limit', { v: 1, type: 'leash', leash: leash({ securityFloor: NaN }) }],
    ['a fractional version', { v: 1, type: 'leash', leash: leash({ version: 1.5 }) }],
    ['a version of zero', { v: 1, type: 'leash', leash: leash({ version: 0 }) }],
    ['a security floor above 100', { v: 1, type: 'leash', leash: leash({ securityFloor: 101 }) }],
    ['a venue listed twice', { v: 1, type: 'leash', leash: leash({ allowedVenues: ['a', 'a'] }) }],
    ['venues that are not text', { v: 1, type: 'leash', leash: { ...leash(), allowedVenues: [1, 2] } }],
    ['an extra key in the leash', { v: 1, type: 'leash', leash: { ...leash(), maxLeverage: 10 } }],
    ['a prototype key', JSON.parse('{"v":1,"type":"leash","leash":{"__proto__":{"maxTotalUsd":1}}}')],
  ])('the owner posting %s changes nothing and breaks nothing', (_name, msg) => {
    const topic = started();
    topic.post(OWNER, msg, T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.leash?.leash).toEqual(leash());
    expect(state.ignored).toHaveLength(1);
  });

  it('a proposal whose kind and body disagree is ignored', () => {
    const topic = started();
    const p = { ...leashProposal('p1', bigger(), T0 + MINUTE), kind: 'heir' };
    topic.post(AGENT, { v: 1, type: 'proposal', proposal: p }, T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(state.proposals).toEqual([]);
    expect(state.leash?.leash).toEqual(leash());
  });

  it('a leash request with no promise, or a blank one, never comes into force', () => {
    const topic = started();
    const { promise: _promise, ...bare } = leashProposal('p1', bigger(), T0 + MINUTE);
    topic.post(AGENT, { v: 1, type: 'proposal', proposal: bare }, T0 + MINUTE);
    topic.post(AGENT, { v: 1, type: 'proposal', proposal: { ...bare, id: 'p2', promise: '   ' } }, T0 + 2 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(state.proposals).toEqual([]);
    expect(state.leash?.leash).toEqual(leash());
    expect(state.ignored.map((i) => i.why)).toEqual([expect.stringMatching(/needs a promise/), expect.stringMatching(/needs a promise/)]);
  });

  it('an heir that did not score better than the version in the seat never takes it', () => {
    const topic = started();
    for (const [n, scoreTo] of [0.7, 0.71].entries()) {
      const p = heirProposal(`h${n}`, T0 + MINUTE);
      if (p.body.kind === 'heir') p.body.handover.trial = { casesHash: 'c1', scoreFrom: 0.71, scoreTo };
      topic.post(AGENT, { v: 1, type: 'proposal', proposal: p }, T0 + MINUTE);
      topic.bypass(OWNER, `h${n}`, T0 + 2 * MINUTE);
    }
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(state.handovers).toEqual([]);
    expect(state.proposals).toEqual([]);
  });

  it('a proposal with an end that is not a time is ignored', () => {
    const topic = started();
    const p = { ...leashProposal('p1', bigger(), T0 + MINUTE), challengeEndsAt: 'soon' };
    topic.post(AGENT, { v: 1, type: 'proposal', proposal: p }, T0 + MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(state.proposals).toEqual([]);
  });

  it('a bare answer or handover message puts nothing in force', () => {
    const topic = started();
    topic.post(AGENT, { v: 1, type: 'answer', questionId: 'q1', answer: 'no', evidence: [], at: iso(T0) }, T0 + MINUTE);
    topic.post(AGENT, { v: 1, type: 'handover', handover: heirProposal('h', T0).body.kind === 'heir' ? (heirProposal('h', T0).body as { handover: unknown }).handover : null }, T0 + 2 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(state.answers).toEqual([]);
    expect(state.handovers).toEqual([]);
    expect(state.ignored.map((i) => i.type)).toEqual(['answer', 'handover']);
  });

  it('a flood of junk from strangers leaves the state untouched', () => {
    const topic = started();
    topic.proposal(AGENT, leashProposal('p1', bigger(), T0 + MINUTE), T0 + MINUTE);
    for (let i = 0; i < 500; i++) {
      const kind = i % 5;
      if (kind === 0) topic.leash(STRANGER, leash({ version: i + 2, maxTotalUsd: 1e9 }), T0 + 2 * MINUTE);
      if (kind === 1) topic.ruling(STRANGER, 'p1', true, T0 + 2 * MINUTE);
      if (kind === 2) topic.bypass(STRANGER, 'p1', T0 + 2 * MINUTE);
      if (kind === 3) topic.approval(STRANGER, 're-arm', T0 + 2 * MINUTE);
      if (kind === 4) topic.post(STRANGER, `junk ${i}`, T0 + 2 * MINUTE);
    }
    const state = reduceGovernance(topic.entries, config(T0 + 3 * MINUTE));
    expect(state.leash?.leash).toEqual(leash());
    expect(proposalState(state, 'p1')).toBe('waiting');
    expect(state.ignored).toHaveLength(500);
  });

  it('rejects a broken config loudly, because that is our own mistake and not a stranger’s', () => {
    expect(() => reduceGovernance([], config(T0, { owner: 'the boss' }))).toThrow(/owner/);
    expect(() => reduceGovernance([], config(T0, { challengePeriodMs: -1 }))).toThrow(/challengePeriodMs/);
    // Shorter than the policy's four hours is a rehearsal setting: fine on testnet, refused on mainnet.
    expect(() => reduceGovernance([], config(T0, { network: 'mainnet', challengePeriodMs: 4 * HOUR - 1 }))).toThrow(/at least four hours/);
    expect(() => reduceGovernance([], config(T0, { network: 'mainnet', challengePeriodMs: 0 }))).toThrow(/at least four hours/);
    expect(reduceGovernance([], config(T0, { network: 'mainnet' })).leash).toBeNull();
    expect(reduceGovernance([], config(T0, { network: 'mainnet', challengePeriodMs: 5 * HOUR })).leash).toBeNull();
    expect(() => reduceGovernance([], config(T0, { now: 'now-ish' }))).toThrow(/ISO/);
  });
});

describe('owner orders', () => {
  it('exit-only is on at once, and only the owner’s re-arm ends it', () => {
    const topic = started();
    topic.approval(OWNER, 'exit-only', T0 + MINUTE);
    topic.approval(AGENT, 're-arm', T0 + 2 * MINUTE);
    topic.approval(STRANGER, 're-arm', T0 + 3 * MINUTE);
    const on = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(on.leash?.leash.exitOnly).toBe(true);
    expect(on.ignored).toHaveLength(2);
    topic.approval(OWNER, 're-arm', T0 + 2 * HOUR);
    const off = reduceGovernance(topic.entries, config(T0 + 3 * HOUR));
    expect(off.leash?.leash).toEqual(leash({ version: 3 }));
  });

  it('a stranger cannot order exit-only', () => {
    const topic = started();
    topic.approval(STRANGER, 'exit-only', T0 + MINUTE);
    expect(reduceGovernance(topic.entries, config(T0 + HOUR)).leash?.leash.exitOnly).toBe(false);
  });

  it('step-up and drill are recorded and change nothing', () => {
    const topic = started();
    topic.approval(OWNER, 'step-up', T0 + MINUTE);
    topic.approval(OWNER, 'drill', T0 + 2 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.ownerNotes.map((n) => n.what)).toEqual(['step-up', 'drill']);
    expect(state.leash?.leash).toEqual(leash());
  });

  it('the policy fingerprint in force is the owner’s latest', () => {
    const topic = started();
    topic.post(OWNER, { v: 1, type: 'policy', hash: 'aaa', at: iso(T0) }, T0 + MINUTE);
    topic.post(AGENT, { v: 1, type: 'policy', hash: 'evil', at: iso(T0) }, T0 + 2 * MINUTE);
    topic.post(OWNER, { v: 1, type: 'policy', hash: 'bbb', at: iso(T0) }, T0 + 3 * MINUTE);
    const state = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(state.policy?.hash).toBe('bbb');
    expect(reduceGovernance(topic.entries, config(T0 + 2 * MINUTE)).policy?.hash).toBe('aaa');
  });
});

describe('market answers and handovers', () => {
  it('an answer comes into force like any proposal', () => {
    const topic = started();
    topic.proposal(AGENT, answerProposal('a1', 'q1', 'no', T0 + MINUTE), T0 + MINUTE);
    expect(reduceGovernance(topic.entries, config(T0 + HOUR)).answers).toEqual([]);
    const state = reduceGovernance(topic.entries, config(T0 + 5 * HOUR));
    expect(state.answers).toHaveLength(1);
    expect(state.answers[0]).toMatchObject({ questionId: 'q1', answer: 'no', proposalId: 'a1' });
  });

  it('a question keeps its first answer', () => {
    const topic = started();
    topic.proposal(AGENT, answerProposal('a1', 'q1', 'no', T0 + MINUTE), T0 + MINUTE);
    topic.proposal(AGENT, answerProposal('a2', 'q1', 'yes', T0 + 2 * MINUTE), T0 + 2 * MINUTE); // both waiting
    topic.proposal(AGENT, answerProposal('a3', 'q1', 'yes', T0 + 9 * HOUR), T0 + 9 * HOUR); // after a1 is in force
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(state.answers.map((a) => a.answer)).toEqual(['no']);
    expect(proposalState(state, 'a2')).toBe('rejected');
    expect(proposalState(state, 'a3')).toBe('rejected');
  });

  it('a challenged answer is settled by the arbitrator', () => {
    const topic = started();
    topic.proposal(AGENT, answerProposal('a1', 'q1', 'no', T0 + MINUTE), T0 + MINUTE);
    topic.challenge(STRANGER, 'a1', T0 + HOUR);
    topic.ruling(ARBITRATOR, 'a1', false, T0 + 2 * HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(state.answers).toEqual([]);
    expect(proposalState(state, 'a1')).toBe('rejected');
  });

  it('a handover takes the seat after its period, or early with the owner’s bypass', () => {
    const topic = started();
    topic.proposal(AGENT, heirProposal('h1', T0 + MINUTE, 'model-b'), T0 + MINUTE);
    topic.proposal(AGENT, heirProposal('h2', T0 + 2 * MINUTE, 'model-c'), T0 + 2 * MINUTE);
    topic.bypass(OWNER, 'h2', T0 + 3 * MINUTE);
    const early = reduceGovernance(topic.entries, config(T0 + HOUR));
    expect(early.handovers.map((h) => h.handover.to.model)).toEqual(['model-c']);
    const late = reduceGovernance(topic.entries, config(T0 + 5 * HOUR));
    expect(late.handovers.map((h) => h.handover.to.model)).toEqual(['model-c', 'model-b']);
  });

  it('a cut to the leash does not disturb answers or handovers that are waiting', () => {
    const topic = started();
    topic.proposal(AGENT, answerProposal('a1', 'q1', 'no', T0 + MINUTE), T0 + MINUTE);
    topic.proposal(AGENT, heirProposal('h1', T0 + MINUTE), T0 + MINUTE);
    topic.leash(AGENT, leash({ version: 2, maxTotalUsd: 10 }), T0 + HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 100 * HOUR));
    expect(proposalState(state, 'a1')).toBe('in-force');
    expect(proposalState(state, 'h1')).toBe('in-force');
  });
});

describe('one account holding several roles', () => {
  // On a test network one key may play owner, arbitrator and agent. Each rule still asks only for
  // the role it needs.
  const SOLO = '0.0.7777';
  const solo = (nowMs: number) => config(nowMs, { owner: SOLO, arbitrator: SOLO, agent: SOLO, challengePeriodMs: MINUTE });

  it('runs the whole cycle with one account', () => {
    const topic = new FakeTopic();
    topic.leash(SOLO, leash(), T0);
    topic.proposal(SOLO, leashProposal('p1', bigger(), T0 + MINUTE, MINUTE), T0 + MINUTE);
    expect(proposalState(reduceGovernance(topic.entries, solo(T0 + MINUTE + 30_000)), 'p1')).toBe('waiting');
    const done = reduceGovernance(topic.entries, solo(T0 + 2 * MINUTE));
    expect(proposalState(done, 'p1')).toBe('in-force');
    expect(done.leash?.leash).toEqual(bigger());

    topic.proposal(SOLO, answerProposal('a1', 'q1', 'yes', T0 + 3 * MINUTE), T0 + 3 * MINUTE);
    topic.challenge(SOLO, 'a1', T0 + 3 * MINUTE + 1000);
    topic.ruling(SOLO, 'a1', true, T0 + 4 * MINUTE);
    topic.proposal(SOLO, heirProposal('h1', T0 + 5 * MINUTE), T0 + 5 * MINUTE);
    topic.bypass(SOLO, 'h1', T0 + 5 * MINUTE + 1000);
    const end = reduceGovernance(topic.entries, solo(T0 + 6 * MINUTE));
    expect(end.answers).toHaveLength(1);
    expect(end.handovers).toHaveLength(1);
    expect(end.ignored).toEqual([]);
  });

  it('still refuses a longer leash posted directly', () => {
    const topic = new FakeTopic();
    topic.leash(SOLO, leash(), T0);
    topic.leash(SOLO, bigger(), T0 + MINUTE);
    expect(reduceGovernance(topic.entries, solo(T0 + HOUR)).leash?.leash).toEqual(leash());
  });

  it('a stranger gains nothing from the roles being shared', () => {
    const topic = new FakeTopic();
    topic.leash(SOLO, leash(), T0);
    topic.proposal(STRANGER, leashProposal('p1', bigger(), T0 + MINUTE, MINUTE), T0 + MINUTE);
    topic.bypass(STRANGER, 'p1', T0 + MINUTE);
    topic.leash(STRANGER, leash({ version: 2, exitOnly: true }), T0 + MINUTE);
    const state = reduceGovernance(topic.entries, solo(T0 + HOUR));
    expect(state.leash?.leash).toEqual(leash());
    expect(state.ignored).toHaveLength(3);
  });
});

describe('looking back', () => {
  it('leashAt gives the leash that was in force at a past moment', () => {
    const topic = started();
    topic.leash(AGENT, leash({ version: 2, maxTotalUsd: 100 }), T0 + HOUR);
    const state = reduceGovernance(topic.entries, config(T0 + 2 * HOUR));
    expect(leashAt(state, T0 - 1)).toBeNull();
    expect(leashAt(state, T0 + 30 * MINUTE)?.leash.maxTotalUsd).toBe(500);
    expect(leashAt(state, T0 + HOUR)?.leash.maxTotalUsd).toBe(100);
  });
});

describe('random streams', () => {
  // A small deterministic generator, so a failure can be replayed from its seed.
  function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      return s / 0x100000000;
    };
  }

  function randomTopic(seed: number, payers: string[]): FakeTopic {
    const next = rng(seed);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
    const topic = new FakeTopic();
    let now = T0;
    const ids = ['p1', 'p2', 'p3', 'p4'];
    for (let i = 0; i < 60; i++) {
      now += Math.floor(next() * 90 * MINUTE);
      const payer = pick(payers);
      const amount = pick([0, 50, 100, 500, 2000, 1_000_000]);
      const candidate = leash({
        version: 1 + Math.floor(next() * 6),
        maxTotalUsd: amount,
        maxUsdByGrade: { A: amount, B: Math.min(amount, 300), C: Math.min(amount, 100), D: 0 },
        securityFloor: pick([0, 60, 90]),
        lossStopPct: pick([null, 3, 6, 20]),
        exitOnly: next() < 0.2,
        allowedVenues: next() < 0.3 ? ['hedera:new', ...leash().allowedVenues] : leash().allowedVenues,
      });
      switch (Math.floor(next() * 8)) {
        case 0:
        case 1:
          topic.leash(payer, candidate, now);
          break;
        case 2:
          topic.proposal(payer, leashProposal(pick(ids), candidate, now, pick([0, MINUTE, 4 * HOUR])), now);
          break;
        case 3:
          topic.challenge(payer, pick(ids), now);
          break;
        case 4:
          topic.ruling(payer, pick(ids), next() < 0.5, now);
          break;
        case 5:
          topic.bypass(payer, pick(ids), now);
          break;
        case 6:
          topic.approval(payer, pick(['step-up', 're-arm', 'drill', 'exit-only'] as const), now);
          break;
        default:
          topic.post(payer, pick([null, 'x', { v: 1 }, { v: 1, type: 'leash' }, []]), now);
      }
    }
    return topic;
  }

  it('strangers alone never put anything in force', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const topic = randomTopic(seed, [STRANGER, '0.0.6667']);
      const state = reduceGovernance(topic.entries, config(T0 + 10_000 * HOUR));
      expect(state.leash, `seed ${seed}`).toBeNull();
      expect(state.proposals, `seed ${seed}`).toEqual([]);
    }
  });

  it('the leash only ever gets longer through an agent proposal that came into force, or the owner’s re-arm', () => {
    for (let seed = 1; seed <= 400; seed++) {
      const topic = randomTopic(seed, [OWNER, AGENT, ARBITRATOR, STRANGER]);
      const state = reduceGovernance(topic.entries, config(T0 + 10_000 * HOUR));
      const history = state.leashHistory;
      if (history.length > 0) {
        expect(history[0]!.via, `seed ${seed}`).toBe('first-leash');
        expect(history[0]!.signedBy, `seed ${seed}`).toBe(OWNER);
      }
      for (let i = 1; i < history.length; i++) {
        const previous = history[i - 1]!;
        const current = history[i]!;
        expect(current.leash.version, `seed ${seed} step ${i}`).toBeGreaterThan(previous.leash.version);
        const longer = longerOn(current.leash, previous.leash);
        if (longer.length === 0) continue;
        if (current.via === 're-arm') {
          expect(current.signedBy, `seed ${seed} step ${i}`).toBe(OWNER);
          expect(longer, `seed ${seed} step ${i}`).toEqual(['exitOnly']);
          continue;
        }
        expect(current.via, `seed ${seed} step ${i} longer on ${longer.join()}`).toBe('proposal');
        const proposal = state.proposals.find((p) => p.proposal.id === current.proposalId);
        expect(proposal?.state, `seed ${seed} step ${i}`).toBe('in-force');
        expect(proposal?.payer, `seed ${seed} step ${i}`).toBe(AGENT);
        expect(longer, `seed ${seed} step ${i}`).not.toContain('exitOnly');
        if (proposal?.how === 'upheld') expect(proposal.ruling?.upheld).toBe(true);
        if (proposal?.how === 'bypass') expect(proposal.bypass).toBeDefined();
        if (proposal?.how === 'unchallenged') expect(proposal.challenges).toEqual([]);
      }
    }
  });

  it('a proposal never comes into force sooner than the period after its consensus time, unless bypassed or upheld', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const topic = randomTopic(seed, [OWNER, AGENT, ARBITRATOR, STRANGER]);
      const state = reduceGovernance(topic.entries, config(T0 + 10_000 * HOUR));
      for (const p of state.proposals) {
        if (p.state !== 'in-force' || p.how !== 'unchallenged') continue;
        const waited = Date.parse(p.decidedAt!.slice(0, 23) + 'Z') - Date.parse(p.ref.consensusAt.slice(0, 23) + 'Z');
        expect(waited, `seed ${seed} ${p.proposal.id}`).toBeGreaterThanOrEqual(4 * HOUR);
      }
    }
  });

  it('the state at an earlier time is not changed by messages that came later', () => {
    for (let seed = 1; seed <= 50; seed++) {
      const topic = randomTopic(seed, [OWNER, AGENT, ARBITRATOR, STRANGER]);
      const cut = topic.entries[30]!.ref.consensusAt;
      const withAll = reduceGovernance(topic.entries, config(0, { now: cut }));
      const prefix = topic.entries.filter((e) => e.ref.consensusAt <= cut);
      expect(reduceGovernance(prefix, config(0, { now: cut })), `seed ${seed}`).toEqual(withAll);
    }
  });
});
