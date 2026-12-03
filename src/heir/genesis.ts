// The first version of the agent's judgement, written by the owner's side before the agent goes live.
// Every later version descends from it through the heir process. `scripts/heir-init.ts` writes it to brains/.
//
// It is made from three things and nothing else: the prompt template in src/brain/prompt.md, the default
// thresholds the grading starts from (src/profile/thresholds.default.json) and the default model.
import { readFileSync } from 'node:fs';
import defaults from '../profile/thresholds.default.json' with { type: 'json' };
import type { Thresholds } from '../types.js';
import type { VersionParts } from './version.js';

export const GENESIS_THRESHOLDS: Thresholds = {
  weights: {
    security: defaults.weights.security,
    price: defaults.weights.price,
    profit: defaults.weights.profit,
    sentiment: defaults.weights.sentiment,
  },
  gradeAtLeast: { A: defaults.gradeAtLeast.A, B: defaults.gradeAtLeast.B, C: defaults.gradeAtLeast.C },
  unsureBand: defaults.unsureBand,
  reenterAfterHours: defaults.reenterAfterHours,
};

/** The model a first version runs on. It is one of ALLOWED_MODELS in version.ts. */
export const DEFAULT_MODEL = 'claude-opus-5-5';
export const GENESIS_MODEL = DEFAULT_MODEL;

/** The template exactly as it is on disk; its bytes are what the first version's promptHash covers. */
export const GENESIS_TEMPLATE: string = readFileSync(new URL('../brain/prompt.md', import.meta.url), 'utf8');

export const GENESIS: VersionParts = {
  promptTemplate: GENESIS_TEMPLATE,
  thresholds: GENESIS_THRESHOLDS,
  model: GENESIS_MODEL,
};
