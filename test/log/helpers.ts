// Shared builders for the log tests: a fake governance topic that stamps each message with a
// sequence number, a consensus time and the account that paid for it, the way the network does.
import type { Leash, LogMessage, LogRef, Proposal } from '../../src/types.js';
import type { GovernanceConfig, GovernanceEntry } from '../../src/log/governance.js';
import { nanosToIso } from '../../src/log/time.js';

export const OWNER = '0.0.1001';
export const ARBITRATOR = '0.0.1002';
export const AGENT = '0.0.1003';
export const STRANGER = '0.0.6666';
export const TOPIC = '0.0.500';

export const T0 = Date.UTC(2026, 11, 4, 0, 0, 0); // ms
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

/** Milliseconds since the epoch -> ISO text with nanoseconds, as consensus times are written. */
export const iso = (ms: number, extraNanos = 0): string => nanosToIso(BigInt(ms) * 1_000_000n + BigInt(extraNanos));

export function leash(overrides: Partial<Leash> = {}): Leash {
  return {
    version: 1,
    network: 'testnet',
    allowedVenues: ['hedera:saucerswap-v2:USDC-HBAR-3000', 'hedera:hold:USDC'],
    maxTotalUsd: 500,
    maxUsdByGrade: { A: 500, B: 300, C: 100, D: 0 },
    maxMovingUsd: 300,
    securityFloor: 60,
    dataBudgetUsdPerDay: 0,
    paidSources: [],
    lossStopPct: 6,
    exitOnly: false,
    ...overrides,
  };
}

export class FakeTopic {
  entries: GovernanceEntry[] = [];
  private seq = 0;

  /** Posts a message. `msg` is `unknown` on purpose: strangers can post anything. */
  post(payer: string, msg: unknown, atMs: number, extraNanos = 0): LogRef {
    this.seq += 1;
    const ref: LogRef = {
      topicId: TOPIC,
      sequenceNumber: this.seq,
      consensusAt: iso(atMs, extraNanos),
      url: `https://hashscan.io/testnet/transaction/${this.seq}`,
    };
    this.entries.push({ msg, ref, payer });
    return ref;
  }

  leash(payer: string, value: Leash, atMs: number): LogRef {
    return this.post(payer, { v: 1, type: 'leash', leash: value } satisfies LogMessage, atMs);
  }

  proposal(payer: string, proposal: Proposal, atMs: number): LogRef {
    return this.post(payer, { v: 1, type: 'proposal', proposal } satisfies LogMessage, atMs);
  }

  challenge(payer: string, proposalId: string, atMs: number, extraNanos = 0): LogRef {
    const msg: LogMessage = { v: 1, type: 'challenge', proposalId, reason: 'the promise cannot be checked', evidence: [], at: iso(atMs) };
    return this.post(payer, msg, atMs, extraNanos);
  }

  ruling(payer: string, proposalId: string, upheld: boolean, atMs: number): LogRef {
    const msg: LogMessage = { v: 1, type: 'ruling', proposalId, upheld, note: upheld ? 'the request stands' : 'the request fails', at: iso(atMs) };
    return this.post(payer, msg, atMs);
  }

  bypass(payer: string, proposalId: string, atMs: number, target: 'challenge-period' | 'ghost-run' = 'challenge-period'): LogRef {
    const msg: LogMessage = { v: 1, type: 'bypass', target, proposalId, note: 'the owner lets this through early', at: iso(atMs) };
    return this.post(payer, msg, atMs);
  }

  approval(payer: string, what: 'step-up' | 're-arm' | 'drill' | 'exit-only' | 'draft-heir', atMs: number): LogRef {
    const msg: LogMessage = { v: 1, type: 'approval', what, note: `owner order: ${what}`, at: iso(atMs) };
    return this.post(payer, msg, atMs);
  }
}

export function leashProposal(id: string, value: Leash, postedMs: number, periodMs = 4 * HOUR): Proposal {
  return {
    id,
    kind: 'leash',
    at: iso(postedMs),
    challengeEndsAt: iso(postedMs + periodMs),
    promise: 'No position will exceed the new cap before 6 Dec.',
    body: { kind: 'leash', leash: value, why: 'The first phase ran clean; asking for the next.' },
  };
}

export function answerProposal(id: string, questionId: string, answer: 'yes' | 'no' | 'void', postedMs: number): Proposal {
  return {
    id,
    kind: 'market-answer',
    at: iso(postedMs),
    challengeEndsAt: iso(postedMs + 4 * HOUR),
    body: { kind: 'market-answer', questionId, answer, evidence: [{ what: 'Withdrawals stayed open.', url: 'https://hashscan.io/testnet/contract/0.0.9283328' }] },
  };
}

export function heirProposal(id: string, postedMs: number, toModel = 'model-b'): Proposal {
  return {
    id,
    kind: 'heir',
    at: iso(postedMs),
    challengeEndsAt: iso(postedMs + 4 * HOUR),
    body: {
      kind: 'heir',
      handover: {
        at: iso(postedMs),
        from: { model: 'model-a', promptHash: 'p1', thresholdsHash: 't1' },
        to: { model: toModel, promptHash: 'p2', thresholdsHash: 't2' },
        proposedBy: 'the agent',
        trial: { casesHash: 'c1', scoreFrom: 0.71, scoreTo: 0.78 },
        approvedBy: 'owner',
      },
    },
  };
}

export const config = (nowMs: number, overrides: Partial<GovernanceConfig> = {}): GovernanceConfig => ({
  owner: OWNER,
  arbitrator: ARBITRATOR,
  agent: AGENT,
  network: 'testnet',
  now: nowMs,
  ...overrides,
});
