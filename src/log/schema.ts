// Run-time shapes for everything that travels on the public log. The compiler checks our own code,
// but the governance topic is open to anyone, so every message read back is checked here before a
// single field of it is trusted. Objects are strict: an unknown key fails the whole message, which
// means a change to the shared types that is not mirrored here stops the log loudly instead of
// letting a new limit be silently dropped. The block at the end makes the compiler prove that these
// shapes and the shared types are the same.
import { z } from 'zod';
import type { BookEntry, Leash, LogMessage, Proposal } from '../types.js';
import type { LedgerEntry } from './book-lines.js';
import { isoToNanos } from './time.js';

export const TEXT_MAX = 4000;
const text = z.string().min(1).max(TEXT_MAX);
const id = z.string().min(1).max(200);
const usd = z.number().nonnegative();
const wholeNumber = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const isoTime = z.string().refine((s) => isoToNanos(s) !== null, 'must be an ISO 8601 UTC time ending in Z');
const unique = (items: string[]): boolean => new Set(items).size === items.length;

/** The most tools one role's list may hold, and the longest entry ("fetch:" and a host name). */
export const TOOLS_MAX = 40;
export const TOOL_ENTRY_MAX = 259;

export const NetworkSchema = z.enum(['testnet', 'mainnet']);
export const GradeSchema = z.enum(['A', 'B', 'C', 'D']);
export const WordSchema = z.enum(['STAY', 'PARTIAL', 'LEAVE', 'RE-ENTER']);
export const ActionKindSchema = z.enum(['enter', 'exit', 'collect', 'swap']);
const ChainSchema = z.enum(['hedera', 'base', 'arbitrum', 'ethereum']);
const YesNoVoid = z.enum(['yes', 'no', 'void']);

export const EvidenceSchema = z.strictObject({
  what: text,
  url: text,
  at: isoTime.optional(),
});

// A tool entry is short text with no space in it. Which entries are tools at all is decided in
// src/leash/tools.ts, entry by entry: a leash that lists something else is still read, and that entry is refused.
const toolEntries = z.array(z.string().min(1).max(TOOL_ENTRY_MAX).regex(/^\S+$/, 'a tool entry has a space in it')).max(TOOLS_MAX).refine(unique, 'a tool is listed twice');
export const LeashToolsSchema = z.strictObject({ review: toolEntries, writer: toolEntries });

export const LeashSchema = z
  .strictObject({
    version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    network: NetworkSchema,
    allowedVenues: z.array(id).max(200).refine(unique, 'a venue is listed twice'),
    maxTotalUsd: usd,
    maxUsdByGrade: z.strictObject({ A: usd, B: usd, C: usd, D: usd }),
    maxMovingUsd: usd,
    securityFloor: z.number().min(0).max(100),
    dataBudgetUsdPerDay: usd,
    paidSources: z.array(id).max(50).refine(unique, 'a paid source is listed twice'),
    lossStopPct: z.number().positive().max(100).nullable(),
    exitOnly: z.boolean(),
    tools: LeashToolsSchema.optional(),
  })
  .refine((l) => l.maxUsdByGrade.D === 0, 'grade D may never hold money');

/** At most this many lookups travel with one message; the brain drops an answer that made more. */
export const LOOKUPS_MAX = 12;
export const LOOKUP_TARGET_MAX = 500;
export const LookupSchema = z.strictObject({
  tool: z.enum(['fetch', 'search']),
  target: z.string().min(1).max(LOOKUP_TARGET_MAX),
  at: isoTime,
  outcome: z.enum(['ok', 'refused', 'failed']),
});
const lookups = z.array(LookupSchema).min(1).max(LOOKUPS_MAX).optional();

const DecidedBySchema = z.discriminatedUnion('by', [
  z.strictObject({ by: z.literal('model'), model: text, promptHash: text, thresholdsHash: text.optional() }),
  z.strictObject({
    by: z.literal('rule'),
    rule: z.enum(['range', 'loss-stop', 'log-slow', 'model-unavailable', 'leash', 'owner-order', 'market', 'allocation']),
  }),
]);

export const CallSchema = z.strictObject({
  seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  at: isoTime,
  venueId: id,
  word: WordSchema,
  fractionBps: z.number().int().min(1).max(10_000).optional(),
  reason: text,
  kind: z.enum(['security', 'price', 'allocation', 'owner']),
  evidence: z.array(EvidenceSchema).max(50),
  decidedBy: DecidedBySchema,
  policyHash: text,
  leashVersion: wholeNumber,
  expects: z
    .strictObject({ lossAvoidedUsd: z.number().optional(), feesGivenUpPerHourUsd: z.number().optional() })
    .optional(),
  drill: z.boolean().optional(),
  lookups,
  lookupsDropped: lookups,
});

export const QuestionSchema = z
  .strictObject({
    id,
    venueId: id,
    text,
    opensAt: isoTime,
    closesAt: isoTime,
    settlesBy: text,
    market: z.strictObject({ chain: ChainSchema, contract: id, marketId: id }).optional(),
    holdingCall: WordSchema,
    rule: z.strictObject({ yesMeans: z.literal('danger'), leaveIfYesPctAtLeast: z.number().min(0).max(100) }),
    answerValueUsd: usd,
    valueNote: text,
    rewardUsd: usd,
  })
  .refine((q) => q.rewardUsd < q.answerValueUsd, 'the reward must be less than what the answer is worth');

const BrainConfigSchema = z.strictObject({ model: text, promptHash: text, thresholdsHash: text });

export const HandoverSchema = z.strictObject({
  at: isoTime,
  from: BrainConfigSchema,
  to: BrainConfigSchema,
  proposedBy: z.enum(['the agent', 'an outsider']),
  trial: z.strictObject({ casesHash: text, scoreFrom: z.number(), scoreTo: z.number() }),
  approvedBy: z.enum(['owner', 'market']),
  toolsOwed: LeashToolsSchema.optional(),
});

export const ProposalSchema = z
  .strictObject({
    id,
    kind: z.enum(['leash', 'market-answer', 'heir']),
    at: isoTime,
    challengeEndsAt: isoTime,
    promise: text.optional(),
    body: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('leash'), leash: LeashSchema, why: text, costUsdPerDay: usd.optional() }),
      z.strictObject({
        kind: z.literal('market-answer'),
        questionId: id,
        answer: YesNoVoid,
        evidence: z.array(EvidenceSchema).max(50),
      }),
      z.strictObject({ kind: z.literal('heir'), handover: HandoverSchema }),
    ]),
  })
  .refine((p) => p.kind === p.body.kind, 'the proposal kind and its body disagree')
  // The policy's two conditions on a request, checked where both the sender and every reader pass:
  // more leash is asked for with a promise anyone can check, and an heir must have scored better
  // than the version it replaces on the shared cases (a higher score is the better one).
  .refine((p) => p.kind !== 'leash' || (p.promise ?? '').trim() !== '', {
    message: 'a leash request needs a promise anyone can check',
    path: ['promise'],
  })
  .refine((p) => p.body.kind !== 'heir' || p.body.handover.trial.scoreTo > p.body.handover.trial.scoreFrom, {
    message: 'an heir must score better than the version it replaces',
    path: ['body', 'handover', 'trial', 'scoreTo'],
  });

const TotalsSchema = z.strictObject({ revenueUsd: z.number(), costUsd: z.number(), operatingProfitUsd: z.number() });
const CapitalSchema = z.strictObject({
  startUsd: z.number(),
  nowUsd: z.number(),
  holdUsd: z.number(),
  ghostUsd: z.number(),
  twinUsd: z.number(),
});

const v = z.literal(1);
// The label of a rehearsal round, on the messages the agent writes (a call carries its own).
const drill = z.boolean().optional();

export const LogMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ v, type: z.literal('policy'), hash: text, at: isoTime }),
  z.strictObject({ v, type: z.literal('leash'), leash: LeashSchema }),
  z.strictObject({ v, type: z.literal('call'), call: CallSchema }),
  z.strictObject({
    v,
    type: z.literal('receipt'),
    callSeq: wholeNumber,
    action: ActionKindSchema,
    venueId: id,
    txId: text,
    consensusAt: isoTime,
    drill,
  }),
  z.strictObject({ v, type: z.literal('question'), question: QuestionSchema, drill }),
  z.strictObject({
    v,
    type: z.literal('answer'),
    questionId: id,
    answer: YesNoVoid,
    evidence: z.array(EvidenceSchema).max(50),
    at: isoTime,
    drill,
  }),
  z.strictObject({ v, type: z.literal('handover'), handover: HandoverSchema }),
  z.strictObject({ v, type: z.literal('ghost-call'), runId: id, version: BrainConfigSchema, call: CallSchema }),
  z.strictObject({ v, type: z.literal('proposal'), proposal: ProposalSchema, drill }),
  z.strictObject({
    v,
    type: z.literal('challenge'),
    proposalId: id,
    reason: text,
    evidence: z.array(EvidenceSchema).max(50),
    at: isoTime,
  }),
  z.strictObject({ v, type: z.literal('ruling'), proposalId: id, upheld: z.boolean(), note: text, at: isoTime }),
  z.strictObject({
    v,
    type: z.literal('bypass'),
    target: z.enum(['challenge-period', 'ghost-run']),
    proposalId: id,
    note: text,
    at: isoTime,
  }),
  z.strictObject({ v, type: z.literal('profile'), venueId: id, grade: GradeSchema, hash: text, at: isoTime, drill }),
  z.strictObject({ v, type: z.literal('books'), hash: text, totals: TotalsSchema, capital: CapitalSchema, at: isoTime, statement: z.string().max(500).optional(), drill }),
  z.strictObject({ v, type: z.literal('incident'), what: text, at: isoTime, evidence: z.array(EvidenceSchema).max(50), drill }),
  z.strictObject({ v, type: z.literal('config'), what: z.enum(['prompt', 'model', 'thresholds']), hash: text, at: isoTime }),
  z.strictObject({
    v,
    type: z.literal('approval'),
    what: z.enum(['step-up', 're-arm', 'drill', 'exit-only', 'resolved', 'draft-heir']),
    note: text,
    at: isoTime,
  }),
  z.strictObject({
    v,
    type: z.literal('heir-candidate'),
    version: BrainConfigSchema,
    parent: BrainConfigSchema,
    why: text,
    record: z.strictObject({ from: isoTime, to: isoTime, scored: wholeNumber, misses: wholeNumber, falseAlarms: wholeNumber, leftOut: wholeNumber }),
    order: wholeNumber.optional(),
    at: isoTime,
    hash: z.string().regex(/^[0-9a-f]{64}$/),
    parentHash: z.string().regex(/^[0-9a-f]{64}$/),
    changed: z.array(z.enum(['prompt', 'thresholds', 'model'])).max(3),
    drill,
    lookups,
    lookupsDropped: lookups,
    toolsTried: LeashToolsSchema.optional(),
  }),
]);

// ---------- the books ----------

const bookCommon = {
  at: isoTime,
  usd: z.number(),
  token: id, // 'USDC', 'HBAR', or the id of any other token a venue paid out
  amount: z.bigint(),
  txId: text.optional(),
  url: text.optional(),
  counterparty: id.optional(),
  note: text.optional(),
};

// The labels are listed in book-lines.ts, with what each one means. The books carry a few that the
// shared BookEntry type does not have yet; the proof at the end of this file covers both.
export const BookEntrySchema = z.discriminatedUnion('side', [
  z.strictObject({ side: z.literal('revenue'), source: z.enum(['pool-fees', 'check-sale', 'watch-sale']), ...bookCommon }),
  z.strictObject({
    side: z.literal('cost'),
    source: z.enum(['network-fee', 'venue-fee', 'failed-action', 'market-reward', 'data-purchase', 'facilitator-fee']),
    ...bookCommon,
  }),
  z.strictObject({
    side: z.literal('not-revenue'),
    source: z.enum(['team-test', 'unidentified-payer', 'unconfirmed-sale', 'owner-funding', 'bond-return']),
    ...bookCommon,
  }),
  z.strictObject({ side: z.literal('disclosed'), source: z.literal('inference-on-owner-plan'), ...bookCommon }),
]);

// ---------- which topic carries which message ----------

/** The three topics, under the names the shared PublicLog type uses ("approvals" is the governance topic). */
export type TopicName = 'calls' | 'books' | 'approvals';

/**
 * Calls and books take messages from the agent only. Everything a person other than the agent may
 * need to send (the owner's leash and orders, the arbitrator's rulings, anyone's challenge) goes on
 * the open governance topic, together with the agent's own requests so that the whole exchange
 * reads in one order.
 */
export const TOPIC_OF: Record<LogMessage['type'], TopicName> = {
  call: 'calls',
  receipt: 'calls',
  question: 'calls',
  answer: 'calls',
  handover: 'calls',
  'ghost-call': 'calls',
  'heir-candidate': 'calls',
  profile: 'calls',
  incident: 'calls',
  config: 'calls',
  books: 'books',
  policy: 'approvals',
  leash: 'approvals',
  proposal: 'approvals',
  challenge: 'approvals',
  ruling: 'approvals',
  bypass: 'approvals',
  approval: 'approvals',
};

// ---------- proof that the shapes above match the shared types ----------

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const logMessageMatches: Same<z.infer<typeof LogMessageSchema>, LogMessage> = true;
const leashMatches: Same<z.infer<typeof LeashSchema>, Leash> = true;
const proposalMatches: Same<z.infer<typeof ProposalSchema>, Proposal> = true;
// A book line is checked against the books' own wider type, and every shared BookEntry must fit in it.
const bookEntryMatches: Same<z.infer<typeof BookEntrySchema>, LedgerEntry> = true;
const sharedBookEntryFits: BookEntry extends LedgerEntry ? true : false = true;
void [logMessageMatches, leashMatches, proposalMatches, bookEntryMatches, sharedBookEntryFits];
