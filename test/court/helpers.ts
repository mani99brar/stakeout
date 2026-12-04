// A small governance topic for the court tests: each message gets a sequence number, a consensus time and
// the account that paid for it, the way the network stamps them.
import type { Leash, LogMessage, LogRef, Proposal } from '../../src/types.js';
import { reduceGovernance, type GovernanceEntry, type GovernanceState } from '../../src/log/governance.js';
import { nanosToIso } from '../../src/log/time.js';
import { renderPromise } from '../../src/rules/promise.js';
import type { PublicLog } from '../../src/court/template.js';

export const LOG: PublicLog = {
  network: 'testnet',
  agent: '0.0.1003',
  owner: '0.0.1001',
  arbitrator: '0.0.1002',
  governanceTopic: '0.0.500',
  callsTopic: '0.0.501',
  booksTopic: '0.0.502',
};
export const STRANGER = '0.0.6666';

export const T0 = Date.UTC(2026, 11, 4, 0, 0, 0); // ms
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const iso = (ms: number, extraNanos = 0): string => nanosToIso(BigInt(ms) * 1_000_000n + BigInt(extraNanos));

export const REQUEST_ID = 'leash-v2-test';
export const PROMISE = renderPromise({ kind: 'no-loss-stop', withinHours: 24 });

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

export class Topic {
  entries: GovernanceEntry[] = [];
  private seq = 0;

  post(payer: string, msg: unknown, atMs: number, extraNanos = 0): LogRef {
    this.seq += 1;
    const ref: LogRef = {
      topicId: LOG.governanceTopic,
      sequenceNumber: this.seq,
      consensusAt: iso(atMs, extraNanos),
      url: `https://hashscan.io/testnet/transaction/${this.seq}`,
    };
    this.entries.push({ msg, ref, payer });
    return ref;
  }

  /** The state the log's rules make of the topic at `nowMs`, under the roles in LOG. */
  at(nowMs: number): GovernanceState {
    return reduceGovernance(this.entries, {
      owner: LOG.owner,
      arbitrator: LOG.arbitrator,
      agent: LOG.agent,
      network: LOG.network,
      topicId: LOG.governanceTopic,
      now: nowMs,
    });
  }
}

/** A topic with the owner's first leash at T0 and the agent's request for a wider one a minute later, with 789 extra nanoseconds on its timestamp. */
export function topicWithRequest(promise: string | null = PROMISE): Topic {
  const topic = new Topic();
  topic.post(LOG.owner, { v: 1, type: 'leash', leash: leash() } satisfies LogMessage, T0);
  const proposal: Proposal = {
    id: REQUEST_ID,
    kind: 'leash',
    at: iso(T0 + MINUTE),
    challengeEndsAt: iso(T0 + MINUTE + 4 * HOUR),
    ...(promise === null ? {} : { promise }),
    body: { kind: 'leash', leash: leash({ version: 2, maxTotalUsd: 900 }), why: 'The first phase ran clean.' },
  };
  topic.post(LOG.agent, { v: 1, type: 'proposal', proposal } satisfies LogMessage, T0 + MINUTE, 789);
  return topic;
}

export const bypass = (topic: Topic, atMs: number, extraNanos = 0): LogRef =>
  topic.post(LOG.owner, { v: 1, type: 'bypass', target: 'challenge-period', proposalId: REQUEST_ID, note: 'the owner lets this through early', at: iso(atMs) } satisfies LogMessage, atMs, extraNanos);

export const challenge = (topic: Topic, atMs: number, payer = STRANGER): LogRef =>
  topic.post(payer, { v: 1, type: 'challenge', proposalId: REQUEST_ID, reason: 'the loss stop fired', evidence: [], at: iso(atMs) } satisfies LogMessage, atMs);
