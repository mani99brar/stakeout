// The one way to read the version of the judgement that is live: the folder brains/ACTIVE points at.
//
// Whoever needs the live judgement asks here: the agent's main loop builds its Brain from `version`
// (brainFromVersion in src/brain/claude-brain.ts), and the grading reads `thresholds`, so a grade and the
// model's call are always worked out from the same numbers. After a takeover the pointer has moved: ask again.
import { fileURLToPath } from 'node:url';
import type { Thresholds } from '../types.js';
import { BrainStore, type StoredVersion } from './store.js';
import { checkModel } from './version.js';

/** The repository's own brains/ folder. */
export const BRAINS_DIR: string = fileURLToPath(new URL('../../brains', import.meta.url));

export interface ActiveJudgement {
  version: StoredVersion; // prompt template, thresholds, model, the three fingerprints and where it came from
  thresholds: Thresholds; // version.thresholds, for the grading
}

/**
 * Reads the active version and checks it: the folder holds exactly its four files, every part is well
 * formed, the contents hash to the folder's name, and the model is one a version may use. Throws otherwise.
 */
export function loadActiveJudgement(root: string = BRAINS_DIR, opts: { allowedModels?: readonly string[] } = {}): ActiveJudgement {
  const version = new BrainStore(root).active();
  const problems = checkModel(version.model, opts.allowedModels);
  if (problems.length > 0) throw new Error(`the active version cannot be used: ${problems.join('; ')}`);
  return { version, thresholds: version.thresholds };
}
