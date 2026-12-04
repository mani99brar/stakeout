// One well-formed example of every message type the log carries. Used by the rehearsal script,
// which publishes each of them on a test network, and by the tests. Every example is labelled as a
// rehearsal in its own words, so nobody reading the topic mistakes it for a real call.
import { NETWORKS, type Network } from '../config.js';
import type { BrainConfig, Call, Handover, Leash, LogMessage, Proposal, Question } from '../types.js';

const EVIDENCE = [{ what: 'Rehearsal: the pool contract on HashScan.', url: 'https://hashscan.io/testnet/contract/0.0.9283328' }];
const VENUE = 'hedera:saucerswap-v2:USDC-HBAR-3000';
const BRAIN_A: BrainConfig = { model: 'rehearsal-model-a', promptHash: 'sha256:prompt-a', thresholdsHash: 'sha256:thresholds-a' };
const BRAIN_B: BrainConfig = { model: 'rehearsal-model-b', promptHash: 'sha256:prompt-b', thresholdsHash: 'sha256:thresholds-b' };

/**
 * The first leash in the design record: balanced, 500 dollars usable, loss stop on. It lists the
 * network's USDC/HBAR pool and, where there is one, its dollar-to-dollar pool, each under the id the
 * rest of the agent knows it by. Money that is in no venue waits as USDC in the agent's own account.
 */
export function firstLeash(network: Network): Leash {
  const { pool, stablePool } = NETWORKS[network].saucer;
  return {
    version: 1,
    network,
    allowedVenues: [pool, ...(stablePool ? [stablePool] : [])].map((id) => `hedera:saucerswap-v2:${id}`),
    maxTotalUsd: 500,
    maxUsdByGrade: { A: 500, B: 300, C: 100, D: 0 },
    maxMovingUsd: 300,
    securityFloor: 60,
    dataBudgetUsdPerDay: 0,
    paidSources: [],
    lossStopPct: 6,
    exitOnly: false,
  };
}

export function sampleCall(at: string, overrides: Partial<Call> = {}): Call {
  return {
    seq: 1,
    at,
    venueId: VENUE,
    word: 'STAY',
    reason: 'Rehearsal: nothing unusual on record.',
    kind: 'security',
    evidence: EVIDENCE,
    decidedBy: { by: 'rule', rule: 'model-unavailable' },
    policyHash: 'sha256:rehearsal-policy',
    leashVersion: 1,
    drill: true,
    ...overrides,
  };
}

export function sampleQuestion(at: string, closesAt: string): Question {
  return {
    id: 'rehearsal-question-1',
    venueId: VENUE,
    text: 'Rehearsal: will withdrawals from this pool be halted before the close?',
    opensAt: at,
    closesAt,
    settlesBy: 'The pool contract on HashScan.',
    holdingCall: 'PARTIAL',
    rule: { yesMeans: 'danger', leaveIfYesPctAtLeast: 60 },
    answerValueUsd: 12,
    valueNote: 'Rehearsal: 300 dollars at risk times a 5% chance, less 3 dollars of fees given up.',
    rewardUsd: 2,
  };
}

export function sampleHandover(at: string): Handover {
  return {
    at,
    from: BRAIN_A,
    to: BRAIN_B,
    proposedBy: 'the agent',
    trial: { casesHash: 'sha256:rehearsal-cases', scoreFrom: 0.71, scoreTo: 0.78 },
    approvedBy: 'owner',
  };
}

export function sampleProposal(
  kind: Proposal['kind'],
  id: string,
  at: string,
  challengeEndsAt: string,
  leash?: Leash,
  questionId = 'rehearsal-question-1',
): Proposal {
  const base = { id, at, challengeEndsAt };
  if (kind === 'leash') {
    if (!leash) throw new Error('a leash proposal needs the leash it asks for');
    return {
      ...base,
      kind,
      promise: 'Rehearsal: no venue will hold more than the new cap.',
      body: { kind, leash, why: 'Rehearsal: asking for the next phase.' },
    };
  }
  if (kind === 'market-answer') {
    return { ...base, kind, body: { kind, questionId, answer: 'no', evidence: EVIDENCE } };
  }
  return { ...base, kind, body: { kind, handover: sampleHandover(at) } };
}

/** One message of each type that is not part of the propose-wait-arbitrate cycle. */
export function sampleMessages(at: string, closesAt: string): LogMessage[] {
  return [
    { v: 1, type: 'config', what: 'thresholds', hash: 'sha256:thresholds-a', at },
    { v: 1, type: 'profile', venueId: VENUE, grade: 'B', hash: 'sha256:rehearsal-profile', at },
    { v: 1, type: 'call', call: sampleCall(at) },
    { v: 1, type: 'receipt', callSeq: 1, action: 'collect', venueId: VENUE, txId: '0.0.1@1796330000.000000000', consensusAt: at },
    { v: 1, type: 'question', question: sampleQuestion(at, closesAt) },
    { v: 1, type: 'answer', questionId: 'rehearsal-question-1', answer: 'no', evidence: EVIDENCE, at },
    { v: 1, type: 'ghost-call', runId: 'rehearsal-ghost-run-1', version: BRAIN_B, call: sampleCall(at, { seq: 1, reason: 'Rehearsal: the candidate version agrees.' }) },
    {
      v: 1,
      type: 'heir-candidate',
      version: BRAIN_B,
      parent: BRAIN_A,
      why: 'Rehearsal: a draft that weighs liquidity leaving a pool more heavily.',
      record: { from: at, to: at, scored: 6, misses: 1, falseAlarms: 1, leftOut: 2 },
      at,
      hash: 'b'.repeat(64),
      parentHash: 'a'.repeat(64),
      changed: ['thresholds'],
    },
    { v: 1, type: 'handover', handover: sampleHandover(at) },
    { v: 1, type: 'incident', what: 'Rehearsal: a call reached the log late.', at, evidence: EVIDENCE },
  ];
}
