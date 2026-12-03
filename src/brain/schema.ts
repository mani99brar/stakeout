// The only shape the model can return. The claude CLI enforces it; validate.ts checks it again,
// because the answer decides what happens to money.
import { WORDS } from '../config.js';

export const KINDS = ['security', 'price', 'allocation'] as const;
export const MAX_REASON = 600;
export const MAX_QUESTION = 300;
export const MAX_EVIDENCE = 12;

export interface ModelAnswer {
  venueId: string;
  word: string;
  fractionBps: number | null;
  kind: string;
  reason: string;
  evidence: string[];
  needsDeepReview: boolean;
  unsure: null | { question: string; settlesBy: string; chancePct: number };
}

/** JSON Schema for one answer. The venue ids of this call are written in, so no other id fits. */
export function answerSchema(venueIds: string[]): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['venueId', 'word', 'fractionBps', 'kind', 'reason', 'evidence', 'needsDeepReview', 'unsure'],
    properties: {
      venueId: venueIds.length ? { type: 'string', enum: venueIds } : { type: 'string' },
      word: { type: 'string', enum: [...WORDS] },
      fractionBps: { anyOf: [{ type: 'null' }, { type: 'integer', minimum: 1, maximum: 9999 }] },
      kind: { type: 'string', enum: [...KINDS] },
      reason: { type: 'string', minLength: 1, maxLength: MAX_REASON },
      evidence: { type: 'array', maxItems: MAX_EVIDENCE, items: { type: 'string' } },
      needsDeepReview: { type: 'boolean' },
      unsure: {
        anyOf: [
          { type: 'null' },
          {
            type: 'object',
            additionalProperties: false,
            required: ['question', 'settlesBy', 'chancePct'],
            properties: {
              question: { type: 'string', minLength: 1, maxLength: MAX_QUESTION },
              settlesBy: { type: 'string', minLength: 1, maxLength: MAX_QUESTION },
              chancePct: { type: 'number', minimum: 1, maximum: 99 },
            },
          },
        ],
      },
    },
  };
}
