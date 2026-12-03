// Fills a version's template for one decision. The two slots a version cannot word for itself are built
// here: the policy is passed through verbatim, and the answer rules are fixed text.
import type { DecisionInput } from '../types.js';
import { canonical } from './canon.js';
import { type BrainVersion, renderPrompt } from './version.js';

/** The fixed reply rules. They sit in a slot so that no version of the judgement can loosen them. */
export const ANSWER_RULES = `Your answer:
- Pick exactly one venue from the situation and exactly one word for it: STAY, PARTIAL, LEAVE or RE-ENTER.
- PARTIAL carries fractionBps, the share of the position that leaves, in basis points (5000 is half). No other word does.
- reason: one to three plain sentences a liquidity provider could act on.
- kind: "security", "price" or "allocation". A price exit is never labelled a security exit.
- evidence: the records your answer rests on, copied from the situation. Cite nothing that is not there.
- needsDeepReview: true only if this was a quick check and you cannot decide without a closer look.
- You choose a word. You never name an amount, an account or a destination; code does the rest.`;

/** The JSON Schema of a reply, for a model call that enforces a reply shape. */
export const ANSWER_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['venueId', 'word', 'reason', 'kind', 'evidence'],
  properties: {
    venueId: { type: 'string' },
    word: { type: 'string', enum: ['STAY', 'PARTIAL', 'LEAVE', 'RE-ENTER'] },
    fractionBps: { type: 'integer', minimum: 1, maximum: 10000 },
    reason: { type: 'string' },
    kind: { type: 'string', enum: ['security', 'price', 'allocation'] },
    evidence: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['what', 'url'],
        properties: { what: { type: 'string' }, url: { type: 'string' } },
      },
    },
    needsDeepReview: { type: 'boolean' },
  },
};

/** Everything in a decision input except the policy, as JSON. Amounts appear as { "$bigint": "..." }. */
export function situationOf(input: DecisionInput): string {
  const { policy: _policy, ...rest } = input;
  return canonical(rest);
}

/** The full prompt a version reads for one decision. */
export function promptFor(version: BrainVersion, input: DecisionInput): string {
  return renderPrompt(version.promptTemplate, {
    policy: input.policy,
    thresholds: JSON.stringify(version.thresholds, null, 2),
    situation: situationOf(input),
    answer: ANSWER_RULES,
  });
}
